/**
 * The booking engine: all airline rules live here, with no knowledge of MCP or of the host.
 * It needs only a synchronous SQL store, so it runs on node:sqlite and on Cloudflare Durable Objects.
 */
import { AIRPORT, type Airport, AIRPORTS, FARE_RULES, type Fare, type Cabin, POLICIES, SERVICE } from "./data.ts";
import {
  DAY, HOUR, MIN, type Flight, type PaxType, type Seat, getFlight, hash, isDate, itineraries,
  localTime, minConnection, price, seatPrice, seatsOf, simulatedSold,
} from "./schedule.ts";

export type SqlValue = string | number | null;
export interface Store {
  all<T>(query: string, ...params: SqlValue[]): T[];
  run(query: string, ...params: SqlValue[]): void;
  transaction<T>(fn: () => T): T;
}

/** An expected failure, worded so that an AI assistant can fix the request or explain it. */
export class BookingError extends Error {
  code: string;
  hint?: string;
  constructor(code: string, message: string, hint?: string) { super(message); this.code = code; this.hint = hint; }
}
const fail = (code: string, message: string, hint?: string): never => { throw new BookingError(code, message, hint); };

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS bookings (pnr TEXT PRIMARY KEY, status TEXT NOT NULL, cabin TEXT NOT NULL, fare TEXT NOT NULL,
    email TEXT NOT NULL, phone TEXT NOT NULL, created_at INTEGER NOT NULL, hold_expires_at INTEGER, idem TEXT UNIQUE)`,
  `CREATE INDEX IF NOT EXISTS bookings_created ON bookings(created_at)`,
  `CREATE INDEX IF NOT EXISTS bookings_holds ON bookings(hold_expires_at) WHERE status = 'HELD'`,
  `CREATE TABLE IF NOT EXISTS segments (pnr TEXT NOT NULL, seg INTEGER NOT NULL, flight_id TEXT NOT NULL, PRIMARY KEY (pnr, seg))`,
  `CREATE INDEX IF NOT EXISTS segments_flight ON segments(flight_id)`,
  `CREATE TABLE IF NOT EXISTS passengers (pnr TEXT NOT NULL, pax INTEGER NOT NULL, type TEXT NOT NULL, title TEXT NOT NULL,
    first_name TEXT NOT NULL, last_name TEXT NOT NULL, dob TEXT NOT NULL, gender TEXT NOT NULL, nationality TEXT NOT NULL,
    doc_last4 TEXT, doc_expiry TEXT, doc_country TEXT, ticket TEXT, PRIMARY KEY (pnr, pax))`,
  // The primary key is what makes selling one seat twice impossible.
  `CREATE TABLE IF NOT EXISTS seats (flight_id TEXT NOT NULL, seat TEXT NOT NULL, pnr TEXT NOT NULL, pax INTEGER NOT NULL, seg INTEGER NOT NULL,
    PRIMARY KEY (flight_id, seat), UNIQUE (pnr, seg, pax))`,
  `CREATE TABLE IF NOT EXISTS checkins (pnr TEXT NOT NULL, seg INTEGER NOT NULL, pax INTEGER NOT NULL, sequence INTEGER NOT NULL, PRIMARY KEY (pnr, seg, pax))`,
  // Money is a ledger: the balance is always charges minus payments, never a stored total.
  `CREATE TABLE IF NOT EXISTS charges (id INTEGER PRIMARY KEY, pnr TEXT NOT NULL, kind TEXT NOT NULL, code TEXT, label TEXT NOT NULL, amount INTEGER NOT NULL, pax INTEGER, seg INTEGER)`,
  `CREATE INDEX IF NOT EXISTS charges_pnr ON charges(pnr)`,
  `CREATE TABLE IF NOT EXISTS payments (id INTEGER PRIMARY KEY, pnr TEXT NOT NULL, amount INTEGER NOT NULL, method TEXT NOT NULL, reference TEXT NOT NULL, at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS payments_pnr ON payments(pnr)`,
  `CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, pnr TEXT NOT NULL, at INTEGER NOT NULL, event TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS events_pnr ON events(pnr)`,
];
const CHILD_TABLES = ["segments", "passengers", "seats", "checkins", "charges", "payments", "events"];

export interface PassengerInput {
  title: string; first_name: string; last_name: string; date_of_birth: string; gender: string; nationality: string;
  passport?: { number: string; expiry_date: string; issuing_country: string };
}
interface BookingRow { pnr: string; status: "HELD" | "CONFIRMED" | "CANCELLED" | "EXPIRED"; cabin: Cabin; fare: Fare; email: string; phone: string; created_at: number; hold_expires_at: number | null }
interface PaxRow { pax: number; type: PaxType; title: string; first_name: string; last_name: string; dob: string; gender: string; nationality: string; doc_last4: string | null; doc_expiry: string | null; doc_country: string | null; ticket: string | null }
interface ChargeRow { kind: string; code: string | null; label: string; amount: number; pax: number | null; seg: number | null }

const inr = (n: number) => `₹${n.toLocaleString("en-IN")}`;
const norm = (n: string) => n.trim().replace(/\s+/g, " ").toUpperCase();
/** Rejection sampling, so every character is equally likely. */
function random(alphabet: string, length: number): string {
  let out = "";
  const limit = 256 - (256 % alphabet.length);
  while (out.length < length) for (const b of crypto.getRandomValues(new Uint8Array(length * 2))) {
    if (b < limit && out.length < length) out += alphabet[b % alphabet.length];
  }
  return out;
}
function ageOn(dob: string, date: string): number {
  return Number(date.slice(0, 4)) - Number(dob.slice(0, 4)) - (date.slice(5) < dob.slice(5) ? 1 : 0);
}
function addMonths(date: string, n: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y, m + n, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, last))).toISOString().slice(0, 10);
}
const duration = (ms: number) => `${Math.floor(ms / HOUR)}h ${String(Math.round((ms % HOUR) / MIN)).padStart(2, "0")}m`;

export function describeFlight(f: Flight) {
  const end = (code: string, at: number) => {
    const p = AIRPORT.get(code)!;
    return { airport: code, city: p.city, name: p.name, local_time: localTime(at, p.tz), utc: new Date(at).toISOString() };
  };
  return { flight_id: f.id, flight_number: f.number, from: end(f.origin, f.departs), to: end(f.destination, f.arrives), duration: duration(f.arrives - f.departs), aircraft: f.plane.name, international: f.international };
}

export class Engine {
  private db: Store;
  private now: () => number;
  /** The airports on sale. Flights stay inside India unless abroad is switched on. */
  readonly airports: Airport[];
  constructor(db: Store, now: () => number = Date.now, options: { abroad?: boolean } = {}) {
    this.db = db; this.now = now;
    this.airports = AIRPORTS.filter((a) => options.abroad || a.country === "IN");
    for (const q of SCHEMA) db.run(q);
  }

  // ---------- search ----------

  private flight(id: string): Flight {
    const f = getFlight(id);
    return f && this.serves(f.origin) && this.serves(f.destination) ? f : fail("FLIGHT_NOT_FOUND", `No flight with id "${id}".`, "Use a flight_id returned by search_flights, for example AD186-2027-01-15.");
  }
  private serves = (code: string) => this.airports.some((a) => a.code === code);
  private onSale(f: Flight): string | null {
    const wait = f.departs - this.now();
    if (wait < POLICIES.sales_close_minutes * MIN) return wait < 0 ? "has already departed" : `closes for sale ${POLICIES.sales_close_minutes} minutes before departure`;
    return wait > POLICIES.sales_open_days * DAY ? `is not on sale yet (bookings open ${POLICIES.sales_open_days} days ahead)` : null;
  }
  private taken(f: Flight): Set<string> {
    return new Set(this.db.all<{ seat: string }>("SELECT seat FROM seats WHERE flight_id = ?", f.id).map((r) => r.seat));
  }
  private isFree = (f: Flight, s: Seat, taken: Set<string>) => !taken.has(s.seat) && !simulatedSold(f, s.seat);

  /** Seats still for sale: free seats minus passengers who are booked but have not picked a seat. */
  seatsLeft(f: Flight, cabin: Cabin): number {
    const taken = this.taken(f);
    const free = seatsOf(f.aircraft).filter((s) => s.cabin === cabin && this.isFree(f, s, taken)).length;
    const unseated = this.db.all<{ n: number }>(
      `SELECT COUNT(*) AS n FROM segments s JOIN bookings b ON b.pnr = s.pnr JOIN passengers p ON p.pnr = s.pnr
       LEFT JOIN seats t ON t.pnr = s.pnr AND t.seg = s.seg AND t.pax = p.pax
       WHERE s.flight_id = ? AND b.cabin = ? AND b.status IN ('HELD','CONFIRMED') AND p.type != 'infant' AND t.seat IS NULL`, f.id, cabin)[0]!.n;
    return Math.max(0, free - unseated);
  }

  searchFlights(q: { origin: string; destination: string; date: string; cabin: Cabin; adults: number; children: number; infants: number; nonstop_only: boolean; sort_by: "price" | "duration" | "departure"; max_price_inr?: number; limit: number }) {
    this.sweep();
    const o = q.origin.toUpperCase(), d = q.destination.toUpperCase();
    for (const c of [o, d]) if (!this.serves(c)) fail("UNKNOWN_AIRPORT", `Airport "${c}" is not served.`, "Call search_airports to find the right 3-letter code.");
    if (o === d) fail("SAME_AIRPORT", "Origin and destination are the same.");
    if (!isDate(q.date)) fail("INVALID_DATE", `"${q.date}" is not a real date.`, "Use YYYY-MM-DD.");
    this.checkParty(q.adults, q.children, q.infants);
    const seats = q.adults + q.children, now = this.now();
    let rows = itineraries(o, d, q.date, q.nonstop_only)
      .filter((fs) => fs.every((f) => !this.onSale(f) && f.plane.cabins.some((c) => c.cabin === q.cabin)))
      .map((fs) => {
        const total = (fare: Fare) => fs.reduce((sum, f) => sum + (["adult", "child", "infant"] as const).reduce((t, type) => {
          const p = price(f, q.cabin, fare, type, now);
          return t + (p.base + p.tax) * { adult: q.adults, child: q.children, infant: q.infants }[type];
        }, 0), 0);
        const last = fs[fs.length - 1]!;
        return { fs, ms: last.arrives - fs[0]!.departs, saver: total("saver"), flex: total("flex") };
      })
      .filter((r) => q.max_price_inr === undefined || r.saver <= q.max_price_inr);
    rows.sort((x, y) => q.sort_by === "duration" ? x.ms - y.ms || x.saver - y.saver : q.sort_by === "departure" ? x.fs[0]!.departs - y.fs[0]!.departs : x.saver - y.saver || x.ms - y.ms);
    const results = [];
    for (const r of rows) {
      if (results.length >= q.limit) break;
      const left = Math.min(...r.fs.map((f) => this.seatsLeft(f, q.cabin)));
      if (left < seats) continue;
      results.push({
        flight_ids: r.fs.map((f) => f.id), stops: r.fs.length - 1, total_duration: duration(r.ms),
        layover: r.fs[1] ? `${duration(r.fs[1].departs - r.fs[0]!.arrives)} in ${AIRPORT.get(r.fs[1].origin)!.city}` : null,
        seats_left: left, total_price_inr: { saver: r.saver, flex: r.flex }, flights: r.fs.map(describeFlight),
      });
    }
    return {
      search: { origin: o, destination: d, date: q.date, cabin: q.cabin, passengers: { adults: q.adults, children: q.children, infants: q.infants } },
      count: results.length, results,
      note: results.length ? "Prices are for the whole party, including taxes. Pass flight_ids to create_booking." : "No seats match. Try another date or economy (small aircraft have no other cabin), or allow connections.",
    };
  }

  flightDetails(id: string) {
    this.sweep();
    const f = this.flight(id), now = this.now(), problem = this.onSale(f);
    return {
      ...describeFlight(f), distance_km: f.km, on_sale: !problem, sale_note: problem ? `This flight ${problem}.` : null,
      cabins: f.plane.cabins.map((c) => ({
        cabin: c.cabin, seats_left: this.seatsLeft(f, c.cabin),
        fares: (["saver", "flex"] as const).map((fare) => {
          const p = price(f, c.cabin, fare, "adult", now), r = FARE_RULES[fare];
          return { fare, adult_price_inr: p.base + p.tax, base_inr: p.base, taxes_and_fees_inr: p.tax, checked_bag_kg: r.checked_bag_kg[c.cabin], cabin_bag_kg: r.cabin_bag_kg, change_fee_inr: r.change_fee_inr, cancel_fee_pct: r.cancel_fee_pct };
        }),
      })),
    };
  }

  /** Simulated operations feed. Delays are derived from the flight id, so they are stable. */
  flightStatus(id: string) {
    const f = this.flight(id), now = this.now(), h = hash(`${f.id}/ops`);
    const known = f.departs - now < 24 * HOUR;
    const delay = known && h % 100 < 22 ? 10 + (h % 11) * 5 : 0;
    const dep = f.departs + delay * MIN, arr = f.arrives + delay * MIN;
    const phase = now >= arr ? "LANDED" : now >= dep ? "IN_AIR" : now >= dep - 45 * MIN ? "BOARDING" : delay ? "DELAYED" : known ? "ON_TIME" : "SCHEDULED";
    return { ...describeFlight(f), status: phase, delay_minutes: delay,
      estimated_departure_local: localTime(dep, AIRPORT.get(f.origin)!.tz), estimated_arrival_local: localTime(arr, AIRPORT.get(f.destination)!.tz),
      terminal: f.international ? "2" : "1", gate: known ? this.gate(f) : null, simulated: true };
  }
  private gate = (f: Flight) => `${"ABCD"[hash(f.id) % 4]}${1 + (hash(`${f.id}g`) % 24)}`;

  seatMap(id: string, cabin?: Cabin, fare: Fare = "saver") {
    this.sweep();
    const f = this.flight(id), taken = this.taken(f);
    const cabins = f.plane.cabins.filter((c) => !cabin || c.cabin === cabin);
    if (!cabins.length) fail("CABIN_NOT_AVAILABLE", `${f.plane.name} has no ${cabin} cabin.`);
    return {
      flight_id: f.id, aircraft: f.plane.name, fare,
      legend: "In each row: free seats are listed with their price in INR. Seats not listed are taken.",
      cabins: cabins.map((c) => ({
        cabin: c.cabin, layout: c.layout, first_row: c.from, last_row: c.to,
        exit_rows: f.plane.exitRows.filter((r) => r >= c.from && r <= c.to),
        rows: Array.from({ length: c.to - c.from + 1 }, (_, i) => c.from + i).map((row) => ({
          row, free: Object.fromEntries(seatsOf(f.aircraft).filter((s) => s.row === row && this.isFree(f, s, taken)).map((s) => [s.seat, seatPrice(f, s, fare)])),
        })),
      })),
    };
  }

  // ---------- booking ----------

  private checkParty(adults: number, children: number, infants: number) {
    if (adults < 1) fail("ADULT_REQUIRED", "At least one adult (12 or older) must travel. Unaccompanied children cannot be booked.");
    if (infants > adults) fail("TOO_MANY_INFANTS", "Each infant sits on an adult's lap, so there cannot be more infants than adults.");
    if (adults + children + infants > POLICIES.max_passengers) fail("PARTY_TOO_LARGE", `One booking holds at most ${POLICIES.max_passengers} passengers.`);
  }
  private paxType(dob: string, lastDate: string): PaxType {
    const age = ageOn(dob, lastDate);
    return age < 2 ? "infant" : age < 12 ? "child" : "adult";
  }
  private checkPassport(who: string, expiry: string | null, lastDate: string) {
    if (!expiry) fail("PASSPORT_REQUIRED", `${who} needs passport details for an international flight.`, "Add passport { number, expiry_date, issuing_country }. This is a demo: use made-up values, never a real passport.");
    if (expiry! < addMonths(lastDate, POLICIES.passport_validity_months)) fail("PASSPORT_EXPIRES_TOO_SOON", `${who}'s passport must be valid for ${POLICIES.passport_validity_months} months after travel ends (${lastDate}).`);
  }
  private checkSequence(fs: Flight[]) {
    for (let i = 1; i < fs.length; i++) {
      const x = fs[i - 1]!, y = fs[i]!;
      const need = x.destination === y.origin ? minConnection(x, y) : 0;
      if (y.departs - x.arrives < need) fail("BAD_CONNECTION", `${y.id} leaves too soon after ${x.id} lands. ${need ? `At least ${need / MIN} minutes are needed to connect.` : "Flights must be in travel order."}`);
    }
  }
  private fareCharges(pnr: string, f: Flight, seg: number, b: { cabin: Cabin; fare: Fare }, pax: { pax: number; type: PaxType }[]) {
    for (const p of pax) {
      const c = price(f, b.cabin, b.fare, p.type, this.now());
      this.charge(pnr, "fare", null, `Fare ${f.number} (${p.type})`, c.base, p.pax, seg);
      this.charge(pnr, "tax", null, `Taxes and airport fees ${f.number}`, c.tax, p.pax, seg);
    }
  }
  private charge(pnr: string, kind: string, code: string | null, label: string, amount: number, pax: number | null, seg: number | null) {
    this.db.run("INSERT INTO charges (pnr, kind, code, label, amount, pax, seg) VALUES (?,?,?,?,?,?,?)", pnr, kind, code, label, amount, pax, seg);
  }
  private log(pnr: string, event: string) { this.db.run("INSERT INTO events (pnr, at, event) VALUES (?,?,?)", pnr, this.now(), event); }

  createBooking(q: { flight_ids: string[]; cabin: Cabin; fare: Fare; passengers: PassengerInput[]; contact: { email: string; phone: string }; expected_total_inr?: number; idempotency_key?: string }) {
    return this.db.transaction(() => {
      this.sweep();
      const lead = q.passengers[0]!;
      const idem = q.idempotency_key ? JSON.stringify([q.idempotency_key, norm(lead.last_name), q.contact.email.toLowerCase()]) : null;
      const existing = idem && this.db.all<{ pnr: string }>("SELECT pnr FROM bookings WHERE idem = ?", idem)[0];
      if (existing) return this.view(existing.pnr);
      if (this.db.all<{ n: number }>("SELECT COUNT(*) AS n FROM bookings WHERE created_at > ?", this.now() - DAY)[0]!.n >= 1500) fail("DEMO_BUSY", "The public demo has reached its booking limit for today.", "Try again tomorrow, or run the server yourself.");

      const fs = q.flight_ids.map((id) => this.flight(id));
      if (new Set(fs.map((f) => f.id)).size !== fs.length) fail("DUPLICATE_FLIGHT", "The same flight is listed twice.");
      for (const f of fs) {
        const problem = this.onSale(f);
        if (problem) fail("NOT_ON_SALE", `Flight ${f.id} ${problem}.`);
        if (!f.plane.cabins.some((c) => c.cabin === q.cabin)) fail("CABIN_NOT_AVAILABLE", `Flight ${f.id} (${f.plane.name}) has no ${q.cabin} cabin.`);
      }
      this.checkSequence(fs);

      const last = fs[fs.length - 1]!, lastDate = localTime(last.arrives, AIRPORT.get(last.destination)!.tz).slice(0, 10);
      const today = new Date(this.now()).toISOString().slice(0, 10), international = fs.some((f) => f.international);
      const seen = new Set<string>();
      const pax = q.passengers.map((p, pax) => {
        const who = `${p.first_name} ${p.last_name}`;
        if (!isDate(p.date_of_birth) || p.date_of_birth > today || p.date_of_birth < "1900-01-01") fail("INVALID_DATE_OF_BIRTH", `${who}'s date of birth is not valid.`, "Use YYYY-MM-DD, in the past.");
        if (p.passport && !isDate(p.passport.expiry_date)) fail("INVALID_DATE", `${who}'s passport expiry date is not a real date.`);
        const key = `${norm(p.first_name)}/${norm(p.last_name)}/${p.date_of_birth}`;
        if (seen.has(key)) fail("DUPLICATE_PASSENGER", `${who} is listed twice.`);
        seen.add(key);
        if (international) this.checkPassport(who, p.passport?.expiry_date ?? null, lastDate);
        return { ...p, pax, type: this.paxType(p.date_of_birth, lastDate) };
      });
      const count = (t: PaxType) => pax.filter((p) => p.type === t).length;
      this.checkParty(count("adult"), count("child"), count("infant"));
      for (const f of fs) {
        const left = this.seatsLeft(f, q.cabin), need = count("adult") + count("child");
        if (left < need) fail("SOLD_OUT", `Only ${left} ${q.cabin} seat(s) left on ${f.id}; ${need} needed.`, "Search again for another flight or cabin.");
      }

      let pnr: string;
      do pnr = random("ABCDEFGHJKLMNPQRSTUVWXYZ23456789", 6); while (this.db.all("SELECT 1 FROM bookings WHERE pnr = ?", pnr).length);
      this.db.run("INSERT INTO bookings (pnr,status,cabin,fare,email,phone,created_at,hold_expires_at,idem) VALUES (?,?,?,?,?,?,?,?,?)",
        pnr, "HELD", q.cabin, q.fare, q.contact.email, q.contact.phone, this.now(), this.now() + POLICIES.hold_minutes * MIN, idem);
      for (const p of pax) this.db.run("INSERT INTO passengers (pnr,pax,type,title,first_name,last_name,dob,gender,nationality,doc_last4,doc_expiry,doc_country) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        pnr, p.pax, p.type, p.title, p.first_name.trim(), p.last_name.trim(), p.date_of_birth, p.gender, p.nationality.toUpperCase(),
        p.passport?.number.slice(-4) ?? null, p.passport?.expiry_date ?? null, p.passport?.issuing_country.toUpperCase() ?? null);
      fs.forEach((f, seg) => {
        this.db.run("INSERT INTO segments (pnr, seg, flight_id) VALUES (?,?,?)", pnr, seg, f.id);
        this.fareCharges(pnr, f, seg, q, pax);
      });
      const total = this.money(pnr).total;
      if (q.expected_total_inr !== undefined && total > q.expected_total_inr) fail("PRICE_CHANGED", `The total is now ${inr(total)}, above the expected ${inr(q.expected_total_inr)}. Nothing was booked.`, "Tell the user the new price and ask before booking again.");
      this.log(pnr, `Booking held for ${pax.length} passenger(s), total ${inr(total)}`);
      return this.view(pnr);
    });
  }

  /** Finds a booking the way airlines do: PNR plus the last name of anyone on it. */
  private open(pnr: string, lastName: string): BookingRow {
    this.sweep();
    const code = pnr.trim().toUpperCase();
    const b = this.db.all<BookingRow>("SELECT * FROM bookings WHERE pnr = ?", code)[0];
    // One message for both cases, so a guess never reveals that a PNR exists.
    if (!b || !this.pax(code).some((p) => norm(p.last_name) === norm(lastName))) return fail("BOOKING_NOT_FOUND", "No booking matches that PNR and last name.", "Check both with the user.");
    return b;
  }
  private active(pnr: string, lastName: string): BookingRow {
    const b = this.open(pnr, lastName);
    if (b.status === "EXPIRED") fail("HOLD_EXPIRED", `The hold on ${b.pnr} ran out before payment, so its seats were released.`, "Create a new booking.");
    if (b.status === "CANCELLED") fail("ALREADY_CANCELLED", `Booking ${b.pnr} is cancelled.`);
    return b;
  }
  private pax = (pnr: string) => this.db.all<PaxRow>("SELECT * FROM passengers WHERE pnr = ? ORDER BY pax", pnr);
  private segments = (pnr: string): Flight[] => this.db.all<{ flight_id: string }>("SELECT flight_id FROM segments WHERE pnr = ? ORDER BY seg", pnr).map((s) => getFlight(s.flight_id)!);
  private money(pnr: string) {
    const sum = (t: "charges" | "payments") => this.db.all<{ n: number }>(`SELECT COALESCE(SUM(amount),0) AS n FROM ${t} WHERE pnr = ?`, pnr)[0]!.n;
    const total = sum("charges"), paid = sum("payments");
    return { total, paid, due: total - paid };
  }
  private pick(pnr: string, passenger: number, segment: number) {
    const p = this.pax(pnr)[passenger - 1] ?? fail("NO_SUCH_PASSENGER", `There is no passenger ${passenger} on this booking.`);
    const f = this.segments(pnr)[segment - 1] ?? fail("NO_SUCH_SEGMENT", `There is no flight segment ${segment} on this booking.`);
    if (f.departs - this.now() < POLICIES.sales_close_minutes * MIN) fail("TOO_LATE", `Changes to ${f.id} closed ${POLICIES.sales_close_minutes} minutes before departure.`);
    return { p, f, pax: passenger - 1, seg: segment - 1 };
  }
  private checkedIn = (pnr: string, seg: number, pax?: number) =>
    this.db.all<{ pax: number }>("SELECT pax FROM checkins WHERE pnr = ? AND seg = ?", pnr, seg).some((c) => pax === undefined || c.pax === pax);

  getBooking(pnr: string, lastName: string) { return this.view(this.open(pnr, lastName).pnr); }

  selectSeats(pnr: string, lastName: string, picks: { passenger: number; segment: number; seat: string }[]) {
    return this.db.transaction(() => {
      const b = this.active(pnr, lastName);
      const plan = picks.map((x) => ({ ...this.pick(b.pnr, x.passenger, x.segment), code: x.seat.trim().toUpperCase() }));
      for (const x of plan) {
        if (x.p.type === "infant") fail("INFANT_HAS_NO_SEAT", `${x.p.first_name} is an infant and travels on an adult's lap.`);
        if (this.checkedIn(b.pnr, x.seg, x.pax)) fail("ALREADY_CHECKED_IN", `${x.p.first_name} is already checked in on ${x.f.id}.`);
        // Release old seats first, so a family can swap seats among themselves.
        this.db.run("DELETE FROM seats WHERE pnr = ? AND seg = ? AND pax = ?", b.pnr, x.seg, x.pax);
        this.db.run("DELETE FROM charges WHERE pnr = ? AND kind = 'seat' AND seg = ? AND pax = ?", b.pnr, x.seg, x.pax);
      }
      for (const x of plan) this.assign(b, x.p, x.f, x.seg, x.code);
      this.log(b.pnr, `Seats selected: ${plan.map((x) => `${x.p.first_name} ${x.code} on ${x.f.number}`).join(", ")}`);
      this.settleOverpayment(b.pnr, "Refund for seat change");
      return this.view(b.pnr);
    });
  }
  private exitRowOk(pnr: string, p: PaxRow, f: Flight): boolean {
    const assisted = this.db.all<{ code: string }>("SELECT code FROM charges WHERE pnr = ? AND pax = ? AND kind = 'service'", pnr, p.pax).some((c) => SERVICE.get(c.code)?.category === "assistance");
    return ageOn(p.dob, f.date) >= 15 && !assisted && !this.pax(pnr).some((x) => x.type === "infant");
  }
  private assign(b: BookingRow, p: PaxRow, f: Flight, seg: number, code: string, free = false) {
    const s = seatsOf(f.aircraft).find((x) => x.seat === code) ?? fail("NO_SUCH_SEAT", `${f.plane.name} has no seat ${code}.`, "Call get_seat_map.");
    if (s.cabin !== b.cabin) fail("WRONG_CABIN", `Seat ${code} is in ${s.cabin}; this booking is ${b.cabin}.`);
    if (!this.isFree(f, s, this.taken(f))) fail("SEAT_TAKEN", `Seat ${code} on ${f.id} is taken.`, "Call get_seat_map for the seats that are free now.");
    if (s.exit_row && !this.exitRowOk(b.pnr, p, f)) fail("EXIT_ROW_NOT_ALLOWED", `${p.first_name} cannot sit in exit row ${s.row}. It is only for passengers aged 15+ who need no assistance and travel without an infant.`);
    this.db.run("INSERT INTO seats (flight_id, seat, pnr, pax, seg) VALUES (?,?,?,?,?)", f.id, code, b.pnr, p.pax, seg);
    const cost = free ? 0 : seatPrice(f, s, b.fare);
    if (cost) this.charge(b.pnr, "seat", code, `Seat ${code} on ${f.number}`, cost, p.pax, seg);
  }

  addServices(pnr: string, lastName: string, items: { passenger: number; segment: number; code: string }[]) {
    return this.db.transaction(() => {
      const b = this.active(pnr, lastName);
      for (const i of items) {
        const { p, f, pax, seg } = this.pick(b.pnr, i.passenger, i.segment);
        const s = SERVICE.get(i.code.toUpperCase()) ?? fail("UNKNOWN_SERVICE", `There is no service "${i.code}".`, `Valid codes: ${[...SERVICE.keys()].join(", ")}`);
        if (p.type === "infant" && s.category !== "assistance") fail("NOT_FOR_INFANTS", `${s.name} cannot be added for an infant.`);
        const has = this.db.all<{ code: string }>("SELECT code FROM charges WHERE pnr = ? AND kind = 'service' AND pax = ? AND seg = ?", b.pnr, pax, seg).map((c) => c.code);
        if (has.includes(s.code)) fail("ALREADY_ADDED", `${p.first_name} already has ${s.name} on ${f.number}.`);
        if (s.category === "meal" && has.some((c) => SERVICE.get(c)?.category === "meal")) fail("ONE_MEAL_ONLY", `${p.first_name} already has a meal on ${f.number}.`);
        if (s.category === "assistance") {
          const seat = this.db.all<{ seat: string }>("SELECT seat FROM seats WHERE pnr = ? AND seg = ? AND pax = ?", b.pnr, seg, pax)[0]?.seat;
          if (seat && f.plane.exitRows.includes(parseInt(seat))) fail("EXIT_ROW_NOT_ALLOWED", `${p.first_name} is in an exit row (${seat}), which is not allowed with assistance.`, "Move them with select_seats first.");
        }
        this.charge(b.pnr, "service", s.code, `${s.name} on ${f.number}`, s.price_inr, pax, seg);
        this.log(b.pnr, `Added ${s.code} for ${p.first_name} on ${f.number}`);
      }
      return this.view(b.pnr);
    });
  }

  pay(pnr: string, lastName: string, method: "test_card_success" | "test_card_declined" | "test_upi_success") {
    return this.db.transaction(() => {
      const b = this.active(pnr, lastName), { due } = this.money(b.pnr);
      if (due <= 0 && b.status === "CONFIRMED") return { payment: { charged_inr: 0, note: "Nothing is due. No payment was taken." }, ...this.view(b.pnr) };
      if (method === "test_card_declined") fail("PAYMENT_DECLINED", `The test card was declined. ${inr(due)} is still due.`, "Retry with test_card_success.");
      const reference = `TEST-${random("ABCDEFGHJKLMNPQRSTUVWXYZ23456789", 10)}`;
      this.db.run("INSERT INTO payments (pnr, amount, method, reference, at) VALUES (?,?,?,?,?)", b.pnr, due, method, reference, this.now());
      this.log(b.pnr, `Paid ${inr(due)} (simulated, ${reference})`);
      if (b.status === "HELD") {
        this.db.run("UPDATE bookings SET status = 'CONFIRMED', hold_expires_at = NULL WHERE pnr = ?", b.pnr);
        for (const p of this.pax(b.pnr)) this.db.run("UPDATE passengers SET ticket = ? WHERE pnr = ? AND pax = ?", `999-${random("0123456789", 10)}`, b.pnr, p.pax);
        this.log(b.pnr, "Booking confirmed and e-tickets issued");
      }
      return { payment: { charged_inr: due, method, reference, simulated: true }, ...this.view(b.pnr) };
    });
  }

  updatePassenger(pnr: string, lastName: string, passenger: number, change: { title?: string; first_name?: string; last_name?: string; passport?: PassengerInput["passport"] }) {
    return this.db.transaction(() => {
      const b = this.active(pnr, lastName);
      const p = this.pax(b.pnr)[passenger - 1] ?? fail("NO_SUCH_PASSENGER", `There is no passenger ${passenger} on this booking.`);
      const fs = this.segments(b.pnr);
      if (fs[0]!.departs <= this.now()) fail("TOO_LATE", "Travel has already started.");
      if (fs.some((_, seg) => this.checkedIn(b.pnr, seg, p.pax))) fail("ALREADY_CHECKED_IN", `${p.first_name} is already checked in, so details are locked.`);
      const first = change.first_name?.trim() ?? p.first_name, lastN = change.last_name?.trim() ?? p.last_name;
      // Tickets are not transferable: allow typo fixes, not a different person.
      if (norm(first) !== norm(p.first_name) && norm(lastN) !== norm(p.last_name)) fail("NAME_CHANGE_NOT_ALLOWED", "Tickets cannot be transferred. Correct either the first or the last name, not both.");
      const distance = editDistance(norm(`${first} ${lastN}`), norm(`${p.first_name} ${p.last_name}`));
      const already = this.db.all<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE pnr = ? AND event LIKE ?", b.pnr, `Name corrected for passenger ${passenger}:%`)[0]!.n;
      if (distance > 3) fail("NAME_CHANGE_NOT_ALLOWED", "Only spelling fixes of up to 3 letters are allowed. Tickets cannot be transferred.", "To send someone else, cancel and book again.");
      if (distance && already) fail("NAME_CHANGE_NOT_ALLOWED", "This passenger's name was already corrected once.");
      if (change.passport) {
        if (!isDate(change.passport.expiry_date)) fail("INVALID_DATE", "The passport expiry date is not a real date.");
        const last = fs[fs.length - 1]!;
        if (fs.some((f) => f.international)) this.checkPassport(p.first_name, change.passport.expiry_date, localTime(last.arrives, AIRPORT.get(last.destination)!.tz).slice(0, 10));
      }
      this.db.run("UPDATE passengers SET title = ?, first_name = ?, last_name = ?, doc_last4 = ?, doc_expiry = ?, doc_country = ? WHERE pnr = ? AND pax = ?",
        change.title ?? p.title, first, lastN, change.passport?.number.slice(-4) ?? p.doc_last4, change.passport?.expiry_date ?? p.doc_expiry, change.passport?.issuing_country.toUpperCase() ?? p.doc_country, b.pnr, p.pax);
      this.log(b.pnr, distance ? `Name corrected for passenger ${passenger}: ${p.first_name} ${p.last_name} to ${first} ${lastN}` : `Details updated for passenger ${passenger}`);
      return this.view(b.pnr);
    });
  }

  changeFlight(pnr: string, lastName: string, segment: number, newId: string, confirm: boolean) {
    return this.db.transaction(() => {
      const b = this.active(pnr, lastName);
      if (b.status !== "CONFIRMED") fail("NOT_CONFIRMED", "Only a paid booking can be changed.", "Pay first, or let this hold expire and book the other flight.");
      if (this.money(b.pnr).due > 0) fail("BALANCE_DUE", "Pay the outstanding balance before changing flights.");
      const old = this.segments(b.pnr)[segment - 1] ?? fail("NO_SUCH_SEGMENT", `There is no flight segment ${segment} on this booking.`);
      const seg = segment - 1, next = this.flight(newId);
      if (old.departs - this.now() < POLICIES.sales_close_minutes * MIN) fail("TOO_LATE", `Changes to ${old.id} closed ${POLICIES.sales_close_minutes} minutes before departure.`);
      if (next.id === old.id) fail("SAME_FLIGHT", "That is the flight already booked.");
      if (next.origin !== old.origin || next.destination !== old.destination) fail("ROUTE_MISMATCH", `The new flight must also be ${old.origin} to ${old.destination}.`);
      const problem = this.onSale(next);
      if (problem) fail("NOT_ON_SALE", `Flight ${next.id} ${problem}.`);
      if (!next.plane.cabins.some((c) => c.cabin === b.cabin)) fail("CABIN_NOT_AVAILABLE", `Flight ${next.id} has no ${b.cabin} cabin.`);
      const fs = this.segments(b.pnr);
      fs[seg] = next;
      this.checkSequence(fs);
      const pax = this.pax(b.pnr), last = fs[fs.length - 1]!, lastDate = localTime(last.arrives, AIRPORT.get(last.destination)!.tz).slice(0, 10);
      for (const p of pax) {
        if (this.paxType(p.dob, lastDate) !== p.type) fail("AGE_GROUP_CHANGES", `${p.first_name} would no longer be a${p.type === "child" ? "" : "n"} ${p.type} on the new date.`, "Cancel and book again so the fare is right.");
        if (fs.some((f) => f.international)) this.checkPassport(p.first_name, p.doc_expiry, lastDate);
      }
      const seated = pax.filter((p) => p.type !== "infant");
      if (this.seatsLeft(next, b.cabin) < seated.length) fail("SOLD_OUT", `Not enough ${b.cabin} seats left on ${next.id}.`);

      const oldFare = this.db.all<ChargeRow>("SELECT * FROM charges WHERE pnr = ? AND seg = ? AND kind IN ('fare','tax')", b.pnr, seg).reduce((n, c) => n + c.amount, 0);
      const newFare = pax.reduce((n, p) => { const c = price(next, b.cabin, b.fare, p.type, this.now()); return n + c.base + c.tax; }, 0);
      const seatRefund = -this.db.all<ChargeRow>("SELECT * FROM charges WHERE pnr = ? AND seg = ? AND kind = 'seat'", b.pnr, seg).reduce((n, c) => n + c.amount, 0);
      const rules = FARE_RULES[b.fare], fee = rules.change_fee_inr * seated.length, diff = newFare - oldFare;
      const forfeited = diff < 0 && rules.residual_on_change === "forfeited" ? -diff : 0;
      const net = fee + diff + forfeited + seatRefund;
      const quote = { from_flight: old.id, to_flight: next.id, change_fee_inr: fee, fare_difference_inr: diff, forfeited_inr: forfeited, seat_charges_returned_inr: -seatRefund, amount_due_inr: Math.max(0, net), refund_inr: Math.max(0, -net), note: "Seats on this segment are released and must be picked again. Services move to the new flight." };
      if (!confirm) return { status: "QUOTE_ONLY", quote, next_step: "Nothing has changed. Show this to the user; if they agree, call again with confirm: true." };

      this.db.run("DELETE FROM seats WHERE pnr = ? AND seg = ?", b.pnr, seg);
      this.db.run("DELETE FROM checkins WHERE pnr = ? AND seg = ?", b.pnr, seg);
      this.db.run("DELETE FROM charges WHERE pnr = ? AND seg = ? AND kind IN ('fare','tax','seat')", b.pnr, seg);
      this.db.run("UPDATE charges SET label = REPLACE(label, ?, ?) WHERE pnr = ? AND seg = ? AND kind = 'service'", ` on ${old.number}`, ` on ${next.number}`, b.pnr, seg);
      this.db.run("UPDATE segments SET flight_id = ? WHERE pnr = ? AND seg = ?", next.id, b.pnr, seg);
      this.fareCharges(b.pnr, next, seg, b, pax);
      if (fee) this.charge(b.pnr, "fee", "CHANGE", `Change fee ${old.number} to ${next.number}`, fee, null, seg);
      if (forfeited) this.charge(b.pnr, "fee", "FORFEIT", "Fare difference not refundable on Saver", forfeited, null, seg);
      this.log(b.pnr, `Flight changed from ${old.id} to ${next.id}`);
      this.settleOverpayment(b.pnr, "Refund for flight change");
      return { quote, ...this.view(b.pnr) };
    });
  }
  /** If the customer has paid more than the booking now costs, send the difference back. */
  private settleOverpayment(pnr: string, why: string): number {
    const { due } = this.money(pnr);
    if (due >= 0) return 0;
    this.db.run("INSERT INTO payments (pnr, amount, method, reference, at) VALUES (?,?,?,?,?)", pnr, due, "refund", `RFND-${random("ABCDEFGHJKLMNPQRSTUVWXYZ23456789", 10)}`, this.now());
    this.log(pnr, `${why}: ${inr(-due)} (simulated)`);
    return -due;
  }

  cancel(pnr: string, lastName: string, confirm: boolean) {
    return this.db.transaction(() => {
      const b = this.active(pnr, lastName), first = this.segments(b.pnr)[0]!, now = this.now();
      if (first.departs <= now) fail("TOO_LATE", "Travel has already started, so this booking cannot be cancelled.");
      const { total, paid, due } = this.money(b.pnr);
      const sum = (...kinds: string[]) => this.db.all<ChargeRow>("SELECT * FROM charges WHERE pnr = ?", b.pnr).filter((c) => kinds.includes(c.kind)).reduce((n, c) => n + c.amount, 0);
      const free = now - b.created_at <= DAY && first.departs - b.created_at >= 7 * DAY;
      const pct = free || !paid ? 0 : FARE_RULES[b.fare].cancel_fee_pct[first.departs - now >= DAY ? "over_24h" : "under_24h"];
      const fee = Math.round((sum("fare") * pct) / 100);
      const extras = free ? 0 : Math.max(0, sum("seat", "service", "fee") - due);
      const retained = Math.min(paid, fee + extras);
      const quote = { paid_inr: paid, cancellation_fee_inr: fee, fee_percent_of_base_fare: pct, non_refundable_extras_inr: paid ? extras : 0, refund_inr: paid - retained,
        reason: !paid ? "Nothing was paid." : free ? POLICIES.free_cancellation : `${FARE_RULES[b.fare].name} fare rules. Taxes are always refunded.` };
      if (!confirm) return { status: "QUOTE_ONLY", quote, next_step: "Nothing has been cancelled. Show this to the user; if they agree, call again with confirm: true. Cancelling cannot be undone." };
      this.db.run("DELETE FROM seats WHERE pnr = ?", b.pnr);
      this.db.run("DELETE FROM checkins WHERE pnr = ?", b.pnr);
      if (total !== retained) this.charge(b.pnr, "cancellation", null, "Cancelled charges", retained - total, null, null);
      this.db.run("UPDATE bookings SET status = 'CANCELLED', hold_expires_at = NULL WHERE pnr = ?", b.pnr);
      this.log(b.pnr, "Booking cancelled");
      this.settleOverpayment(b.pnr, "Refund for cancellation");
      return { quote, ...this.view(b.pnr) };
    });
  }

  // ---------- day of travel ----------

  checkIn(pnr: string, lastName: string, segment: number, passengers?: number[]) {
    return this.db.transaction(() => {
      const b = this.active(pnr, lastName);
      if (b.status !== "CONFIRMED") fail("NOT_CONFIRMED", "Pay for the booking before checking in.");
      if (this.money(b.pnr).due > 0) fail("BALANCE_DUE", "There is an unpaid balance.", "Call pay_booking first.");
      const f = this.segments(b.pnr)[segment - 1] ?? fail("NO_SUCH_SEGMENT", `There is no flight segment ${segment} on this booking.`);
      const seg = segment - 1, wait = f.departs - this.now();
      if (wait > POLICIES.checkin_opens_hours * HOUR) fail("CHECKIN_NOT_OPEN", `Check-in opens ${POLICIES.checkin_opens_hours} hours before departure, at ${localTime(f.departs - POLICIES.checkin_opens_hours * HOUR, AIRPORT.get(f.origin)!.tz)} local time.`);
      if (wait < POLICIES.checkin_closes_minutes * MIN) fail("CHECKIN_CLOSED", `Check-in closed ${POLICIES.checkin_closes_minutes} minutes before departure.`);
      const all = this.pax(b.pnr);
      const chosen = passengers ? [...new Set(passengers)].map((n) => all[n - 1] ?? fail("NO_SUCH_PASSENGER", `There is no passenger ${n} on this booking.`)) : all;
      for (const p of chosen) {
        if (this.checkedIn(b.pnr, seg, p.pax)) continue;
        const seat = this.db.all("SELECT 1 FROM seats WHERE pnr = ? AND seg = ? AND pax = ?", b.pnr, seg, p.pax).length;
        if (!seat && p.type !== "infant") {
          const taken = this.taken(f), ok = this.exitRowOk(b.pnr, p, f);
          const free = seatsOf(f.aircraft).filter((s) => s.cabin === b.cabin && this.isFree(f, s, taken) && (ok || !s.exit_row));
          // Seats next to the rest of the party first, then the cheapest kind.
          const rows = this.db.all<{ seat: string }>("SELECT seat FROM seats WHERE pnr = ? AND seg = ?", b.pnr, seg).map((s) => parseInt(s.seat));
          const far = (s: Seat) => rows.length ? Math.min(...rows.map((r) => Math.abs(r - s.row))) : 0;
          free.sort((x, y) => far(x) - far(y) || Number(x.extra_legroom) - Number(y.extra_legroom));
          this.assign(b, p, f, seg, (free[0] ?? fail("SOLD_OUT", "No suitable seat is free.", "Ask staff at the airport.")).seat, true);
        }
        const n = this.db.all<{ n: number }>("SELECT COALESCE(MAX(c.sequence),0) AS n FROM checkins c JOIN segments s ON s.pnr = c.pnr AND s.seg = c.seg WHERE s.flight_id = ?", f.id)[0]!.n;
        this.db.run("INSERT INTO checkins (pnr, seg, pax, sequence) VALUES (?,?,?,?)", b.pnr, seg, p.pax, n + 1);
        this.log(b.pnr, `${p.first_name} checked in on ${f.number}`);
      }
      return this.boardingPasses(b.pnr, seg);
    });
  }
  getBoardingPasses(pnr: string, lastName: string, segment: number) {
    const b = this.active(pnr, lastName);
    if (!this.segments(b.pnr)[segment - 1]) fail("NO_SUCH_SEGMENT", `There is no flight segment ${segment} on this booking.`);
    const r = this.boardingPasses(b.pnr, segment - 1);
    return r.boarding_passes.length ? r : fail("NOT_CHECKED_IN", "Nobody is checked in on this flight yet.", "Call check_in first.");
  }
  private boardingPasses(pnr: string, seg: number) {
    const f = this.segments(pnr)[seg]!, b = this.db.all<BookingRow>("SELECT * FROM bookings WHERE pnr = ?", pnr)[0]!, tz = AIRPORT.get(f.origin)!.tz;
    const rows = this.db.all<PaxRow & { sequence: number; seat: string | null }>(
      `SELECT p.*, c.sequence, t.seat FROM checkins c JOIN passengers p ON p.pnr = c.pnr AND p.pax = c.pax
       LEFT JOIN seats t ON t.pnr = c.pnr AND t.seg = c.seg AND t.pax = c.pax WHERE c.pnr = ? AND c.seg = ? ORDER BY c.pax`, pnr, seg);
    return { pnr, flight: describeFlight(f), boarding_passes: rows.map((r) => ({
      passenger: `${r.last_name}/${r.first_name} ${r.title}`.toUpperCase(), seat: r.seat ?? "INF (on lap)", cabin: b.cabin, sequence: r.sequence,
      gate: this.gate(f), boarding_time_local: localTime(f.departs - 45 * MIN, tz), gate_closes_local: localTime(f.departs - 20 * MIN, tz), ticket: r.ticket,
      note: "Simulated. Not valid for travel.",
    })) };
  }

  // ---------- shared ----------

  private view(pnr: string) {
    const b = this.db.all<BookingRow>("SELECT * FROM bookings WHERE pnr = ?", pnr)[0]!;
    const m = this.money(pnr), pax = this.pax(pnr), charges = this.db.all<ChargeRow>("SELECT * FROM charges WHERE pnr = ? ORDER BY id", pnr);
    const seats = this.db.all<{ seg: number; pax: number; seat: string }>("SELECT * FROM seats WHERE pnr = ?", pnr);
    const checkins = this.db.all<{ seg: number; pax: number }>("SELECT * FROM checkins WHERE pnr = ?", pnr);
    const sums: Record<string, number> = {};
    for (const c of charges) sums[c.kind] = (sums[c.kind] ?? 0) + c.amount;
    const next = b.status === "HELD" ? `Pay ${inr(m.due)} before the hold expires. Seats and services can be added first.`
      : b.status === "CONFIRMED" ? (m.due > 0 ? `Pay the balance of ${inr(m.due)}.` : `Check-in opens ${POLICIES.checkin_opens_hours} hours before departure.`) : null;
    return {
      pnr, status: b.status, hold_expires_at: b.hold_expires_at ? new Date(b.hold_expires_at).toISOString() : null, cabin: b.cabin, fare: b.fare,
      baggage_allowance: { checked_kg: FARE_RULES[b.fare].checked_bag_kg[b.cabin], cabin_kg: FARE_RULES[b.fare].cabin_bag_kg },
      segments: this.segments(pnr).map((f, seg) => ({ segment: seg + 1, ...describeFlight(f) })),
      passengers: pax.map((p) => ({
        passenger: p.pax + 1, type: p.type, name: `${p.title} ${p.first_name} ${p.last_name}`, date_of_birth: p.dob, nationality: p.nationality,
        passport: p.doc_last4 ? `ends ${p.doc_last4}, expires ${p.doc_expiry}` : null, ticket: p.ticket,
        seats: Object.fromEntries(seats.filter((s) => s.pax === p.pax).sort((x, y) => x.seg - y.seg).map((s) => [`segment_${s.seg + 1}`, s.seat])),
        services: charges.filter((c) => c.kind === "service" && c.pax === p.pax).map((c) => ({ segment: c.seg! + 1, code: c.code, name: SERVICE.get(c.code!)?.name })),
        checked_in_segments: checkins.filter((c) => c.pax === p.pax).map((c) => c.seg + 1),
      })),
      contact: { email: b.email, phone: b.phone },
      price: { currency: "INR", breakdown: sums, total_inr: m.total, paid_inr: m.paid, balance_due_inr: b.status === "EXPIRED" ? 0 : m.due },
      history: this.db.all<{ at: number; event: string }>("SELECT at, event FROM events WHERE pnr = ? ORDER BY id", pnr).map((e) => `${new Date(e.at).toISOString()} ${e.event}`),
      next_step: next,
    };
  }

  /** Releases unpaid holds and deletes old demo data. Cheap when there is nothing to do. */
  sweep(): void {
    const now = this.now();
    for (const { pnr } of this.db.all<{ pnr: string }>("SELECT pnr FROM bookings WHERE status = 'HELD' AND hold_expires_at <= ?", now)) {
      this.db.run("DELETE FROM seats WHERE pnr = ?", pnr);
      this.db.run("UPDATE bookings SET status = 'EXPIRED' WHERE pnr = ?", pnr);
      this.log(pnr, "Hold expired and seats released");
    }
    for (const { pnr } of this.db.all<{ pnr: string }>("SELECT pnr FROM bookings WHERE created_at < ? LIMIT 100", now - POLICIES.retention_days * DAY)) {
      for (const t of CHILD_TABLES) this.db.run(`DELETE FROM ${t} WHERE pnr = ?`, pnr);
      this.db.run("DELETE FROM bookings WHERE pnr = ?", pnr);
    }
  }
}

function editDistance(x: string, y: string): number {
  let row = Array.from({ length: y.length + 1 }, (_, i) => i);
  for (let i = 1; i <= x.length; i++) {
    const next = [i];
    for (let j = 1; j <= y.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (x[i - 1] === y[j - 1] ? 0 : 1));
    row = next;
  }
  return row[y.length]!;
}

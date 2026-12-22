/**
 * Deterministic flight schedule. Flights are computed, not stored, so any date has flights
 * and the same flight id always describes the same flight.
 */
import { AIRCRAFT, AIRPORT, AIRPORTS, type Aircraft, type AircraftCode, type Cabin, type Fare, FARE_RULES, POLICIES } from "./data.ts";

export const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

/** FNV-1a with a final mix, so similar strings spread evenly. */
export function hash(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 0x01000193);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

const fmts = new Map<string, Intl.DateTimeFormat>();
/** Local wall-clock time as "YYYY-MM-DDTHH:mm". */
export function localTime(ms: number, tz: string): string {
  let f = fmts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
    fmts.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(ms).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}
function zonedToUtc(date: string, minutes: number, tz: string): number {
  const wall = Date.parse(`${date}T00:00:00Z`) + minutes * MIN;
  const offset = (t: number) => Date.parse(`${localTime(t, tz)}:00Z`) - t;
  const first = wall - offset(wall);
  return wall - offset(first);
}

export function isDate(d: string): boolean {
  const t = Date.parse(`${d}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === d;
}
export const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

function km(o: string, d: string): number {
  const p = AIRPORT.get(o)!, q = AIRPORT.get(d)!, r = Math.PI / 180;
  const h = Math.sin(((q.lat - p.lat) * r) / 2) ** 2 + Math.cos(p.lat * r) * Math.cos(q.lat * r) * Math.sin(((q.lon - p.lon) * r) / 2) ** 2;
  return Math.round(12742 * Math.asin(Math.sqrt(h)));
}

interface Route { number: string; origin: string; destination: string; depart: number; km: number; minutes: number; aircraft: AircraftCode; international: boolean }

const METROS = ["DEL", "BOM", "BLR", "MAA", "HYD", "CCU"];
const HUBS = ["DEL", "BOM", "BLR"];
function dailyFlights(o: string, d: string): number {
  const oi = AIRPORT.get(o)!.country === "IN", di = AIRPORT.get(d)!.country === "IN";
  if (oi && di) {
    if (METROS.includes(o) && METROS.includes(d)) return 4;
    if (HUBS.includes(o) || HUBS.includes(d)) return 2;
    if (o === "CCU" || d === "CCU") return 2;
    if (METROS.includes(o) || METROS.includes(d)) return 1;
    const dist = km(o, d); // regional hop between two smaller cities
    return dist >= 200 && dist < 550 ? 1 : 0;
  }
  if (oi === di) return 0;
  const [home, abroad] = oi ? [o, d] : [d, o];
  if (HUBS.includes(home)) return 2;
  if (home === "CCU" && abroad === "BKK") return 2;
  return ["MAA", "HYD"].includes(home) && ["DXB", "SIN"].includes(abroad) ? 1 : 0;
}

const ROUTES: Route[] = [];
for (const { code: o } of AIRPORTS) for (const { code: d } of AIRPORTS) {
  if (o === d) continue;
  const n = dailyFlights(o, d);
  for (let i = 0; i < n; i++) {
    const dist = km(o, d), international = AIRPORT.get(o)!.country !== AIRPORT.get(d)!.country;
    const slot = (18 * 60) / n; // spread departures between 05:00 and 23:00
    ROUTES.push({
      number: `AD${100 + ROUTES.length}`, origin: o, destination: d, km: dist, international,
      depart: 5 * 60 + Math.floor((slot * i + (hash(`${o}${d}${i}`) % slot)) / 5) * 5,
      minutes: Math.round((35 + dist / 13.2) / 5) * 5,
      aircraft: dist > 4000 ? "B789" : dist < 550 ? "AT76" : "A320",
    });
  }
}
const BY_NUMBER = new Map(ROUTES.map((r) => [r.number, r]));
const BY_PAIR = Map.groupBy(ROUTES, (r) => r.origin + r.destination);

export interface Flight extends Route { id: string; date: string; departs: number; arrives: number; plane: Aircraft }

function build(r: Route, date: string): Flight {
  const departs = zonedToUtc(date, r.depart, AIRPORT.get(r.origin)!.tz);
  return { ...r, id: `${r.number}-${date}`, date, departs, arrives: departs + r.minutes * MIN, plane: AIRCRAFT[r.aircraft] };
}

export function getFlight(id: string): Flight | undefined {
  const m = /^(AD\d{3,4})-(\d{4}-\d{2}-\d{2})$/.exec(id.trim().toUpperCase());
  const r = m && BY_NUMBER.get(m[1]!);
  return r && isDate(m[2]!) ? build(r, m[2]!) : undefined;
}
export const flightsOn = (o: string, d: string, date: string): Flight[] => (BY_PAIR.get(o + d) ?? []).map((r) => build(r, date));

export function minConnection(x: Flight, y: Flight): number {
  return (x.international || y.international ? POLICIES.min_connection_minutes.international : POLICIES.min_connection_minutes.domestic) * MIN;
}

/** Non-stop flights plus one-stop connections (layover up to 10 hours). */
export function itineraries(o: string, d: string, date: string, nonstopOnly = false): Flight[][] {
  const out: Flight[][] = flightsOn(o, d, date).map((f) => [f]);
  if (nonstopOnly) return out;
  const direct = km(o, d);
  for (const hub of METROS) {
    if (hub === o || hub === d || km(o, hub) + km(hub, d) > direct * 1.9 + 900) continue;
    for (const x of flightsOn(o, hub, date)) for (const day of [0, 1]) {
      const landed = localTime(x.arrives, AIRPORT.get(hub)!.tz).slice(0, 10);
      for (const y of flightsOn(hub, d, addDays(landed, day))) {
        const wait = y.departs - x.arrives;
        if (wait >= minConnection(x, y) && wait <= 10 * HOUR) out.push([x, y]);
      }
    }
  }
  return out;
}

export interface Seat { seat: string; row: number; cabin: Cabin; position: "window" | "middle" | "aisle"; exit_row: boolean; extra_legroom: boolean }
const seatCache = new Map<AircraftCode, Seat[]>();
export function seatsOf(code: AircraftCode): Seat[] {
  let seats = seatCache.get(code);
  if (seats) return seats;
  seats = [];
  const plane: Aircraft = AIRCRAFT[code];
  for (const c of plane.cabins) for (let row = c.from; row <= c.to; row++) {
    for (let i = 0; i < c.layout.length; i++) {
      const col = c.layout[i]!;
      if (col === " ") continue;
      const window = i === 0 || i === c.layout.length - 1;
      const aisle = c.layout[i - 1] === " " || c.layout[i + 1] === " ";
      const exit_row = plane.exitRows.includes(row);
      seats.push({ seat: `${row}${col}`, row, cabin: c.cabin, position: window ? "window" : aisle ? "aisle" : "middle", exit_row, extra_legroom: exit_row || row === c.from });
    }
  }
  seatCache.set(code, seats);
  return seats;
}
/** Seats "sold" to other customers, so the plane never looks empty. */
export function simulatedSold(f: Flight, seat: string): boolean {
  return hash(`${f.id}/${seat}`) % 100 < 30 + (hash(f.id) % 45);
}

const CABIN_MULT: Record<Cabin, number> = { economy: 1, premium_economy: 1.7, business: 3.4 };
const TAX_PCT: Record<Cabin, number> = { economy: 5, premium_economy: 18, business: 18 };
export const TYPE_MULT = { adult: 1, child: 0.75, infant: 0.1 } as const;
export type PaxType = keyof typeof TYPE_MULT;

/** Whole rupees for one passenger on one flight. Prices rise as departure approaches. */
export function price(f: Flight, cabin: Cabin, fare: Fare, type: PaxType, now: number): { base: number; tax: number } {
  const days = (f.departs - now) / DAY;
  const urgency = days < 3 ? 1.6 : days < 7 ? 1.35 : days < 21 ? 1.1 : days < 60 ? 1 : 0.9;
  const weekend = [0, 5, 6].includes(new Date(`${f.date}T00:00:00Z`).getUTCDay()) ? 1.12 : 1;
  const demand = 0.9 + (hash(f.id) % 45) / 150;
  const adult = (1400 + f.km * (f.international ? 3.4 : 2.6)) * CABIN_MULT[cabin] * FARE_RULES[fare].price_multiplier * urgency * weekend * demand;
  const base = Math.round((adult * TYPE_MULT[type]) / 10) * 10;
  return { base, tax: Math.round((base * TAX_PCT[cabin]) / 100) + (type === "infant" ? 0 : f.international ? 1200 : 450) };
}

export function seatPrice(f: Flight, s: Seat, fare: Fare): number {
  if (s.cabin !== "economy") return 0;
  const k = f.international ? 2 : 1;
  if (s.extra_legroom) return 900 * k;
  return FARE_RULES[fare].free_standard_seat || s.position === "middle" ? 0 : 250 * k;
}

import assert from "node:assert/strict";
import { test } from "node:test";
import { DAY, HOUR, MIN } from "../src/schedule.ts";
import { START, book, code, freeSeats, nonstop, passport, person, setup } from "./helpers.ts";

test("hold, choose a seat, pay: money adds up and tickets are issued", () => {
  const env = setup(), b = book(env), f = b.segments[0]!.flight_id;
  assert.equal(b.status, "HELD");
  const [seat, cost] = freeSeats(env, f).find(([, p]) => p === 250)!;
  const seated = env.engine.selectSeats(b.pnr, "demo", [{ passenger: 1, segment: 1, seat }]);
  assert.equal(seated.price.total_inr, b.price.total_inr + cost);
  const paid = env.engine.pay(b.pnr, "DEMO", "test_card_success");
  assert.equal(paid.status, "CONFIRMED");
  assert.equal(paid.price.balance_due_inr, 0);
  assert.match(paid.passengers[0]!.ticket!, /^999-\d{10}$/);
  assert.equal(env.engine.pay(b.pnr, "Demo", "test_card_success").payment.charged_inr, 0, "paying twice must not charge twice");
});

test("a declined card changes nothing", () => {
  const env = setup(), b = book(env);
  assert.throws(() => env.engine.pay(b.pnr, "Demo", "test_card_declined"), code("PAYMENT_DECLINED"));
  assert.equal(env.engine.getBooking(b.pnr, "Demo").status, "HELD");
});

test("one seat cannot be sold twice, and a failed pick keeps the old seat", () => {
  const env = setup(), x = book(env), y = book(env, { passengers: [person("Bina")] }), f = x.segments[0]!.flight_id;
  const [s1, s2] = freeSeats(env, f).filter(([, p]) => p === 0).map(([s]) => s) as [string, string];
  env.engine.selectSeats(x.pnr, "Demo", [{ passenger: 1, segment: 1, seat: s1 }]);
  env.engine.selectSeats(y.pnr, "Demo", [{ passenger: 1, segment: 1, seat: s2 }]);
  assert.throws(() => env.engine.selectSeats(y.pnr, "Demo", [{ passenger: 1, segment: 1, seat: s1 }]), code("SEAT_TAKEN"));
  assert.deepEqual(env.engine.getBooking(y.pnr, "Demo").passengers[0]!.seats, { segment_1: s2 });
});

test("two passengers can swap seats in one call", () => {
  const env = setup(), b = book(env, { passengers: [person("Asha"), person("Bina")] });
  const [s1, s2] = freeSeats(env, b.segments[0]!.flight_id).filter(([, p]) => p === 0).map(([s]) => s) as [string, string];
  const put = (a: string, c: string) => env.engine.selectSeats(b.pnr, "Demo", [{ passenger: 1, segment: 1, seat: a }, { passenger: 2, segment: 1, seat: c }]);
  put(s1, s2);
  assert.deepEqual(put(s2, s1).passengers.map((p) => p.seats.segment_1), [s2, s1]);
});

test("never oversells a cabin, and expired holds go back on sale", () => {
  const env = setup(), id = nonstop("BLR", "DEL", "2027-03-20").id;
  const left = () => env.engine.flightDetails(id).cabins.find((c) => c.cabin === "business")!.seats_left;
  const start = left();
  assert.ok(start > 0);
  for (let i = 0; i < start; i++) book(env, { cabin: "business", passengers: [person("Asha")] });
  assert.equal(left(), 0);
  assert.throws(() => book(env, { cabin: "business" }), code("SOLD_OUT"));
  env.clock.now += 15 * MIN;
  assert.equal(left(), start);
});

test("an expired hold cannot be paid", () => {
  const env = setup(), b = book(env);
  env.clock.now += 16 * MIN;
  assert.throws(() => env.engine.pay(b.pnr, "Demo", "test_card_success"), code("HOLD_EXPIRED"));
  assert.equal(env.engine.getBooking(b.pnr, "Demo").status, "EXPIRED");
});

test("idempotency key returns the first booking; a price guard refuses a higher price", () => {
  const env = setup(), a = book(env, { idempotency_key: "same-key-1" });
  assert.equal(book(env, { idempotency_key: "same-key-1" }).pnr, a.pnr);
  assert.notEqual(book(env, { idempotency_key: "same-key-1", contact: { email: "other@example.com", phone: "+910000000000" } }).pnr, a.pnr);
  assert.throws(() => book(env, { expected_total_inr: 10 }), code("PRICE_CHANGED"));
  assert.equal(env.db.all<{ n: number }>("SELECT COUNT(*) AS n FROM bookings")[0]!.n, 2, "a refused booking leaves nothing behind");
});

test("PNR and last name must both match, with the same error either way", () => {
  const env = setup(), b = book(env);
  assert.throws(() => env.engine.getBooking(b.pnr, "Wrong"), code("BOOKING_NOT_FOUND"));
  assert.throws(() => env.engine.getBooking("ZZZZZZ", "Demo"), code("BOOKING_NOT_FOUND"));
});

test("passenger rules: ages, infants, children, passports", () => {
  const env = setup(), infant = (n: string) => person(n, "2026-06-01"), child = person("Chetan", "2019-01-01");
  const family = book(env, { passengers: [person("Asha"), child, infant("Ila")] });
  assert.deepEqual(family.passengers.map((p) => p.type), ["adult", "child", "infant"]);
  assert.throws(() => env.engine.selectSeats(family.pnr, "Demo", [{ passenger: 3, segment: 1, seat: "20B" }]), code("INFANT_HAS_NO_SEAT"));
  assert.throws(() => book(env, { passengers: [child] }), code("ADULT_REQUIRED"));
  assert.throws(() => book(env, { passengers: [person("Asha"), infant("Ila"), infant("Isha")] }), code("TOO_MANY_INFANTS"));
  assert.throws(() => book(env, { passengers: [person("Asha"), person("asha ")] }), code("DUPLICATE_PASSENGER"));
  assert.throws(() => book(env, { passengers: [person("Asha", "2030-01-01")] }), code("INVALID_DATE_OF_BIRTH"));
});

test("abroad is off by default; when on, passports are checked", () => {
  const abroad = [nonstop("BLR", "SIN", "2027-03-20").id];
  assert.throws(() => book(setup(), { flight_ids: abroad }), code("FLIGHT_NOT_FOUND"));
  const env = setup({ abroad: true });
  assert.throws(() => book(env, { flight_ids: abroad }), code("PASSPORT_REQUIRED"));
  assert.throws(() => book(env, { flight_ids: abroad, passengers: [person("Asha", "1990-01-01", { passport: { ...passport, expiry_date: "2027-08-01" } })] }), code("PASSPORT_EXPIRES_TOO_SOON"));
  const ok = book(env, { flight_ids: abroad, passengers: [person("Asha", "1990-01-01", { passport: { ...passport, number: "SECRET9876" } })] });
  assert.ok(!JSON.stringify([ok, env.db.all("SELECT * FROM passengers")]).includes("SECRET"), "only the last 4 characters are kept");
});

test("exit rows refuse children, assistance, and passengers with infants", () => {
  const env = setup(), b = book(env, { passengers: [person("Asha"), person("Chetan", "2019-01-01")] }), f = b.segments[0]!.flight_id;
  const exit = freeSeats(env, f).map(([s]) => s).filter((s) => [12, 13].includes(parseInt(s)));
  assert.throws(() => env.engine.selectSeats(b.pnr, "Demo", [{ passenger: 2, segment: 1, seat: exit[0]! }]), code("EXIT_ROW_NOT_ALLOWED"));
  env.engine.selectSeats(b.pnr, "Demo", [{ passenger: 1, segment: 1, seat: exit[0]! }]);
  assert.throws(() => env.engine.addServices(b.pnr, "Demo", [{ passenger: 1, segment: 1, code: "WCHR" }]), code("EXIT_ROW_NOT_ALLOWED"));
});

test("services: charged once, one meal per flight, all or nothing", () => {
  const env = setup(), b = book(env), add = (...codes: string[]) => env.engine.addServices(b.pnr, "Demo", codes.map((c) => ({ passenger: 1, segment: 1, code: c })));
  assert.equal(add("VGML", "XBAG10").price.total_inr, b.price.total_inr + 3900);
  assert.throws(() => add("PRIO", "AVML"), code("ONE_MEAL_ONLY"));
  assert.equal(env.engine.getBooking(b.pnr, "Demo").price.total_inr, b.price.total_inr + 3900);
  assert.throws(() => add("NOPE"), code("UNKNOWN_SERVICE"));
});

test("round trip works; wrong order and past or far-future flights are refused", () => {
  const env = setup(), out = nonstop("BLR", "DEL", "2027-03-20").id, back = nonstop("DEL", "BLR", "2027-03-25").id;
  assert.equal(book(env, { flight_ids: [out, back] }).segments.length, 2);
  assert.throws(() => book(env, { flight_ids: [back, out] }), code("BAD_CONNECTION"));
  assert.throws(() => book(env, { flight_ids: [nonstop("BLR", "DEL", "2027-02-20").id] }), code("NOT_ON_SALE"));
  assert.throws(() => book(env, { flight_ids: [nonstop("BLR", "DEL", "2028-03-20").id] }), code("NOT_ON_SALE"));
});

test("old demo data is deleted after 7 days", () => {
  const env = setup(), b = book(env);
  env.engine.pay(b.pnr, "Demo", "test_card_success");
  env.clock.now = START + 7 * DAY + HOUR;
  env.engine.sweep();
  for (const t of ["bookings", "segments", "passengers", "charges", "payments", "events"]) assert.equal(env.db.all(`SELECT * FROM ${t}`).length, 0, t);
});

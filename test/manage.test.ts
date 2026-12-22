import assert from "node:assert/strict";
import { test } from "node:test";
import { DAY, HOUR, getFlight } from "../src/schedule.ts";
import { type Env, book, code, freeSeats, nonstop, person, setup } from "./helpers.ts";

const paid = (env: Env, over = {}) => { const b = book(env, over); return env.engine.pay(b.pnr, "Demo", "test_card_success"); };
type View = ReturnType<Env["engine"]["getBooking"]>;

test("free cancellation within 24 hours refunds everything", () => {
  const env = setup(), b = paid(env);
  const quote = env.engine.cancel(b.pnr, "Demo", false);
  assert.equal(quote.quote.refund_inr, b.price.paid_inr);
  assert.equal(env.engine.getBooking(b.pnr, "Demo").status, "CONFIRMED", "a quote must not cancel");
  const done = env.engine.cancel(b.pnr, "Demo", true) as unknown as View;
  assert.deepEqual([done.status, done.price.paid_inr, done.price.balance_due_inr], ["CANCELLED", 0, 0]);
  assert.throws(() => env.engine.cancel(b.pnr, "Demo", true), code("ALREADY_CANCELLED"));
});

test("Saver keeps 50% of base fare and extras after the free window", () => {
  const env = setup(), b = book(env);
  env.engine.addServices(b.pnr, "Demo", [{ passenger: 1, segment: 1, code: "VGML" }]);
  env.engine.pay(b.pnr, "Demo", "test_card_success");
  env.clock.now += 2 * DAY;
  const base = b.price.breakdown.fare!, tax = b.price.breakdown.tax!;
  const { quote } = env.engine.cancel(b.pnr, "Demo", false);
  assert.equal(quote.refund_inr, base - Math.round(base / 2) + tax);
  const done = env.engine.cancel(b.pnr, "Demo", true) as unknown as View;
  assert.equal(done.price.paid_inr, Math.round(base / 2) + 400);
  assert.equal(done.price.balance_due_inr, 0);
});

test("cancelling puts the seat back on sale; an unpaid hold costs nothing to cancel", () => {
  const env = setup(), b = book(env), id = b.segments[0]!.flight_id, [seat] = freeSeats(env, id)[0]!;
  env.engine.selectSeats(b.pnr, "Demo", [{ passenger: 1, segment: 1, seat }]);
  assert.ok(!freeSeats(env, id).some(([s]) => s === seat));
  assert.equal(env.engine.cancel(b.pnr, "Demo", true).quote.refund_inr, 0);
  assert.ok(freeSeats(env, id).some(([s]) => s === seat));
});

for (const fare of ["saver", "flex"] as const) test(`${fare}: the change quote matches the ledger, in both price directions`, () => {
  const dates = ["2027-03-02", "2027-03-20", "2027-05-25"];
  const seen = new Set<string>();
  for (const from of dates) for (const to of dates) {
    if (from === to) continue;
    const env = setup(), b = paid(env, { fare, flight_ids: [nonstop("BLR", "DEL", from).id] });
    const target = nonstop("BLR", "DEL", to).id;
    const q = env.engine.changeFlight(b.pnr, "Demo", 1, target, false).quote;
    const r = env.engine.changeFlight(b.pnr, "Demo", 1, target, true) as unknown as View;
    assert.equal(r.segments[0]!.flight_id, target);
    assert.equal(r.price.balance_due_inr, q.amount_due_inr);
    assert.equal(b.price.paid_inr - r.price.paid_inr, q.refund_inr);
    if (fare === "saver") assert.ok(q.amount_due_inr >= 3000 && q.refund_inr === 0);
    seen.add(q.fare_difference_inr < 0 ? "cheaper" : "dearer");
  }
  assert.equal(seen.size, 2);
});

test("a change must stay on the route and keep the trip in order", () => {
  const env = setup(), out = nonstop("BLR", "DEL", "2027-03-20").id, back = nonstop("DEL", "BLR", "2027-03-25").id;
  const b = paid(env, { flight_ids: [out, back] });
  assert.throws(() => env.engine.changeFlight(b.pnr, "Demo", 1, nonstop("BLR", "BOM", "2027-03-20").id, true), code("ROUTE_MISMATCH"));
  assert.throws(() => env.engine.changeFlight(b.pnr, "Demo", 1, nonstop("BLR", "DEL", "2027-03-28").id, true), code("BAD_CONNECTION"));
});

test("check-in opens 48 hours before departure and closes 60 minutes before", () => {
  const env = setup(), id = nonstop("BLR", "DEL", "2027-03-06").id, b = paid(env, { flight_ids: [id] }), { departs } = getFlight(id)!;
  const tryAt = (before: number) => { env.clock.now = departs - before; return env.engine.checkIn(b.pnr, "Demo", 1); };
  assert.throws(() => tryAt(48 * HOUR + 1), code("CHECKIN_NOT_OPEN"));
  assert.throws(() => tryAt(HOUR - 1), code("CHECKIN_CLOSED"));
  assert.equal(tryAt(48 * HOUR).boarding_passes.length, 1);
});

test("check-in needs a zero balance, seats everyone, and is repeatable", () => {
  const env = setup(), id = nonstop("BLR", "DEL", "2027-03-02").id, f = getFlight(id)!;
  const b = paid(env, { flight_ids: [id], passengers: [person("Asha"), person("Chetan", "2019-01-01"), person("Ila", "2026-06-01")] });
  assert.throws(() => env.engine.getBoardingPasses(b.pnr, "Demo", 1), code("NOT_CHECKED_IN"));
  env.engine.addServices(b.pnr, "Demo", [{ passenger: 1, segment: 1, code: "PRIO" }]);
  assert.throws(() => env.engine.checkIn(b.pnr, "Demo", 1), code("BALANCE_DUE"));
  env.engine.pay(b.pnr, "Demo", "test_upi_success");
  const { boarding_passes: p } = env.engine.checkIn(b.pnr, "Demo", 1);
  assert.equal(p.length, 3);
  assert.match(p[0]!.seat, /^\d+[A-F]$/);
  assert.equal(p[2]!.seat, "INF (on lap)");
  assert.ok(!p.some((x) => [12, 13].includes(parseInt(x.seat))), "a party with an infant is never auto-seated in an exit row");
  assert.deepEqual(env.engine.checkIn(b.pnr, "Demo", 1).boarding_passes, p, "checking in twice changes nothing");
  assert.throws(() => env.engine.selectSeats(b.pnr, "Demo", [{ passenger: 1, segment: 1, seat: "20B" }]), code("ALREADY_CHECKED_IN"));
  env.clock.now = f.departs + HOUR;
  assert.throws(() => env.engine.cancel(b.pnr, "Demo", true), code("TOO_LATE"));
});

test("name fixes: one small typo is fine, a different person is not", () => {
  const env = setup(), b = paid(env), fix = (c: object) => env.engine.updatePassenger(b.pnr, "Demo", 1, c);
  assert.throws(() => fix({ first_name: "Rahul" }), code("NAME_CHANGE_NOT_ALLOWED"));
  assert.throws(() => fix({ first_name: "Asho", last_name: "Damo" }), code("NAME_CHANGE_NOT_ALLOWED"));
  assert.match(fix({ first_name: "Aasha" }).passengers[0]!.name, /Aasha/);
  assert.throws(() => fix({ first_name: "Aashaa" }), code("NAME_CHANGE_NOT_ALLOWED"));
});

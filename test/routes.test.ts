/** Books, seats, pays for and cancels a trip on every pair of Indian cities. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { freeSeats, person, setup } from "./helpers.ts";

test("every route between Indian cities can be booked from search to refund", (t) => {
  const env = setup(), { engine } = env, cities = engine.airports.map((a) => a.code);
  let nonstop = 0, onestop = 0, dearest = 0, cheapest = Infinity;
  for (const origin of cities) for (const destination of cities) {
    if (origin === destination) continue;
    const route = `${origin}-${destination}`;
    const { results } = engine.searchFlights({ origin, destination, date: "2027-03-20", cabin: "economy", adults: 1, children: 0, infants: 0, nonstop_only: false, sort_by: "duration", limit: 1 });
    const trip = results[0]!;
    assert.ok(trip, `${route}: no flights`);
    trip.stops ? onestop++ : nonstop++;
    const total = trip.total_price_inr.saver;
    [cheapest, dearest] = [Math.min(cheapest, total), Math.max(dearest, total)];
    const b = engine.createBooking({ flight_ids: trip.flight_ids, cabin: "economy", fare: "saver", passengers: [person("Asha")], contact: { email: "a@example.com", phone: "+910000000000" }, expected_total_inr: total });
    assert.equal(b.segments[0]!.from.airport, origin, route);
    assert.equal(b.segments.at(-1)!.to.airport, destination, route);
    const seats = trip.flight_ids.map((id, i) => ({ passenger: 1, segment: i + 1, seat: freeSeats(env, id).find(([, price]) => price === 0 )?.[0] ?? freeSeats(env, id)[0]![0] }));
    engine.selectSeats(b.pnr, "Demo", seats);
    const paid = engine.pay(b.pnr, "Demo", "test_card_success");
    assert.deepEqual([paid.status, paid.price.balance_due_inr], ["CONFIRMED", 0], route);
    assert.equal(engine.cancel(b.pnr, "Demo", true).quote.refund_inr, paid.price.paid_inr, route);
  }
  assert.equal(nonstop + onestop, cities.length * (cities.length - 1));
  t.diagnostic(`${cities.length} cities, ${nonstop + onestop} routes: ${nonstop} non-stop, ${onestop} one-stop. Cheapest fare INR ${cheapest}, dearest INR ${dearest}`);
});

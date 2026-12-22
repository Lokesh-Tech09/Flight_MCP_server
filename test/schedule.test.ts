import assert from "node:assert/strict";
import { test } from "node:test";
import { AIRPORTS } from "../src/data.ts";
import { HOUR, flightsOn, getFlight, itineraries, localTime, minConnection, seatsOf } from "../src/schedule.ts";

test("every flight id round-trips and departs at the same local time on its own date", () => {
  for (const date of ["2027-03-14", "2027-03-28", "2027-07-01"]) for (const o of AIRPORTS) for (const d of AIRPORTS) for (const f of flightsOn(o.code, d.code, date)) {
    assert.deepEqual(getFlight(f.id), f);
    const h = String(Math.floor(f.depart / 60)).padStart(2, "0"), m = String(f.depart % 60).padStart(2, "0");
    assert.equal(localTime(f.departs, o.tz), `${date}T${h}:${m}`);
  }
});
test("every pair of airports is reachable with at most one stop", () => {
  const unreachable: string[] = [];
  for (const o of AIRPORTS) for (const d of AIRPORTS) if (o !== d && (o.country === "IN" || d.country === "IN") && !itineraries(o.code, d.code, "2027-03-20").length) unreachable.push(`${o.code}-${d.code}`);
  assert.deepEqual(unreachable, []);
});
test("connections respect minimum and maximum layovers", () => {
  for (const [x, y] of itineraries("GOI", "GAU", "2027-03-20").concat(itineraries("PNQ", "LHR", "2027-03-20"))) if (y) {
    const wait = y.departs - x!.arrives;
    assert.ok(wait >= minConnection(x!, y) && wait <= 10 * HOUR);
    assert.equal(x!.destination, y.origin);
  }
});
test("bad ids are rejected and seat numbers are unique", () => {
  for (const id of ["", "AD100", "AD100-2027-02-30", "AD9999-2027-03-01", "XX100-2027-03-01"]) assert.equal(getFlight(id), undefined);
  for (const a of ["AT76", "A320", "B789"] as const) { const s = seatsOf(a); assert.equal(new Set(s.map((x) => x.seat)).size, s.length); }
});

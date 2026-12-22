import { Engine, type PassengerInput } from "../src/engine.ts";
import { itineraries, seatsOf } from "../src/schedule.ts";
import { openStore } from "../src/sqlite.ts";

export const START = Date.parse("2027-03-01T06:00:00Z");
export function setup(options: { abroad?: boolean } = {}) {
  const clock = { now: START };
  const db = openStore(":memory:");
  return { clock, db, engine: new Engine(db, () => clock.now, options) };
}
export const person = (first: string, dob = "1990-05-05", extra: Partial<PassengerInput> = {}): PassengerInput =>
  ({ title: "Ms", first_name: first, last_name: "Demo", date_of_birth: dob, gender: "F", nationality: "IN", ...extra });
export const passport = { number: "DEMO1234", expiry_date: "2032-01-01", issuing_country: "IN" };
export const nonstop = (o: string, d: string, date: string, i = 0) => itineraries(o, d, date, true)[i]![0]!;
export type Env = ReturnType<typeof setup>;
export function book({ engine }: Env, over: Partial<Parameters<Engine["createBooking"]>[0]> = {}) {
  return engine.createBooking({ flight_ids: [nonstop("BLR", "DEL", "2027-03-20").id], cabin: "economy", fare: "saver", passengers: [person("Asha")], contact: { email: "a@example.com", phone: "+910000000000" }, ...over });
}
export const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c;
/** Free seats as [seat, price] pairs. */
export function freeSeats({ engine }: Env, id: string, cabin: "economy" | "business" = "economy", fare: "saver" | "flex" = "saver") {
  return engine.seatMap(id, cabin, fare).cabins[0]!.rows.flatMap((r) => Object.entries(r.free));
}
export { seatsOf };

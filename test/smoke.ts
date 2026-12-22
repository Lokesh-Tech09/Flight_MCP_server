/** Runs a whole trip through a real MCP client. Usage: npm run smoke -- [url | stdio] */
import assert from "node:assert/strict";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const target = process.argv[2] ?? "http://localhost:8787/mcp";
const transport = target === "stdio"
  ? new StdioClientTransport({ command: process.execPath, args: ["src/node.ts", "stdio"], env: { ...process.env, DB_PATH: ":memory:" } as Record<string, string> })
  : new StreamableHTTPClientTransport(new URL(target));
const client = new Client({ name: "smoke-test", version: "1.0.0" });
await client.connect(transport);

const raw = (name: string, args: object) => client.callTool({ name, arguments: args as Record<string, unknown> });
async function call(name: string, args: object): Promise<any> {
  const r = await raw(name, args);
  assert.ok(!r.isError, `${name}: ${JSON.stringify(r.content)}`);
  return r.structuredContent;
}
assert.equal((await client.listTools()).tools.length, 16);
assert.equal((await client.listResources()).resources.length, 4);
assert.equal((await client.listPrompts()).prompts.length, 2);
assert.match(JSON.stringify(await client.readResource({ uri: "aerodesk://glossary" })), /Passenger Name Record/);
assert.match(JSON.stringify(await client.getPrompt({ name: "plan_trip", arguments: { from: "BLR", to: "DEL", when: "tomorrow" } })), /BLR/);

const date = new Date(Date.now() + 36 * 3600_000).toISOString().slice(0, 10);
const found = await call("search_flights", { origin: "BLR", destination: "DEL", date, nonstop_only: true });
const flight_id = found.results[0].flight_ids[0];
const b = await call("create_booking", { flight_ids: [flight_id], passengers: [{ title: "Mr", first_name: "Smoke", last_name: "Test", date_of_birth: "1990-01-01", gender: "X", nationality: "IN" }], contact: { email: "smoke@example.com", phone: "+91 00000 00000" }, expected_total_inr: found.results[0].total_price_inr.saver });
const who = { pnr: b.pnr, last_name: "Test" };
// Other people may be booking the same flight, so losing a race for a seat is normal: look again and retry.
let seat = "", races = 0;
for (;;) {
  const map = await call("get_seat_map", { flight_id, cabin: "economy" });
  seat = map.cabins[0].rows.flatMap((r: any) => Object.keys(r.free))[0];
  const r = await raw("select_seats", { ...who, seats: [{ passenger: 1, segment: 1, seat }] });
  if (!r.isError) break;
  assert.match(JSON.stringify(r.content), /SEAT_TAKEN/);
  assert.ok(++races < 20);
}
await call("add_services", { ...who, services: [{ passenger: 1, segment: 1, code: "VGML" }] });
const declined = await raw("pay_booking", { ...who, method: "test_card_declined" });
assert.ok(declined.isError);
assert.equal((await call("pay_booking", who)).status, "CONFIRMED");
assert.equal((await call("check_in", who)).boarding_passes[0].seat, seat);
assert.equal((await call("get_flight_status", { flight_id })).simulated, true);
assert.equal((await call("cancel_booking", who)).status, "QUOTE_ONLY");
assert.equal((await call("cancel_booking", { ...who, confirm: true })).status, "CANCELLED");
assert.ok((await raw("create_booking", { flight_ids: [] })).isError, "bad input is refused");
await client.close();
console.log(`Smoke test passed: ${target}${races ? ` (lost ${races} seat race(s), as expected)` : ""}`);

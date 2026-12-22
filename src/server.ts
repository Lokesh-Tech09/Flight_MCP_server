/** The MCP surface: tools, resources and prompts, each a thin wrapper over the engine. */
import { type CallToolResult, McpServer, type ToolAnnotations } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CABINS, FARE_RULES, FARES, GLOSSARY, POLICIES, SERVICES } from "./data.ts";
import { BookingError, type Engine } from "./engine.ts";

export const VERSION = "1.0.0";
const INSTRUCTIONS = `Flight booking for a fictional airline (AeroDesk). Real airports, simulated flights, simulated payments: nothing here is a real ticket. All flights are within India.

Usual order: search_flights, create_booking (holds seats for ${POLICIES.hold_minutes} minutes), select_seats and add_services (optional), pay_booking, then check_in from ${POLICIES.checkin_opens_hours} hours before departure.

Rules for you:
- Show the user the flight and total price and get a yes before create_booking or pay_booking.
- change_flight and cancel_booking return a quote first. Call again with confirm: true only after the user accepts the quote.
- Every booking tool needs the PNR and the last name of a passenger. Give the user their PNR.
- Never ask for card numbers. Never ask for real passport details: this is a demo, so suggest made-up ones.
- Prices are in Indian rupees (INR) and include taxes. Times are local to each airport.`;

const pnr = z.string().trim().length(6).describe("6-character booking reference, for example K7QM2X");
const last_name = z.string().trim().min(1).max(60).describe("Last name of any passenger on the booking");
const flight_id = z.string().trim().max(30).describe("Flight id from search_flights, for example AD186-2027-01-15");
const cabin = z.enum(CABINS).describe("Flights within India have economy and, on larger aircraft, business");
const fare = z.enum(FARES).describe("saver = cheapest, fees to change or cancel. flex = 30% more, free changes, more baggage, free standard seats");
const name = z.string().trim().min(1).max(60).regex(/^[\p{L}\p{M}' .-]+$/u, "Letters, spaces, hyphens and apostrophes only");
const country = z.string().trim().regex(/^[A-Za-z]{2}$/, "Two-letter country code, for example IN");
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const title = z.enum(["Mr", "Ms", "Mrs", "Mx", "Dr", "Master", "Miss"]);
const passenger = z.number().int().min(1).max(9).describe("Passenger number on the booking, starting at 1");
const segment = z.number().int().min(1).max(6).describe("Flight number in the itinerary, starting at 1");
const confirm = z.boolean().default(false).describe("false returns a quote and changes nothing. true performs it, only after the user accepts the quote");
const passport = z.object({
  number: z.string().trim().regex(/^[A-Za-z0-9]{5,15}$/).describe("Use a made-up number. Only the last 4 characters are stored"),
  expiry_date: date, issuing_country: country,
});

const READ: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
const WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const DESTROY: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

/** Runs an engine call and turns expected failures into tool errors the assistant can act on. */
function reply(fn: () => object): CallToolResult {
  try {
    const data = fn();
    return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data as Record<string, unknown> };
  } catch (e) {
    if (!(e instanceof BookingError)) { console.error(e); return { isError: true, content: [{ type: "text", text: "Internal error. Nothing was changed. Please try again." }] }; }
    return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: e.code, message: e.message, hint: e.hint }) }] };
  }
}

export function createServer(engine: Engine): McpServer {
  const server = new McpServer({ name: "flight-booking-mcp", title: "AeroDesk Flight Booking", version: VERSION }, { instructions: INSTRUCTIONS });

  // ---------- find a flight ----------
  server.registerTool("search_airports", {
    title: "Search airports", description: "Find airport codes by city, airport name, code or country code. Leave query empty to list every airport served.",
    inputSchema: z.object({ query: z.string().trim().max(60).default("") }), annotations: READ,
  }, ({ query }) => reply(() => {
    const q = query.toLowerCase();
    const airports = engine.airports.filter((x) => !q || x.code.toLowerCase() === q || x.country.toLowerCase() === q || (q.length > 2 && `${x.city} ${x.name}`.toLowerCase().includes(q)));
    return { count: airports.length, airports: airports.map(({ code, city, name, country, tz }) => ({ code, city, name, country, timezone: tz })) };
  }));

  server.registerTool("search_flights", {
    title: "Search flights", description: "Search one-way flights on a date, non-stop and one-stop, with live seat counts and total price for the party. For a round trip, call it once per direction and pass all flight_ids to one create_booking.",
    inputSchema: z.object({
      origin: z.string().trim().length(3).describe("Origin airport code, for example BLR"), destination: z.string().trim().length(3).describe("Destination airport code, for example DEL"),
      date: date.describe("Local departure date, YYYY-MM-DD"), cabin: cabin.default("economy"),
      adults: z.number().int().min(1).max(9).default(1).describe("Age 12 or older"), children: z.number().int().min(0).max(8).default(0).describe("Age 2 to 11"), infants: z.number().int().min(0).max(4).default(0).describe("Under 2, on an adult's lap"),
      nonstop_only: z.boolean().default(false), max_price_inr: z.number().int().positive().optional().describe("Highest total Saver price for the whole party"),
      sort_by: z.enum(["price", "duration", "departure"]).default("price"), limit: z.number().int().min(1).max(20).default(6),
    }), annotations: READ,
  }, (q) => reply(() => engine.searchFlights(q)));

  server.registerTool("get_flight_details", {
    title: "Flight details and fares", description: "Aircraft, times, seats left, and every fare with its baggage, change and cancellation rules for one flight.",
    inputSchema: z.object({ flight_id }), annotations: READ,
  }, (q) => reply(() => engine.flightDetails(q.flight_id)));

  server.registerTool("get_seat_map", {
    title: "Seat map", description: "Free seats on a flight with prices, row by row. Pass the booking's cabin and fare to see the right seats and prices.",
    inputSchema: z.object({ flight_id, cabin: cabin.optional(), fare: fare.default("saver") }), annotations: READ,
  }, (q) => reply(() => engine.seatMap(q.flight_id, q.cabin, q.fare)));

  server.registerTool("get_flight_status", {
    title: "Flight status", description: "On time, delayed, boarding, in the air or landed, with gate and terminal. Simulated.",
    inputSchema: z.object({ flight_id }), annotations: READ,
  }, (q) => reply(() => engine.flightStatus(q.flight_id)));

  server.registerTool("list_services", {
    title: "List extras", description: "Extras that can be added to a booking: baggage, special meals, wheelchair and other assistance, priority boarding.",
    inputSchema: z.object({}), annotations: READ,
  }, () => reply(() => ({ services: SERVICES })));

  // ---------- book ----------
  server.registerTool("create_booking", {
    title: "Hold a booking", description: `Create a booking for 1 to 9 passengers and hold the seats for ${POLICIES.hold_minutes} minutes. Takes no payment. Adult, child or infant is worked out from the date of birth. Flights within India need no passport.`,
    inputSchema: z.object({
      flight_ids: z.array(flight_id).min(1).max(6).describe("All flights in travel order. Include both directions for a round trip"),
      cabin: cabin.default("economy"), fare: fare.default("saver"),
      passengers: z.array(z.object({ title, first_name: name, last_name: name, date_of_birth: date, gender: z.enum(["F", "M", "X"]), nationality: country, passport: passport.optional() })).min(1).max(9),
      contact: z.object({ email: z.email().max(120), phone: z.string().trim().regex(/^\+?[0-9 ()-]{7,20}$/) }),
      expected_total_inr: z.number().int().positive().optional().describe("The price the user agreed to. The booking is refused if it now costs more"),
      idempotency_key: z.string().min(8).max(80).optional().describe("Any unique string. Retrying with the same key returns the same booking instead of making a second one"),
    }), annotations: { ...WRITE, idempotentHint: false },
  }, (q) => reply(() => engine.createBooking(q)));

  server.registerTool("select_seats", {
    title: "Choose seats", description: "Assign or move seats. All picks succeed or none do. Seat charges are added to the balance; exit-row rules apply.",
    inputSchema: z.object({ pnr, last_name, seats: z.array(z.object({ passenger, segment, seat: z.string().trim().regex(/^\d{1,2}[A-Ka-k]$/).describe("For example 14A") })).min(1).max(54) }), annotations: WRITE,
  }, (q) => reply(() => engine.selectSeats(q.pnr, q.last_name, q.seats)));

  server.registerTool("add_services", {
    title: "Add extras", description: "Add baggage, meals, assistance or priority boarding for a passenger on a flight. Codes come from list_services.",
    inputSchema: z.object({ pnr, last_name, services: z.array(z.object({ passenger, segment, code: z.string().trim().max(10) })).min(1).max(30) }), annotations: WRITE,
  }, (q) => reply(() => engine.addServices(q.pnr, q.last_name, q.services)));

  server.registerTool("pay_booking", {
    title: "Pay (simulated)", description: "Pay the balance with a test method. Confirms a held booking and issues e-tickets. No real money moves and no card details are accepted.",
    inputSchema: z.object({ pnr, last_name, method: z.enum(["test_card_success", "test_upi_success", "test_card_declined"]).default("test_card_success") }), annotations: { ...WRITE, idempotentHint: true },
  }, (q) => reply(() => engine.pay(q.pnr, q.last_name, q.method)));

  // ---------- manage ----------
  server.registerTool("get_booking", {
    title: "Look up a booking", description: "Full details: flights, passengers, seats, extras, tickets, price breakdown, balance and history.",
    inputSchema: z.object({ pnr, last_name }), annotations: READ,
  }, (q) => reply(() => engine.getBooking(q.pnr, q.last_name)));

  server.registerTool("update_passenger", {
    title: "Correct passenger details", description: "Fix a spelling mistake in a name (up to 3 letters, once), change a title, or update a passport. Tickets cannot be transferred to another person.",
    inputSchema: z.object({ pnr, last_name, passenger, title: title.optional(), new_first_name: name.optional(), new_last_name: name.optional(), passport: passport.optional() }), annotations: WRITE,
  }, (q) => reply(() => engine.updatePassenger(q.pnr, q.last_name, q.passenger, { title: q.title, first_name: q.new_first_name, last_name: q.new_last_name, passport: q.passport })));

  server.registerTool("change_flight", {
    title: "Change a flight", description: "Move one segment to another flight on the same route. First call returns a quote with fee and fare difference; call again with confirm: true to do it.",
    inputSchema: z.object({ pnr, last_name, segment, new_flight_id: flight_id, confirm }), annotations: DESTROY,
  }, (q) => reply(() => engine.changeFlight(q.pnr, q.last_name, q.segment, q.new_flight_id, q.confirm)));

  server.registerTool("cancel_booking", {
    title: "Cancel a booking", description: "Cancel the whole booking. First call returns the refund quote; call again with confirm: true to do it. Cannot be undone.",
    inputSchema: z.object({ pnr, last_name, confirm }), annotations: DESTROY,
  }, (q) => reply(() => engine.cancel(q.pnr, q.last_name, q.confirm)));

  // ---------- travel ----------
  server.registerTool("check_in", {
    title: "Check in", description: `Check in some or all passengers for one flight and return boarding passes. Opens ${POLICIES.checkin_opens_hours} hours before departure. Anyone without a seat gets one free.`,
    inputSchema: z.object({ pnr, last_name, segment: segment.default(1), passengers: z.array(passenger).min(1).max(9).optional().describe("Leave out to check in everyone") }), annotations: { ...WRITE, idempotentHint: true },
  }, (q) => reply(() => engine.checkIn(q.pnr, q.last_name, q.segment, q.passengers)));

  server.registerTool("get_boarding_pass", {
    title: "Boarding passes", description: "Boarding passes for passengers already checked in on a flight.",
    inputSchema: z.object({ pnr, last_name, segment: segment.default(1) }), annotations: READ,
  }, (q) => reply(() => engine.getBoardingPasses(q.pnr, q.last_name, q.segment)));

  // ---------- resources ----------
  const json = (id: string, uri: string, title: string, description: string, data: unknown) =>
    server.registerResource(id, uri, { title, description, mimeType: "application/json" }, (u) => ({ contents: [{ uri: u.href, mimeType: "application/json", text: JSON.stringify(data, null, 2) }] }));
  json("airports", "aerodesk://airports", "Airports", "Every airport served, with timezone and location", engine.airports);
  json("fare-rules", "aerodesk://fare-rules", "Fare rules", "Baggage, change and cancellation rules for Saver and Flex", FARE_RULES);
  json("policies", "aerodesk://policies", "Policies", "Hold time, check-in window, connection times and other limits", POLICIES);
  json("glossary", "aerodesk://glossary", "Airline glossary", "Plain-language meanings of PNR, SSR, APIS and other terms", GLOSSARY);

  // ---------- prompts ----------
  const ask = (text: string) => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text } }] });
  server.registerPrompt("plan_trip", {
    title: "Plan a trip", description: "Find and compare flights, then book with approval at each step",
    argsSchema: z.object({ from: z.string(), to: z.string(), when: z.string(), who: z.string().optional() }),
  }, (p) => ask(`Help me fly from ${p.from} to ${p.to} on ${p.when}${p.who ? ` for ${p.who}` : ""}. Compare the best three options on price, duration and stops, and recommend one. Ask me before you hold or pay for anything.`));
  server.registerPrompt("manage_booking", {
    title: "Manage a booking", description: "Review a booking and see what can still be changed",
    argsSchema: z.object({ pnr: z.string(), last_name: z.string() }),
  }, (p) => ask(`Look up booking ${p.pnr} for ${p.last_name}. Summarise it, say what still needs doing, and tell me what changing or cancelling it would cost. Do not change anything yet.`));

  return server;
}

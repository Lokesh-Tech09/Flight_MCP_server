# Flight Booking MCP Server

[![CI](https://github.com/Lokesh-Tech09/Flight_MCP_server/actions/workflows/ci.yml/badge.svg)](https://github.com/Lokesh-Tech09/Flight_MCP_server/actions/workflows/ci.yml)

An [MCP](https://modelcontextprotocol.io) server that lets an AI assistant run a whole flight booking: search, hold, seats, baggage, payment, changes, refunds and check-in.

The airline ("AeroDesk") is fictional. It flies between 32 Indian cities. Airports are real; flights, prices and payments are simulated, so anyone can try it safely and for free.

**[Try the live demo](https://flight-booking-mcp.flight-booking-mcp.workers.dev)** · MCP endpoint: `https://flight-booking-mcp.flight-booking-mcp.workers.dev/mcp`

![Choosing a seat in the live demo, with the MCP requests shown beside it](docs/demo.jpg)

## What it does

| Stage | Tools |
| --- | --- |
| Find a flight | `search_airports` `search_flights` `get_flight_details` `get_seat_map` `get_flight_status` `list_services` |
| Book | `create_booking` `select_seats` `add_services` `pay_booking` |
| Manage | `get_booking` `update_passenger` `change_flight` `cancel_booking` |
| Travel | `check_in` `get_boarding_pass` |

It also has 4 resources (airports, fare rules, policies, glossary) and 2 prompts (`plan_trip`, `manage_booking`).

Airline rules it enforces:

- **Passengers:** adult, child and infant fares from date of birth, one lap infant per adult, no children travelling alone
- **Seats:** live seat maps for three aircraft, exit-row rules, automatic seating at check-in
- **Fares:** Saver and Flex, with their own baggage, change fees and refunds, plus free cancellation in the first 24 hours
- **Time:** 15-minute holds, minimum connection times and a 48-hour check-in window

## Run it

You need Node.js 22.18 or newer. There is no build step.

```bash
git clone https://github.com/Lokesh-Tech09/Flight_MCP_server.git
cd Flight_MCP_server
npm install
npm start
```

Open http://localhost:8787 for the demo. The MCP endpoint is http://localhost:8787/mcp.

### Connect an assistant

Claude Code, using the live server:

```bash
claude mcp add --transport http aerodesk https://flight-booking-mcp.flight-booking-mcp.workers.dev/mcp
```

Claude Desktop and other apps that start the server themselves (stdio):

```json
{
  "mcpServers": {
    "aerodesk": { "command": "node", "args": ["/full/path/to/Flight_MCP_server/src/node.ts", "stdio"] }
  }
}
```

Then ask: *"Find the cheapest flight from Bengaluru to Delhi tomorrow and hold a window seat for Asha Demo, born 15 June 1995."*

## How it works

```mermaid
flowchart LR
  A[AI assistant] -->|MCP over HTTP or stdio| S[server.ts: tools]
  W[Demo web page] -->|MCP over HTTP| S
  S --> E[engine.ts: airline rules]
  E --> F[schedule.ts: flights and prices]
  E --> D[(SQLite)]
```

| File | Job |
| --- | --- |
| `src/server.ts` | MCP tools, resources and prompts |
| `src/engine.ts` | Bookings, money, seats and every airline rule. Knows nothing about MCP |
| `src/schedule.ts` | 734 daily flights between 32 Indian cities, computed on demand |
| `src/worker.ts`, `src/node.ts` | The two hosts: Cloudflare and Node |

### Design decisions

- **No double-booked seats.** The database primary key is `(flight, seat)`, and one Durable Object handles bookings one at a time. When several clients race for a seat, one wins and the rest get `SEAT_TAKEN`.
- **Quote, then confirm.** `change_flight` and `cancel_booking` return the cost first and change nothing until called with `confirm: true`, so an assistant cannot cancel a trip by accident.
- **Safe retries.** `create_booking` accepts an idempotency key, and paying twice charges once.
- **Money is a ledger.** The balance is always charges minus payments, never a stored total.
- **Errors an assistant can act on.** Each has a code, a plain message and a hint for what to do next.
- **Little personal data.** Only the last 4 characters of a passport number are stored, and bookings are deleted after 7 days.

## Deploy your own

It fits Cloudflare's free plan.

```bash
npx wrangler login
npm run deploy
```

## Test

```bash
npm test                  # airline rules
npm run typecheck
npm run smoke -- stdio    # a whole trip through a real MCP client
```

## Limits

Flights are within India only. International routes, passports and timezones are built and tested, but switched off (`abroad` in `src/engine.ts`).

This is a portfolio project, not a booking system for real travel. A PNR and last name open a booking, as on airline websites, and there are no user accounts. A real version would need an airline or distribution API (NDC or a GDS), a payment provider, user sign-in and encrypted passenger data.

## License

[MIT](LICENSE)

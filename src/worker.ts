/**
 * Cloudflare host. One Durable Object owns the database and handles bookings one at a time,
 * so two people can never buy the same seat. Static files are served before this code runs.
 */
import { DurableObject } from "cloudflare:workers";
import { createApp } from "./app.ts";
import { DAY } from "./schedule.ts";
import { Engine, type SqlValue, type Store } from "./engine.ts";

interface Env { BOOKINGS: DurableObjectNamespace<BookingDesk> }

export class BookingDesk extends DurableObject<Env> {
  private engine: Engine;
  private app: ReturnType<typeof createApp>;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const { sql } = ctx.storage;
    const store: Store = {
      all: <T>(q: string, ...p: SqlValue[]) => sql.exec(q, ...p).toArray() as T[],
      run: (q, ...p) => { sql.exec(q, ...p); },
      transaction: (fn) => ctx.storage.transactionSync(fn),
    };
    this.engine = new Engine(store);
    this.app = createApp(this.engine);
    ctx.blockConcurrencyWhile(async () => { if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(Date.now() + DAY); });
  }
  override fetch(req: Request): Promise<Response> { return this.app(req, req.headers.get("CF-Connecting-IP") ?? "unknown"); }
  /** Daily clean-up, so old demo bookings are deleted even if nobody visits. */
  override async alarm(): Promise<void> {
    this.engine.sweep();
    await this.ctx.storage.setAlarm(Date.now() + DAY);
  }
}

export default {
  async fetch(req, env) {
    try {
      return await env.BOOKINGS.get(env.BOOKINGS.idFromName("main"), { locationHint: "apac" }).fetch(req);
    } catch (e) {
      // Cloudflare restarts the object during a deploy. Not retried here: a write may already have happened.
      console.error("booking desk unavailable", e);
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "The booking desk is restarting. Look up your booking before repeating a change, then try again." } },
        { status: 503, headers: { "Retry-After": "2", "Access-Control-Allow-Origin": "*" } });
    }
  },
} satisfies ExportedHandler<Env>;

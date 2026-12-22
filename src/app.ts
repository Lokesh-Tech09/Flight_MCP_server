/** The HTTP app shared by both hosts: POST /mcp and GET /health. */
import { createMcpHandler } from "@modelcontextprotocol/server";
import type { Engine } from "./engine.ts";
import { createServer, VERSION } from "./server.ts";

const LIMIT = 300; // requests per minute per address; hosted assistants share addresses, so this is generous

export function createApp(engine: Engine): (req: Request, client: string) => Promise<Response> {
  const mcp = createMcpHandler(() => createServer(engine), { maxRequestBodySize: 64 * 1024 });
  let minute = 0;
  const hits = new Map<string, number>();

  return async (req, client) => {
    const { pathname } = new URL(req.url);
    if (pathname === "/health") return Response.json({ status: "ok", version: VERSION });
    if (pathname !== "/mcp") return new Response("Not found", { status: 404 });
    // The API is public and uses no cookies, so any origin may call it.
    const cors = {
      "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": req.headers.get("Access-Control-Request-Headers") ?? "Content-Type, Accept, Mcp-Protocol-Version",
      "Access-Control-Expose-Headers": "Mcp-Protocol-Version, Retry-After", "Access-Control-Max-Age": "86400",
    };
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    // Someone opened the endpoint in a browser: show them the demo page instead of an error.
    if (req.method === "GET" && req.headers.get("Accept")?.includes("text/html")) return new Response(null, { status: 302, headers: { Location: "/" } });

    const now = Math.floor(Date.now() / 60_000);
    if (now !== minute) { minute = now; hits.clear(); }
    const n = (hits.get(client) ?? 0) + 1;
    hits.set(client, n);
    const res = n > LIMIT
      ? Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Too many requests. Try again in a minute." } }, { status: 429, headers: { "Retry-After": "60" } })
      : await mcp.fetch(req);
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(cors)) headers.set(k, v);
    return new Response(res.body, { status: res.status, headers });
  };
}

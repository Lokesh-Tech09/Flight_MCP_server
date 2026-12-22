/** Local host: "stdio" for desktop AI apps, "http" for the demo page and remote-style clients. */
import { readFile } from "node:fs/promises";
import { createServer as createHttp } from "node:http";
import { fileURLToPath } from "node:url";
import { localhostHostValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createApp } from "./app.ts";
import { Engine } from "./engine.ts";
import { createServer } from "./server.ts";
import { openStore } from "./sqlite.ts";

const file = (p: string) => fileURLToPath(new URL(p, import.meta.url).href);
const engine = new Engine(openStore(process.env.DB_PATH ?? file("../flights.db")));

if (process.argv[2] === "stdio") {
  serveStdio(() => createServer(engine)); // stdout belongs to the protocol: never console.log here
} else {
  const port = Number(process.env.PORT ?? 8787), app = createApp(engine);
  const handle = toNodeHandler({ fetch: (req) => app(req, "local") });
  const checkHost = localhostHostValidation(); // blocks DNS rebinding from web pages
  const types: Record<string, string> = { "/index.html": "text/html; charset=utf-8", "/og.png": "image/png", "/favicon.svg": "image/svg+xml" };
  createHttp(async (req, res) => {
    if (!checkHost(req, res)) return;
    const path = (req.url ?? "/").split("?")[0]!.replace(/^\/$/, "/index.html");
    if (!types[path]) return handle(req, res);
    try { const body = await readFile(file(`../public${path}`)); res.writeHead(200, { "Content-Type": types[path] }).end(body); }
    catch { res.writeHead(404).end("Not found"); }
  }).listen(port, "127.0.0.1", () => console.log(`Demo  http://localhost:${port}\nMCP   http://localhost:${port}/mcp`));
}

import { DatabaseSync } from "node:sqlite";
import type { SqlValue, Store } from "./engine.ts";

/** The engine's store on Node's built-in SQLite. */
export function openStore(path: string): Store {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000");
  return {
    all: <T>(q: string, ...p: SqlValue[]) => db.prepare(q).all(...p) as T[],
    run: (q, ...p) => { db.prepare(q).run(...p); },
    transaction: (fn) => {
      db.exec("BEGIN IMMEDIATE");
      try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; }
    },
  };
}

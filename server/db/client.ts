import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { config } from "../config.js";
import * as schema from "./schema.js";

export const sqlClient = postgres(config.DATABASE_URL, {
  max: 10,
  // Serverless Postgres (e.g. Neon) suspends idle computes and drops their connections.
  // Close idle connections first so a request never lands on a dead socket.
  idle_timeout: 20,
  max_lifetime: 60 * 10,
  connect_timeout: 30,
  // Pooled endpoints (PgBouncer/Neon "-pooler" URLs, transaction mode) don't support
  // server-side prepared statements across transactions.
  prepare: false,
  ssl: config.DATABASE_SSL ? "require" : false,
  onnotice: () => {},
});

export const db = drizzle(sqlClient, { schema });

const CONNECTION_ERRORS = new Set([
  "CONNECTION_CLOSED",
  "CONNECTION_ENDED",
  "CONNECTION_DESTROYED",
  "CONNECT_TIMEOUT",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
]);

export function isConnectionError(e: unknown): boolean {
  const err = e as { code?: unknown; cause?: { code?: unknown } };
  const code = err?.code ?? err?.cause?.code;
  return typeof code === "string" && CONNECTION_ERRORS.has(code);
}

/**
 * After the process was idle (hosts may freeze it; serverless Postgres drops idle connections),
 * pooled sockets can be dead. Probe with `select 1` until a live connection answers; each failed
 * probe makes the driver discard that dead socket. Only touches connections, never runs app queries.
 */
export async function ensureDbConnection(client: DbOrTx = db, attempts = 5): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      await client.execute(sql`select 1`);
      return;
    } catch (e) {
      if (!isConnectionError(e) || i >= attempts) throw e;
    }
  }
}
export type Db = typeof db;
/** A transaction handle; every domain function that writes takes one of these. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type DbOrTx = Db | Tx;

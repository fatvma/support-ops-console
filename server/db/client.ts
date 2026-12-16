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
export type Db = typeof db;
/** A transaction handle; every domain function that writes takes one of these. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type DbOrTx = Db | Tx;

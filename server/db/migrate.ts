import path from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { db, sqlClient } from "./client.js";

const here = path.dirname(fileURLToPath(import.meta.url));
// Works from both server/db (tsx) and dist/server/db (compiled).
const candidates = [path.resolve(here, "../../drizzle"), path.resolve(here, "../../../drizzle")];
const { existsSync } = await import("node:fs");
const migrationsFolder = candidates.find((p) => existsSync(path.join(p, "meta", "_journal.json")));
if (!migrationsFolder) throw new Error("drizzle migrations folder not found");

await migrate(db, { migrationsFolder });
console.log("Migrations applied from", migrationsFolder);
await sqlClient.end();

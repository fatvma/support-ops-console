/**
 * Release step, run before the server starts on each deploy:
 * apply pending migrations, then seed demo data only if the database is empty.
 */
import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { db, sqlClient } from "./client.js";
import { seedDatabase } from "./seed.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = [path.resolve(here, "../../drizzle"), path.resolve(here, "../../../drizzle")].find((p) =>
  existsSync(path.join(p, "meta", "_journal.json")),
);
if (!migrationsFolder) throw new Error("drizzle migrations folder not found");

await migrate(db, { migrationsFolder });
console.log("release: migrations applied");

const [row] = await db.execute<{ n: number }>(sql`select count(*)::int as n from customers`);
if ((row as { n: number } | undefined)?.n === 0) {
  await seedDatabase(db);
  console.log("release: empty database seeded with demo data");
} else {
  console.log("release: database already has data, not seeding");
}
await sqlClient.end();

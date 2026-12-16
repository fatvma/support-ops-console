import { db, sqlClient } from "./client.js";
import { seedDatabase } from "./seed.js";

await seedDatabase(db);
console.log("Database seeded: 4 customers, 12 orders, 1 historical refund.");
await sqlClient.end();

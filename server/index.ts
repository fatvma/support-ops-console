import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildApp, recoverInterruptedRequests } from "./app.js";
import { defaultLlm } from "./agent/llm.js";
import { config } from "./config.js";
import { db, sqlClient } from "./db/client.js";

const here = path.dirname(fileURLToPath(import.meta.url));
// dist/server/index.js → dist/client ; in dev (tsx) the client is served by Vite instead.
const staticDir = path.resolve(here, "../client");

const app = buildApp({ db, llm: defaultLlm(), staticDir });

const recovered = await recoverInterruptedRequests(db);
if (recovered) app.log.warn(`Escalated ${recovered} request(s) interrupted by a previous shutdown`);
if (!config.ANTHROPIC_API_KEY) {
  app.log.warn("ANTHROPIC_API_KEY is not set: every request will be escalated as 'AI agent unavailable'.");
}

await app.listen({ port: config.PORT, host: "0.0.0.0" });

const shutdown = async () => {
  await app.close();
  await sqlClient.end({ timeout: 5 });
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

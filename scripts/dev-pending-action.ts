/**
 * Dev helper: create a support request with a pending refund WITHOUT calling the LLM,
 * so the approval UI and concurrent approvals can be exercised locally without an API key.
 * Usage: npx tsx scripts/dev-pending-action.ts [customerId] [orderId] [amountCents]
 */
import { eq } from "drizzle-orm";
import { db, sqlClient } from "../server/db/client.js";
import { supportRequests } from "../server/db/schema.js";
import { proposeAction } from "../server/domain/actions.js";

const [customerId = 1, orderId = 1043, amountCents = 8999] = process.argv.slice(2).map(Number);
const [req] = await db
  .insert(supportRequests)
  .values({ customerId, message: `[dev helper] refund order ${orderId}`, status: "escalated", decision: "escalated" })
  .returning();
const r = await proposeAction(
  db,
  { supportRequestId: req!.id, customerId, agentRunId: null },
  { type: "refund", orderId, amountCents, reason: "Created by dev helper (no LLM)", requestHumanReview: false },
);
await db.update(supportRequests).set({ escalationReason: r.approvalReason }).where(eq(supportRequests.id, req!.id));
console.log(JSON.stringify({ requestId: req!.id, ...r }));
await sqlClient.end();

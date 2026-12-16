import fastifyStatic from "@fastify/static";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import Fastify, { type FastifyReply } from "fastify";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { runAgent } from "./agent/loop.js";
import type { LlmClient } from "./agent/llm.js";
import { config } from "./config.js";
import { type Db, ensureDbConnection } from "./db/client.js";
import { seedDatabase } from "./db/seed.js";
import {
  actions,
  agentRuns,
  auditEvents,
  customers,
  orderItems,
  orders,
  refunds,
  replacements,
  supportRequests,
  toolCalls,
} from "./db/schema.js";
import { approveAction, audit, proposeAction, rejectAction, setRequestStatus } from "./domain/actions.js";
import { DomainError, type DomainErrorCode } from "./domain/errors.js";

const STATUS_BY_CODE: Partial<Record<DomainErrorCode, number>> = {
  INVALID_INPUT: 400,
  ORDER_NOT_FOUND: 404,
  ACTION_NOT_FOUND: 404,
  REQUEST_NOT_FOUND: 404,
  ACTION_ALREADY_DECIDED: 409,
};

function sendError(reply: FastifyReply, e: DomainError) {
  return reply.status(STATUS_BY_CODE[e.code] ?? 422).send({ error: { code: e.code, message: e.message, ...e.details } });
}

const IdParam = z.object({ id: z.coerce.number().int().positive().max(2_147_483_647) });
const ReviewerHeader = z.string().trim().min(1).max(60);
const DecisionBody = z.object({ note: z.string().max(1000).optional() }).optional();

export interface AppDeps {
  db: Db;
  llm: LlmClient;
  /** Directory of the built frontend; served at / when present. */
  staticDir?: string;
  /** Overrides DEMO_MODE (tests). */
  demoMode?: boolean;
  /** Overrides the "is an LLM key configured" flag reported to the UI (tests). */
  agentAvailable?: boolean;
}

/** Runs the agent for a request; never throws (failures are recorded and escalated by runAgent). */
export async function processSupportRequest(db: Db, llm: LlmClient, id: number) {
  try {
    return await runAgent(db, llm, id);
  } catch (e) {
    await db
      .update(supportRequests)
      .set({ status: "escalated", escalationReason: `Agent crashed: ${(e as Error).message}. Needs manual handling.`, updatedAt: new Date() })
      .where(eq(supportRequests.id, id));
    return null;
  }
}

/**
 * On boot, any request left in received/processing was interrupted by a restart.
 * Fail safe: escalate to a human rather than silently re-running side-effecting work.
 */
export async function recoverInterruptedRequests(db: Db) {
  const stuck = await db
    .update(supportRequests)
    .set({ status: "escalated", escalationReason: "Agent run was interrupted (server restart). Needs manual handling.", updatedAt: new Date() })
    .where(inArray(supportRequests.status, ["received", "processing"]))
    .returning({ id: supportRequests.id });
  if (stuck.length) {
    await db
      .update(agentRuns)
      .set({ status: "failed", error: "Interrupted by server restart", finishedAt: new Date() })
      .where(eq(agentRuns.status, "running"));
  }
  return stuck.length;
}

export function buildApp(deps: AppDeps) {
  const { db, llm } = deps;
  const app = Fastify({ logger: process.env.NODE_ENV !== "test" });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof DomainError) return sendError(reply, err);
    if (err instanceof z.ZodError) {
      return reply.status(400).send({ error: { code: "INVALID_INPUT", message: err.issues.map((i) => i.message).join("; ") } });
    }
    app.log.error(err);
    // Expose only a machine code (e.g. a Postgres SQLSTATE or ECONNRESET) to aid diagnosis; never the message.
    const cause = (err as { cause?: { code?: unknown } }).cause;
    const code = (err as { code?: unknown }).code ?? cause?.code;
    return reply
      .status(500)
      .send({ error: { code: "INTERNAL", message: "Internal server error", ...(typeof code === "string" ? { cause: code } : {}) } });
  });

  // After an idle gap, make sure the pool has a live connection before handling the request.
  let lastApiRequest = Date.now();
  app.addHook("onRequest", async (req) => {
    if (!req.url.startsWith("/api/")) return;
    const idle = Date.now() - lastApiRequest > 10_000;
    lastApiRequest = Date.now();
    if (idle) await ensureDbConnection(db);
  });

  app.get("/api/health", async () => {
    await db.execute(sql`select 1`);
    return { ok: true };
  });

  // ---------------- customer side (simulated authentication) ----------------

  app.get("/api/customers", async () => db.select().from(customers).orderBy(asc(customers.id)));

  app.get("/api/customers/:id/orders", async (req) => {
    const { id } = IdParam.parse(req.params);
    return db.select().from(orders).where(eq(orders.customerId, id)).orderBy(desc(orders.placedAt));
  });

  /**
   * Submit a support request. In production the customer id comes from the session; here the
   * demo "customer portal" sends it explicitly. The agent can only ever act within this customer.
   * ?wait=true runs the agent synchronously (useful for scripts/concurrency demos).
   */
  app.post("/api/support-requests", async (req, reply) => {
    const body = z
      .object({ customerId: z.number().int().positive(), message: z.string().trim().min(1).max(4000) })
      .parse(req.body);
    const wait = (req.query as { wait?: string }).wait === "true";
    const [customer] = await db.select().from(customers).where(eq(customers.id, body.customerId));
    if (!customer) throw new DomainError("INVALID_INPUT", "Unknown customer");
    const [created] = await db
      .insert(supportRequests)
      .values({ customerId: body.customerId, message: body.message })
      .returning();
    await audit(db, {
      supportRequestId: created!.id,
      actor: `customer:${body.customerId}`,
      event: "request.received",
      details: { message: body.message },
    });
    if (wait) {
      await processSupportRequest(db, llm, created!.id);
      const [fresh] = await db.select().from(supportRequests).where(eq(supportRequests.id, created!.id));
      return reply.status(200).send(fresh);
    }
    void processSupportRequest(db, llm, created!.id);
    return reply.status(202).send(created);
  });

  // ---------------- reviewer side ----------------

  /** Queue: requests with their action summary. Polled by the dashboard. */
  app.get("/api/support-requests", async (req) => {
    const q = z
      .object({ status: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).default(200) })
      .parse(req.query);
    const statuses = q.status ? q.status.split(",") : undefined;
    const rows = await db
      .select({
        id: supportRequests.id,
        message: supportRequests.message,
        status: supportRequests.status,
        decision: supportRequests.decision,
        escalationReason: supportRequests.escalationReason,
        createdAt: supportRequests.createdAt,
        updatedAt: supportRequests.updatedAt,
        customerId: customers.id,
        customerName: customers.name,
        actionId: actions.id,
        actionType: actions.type,
        actionStatus: actions.status,
        actionOrderId: actions.orderId,
        actionParams: actions.params,
        actionDecidedBy: actions.decidedBy,
      })
      .from(supportRequests)
      .innerJoin(customers, eq(customers.id, supportRequests.customerId))
      .leftJoin(actions, eq(actions.supportRequestId, supportRequests.id))
      .where(statuses ? inArray(supportRequests.status, statuses as never[]) : undefined)
      .orderBy(desc(supportRequests.createdAt))
      .limit(q.limit);
    const blocked = await db
      .select({ requestId: agentRuns.supportRequestId, n: sql<number>`count(*)::int` })
      .from(toolCalls)
      .innerJoin(agentRuns, eq(agentRuns.id, toolCalls.agentRunId))
      .where(eq(toolCalls.isError, true))
      .groupBy(agentRuns.supportRequestId);
    const blockedBy = new Map(blocked.map((b) => [b.requestId, b.n]));
    return rows.map((r) => ({ ...r, blockedToolCalls: blockedBy.get(r.id) ?? 0 }));
  });

  /** Everything a reviewer needs to decide, in one payload. */
  app.get("/api/support-requests/:id", async (req) => {
    const { id } = IdParam.parse(req.params);
    const [request] = await db.select().from(supportRequests).where(eq(supportRequests.id, id));
    if (!request) throw new DomainError("REQUEST_NOT_FOUND", `Support request ${id} not found`);
    const [customer] = await db.select().from(customers).where(eq(customers.id, request.customerId));
    const runs = await db.select().from(agentRuns).where(eq(agentRuns.supportRequestId, id)).orderBy(asc(agentRuns.id));
    const runIds = runs.map((r) => r.id);
    const calls = runIds.length
      ? await db.select().from(toolCalls).where(inArray(toolCalls.agentRunId, runIds)).orderBy(asc(toolCalls.id))
      : [];
    const [action] = await db.select().from(actions).where(eq(actions.supportRequestId, id));

    // Orders relevant to the decision: the action's order plus any order the agent looked up
    // (only if it belongs to this customer).
    const lookedUp = calls
      .filter((c) => c.toolName === "get_order_details")
      .map((c) => Number((c.input as { order_id?: unknown }).order_id))
      .filter((n) => Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647);
    const orderIds = [...new Set([...(action ? [action.orderId] : []), ...lookedUp])];
    const relevantOrders = orderIds.length
      ? await db
          .select()
          .from(orders)
          .where(and(inArray(orders.id, orderIds), eq(orders.customerId, request.customerId)))
      : [];
    const items = relevantOrders.length
      ? await db.select().from(orderItems).where(inArray(orderItems.orderId, relevantOrders.map((o) => o.id)))
      : [];
    const orderRefunds = relevantOrders.length
      ? await db.select().from(refunds).where(inArray(refunds.orderId, relevantOrders.map((o) => o.id)))
      : [];
    const otherActions = relevantOrders.length
      ? await db
          .select()
          .from(actions)
          .where(inArray(actions.orderId, relevantOrders.map((o) => o.id)))
      : [];
    const customerOrderCount = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(orders)
      .where(eq(orders.customerId, request.customerId));
    const events = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.supportRequestId, id))
      .orderBy(asc(auditEvents.id));

    return {
      request,
      customer: { ...customer, orderCount: customerOrderCount[0]?.n ?? 0 },
      action: action ?? null,
      orders: relevantOrders.map((o) => ({
        ...o,
        items: items.filter((i) => i.orderId === o.id),
        refunds: orderRefunds.filter((r) => r.orderId === o.id),
        otherActions: otherActions.filter((a) => a.orderId === o.id && a.supportRequestId !== id),
      })),
      runs: runs.map(({ transcript, ...r }) => ({ ...r, notes: extractAgentNotes(transcript) })),
      toolCalls: calls,
      events,
    };
  });

  const reviewer = (headers: Record<string, unknown>) => {
    const parsed = ReviewerHeader.safeParse(headers["x-reviewer"]);
    if (!parsed.success) throw new DomainError("INVALID_INPUT", "x-reviewer header (your reviewer name) is required");
    return parsed.data;
  };

  /** Approval is what executes a guarded action. Exactly-once is enforced in approveAction(). */
  app.post("/api/actions/:id/approve", async (req) => {
    const { id } = IdParam.parse(req.params);
    const body = DecisionBody.parse(req.body);
    return approveAction(db, id, reviewer(req.headers), body?.note);
  });

  app.post("/api/actions/:id/reject", async (req) => {
    const { id } = IdParam.parse(req.params);
    const body = DecisionBody.parse(req.body);
    return rejectAction(db, id, reviewer(req.headers), body?.note);
  });

  /** Close an escalation that has no proposed action (e.g. agent unavailable, ambiguous request). */
  app.post("/api/support-requests/:id/close", async (req) => {
    const { id } = IdParam.parse(req.params);
    const who = reviewer(req.headers);
    const body = DecisionBody.parse(req.body);
    const [pending] = await db
      .select({ id: actions.id })
      .from(actions)
      .where(and(eq(actions.supportRequestId, id), eq(actions.status, "pending_approval")));
    if (pending) throw new DomainError("INVALID_INPUT", "This request has a pending action; approve or reject it instead.");
    const [closed] = await db
      .update(supportRequests)
      .set({ status: "closed", updatedAt: new Date() })
      .where(and(eq(supportRequests.id, id), eq(supportRequests.status, "escalated")))
      .returning();
    if (!closed) {
      const [cur] = await db.select().from(supportRequests).where(eq(supportRequests.id, id));
      if (!cur) throw new DomainError("REQUEST_NOT_FOUND", `Support request ${id} not found`);
      throw new DomainError("ACTION_ALREADY_DECIDED", `Request is already ${cur.status}.`, { request: cur });
    }
    await audit(db, { supportRequestId: id, actor: `reviewer:${who}`, event: "request.closed", details: { note: body?.note } });
    return closed;
  });

  // ---------------- demo-only tools (DEMO_MODE=true) ----------------

  const demoMode = deps.demoMode ?? config.DEMO_MODE;
  const notFound = (reply: FastifyReply) => reply.status(404).send({ error: { code: "NOT_FOUND", message: "Not found" } });

  app.get("/api/config", async () => ({
    demoMode,
    agentAvailable: deps.agentAvailable ?? !!config.ANTHROPIC_API_KEY,
    autoRefundLimitCents: config.AUTO_REFUND_LIMIT_CENTS,
  }));

  /** Wipe and re-seed so reviewers can repeat scenarios. */
  app.post("/api/admin/reset-demo", async (_req, reply) => {
    if (!demoMode) return notFound(reply);
    await seedDatabase(db);
    return { ok: true };
  });

  /**
   * Manual proposal: creates a support request and calls proposeAction() directly, i.e. exactly
   * what the agent's propose_* tools call, with the same ownership check, guardrails, approval
   * policy, row locks and constraints. Only the LLM is skipped. Lets reviewers test guardrails,
   * concurrent refunds and concurrent approvals on a deployment without an LLM API key.
   */
  app.post("/api/demo/proposals", async (req, reply) => {
    if (!demoMode) return notFound(reply);
    const body = z
      .object({
        customerId: z.number().int().positive(),
        orderId: z.number().int().positive().max(2_147_483_647),
        type: z.enum(["refund", "cancel", "replacement"]),
        amountCents: z.number().int().optional(),
      })
      .parse(req.body);
    const [customer] = await db.select().from(customers).where(eq(customers.id, body.customerId));
    if (!customer) throw new DomainError("INVALID_INPUT", "Unknown customer");
    const what = body.type === "refund" ? `refund ${body.amountCents ?? "?"} cents on` : `${body.type} for`;
    const [created] = await db
      .insert(supportRequests)
      .values({ customerId: body.customerId, message: `[manual proposal, no LLM] ${what} order ${body.orderId}` })
      .returning();
    const ctx = { supportRequestId: created!.id, customerId: body.customerId, agentRunId: null };
    const base = { orderId: body.orderId, reason: "Manual proposal (demo, no LLM)", requestHumanReview: false };
    try {
      const r = await proposeAction(
        db,
        ctx,
        body.type === "refund"
          ? { ...base, type: "refund", amountCents: body.amountCents ?? 0 }
          : body.type === "cancel"
            ? { ...base, type: "cancel" }
            : { ...base, type: "replacement", skus: [] },
      );
      const status = r.status === "pending_approval" ? "escalated" : "resolved";
      await setRequestStatus(db, created!.id, status, {
        decision: status,
        escalationReason: r.status === "pending_approval" ? r.approvalReason : null,
      });
      return { requestId: created!.id, ...r };
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      await setRequestStatus(db, created!.id, "declined", { decision: "declined", escalationReason: `${e.code}: ${e.message}` });
      return sendError(reply, e);
    }
  });

  /** Raw tables for reviewers verifying concurrency results. */
  app.get("/api/refunds", async () => db.select().from(refunds).orderBy(asc(refunds.id)));
  app.get("/api/replacements", async () => db.select().from(replacements).orderBy(asc(replacements.id)));

  if (deps.staticDir && fs.existsSync(deps.staticDir)) {
    app.register(fastifyStatic, { root: path.resolve(deps.staticDir) });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/")) return reply.status(404).send({ error: { code: "NOT_FOUND", message: "Not found" } });
      return reply.sendFile("index.html");
    });
  }

  return app;
}

/** Pull the model's visible reasoning (summarized thinking + text) out of the transcript, per turn. */
function extractAgentNotes(transcript: unknown): { turn: number; kind: "thinking" | "text"; text: string }[] {
  if (!Array.isArray(transcript)) return [];
  const notes: { turn: number; kind: "thinking" | "text"; text: string }[] = [];
  let turn = 0;
  for (const m of transcript as { role: string; content: unknown }[]) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    turn++;
    for (const b of m.content as { type: string; thinking?: string; text?: string }[]) {
      if (b.type === "thinking" && b.thinking) notes.push({ turn, kind: "thinking", text: b.thinking });
      if (b.type === "text" && b.text) notes.push({ turn, kind: "text", text: b.text });
    }
  }
  return notes;
}

/**
 * Database schema.
 *
 * Several safety rules are enforced HERE, by PostgreSQL itself, as the last line
 * of defence behind the application guardrails (server/domain/guardrails.ts):
 *
 *  - refunds_order_id_unique      one refund per order, ever -> duplicate refunds are impossible
 *  - orders_refund_le_paid        refunded_cents can never exceed amount_paid_cents
 *  - refunds_amount_positive      no zero / negative refunds
 *  - actions_one_open_per_order   at most one action awaiting review per (order, type)
 *  - actions_one_per_request      the agent can propose at most one action per support request
 *  - replacements_order_id_unique one replacement per order
 *
 * State transitions (pending_approval -> approved -> executed, pending -> cancelled)
 * are done with conditional UPDATE ... WHERE status = <expected> so a concurrent
 * second writer matches zero rows instead of executing twice.
 */
import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export const orderStatus = pgEnum("order_status", [
  "pending", // paid, not yet picked by the warehouse
  "processing", // being picked/packed
  "shipped",
  "delivered",
  "cancelled",
]);

export const requestStatus = pgEnum("request_status", [
  "received",
  "processing", // agent run in progress
  "resolved", // agent handled it (auto-executed action, or informational reply)
  "declined", // agent determined no permitted action exists (guardrail refusal etc.)
  "escalated", // waiting for a human reviewer
  "approved", // reviewer approved and action executed
  "rejected", // reviewer rejected; nothing executed
  "failed", // execution failed after approval (guardrail re-check blocked it)
  "closed", // reviewer closed an escalation that had no proposed action
]);

export const actionType = pgEnum("action_type", ["refund", "cancel", "replacement"]);

export const actionStatus = pgEnum("action_status", [
  "pending_approval",
  "executed",
  "rejected",
  "failed",
]);

export const agentRunStatus = pgEnum("agent_run_status", ["running", "completed", "failed"]);

export const customers = pgTable("customers", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const orders = pgTable(
  "orders",
  {
    // Human-facing order numbers like 1043 are the primary key.
    id: integer("id").primaryKey(),
    customerId: integer("customer_id")
      .notNull()
      .references(() => customers.id),
    status: orderStatus("status").notNull(),
    currency: text("currency").notNull().default("USD"),
    totalCents: integer("total_cents").notNull(),
    amountPaidCents: integer("amount_paid_cents").notNull(),
    refundedCents: integer("refunded_cents").notNull().default(0),
    placedAt: timestamp("placed_at", { withTimezone: true }).notNull().defaultNow(),
    shippedAt: timestamp("shipped_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("orders_customer_idx").on(t.customerId),
    check("orders_paid_nonneg", sql`${t.amountPaidCents} >= 0`),
    check("orders_refunded_nonneg", sql`${t.refundedCents} >= 0`),
    // DB-level guardrail: can never refund more than was paid.
    check("orders_refund_le_paid", sql`${t.refundedCents} <= ${t.amountPaidCents}`),
  ],
);

export const orderItems = pgTable("order_items", {
  id: serial("id").primaryKey(),
  orderId: integer("order_id")
    .notNull()
    .references(() => orders.id),
  sku: text("sku").notNull(),
  name: text("name").notNull(),
  quantity: integer("quantity").notNull(),
  unitPriceCents: integer("unit_price_cents").notNull(),
});

export const supportRequests = pgTable(
  "support_requests",
  {
    id: serial("id").primaryKey(),
    // The authenticated customer who submitted the request. Never taken from the LLM.
    customerId: integer("customer_id")
      .notNull()
      .references(() => customers.id),
    message: text("message").notNull(),
    status: requestStatus("status").notNull().default("received"),
    // Agent's final structured decision (copied from the agent run for fast queue reads).
    decision: text("decision"),
    escalationReason: text("escalation_reason"),
    customerReply: text("customer_reply"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("support_requests_status_idx").on(t.status, t.createdAt)],
);

export const agentRuns = pgTable("agent_runs", {
  id: serial("id").primaryKey(),
  supportRequestId: integer("support_request_id")
    .notNull()
    .references(() => supportRequests.id),
  model: text("model").notNull(),
  status: agentRunStatus("status").notNull().default("running"),
  decision: text("decision"), // resolved | escalated | declined
  reasoning: text("reasoning"), // agent's explanation for the reviewer
  iterations: integer("iterations").notNull().default(0),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  // Full message transcript (user, assistant incl. thinking summaries, tool results).
  transcript: jsonb("transcript"),
  error: text("error"),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
});

export const toolCalls = pgTable(
  "tool_calls",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    agentRunId: integer("agent_run_id")
      .notNull()
      .references(() => agentRuns.id),
    seq: integer("seq").notNull(),
    iteration: integer("iteration").notNull(),
    toolUseId: text("tool_use_id").notNull(),
    toolName: text("tool_name").notNull(),
    input: jsonb("input").notNull(),
    output: jsonb("output"),
    isError: boolean("is_error").notNull().default(false),
    errorCode: text("error_code"), // e.g. ORDER_NOT_FOUND, REFUND_EXCEEDS_PAYMENT, INVALID_INPUT
    durationMs: integer("duration_ms"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("tool_calls_run_seq_unique").on(t.agentRunId, t.seq)],
);

export const actions = pgTable(
  "actions",
  {
    id: serial("id").primaryKey(),
    supportRequestId: integer("support_request_id")
      .notNull()
      .references(() => supportRequests.id),
    agentRunId: integer("agent_run_id").references(() => agentRuns.id),
    orderId: integer("order_id")
      .notNull()
      .references(() => orders.id),
    type: actionType("type").notNull(),
    // refund: amount_cents. replacement: list of items. Validated by zod before insert.
    params: jsonb("params").notNull(),
    reason: text("reason").notNull(), // agent's justification for the action
    status: actionStatus("status").notNull(),
    requiresApproval: boolean("requires_approval").notNull(),
    // Produced by policy code (server/domain/policy.ts), never by the LLM.
    approvalReason: text("approval_reason"),
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionNote: text("decision_note"),
    executedAt: timestamp("executed_at", { withTimezone: true }),
    result: jsonb("result"),
    error: text("error"),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("actions_one_per_request").on(t.supportRequestId),
    uniqueIndex("actions_one_open_per_order")
      .on(t.orderId, t.type)
      .where(sql`${t.status} = 'pending_approval'`),
    index("actions_status_idx").on(t.status),
  ],
);

export const refunds = pgTable(
  "refunds",
  {
    id: serial("id").primaryKey(),
    orderId: integer("order_id")
      .notNull()
      .references(() => orders.id),
    actionId: integer("action_id")
      .notNull()
      .references(() => actions.id),
    amountCents: integer("amount_cents").notNull(),
    reason: text("reason").notNull(),
    executedBy: text("executed_by").notNull(), // "agent:auto" or "reviewer:<name>"
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // THE duplicate-refund guarantee: a second refund row for the same order cannot exist.
    uniqueIndex("refunds_order_id_unique").on(t.orderId),
    uniqueIndex("refunds_action_id_unique").on(t.actionId),
    check("refunds_amount_positive", sql`${t.amountCents} > 0`),
  ],
);

export const replacements = pgTable(
  "replacements",
  {
    id: serial("id").primaryKey(),
    orderId: integer("order_id")
      .notNull()
      .references(() => orders.id),
    actionId: integer("action_id")
      .notNull()
      .references(() => actions.id),
    items: jsonb("items").notNull(),
    executedBy: text("executed_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("replacements_order_id_unique").on(t.orderId)],
);

/** Append-only audit trail of every state change and every rejected attempt. */
export const auditEvents = pgTable(
  "audit_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    supportRequestId: integer("support_request_id").references(() => supportRequests.id),
    actionId: integer("action_id").references(() => actions.id),
    orderId: integer("order_id"),
    actor: text("actor").notNull(), // "agent", "system", "reviewer:<name>", "customer:<id>"
    event: text("event").notNull(),
    details: jsonb("details"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("audit_events_request_idx").on(t.supportRequestId)],
);

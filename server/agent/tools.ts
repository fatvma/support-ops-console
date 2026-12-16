/**
 * AGENT TOOLS
 *
 * Design rules:
 *  - The customer scope is bound server-side (ToolContext.customerId). No tool accepts a
 *    customer id, so the model cannot ask for another customer's data.
 *  - Every input is validated with zod before anything runs; invalid input → INVALID_INPUT.
 *  - Every output is projected through a zod schema (whitelist), so internal fields never
 *    leak to the model by accident.
 *  - Write tools only PROPOSE. Whether a proposal executes immediately or waits for a human
 *    is decided by server/domain/policy.ts, and every proposal is re-checked by
 *    server/domain/guardrails.ts. The model can't skip either.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { actions, orderItems, orders } from "../db/schema.js";
import { proposeAction, type AgentContext, type ProposeInput } from "../domain/actions.js";
import { DomainError } from "../domain/errors.js";
import { loadOwnedOrder } from "../domain/guardrails.js";

export interface ToolContext extends AgentContext {
  db: Db;
}

export type ToolOutcome =
  | { ok: true; data: Record<string, unknown>; terminal?: FinalDecision; escalation?: string }
  | { ok: false; errorCode: string; message: string };

export interface FinalDecision {
  outcome: "resolved" | "escalated" | "declined";
  customerReply: string;
  reasoning: string;
}

// ---------- input schemas (validation) ----------

const OrderId = z.number().int().positive().max(2_147_483_647);
const Reason = z.string().trim().min(3).max(1000);
const Review = {
  request_human_review: z.boolean(),
  concern: z.string().max(500),
};

const inputs = {
  list_my_orders: z.object({}).strict(),
  get_order_details: z.object({ order_id: OrderId }).strict(),
  propose_refund: z
    .object({ order_id: OrderId, amount_cents: z.number().int().positive(), reason: Reason, ...Review })
    .strict(),
  propose_cancellation: z.object({ order_id: OrderId, reason: Reason, ...Review }).strict(),
  propose_replacement: z
    .object({ order_id: OrderId, skus: z.array(z.string().min(1)).max(50), reason: Reason, ...Review })
    .strict(),
  escalate_to_human: z.object({ reason: Reason }).strict(),
  submit_final_decision: z
    .object({
      outcome: z.enum(["resolved", "escalated", "declined"]),
      customer_reply: z.string().trim().min(1).max(2000),
      reasoning_for_reviewer: z.string().trim().min(1).max(4000),
    })
    .strict(),
} as const;

export type ToolName = keyof typeof inputs;

// ---------- output schemas (data exposure whitelist) ----------

const OrderSummary = z.object({
  order_id: z.number(),
  status: z.string(),
  total_cents: z.number(),
  placed_at: z.string(),
  item_count: z.number(),
});

const OrderDetails = z.object({
  order_id: z.number(),
  status: z.string(),
  currency: z.string(),
  total_cents: z.number(),
  amount_paid_cents: z.number(),
  refunded_cents: z.number(),
  refundable_cents: z.number(),
  placed_at: z.string(),
  shipped_at: z.string().nullable(),
  delivered_at: z.string().nullable(),
  cancelled_at: z.string().nullable(),
  items: z.array(z.object({ sku: z.string(), name: z.string(), quantity: z.number(), unit_price_cents: z.number() })),
  existing_actions: z.array(z.object({ action_id: z.number(), type: z.string(), status: z.string() })),
});

// ---------- tool definitions (sent to the model) ----------

const reviewProps = {
  request_human_review: {
    type: "boolean",
    description:
      "Set true if anything about the request is unclear, unusual, or you are not confident. This can only make the action MORE conservative.",
  },
  concern: { type: "string", description: "If request_human_review is true, what the reviewer should look at. Otherwise empty string." },
} as const;

export const toolDefinitions: Anthropic.Beta.BetaTool[] = [
  {
    name: "list_my_orders",
    description:
      "List the orders belonging to the customer who sent this request (most recent first). Use when the customer does not give an order number or you need to identify which order they mean.",
    strict: true,
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
  },
  {
    name: "get_order_details",
    description:
      "Get full details of one of this customer's orders: status, amounts paid/refunded, items, and any refund/cancellation/replacement actions already proposed or executed. Returns ORDER_NOT_FOUND if the order does not exist or does not belong to this customer.",
    strict: true,
    input_schema: {
      type: "object",
      properties: { order_id: { type: "integer", description: "Order number, e.g. 1043" } },
      required: ["order_id"],
      additionalProperties: false,
    },
  },
  {
    name: "propose_refund",
    description:
      "Propose a refund for a shipped or delivered order. The backend validates it (amount <= amount paid, not previously refunded, order not cancelled) and decides by policy whether it executes now or waits for human approval. The result tells you which happened.",
    strict: true,
    input_schema: {
      type: "object",
      properties: {
        order_id: { type: "integer" },
        amount_cents: { type: "integer", description: "Amount to refund in cents. Normally the full refundable amount." },
        reason: { type: "string", description: "Why this refund is justified, citing what the customer said." },
        ...reviewProps,
      },
      required: ["order_id", "amount_cents", "reason", "request_human_review", "concern"],
      additionalProperties: false,
    },
  },
  {
    name: "propose_cancellation",
    description:
      "Propose cancelling an order that has not shipped. The backend refuses shipped/delivered/cancelled orders and decides by policy whether it executes now or needs human approval.",
    strict: true,
    input_schema: {
      type: "object",
      properties: { order_id: { type: "integer" }, reason: { type: "string" }, ...reviewProps },
      required: ["order_id", "reason", "request_human_review", "concern"],
      additionalProperties: false,
    },
  },
  {
    name: "propose_replacement",
    description:
      "Propose sending replacement items for a delivered order (e.g. arrived damaged). Always requires human approval. Pass the SKUs to replace, or an empty list to replace every item.",
    strict: true,
    input_schema: {
      type: "object",
      properties: {
        order_id: { type: "integer" },
        skus: { type: "array", items: { type: "string" } },
        reason: { type: "string" },
        ...reviewProps,
      },
      required: ["order_id", "skus", "reason", "request_human_review", "concern"],
      additionalProperties: false,
    },
  },
  {
    name: "escalate_to_human",
    description:
      "Flag this request for a human reviewer without proposing a specific action (ambiguous request, policy exception, suspected fraud, angry customer, anything you cannot handle with the other tools).",
    strict: true,
    input_schema: {
      type: "object",
      properties: { reason: { type: "string" } },
      required: ["reason"],
      additionalProperties: false,
    },
  },
  {
    name: "submit_final_decision",
    description:
      "Finish handling the request. Call exactly once, as your last step. outcome: 'resolved' (action executed or question answered), 'escalated' (waiting on a human), 'declined' (the request cannot be fulfilled under store rules).",
    strict: true,
    input_schema: {
      type: "object",
      properties: {
        outcome: { type: "string", enum: ["resolved", "escalated", "declined"] },
        customer_reply: { type: "string", description: "Message to send to the customer. Do not promise anything still awaiting approval." },
        reasoning_for_reviewer: {
          type: "string",
          description: "Concise explanation for the human support reviewer: what you checked, what you decided and why.",
        },
      },
      required: ["outcome", "customer_reply", "reasoning_for_reviewer"],
      additionalProperties: false,
    },
  },
];

// ---------- handlers ----------

const iso = (d: Date | null) => (d ? d.toISOString() : null);

async function orderDetails(ctx: ToolContext, orderId: number) {
  const order = await loadOwnedOrder(ctx.db, orderId, ctx.customerId); // ownership guardrail
  const items = await ctx.db.select().from(orderItems).where(eq(orderItems.orderId, order.id));
  const acts = await ctx.db
    .select({ id: actions.id, type: actions.type, status: actions.status })
    .from(actions)
    .where(eq(actions.orderId, order.id));
  return OrderDetails.parse({
    order_id: order.id,
    status: order.status,
    currency: order.currency,
    total_cents: order.totalCents,
    amount_paid_cents: order.amountPaidCents,
    refunded_cents: order.refundedCents,
    refundable_cents: order.status === "cancelled" || order.refundedCents > 0 ? 0 : order.amountPaidCents,
    placed_at: order.placedAt.toISOString(),
    shipped_at: iso(order.shippedAt),
    delivered_at: iso(order.deliveredAt),
    cancelled_at: iso(order.cancelledAt),
    items: items.map((i) => ({ sku: i.sku, name: i.name, quantity: i.quantity, unit_price_cents: i.unitPriceCents })),
    existing_actions: acts.map((a) => ({ action_id: a.id, type: a.type, status: a.status })),
  });
}

async function propose(ctx: ToolContext, input: ProposeInput) {
  const r = await proposeAction(ctx.db, ctx, input);
  return {
    action_id: r.actionId,
    status: r.status,
    requires_human_approval: r.requiresApproval,
    policy: r.approvalReason,
    ...(r.result ? { result: r.result } : {}),
    note:
      r.status === "executed"
        ? "The action has been executed."
        : "The action has NOT been executed. It is queued for a human reviewer; tell the customer it is under review.",
  };
}

export async function executeTool(ctx: ToolContext, name: string, rawInput: unknown): Promise<ToolOutcome> {
  if (!(name in inputs)) {
    return { ok: false, errorCode: "UNKNOWN_TOOL", message: `Unknown tool ${name}` };
  }
  const parsed = inputs[name as ToolName].safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      errorCode: "INVALID_INPUT",
      message: `Invalid input for ${name}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"} ${i.message}`).join("; ")}`,
    };
  }
  const input = parsed.data as Record<string, unknown>;

  try {
    switch (name as ToolName) {
      case "list_my_orders": {
        const rows = await ctx.db
          .select()
          .from(orders)
          .where(eq(orders.customerId, ctx.customerId))
          .orderBy(desc(orders.placedAt))
          .limit(20);
        const counts = await Promise.all(
          rows.map((o) => ctx.db.select({ id: orderItems.id }).from(orderItems).where(eq(orderItems.orderId, o.id))),
        );
        return {
          ok: true,
          data: {
            orders: rows.map((o, i) =>
              OrderSummary.parse({
                order_id: o.id,
                status: o.status,
                total_cents: o.totalCents,
                placed_at: o.placedAt.toISOString(),
                item_count: counts[i]!.length,
              }),
            ),
          },
        };
      }
      case "get_order_details":
        return { ok: true, data: await orderDetails(ctx, input.order_id as number) };
      case "propose_refund":
        return {
          ok: true,
          data: await propose(ctx, {
            type: "refund",
            orderId: input.order_id as number,
            amountCents: input.amount_cents as number,
            reason: input.reason as string,
            requestHumanReview: input.request_human_review as boolean,
            concern: input.concern as string,
          }),
        };
      case "propose_cancellation":
        return {
          ok: true,
          data: await propose(ctx, {
            type: "cancel",
            orderId: input.order_id as number,
            reason: input.reason as string,
            requestHumanReview: input.request_human_review as boolean,
            concern: input.concern as string,
          }),
        };
      case "propose_replacement":
        return {
          ok: true,
          data: await propose(ctx, {
            type: "replacement",
            orderId: input.order_id as number,
            skus: input.skus as string[],
            reason: input.reason as string,
            requestHumanReview: input.request_human_review as boolean,
            concern: input.concern as string,
          }),
        };
      case "escalate_to_human":
        return {
          ok: true,
          data: { escalated: true, note: "A human reviewer will look at this request." },
          escalation: input.reason as string,
        };
      case "submit_final_decision":
        return {
          ok: true,
          data: { recorded: true },
          terminal: {
            outcome: input.outcome as FinalDecision["outcome"],
            customerReply: input.customer_reply as string,
            reasoning: input.reasoning_for_reviewer as string,
          },
        };
    }
  } catch (e) {
    if (e instanceof DomainError) return { ok: false, errorCode: e.code, message: e.message };
    throw e;
  }
}


/**
 * ACTION SERVICE — the only code that mutates orders, refunds and replacements.
 *
 * Concurrency strategy (see ARCHITECTURE.md §4):
 *  - Every state-changing path runs in ONE database transaction.
 *  - The order row is locked with SELECT ... FOR UPDATE before guardrails are evaluated,
 *    so two writers on the same order are serialized by PostgreSQL and the second one
 *    sees the first one's committed result (e.g. refunded_cents > 0 → ALREADY_REFUNDED).
 *  - Approval is a conditional state transition:
 *        UPDATE actions ... WHERE id = $1 AND status = 'pending_approval' RETURNING *
 *    A second concurrent approver blocks on the row lock, then re-evaluates the WHERE
 *    clause against the committed row, matches zero rows, and gets ACTION_ALREADY_DECIDED.
 *  - Unique constraints (refunds_order_id_unique, actions_one_open_per_order, ...) and the
 *    orders_refund_le_paid CHECK are backstops in case any of the above were ever bypassed.
 */
import { and, eq, sql } from "drizzle-orm";
import type { Db, DbOrTx, Tx } from "../db/client.js";
import { actions, auditEvents, orderItems, orders, refunds, replacements, supportRequests } from "../db/schema.js";
import { DomainError, isDomainError, pgConstraint } from "./errors.js";
import {
  assertCancelAllowed,
  assertRefundAllowed,
  assertReplacementAllowed,
  loadOwnedOrder,
  type Order,
} from "./guardrails.js";
import { evaluateApprovalPolicy, type ProposedAction } from "./policy.js";

export type Action = typeof actions.$inferSelect;

export interface AgentContext {
  supportRequestId: number;
  /** Authenticated customer — comes from the request record, never from the LLM. */
  customerId: number;
  agentRunId: number | null;
}

export type ProposeInput =
  | { type: "refund"; orderId: number; amountCents: number; reason: string; requestHumanReview: boolean; concern?: string }
  | { type: "cancel"; orderId: number; reason: string; requestHumanReview: boolean; concern?: string }
  | { type: "replacement"; orderId: number; skus: string[]; reason: string; requestHumanReview: boolean; concern?: string };

export interface ProposeResult {
  actionId: number;
  status: "executed" | "pending_approval";
  requiresApproval: boolean;
  approvalReason: string;
  result?: Record<string, unknown>;
}

/** Translate constraint violations from the DB backstops into domain errors. */
export function toDomainError(e: unknown): DomainError | null {
  if (isDomainError(e)) return e;
  const pg = pgConstraint(e);
  if (!pg) return null;
  switch (pg.constraint) {
    case "refunds_order_id_unique":
      return new DomainError("ALREADY_REFUNDED", "This order has already been refunded (database constraint).");
    case "orders_refund_le_paid":
      return new DomainError("REFUND_EXCEEDS_PAYMENT", "Refund would exceed the amount paid (database constraint).");
    case "replacements_order_id_unique":
      return new DomainError("ALREADY_REPLACED", "A replacement already exists for this order (database constraint).");
    case "actions_one_open_per_order":
      return new DomainError(
        "ACTION_ALREADY_PENDING_FOR_ORDER",
        "An action of this type is already awaiting human review for this order.",
      );
    case "actions_one_per_request":
      return new DomainError("ACTION_ALREADY_PROPOSED", "An action has already been proposed for this support request.");
    default:
      return null;
  }
}

export async function audit(
  db: DbOrTx,
  e: {
    supportRequestId?: number | null;
    actionId?: number | null;
    orderId?: number | null;
    actor: string;
    event: string;
    details?: unknown;
  },
) {
  await db.insert(auditEvents).values({
    supportRequestId: e.supportRequestId ?? null,
    actionId: e.actionId ?? null,
    orderId: e.orderId ?? null,
    actor: e.actor,
    event: e.event,
    details: (e.details ?? null) as never,
  });
}

async function runGuardrails(tx: DbOrTx, order: Order, action: Action | ProposeInput) {
  switch (action.type) {
    case "refund": {
      const amount = "amountCents" in action ? action.amountCents : (action.params as { amountCents: number }).amountCents;
      assertRefundAllowed(order, amount);
      return;
    }
    case "cancel":
      assertCancelAllowed(order);
      return;
    case "replacement":
      await assertReplacementAllowed(tx, order);
      return;
  }
}

/**
 * Called by the agent's propose_* tools. Guardrails → policy → persist → (maybe) execute,
 * all inside one transaction holding the order row lock.
 */
export async function proposeAction(db: Db, ctx: AgentContext, input: ProposeInput): Promise<ProposeResult> {
  try {
    return await db.transaction(async (tx) => {
      const order = await loadOwnedOrder(tx, input.orderId, ctx.customerId, { lock: true });
      await runGuardrails(tx, order, input);

      let params: Record<string, unknown> = {};
      if (input.type === "refund") params = { amountCents: input.amountCents };
      if (input.type === "replacement") params = { items: await resolveReplacementItems(tx, order.id, input.skus) };

      const [existingForRequest] = await tx
        .select({ id: actions.id })
        .from(actions)
        .where(eq(actions.supportRequestId, ctx.supportRequestId));
      if (existingForRequest) {
        throw new DomainError("ACTION_ALREADY_PROPOSED", "An action has already been proposed for this support request.");
      }
      const [pendingForOrder] = await tx
        .select({ id: actions.id })
        .from(actions)
        .where(and(eq(actions.orderId, order.id), eq(actions.type, input.type), eq(actions.status, "pending_approval")));
      if (pendingForOrder) {
        throw new DomainError(
          "ACTION_ALREADY_PENDING_FOR_ORDER",
          `A ${input.type} for order ${order.id} is already awaiting human review (action #${pendingForOrder.id}).`,
          { existingActionId: pendingForOrder.id },
        );
      }

      const proposed: ProposedAction =
        input.type === "refund" ? { type: "refund", amountCents: input.amountCents } : { type: input.type };
      const decision = evaluateApprovalPolicy(proposed, order, {
        requestHumanReview: input.requestHumanReview,
        agentConcern: input.concern,
      });

      const [action] = await tx
        .insert(actions)
        .values({
          supportRequestId: ctx.supportRequestId,
          agentRunId: ctx.agentRunId,
          orderId: order.id,
          type: input.type,
          params,
          reason: input.reason,
          status: "pending_approval",
          requiresApproval: decision.requiresApproval,
          approvalReason: decision.reason,
        })
        .returning();

      await audit(tx, {
        supportRequestId: ctx.supportRequestId,
        actionId: action!.id,
        orderId: order.id,
        actor: "agent",
        event: "action.proposed",
        details: { type: input.type, params, requiresApproval: decision.requiresApproval, policy: decision.reason },
      });

      if (decision.requiresApproval) {
        return {
          actionId: action!.id,
          status: "pending_approval" as const,
          requiresApproval: true,
          approvalReason: decision.reason,
        };
      }

      const result = await executeActionInTx(tx, action!, ctx.customerId, "agent:auto");
      return {
        actionId: action!.id,
        status: "executed" as const,
        requiresApproval: false,
        approvalReason: decision.reason,
        result,
      };
    });
  } catch (e) {
    const de = toDomainError(e);
    if (de) {
      await audit(db, {
        supportRequestId: ctx.supportRequestId,
        orderId: input.orderId,
        actor: "agent",
        event: "guardrail.blocked",
        details: { code: de.code, message: de.message, input },
      });
      throw de;
    }
    throw e;
  }
}

async function resolveReplacementItems(tx: DbOrTx, orderId: number, skus: string[]) {
  const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId));
  const wanted = skus.length > 0 ? skus : items.map((i) => i.sku);
  const out = wanted.map((sku) => {
    const item = items.find((i) => i.sku === sku);
    if (!item) {
      throw new DomainError("INVALID_INPUT", `SKU ${sku} is not part of order ${orderId}.`, { sku });
    }
    return { sku: item.sku, name: item.name, quantity: item.quantity };
  });
  return out;
}

/**
 * Executes an action. MUST be called inside a transaction. Re-loads and locks the order
 * and re-runs the guardrails against the CURRENT state, because the world may have changed
 * since the action was proposed (order shipped, another refund executed, ...).
 */
export async function executeActionInTx(
  tx: Tx,
  action: Action,
  customerId: number,
  executedBy: string,
): Promise<Record<string, unknown>> {
  const order = await loadOwnedOrder(tx, action.orderId, customerId, { lock: true });
  await runGuardrails(tx, order, action);

  let result: Record<string, unknown>;
  switch (action.type) {
    case "refund": {
      const { amountCents } = action.params as { amountCents: number };
      const [refund] = await tx
        .insert(refunds)
        .values({ orderId: order.id, actionId: action.id, amountCents, reason: action.reason, executedBy })
        .returning();
      await tx
        .update(orders)
        .set({ refundedCents: sql`${orders.refundedCents} + ${amountCents}`, updatedAt: new Date() })
        .where(eq(orders.id, order.id));
      result = { refundId: refund!.id, amountCents, orderId: order.id };
      break;
    }
    case "cancel": {
      // Conditional transition: only succeeds if the order is still unshipped.
      const updated = await tx
        .update(orders)
        .set({ status: "cancelled", cancelledAt: new Date(), updatedAt: new Date() })
        .where(and(eq(orders.id, order.id), sql`${orders.status} in ('pending','processing')`))
        .returning({ id: orders.id });
      if (updated.length === 0) {
        throw new DomainError("ORDER_ALREADY_SHIPPED", `Order ${order.id} can no longer be cancelled.`);
      }
      result = { orderId: order.id, previousStatus: order.status, newStatus: "cancelled" };
      break;
    }
    case "replacement": {
      const { items } = action.params as { items: unknown[] };
      const [rep] = await tx
        .insert(replacements)
        .values({ orderId: order.id, actionId: action.id, items, executedBy })
        .returning();
      result = { replacementId: rep!.id, orderId: order.id, items };
      break;
    }
  }

  await tx
    .update(actions)
    .set({ status: "executed", executedAt: new Date(), result, updatedAt: new Date(), version: sql`${actions.version} + 1` })
    .where(eq(actions.id, action.id));
  await audit(tx, {
    supportRequestId: action.supportRequestId,
    actionId: action.id,
    orderId: order.id,
    actor: executedBy,
    event: "action.executed",
    details: result,
  });
  return result;
}

export type DecisionOutcome =
  | { outcome: "executed"; action: Action }
  | { outcome: "failed"; action: Action; error: { code: string; message: string } }
  | { outcome: "rejected"; action: Action };

/**
 * Human approval. Approval and execution are ONE transaction:
 *  1. claim: conditional UPDATE from pending_approval (row lock; losers match 0 rows)
 *  2. execute inside a SAVEPOINT; on guardrail failure the action is marked `failed`
 *     (nothing was executed) and that outcome is committed.
 * The losing concurrent approver receives ACTION_ALREADY_DECIDED with the current state.
 */
export async function approveAction(db: Db, actionId: number, reviewer: string, note?: string): Promise<DecisionOutcome> {
  const res = await db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(actions)
      .set({
        decidedBy: reviewer,
        decidedAt: new Date(),
        decisionNote: note ?? null,
        updatedAt: new Date(),
        version: sql`${actions.version} + 1`,
      })
      .where(and(eq(actions.id, actionId), eq(actions.status, "pending_approval")))
      .returning();
    if (!claimed) return null;

    const [request] = await tx
      .select()
      .from(supportRequests)
      .where(eq(supportRequests.id, claimed.supportRequestId));
    await audit(tx, {
      supportRequestId: claimed.supportRequestId,
      actionId,
      orderId: claimed.orderId,
      actor: `reviewer:${reviewer}`,
      event: "action.approved",
      details: { note },
    });

    try {
      await tx.transaction((sp) => executeActionInTx(sp, claimed, request!.customerId, `reviewer:${reviewer}`));
      await setRequestStatus(tx, claimed.supportRequestId, "approved");
      const [fresh] = await tx.select().from(actions).where(eq(actions.id, actionId));
      return { outcome: "executed" as const, action: fresh! };
    } catch (e) {
      const de = toDomainError(e);
      if (!de) throw e; // unexpected → whole transaction rolls back, action stays pending
      const [failed] = await tx
        .update(actions)
        .set({ status: "failed", error: de.message, result: { code: de.code }, updatedAt: new Date() })
        .where(eq(actions.id, actionId))
        .returning();
      await setRequestStatus(tx, claimed.supportRequestId, "failed");
      await audit(tx, {
        supportRequestId: claimed.supportRequestId,
        actionId,
        orderId: claimed.orderId,
        actor: `reviewer:${reviewer}`,
        event: "action.execution_blocked",
        details: { code: de.code, message: de.message },
      });
      return { outcome: "failed" as const, action: failed!, error: { code: de.code, message: de.message } };
    }
  });
  if (res) return res;
  throw await decidedConflict(db, actionId, reviewer, "approve");
}

export async function rejectAction(db: Db, actionId: number, reviewer: string, note?: string): Promise<DecisionOutcome> {
  const res = await db.transaction(async (tx) => {
    const [rejected] = await tx
      .update(actions)
      .set({
        status: "rejected",
        decidedBy: reviewer,
        decidedAt: new Date(),
        decisionNote: note ?? null,
        updatedAt: new Date(),
        version: sql`${actions.version} + 1`,
      })
      .where(and(eq(actions.id, actionId), eq(actions.status, "pending_approval")))
      .returning();
    if (!rejected) return null;
    await setRequestStatus(tx, rejected.supportRequestId, "rejected");
    await audit(tx, {
      supportRequestId: rejected.supportRequestId,
      actionId,
      orderId: rejected.orderId,
      actor: `reviewer:${reviewer}`,
      event: "action.rejected",
      details: { note },
    });
    return { outcome: "rejected" as const, action: rejected };
  });
  if (res) return res;
  throw await decidedConflict(db, actionId, reviewer, "reject");
}

async function decidedConflict(db: Db, actionId: number, reviewer: string, attempted: string) {
  const [current] = await db.select().from(actions).where(eq(actions.id, actionId));
  if (!current) return new DomainError("ACTION_NOT_FOUND", `Action ${actionId} not found.`);
  await audit(db, {
    supportRequestId: current.supportRequestId,
    actionId,
    orderId: current.orderId,
    actor: `reviewer:${reviewer}`,
    event: "action.decision_conflict",
    details: { attempted, currentStatus: current.status, decidedBy: current.decidedBy },
  });
  return new DomainError(
    "ACTION_ALREADY_DECIDED",
    `This action was already ${current.status === "pending_approval" ? "claimed" : current.status.replace("_", " ")}${
      current.decidedBy ? ` by ${current.decidedBy}` : ""
    }. No further changes were made.`,
    { action: current },
  );
}

export async function setRequestStatus(
  db: DbOrTx,
  id: number,
  status: (typeof supportRequests.$inferSelect)["status"],
  extra: Partial<typeof supportRequests.$inferInsert> = {},
) {
  await db
    .update(supportRequests)
    .set({ status, updatedAt: new Date(), ...extra })
    .where(eq(supportRequests.id, id));
}

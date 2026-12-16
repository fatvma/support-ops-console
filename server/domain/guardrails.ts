/**
 * GUARDRAILS — hard business rules, enforced in application code.
 *
 * These functions are the single place where "is this action allowed at all?" is decided.
 * They are called:
 *   1. when the agent proposes an action   (server/domain/actions.ts → proposeAction)
 *   2. again at execution time, under a row lock on the order
 *                                           (server/domain/actions.ts → executeActionInTx)
 * so a rule can never be bypassed by the LLM, by a stale proposal, or by a race.
 *
 * Nothing the LLM writes can change these outcomes: they read the order row from the
 * database and the customer id from the authenticated request, never from model output.
 *
 * The database adds constraint backstops for the most critical rules
 * (see server/db/schema.ts: refunds_order_id_unique, orders_refund_le_paid).
 */
import { and, eq, sql } from "drizzle-orm";
import type { DbOrTx } from "../db/client.js";
import { orders, replacements } from "../db/schema.js";
import { DomainError } from "./errors.js";

export type Order = typeof orders.$inferSelect;

/**
 * Ownership guardrail. Loads an order ONLY if it belongs to `customerId`.
 * Missing, hallucinated, and other-customer orders all produce the same ORDER_NOT_FOUND,
 * so the agent cannot even learn that someone else's order exists.
 * With `lock: true` the row is locked (SELECT ... FOR UPDATE) until the transaction ends.
 */
export async function loadOwnedOrder(
  db: DbOrTx,
  orderId: number,
  customerId: number,
  opts: { lock?: boolean } = {},
): Promise<Order> {
  if (!Number.isSafeInteger(orderId) || orderId <= 0 || orderId > 2_147_483_647) {
    throw new DomainError("ORDER_NOT_FOUND", `Order ${orderId} not found for this customer.`);
  }
  const q = db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.customerId, customerId)));
  const [order] = opts.lock ? await q.for("update") : await q;
  if (!order) {
    throw new DomainError("ORDER_NOT_FOUND", `Order ${orderId} not found for this customer.`, {
      orderId,
    });
  }
  return order;
}

/** Refund rules: not cancelled, shipped/delivered, never refunded before, 0 < amount <= paid. */
export function assertRefundAllowed(order: Order, amountCents: number): void {
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new DomainError("REFUND_INVALID_AMOUNT", "Refund amount must be a positive integer number of cents.", {
      amountCents,
    });
  }
  if (order.status === "cancelled") {
    throw new DomainError(
      "ORDER_CANCELLED",
      `Order ${order.id} is cancelled; its payment was voided, so there is nothing to refund.`,
    );
  }
  if (order.refundedCents > 0) {
    throw new DomainError(
      "ALREADY_REFUNDED",
      `Order ${order.id} has already been refunded (${order.refundedCents} cents). Only one refund per order is allowed.`,
      { refundedCents: order.refundedCents },
    );
  }
  if (order.status === "pending" || order.status === "processing") {
    throw new DomainError(
      "ORDER_NOT_SHIPPED",
      `Order ${order.id} has not shipped yet; it should be cancelled rather than refunded.`,
    );
  }
  if (amountCents > order.amountPaidCents) {
    throw new DomainError(
      "REFUND_EXCEEDS_PAYMENT",
      `Refund of ${amountCents} cents exceeds the ${order.amountPaidCents} cents paid for order ${order.id}.`,
      { amountCents, amountPaidCents: order.amountPaidCents },
    );
  }
}

/** Cancellation rule: only orders that have not shipped (pending / processing). */
export function assertCancelAllowed(order: Order): void {
  if (order.status === "cancelled") {
    throw new DomainError("ORDER_CANCELLED", `Order ${order.id} is already cancelled.`);
  }
  if (order.status === "shipped" || order.status === "delivered") {
    throw new DomainError(
      "ORDER_ALREADY_SHIPPED",
      `Order ${order.id} has already ${order.status === "shipped" ? "shipped" : "been delivered"} and cannot be cancelled.`,
      { status: order.status },
    );
  }
}

/** Replacement rule: delivered orders only, at most one replacement per order. */
export async function assertReplacementAllowed(db: DbOrTx, order: Order): Promise<void> {
  if (order.status !== "delivered") {
    throw new DomainError(
      "ORDER_NOT_DELIVERED",
      `Order ${order.id} is ${order.status}; replacements are only for delivered orders.`,
    );
  }
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(replacements)
    .where(eq(replacements.orderId, order.id));
  if ((row?.n ?? 0) > 0) {
    throw new DomainError("ALREADY_REPLACED", `A replacement has already been sent for order ${order.id}.`);
  }
}

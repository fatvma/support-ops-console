/**
 * APPROVAL POLICY — the agent boundary.
 *
 * Decides whether an action that has PASSED the guardrails may execute autonomously
 * or must wait for a human. This is plain code; the LLM cannot influence it except
 * to make it stricter (requestHumanReview = true always escalates).
 *
 * Store principle: a wrong refund/cancellation is far worse than an extra escalation,
 * so autonomy is limited to low-value, low-ambiguity cases:
 *   - cancel:      autonomous only while the order is still `pending` (not yet in fulfilment)
 *   - refund:      autonomous only for delivered orders and amount <= AUTO_REFUND_LIMIT_CENTS
 *   - replacement: always requires a human (physical goods leave the warehouse)
 */
import { config } from "../config.js";
import type { Order } from "./guardrails.js";

export type ProposedAction =
  | { type: "refund"; amountCents: number }
  | { type: "cancel" }
  | { type: "replacement" };

export interface ApprovalDecision {
  requiresApproval: boolean;
  reason: string;
}

export function evaluateApprovalPolicy(
  action: ProposedAction,
  order: Order,
  opts: { requestHumanReview: boolean; agentConcern?: string; autoRefundLimitCents?: number },
): ApprovalDecision {
  const limit = opts.autoRefundLimitCents ?? config.AUTO_REFUND_LIMIT_CENTS;
  const reasons: string[] = [];

  if (opts.requestHumanReview) {
    reasons.push(`Agent requested human review${opts.agentConcern ? `: ${opts.agentConcern}` : ""}`);
  }

  switch (action.type) {
    case "refund":
      if (action.amountCents > limit) {
        reasons.push(`Refund ${fmt(action.amountCents)} exceeds the auto-approval limit of ${fmt(limit)}`);
      }
      if (order.status !== "delivered") {
        reasons.push(`Order is ${order.status}, not delivered`);
      }
      break;
    case "cancel":
      if (order.status !== "pending") {
        reasons.push(`Order is already ${order.status} in the warehouse; cancellation needs confirmation`);
      }
      break;
    case "replacement":
      reasons.push("Replacements always require human approval");
      break;
  }

  return reasons.length > 0
    ? { requiresApproval: true, reason: reasons.join("; ") }
    : { requiresApproval: false, reason: "Within autonomous policy limits" };
}

export const fmt = (cents: number) => `$${(cents / 100).toFixed(2)}`;

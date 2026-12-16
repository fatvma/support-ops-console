/**
 * Typed business-rule failures. These are returned to the LLM as tool errors and to
 * HTTP clients as 4xx responses. Codes are stable so they can be asserted in tests
 * and queried in tool_calls.error_code.
 */
export type DomainErrorCode =
  | "INVALID_INPUT"
  | "ORDER_NOT_FOUND" // also used for orders owned by someone else (no existence leak)
  | "REFUND_EXCEEDS_PAYMENT"
  | "REFUND_INVALID_AMOUNT"
  | "ALREADY_REFUNDED"
  | "ORDER_CANCELLED"
  | "ORDER_ALREADY_SHIPPED"
  | "ORDER_NOT_DELIVERED"
  | "ORDER_NOT_SHIPPED"
  | "ALREADY_REPLACED"
  | "ACTION_ALREADY_PROPOSED"
  | "ACTION_ALREADY_PENDING_FOR_ORDER"
  | "ACTION_NOT_FOUND"
  | "ACTION_ALREADY_DECIDED"
  | "REQUEST_NOT_FOUND";

export class DomainError extends Error {
  constructor(
    public readonly code: DomainErrorCode,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "DomainError";
  }
}

export const isDomainError = (e: unknown): e is DomainError => e instanceof DomainError;

/** Postgres unique_violation / check_violation detection (constraint backstops). */
export function pgConstraint(e: unknown): { code: string; constraint?: string } | null {
  let cur: unknown = e;
  // drizzle wraps driver errors in `cause`
  for (let i = 0; i < 3 && cur && typeof cur === "object"; i++) {
    const c = cur as { code?: unknown; constraint_name?: string; cause?: unknown };
    if (c.code === "23505" || c.code === "23514") {
      return { code: c.code, constraint: c.constraint_name };
    }
    cur = c.cause;
  }
  return null;
}

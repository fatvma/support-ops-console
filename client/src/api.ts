export type RequestStatus =
  | "received" | "processing" | "resolved" | "declined" | "escalated" | "approved" | "rejected" | "failed" | "closed";
export type ActionStatus = "pending_approval" | "executed" | "rejected" | "failed";

export interface QueueRow {
  id: number;
  message: string;
  status: RequestStatus;
  decision: string | null;
  escalationReason: string | null;
  createdAt: string;
  updatedAt: string;
  customerId: number;
  customerName: string;
  actionId: number | null;
  actionType: "refund" | "cancel" | "replacement" | null;
  actionStatus: ActionStatus | null;
  actionOrderId: number | null;
  actionParams: { amountCents?: number; items?: { sku: string; name: string; quantity: number }[] } | null;
  actionDecidedBy: string | null;
  blockedToolCalls: number;
}

export interface Action {
  id: number;
  supportRequestId: number;
  orderId: number;
  type: "refund" | "cancel" | "replacement";
  params: { amountCents?: number; items?: { sku: string; name: string; quantity: number }[] };
  reason: string;
  status: ActionStatus;
  requiresApproval: boolean;
  approvalReason: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  executedAt: string | null;
  result: Record<string, unknown> | null;
  error: string | null;
  version: number;
  createdAt: string;
}

export interface OrderDetail {
  id: number;
  customerId: number;
  status: "pending" | "processing" | "shipped" | "delivered" | "cancelled";
  currency: string;
  totalCents: number;
  amountPaidCents: number;
  refundedCents: number;
  placedAt: string;
  shippedAt: string | null;
  deliveredAt: string | null;
  cancelledAt: string | null;
  items: { id: number; sku: string; name: string; quantity: number; unitPriceCents: number }[];
  refunds: { id: number; amountCents: number; executedBy: string; createdAt: string; actionId: number }[];
  otherActions: Action[];
}

export interface ToolCall {
  id: number;
  agentRunId: number;
  seq: number;
  iteration: number;
  toolName: string;
  input: Record<string, unknown>;
  output: Record<string, unknown> | null;
  isError: boolean;
  errorCode: string | null;
  durationMs: number | null;
  createdAt: string;
}

export interface RequestDetail {
  request: {
    id: number;
    customerId: number;
    message: string;
    status: RequestStatus;
    decision: string | null;
    escalationReason: string | null;
    customerReply: string | null;
    createdAt: string;
    updatedAt: string;
  };
  customer: { id: number; name: string; email: string; orderCount: number };
  action: Action | null;
  orders: OrderDetail[];
  runs: {
    id: number;
    model: string;
    status: "running" | "completed" | "failed";
    decision: string | null;
    reasoning: string | null;
    iterations: number;
    inputTokens: number;
    outputTokens: number;
    error: string | null;
    startedAt: string;
    finishedAt: string | null;
    notes: { turn: number; kind: "thinking" | "text"; text: string }[];
  }[];
  toolCalls: ToolCall[];
  events: { id: number; actor: string; event: string; details: unknown; createdAt: string }[];
}

export interface Customer {
  id: number;
  name: string;
  email: string;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public body: Record<string, unknown>,
  ) {
    super(message);
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = (body as { error?: { code?: string; message?: string } }).error ?? {};
    throw new ApiError(res.status, err.code ?? "ERROR", err.message ?? res.statusText, (body as { error?: Record<string, unknown> }).error ?? {});
  }
  return body as T;
}

export const api = {
  queue: () => call<QueueRow[]>("/api/support-requests"),
  detail: (id: number) => call<RequestDetail>(`/api/support-requests/${id}`),
  customers: () => call<Customer[]>("/api/customers"),
  config: () => call<{ demoMode: boolean; agentAvailable: boolean; autoRefundLimitCents: number }>("/api/config"),
  /** Demo-only; returns refusals as data (they are an expected outcome, not an app error). */
  manualProposal: async (body: Record<string, unknown>) => {
    const res = await fetch("/api/demo/proposals", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { ok: res.ok, body: (await res.json()) as Record<string, any> };
  },
  customerOrders: (id: number) => call<OrderDetail[]>(`/api/customers/${id}/orders`),
  submit: (customerId: number, message: string) =>
    call<{ id: number }>("/api/support-requests", { method: "POST", body: JSON.stringify({ customerId, message }) }),
  decide: (actionId: number, decision: "approve" | "reject", reviewer: string, note: string) =>
    call<{ outcome: "executed" | "failed" | "rejected"; action: Action; error?: { code: string; message: string } }>(
      `/api/actions/${actionId}/${decision}`,
      { method: "POST", headers: { "x-reviewer": reviewer }, body: JSON.stringify({ note: note || undefined }) },
    ),
  close: (requestId: number, reviewer: string, note: string) =>
    call(`/api/support-requests/${requestId}/close`, {
      method: "POST",
      headers: { "x-reviewer": reviewer },
      body: JSON.stringify({ note: note || undefined }),
    }),
};

export const money = (cents: number | undefined | null) =>
  cents == null ? "—" : `$${(cents / 100).toFixed(2)}`;

export const ago = (iso: string) => {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};

export const time = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "—");

export function describeAction(a: { type: string; params: Action["params"] | null; orderId: number }) {
  if (a.type === "refund") return `Refund ${money(a.params?.amountCents)} on order #${a.orderId}`;
  if (a.type === "cancel") return `Cancel order #${a.orderId}`;
  const items = a.params?.items?.map((i) => `${i.quantity}× ${i.name}`).join(", ");
  return `Replace ${items || "items"} on order #${a.orderId}`;
}

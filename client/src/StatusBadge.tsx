import type { RequestStatus } from "./api";

const LABELS: Record<RequestStatus, [string, string]> = {
  received: ["Received", "neutral"],
  processing: ["Agent working…", "neutral"],
  resolved: ["Auto-resolved", "ok"],
  declined: ["Declined", "muted"],
  escalated: ["Needs review", "warn"],
  approved: ["Approved · executed", "ok"],
  rejected: ["Rejected", "muted"],
  failed: ["Approved · blocked", "bad"],
  closed: ["Closed", "muted"],
};

export function StatusBadge({ status }: { status: RequestStatus }) {
  const [label, tone] = LABELS[status] ?? [status, "neutral"];
  return <span className={`badge ${tone}`}>{label}</span>;
}

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ago, api, describeAction, type QueueRow } from "./api";
import { StatusBadge } from "./StatusBadge";

const FILTERS: { key: string; label: string; match: (r: QueueRow) => boolean }[] = [
  { key: "review", label: "Needs review", match: (r) => r.status === "escalated" },
  { key: "processing", label: "In progress", match: (r) => r.status === "received" || r.status === "processing" },
  { key: "auto", label: "Auto-resolved", match: (r) => r.status === "resolved" },
  { key: "declined", label: "Declined", match: (r) => r.status === "declined" },
  { key: "decided", label: "Decided", match: (r) => ["approved", "rejected", "failed", "closed"].includes(r.status) },
  { key: "all", label: "All", match: () => true },
];

export function Queue({ selected, onSelect }: { selected: number | null; onSelect: (id: number) => void }) {
  const [filter, setFilter] = useState("review");
  const q = useQuery({ queryKey: ["queue"], queryFn: api.queue });
  const rows = q.data ?? [];
  const active = FILTERS.find((f) => f.key === filter)!;
  const visible = rows.filter(active.match);

  return (
    <section className="queue">
      <div className="filters">
        {FILTERS.map((f) => (
          <button key={f.key} className={f.key === filter ? "chip active" : "chip"} onClick={() => setFilter(f.key)}>
            {f.label} <span className="count">{rows.filter(f.match).length}</span>
          </button>
        ))}
      </div>
      {q.isError && <div className="banner error">Could not load the queue: {(q.error as Error).message}</div>}
      {q.isLoading && <div className="muted pad">Loading…</div>}
      {!q.isLoading && visible.length === 0 && <div className="muted pad">Nothing here.</div>}
      <ul className="rows">
        {visible.map((r) => (
          <li key={r.id} className={r.id === selected ? "row selected" : "row"} onClick={() => onSelect(r.id)}>
            <div className="row-head">
              <span className="rid">#{r.id}</span>
              <StatusBadge status={r.status} />
              <span className="muted small">{ago(r.createdAt)}</span>
            </div>
            <div className="row-customer">{r.customerName}</div>
            <div className="row-msg">“{r.message}”</div>
            {r.actionType && r.actionOrderId && (
              <div className="row-action">
                {describeAction({ type: r.actionType, params: r.actionParams, orderId: r.actionOrderId })}
                {r.actionStatus === "pending_approval" && <span className="pill warn">awaiting approval</span>}
                {r.actionStatus === "executed" && <span className="pill ok">executed</span>}
                {r.actionStatus === "rejected" && <span className="pill">rejected</span>}
                {r.actionStatus === "failed" && <span className="pill bad">blocked at execution</span>}
              </div>
            )}
            {r.status === "escalated" && r.escalationReason && <div className="row-reason">⚑ {r.escalationReason}</div>}
            {r.blockedToolCalls > 0 && (
              <div className="row-blocked">{r.blockedToolCalls} tool call(s) refused by guardrails/validation</div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

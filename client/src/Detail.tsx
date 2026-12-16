import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { type Action, ApiError, type OrderDetail, type RequestDetail, api, describeAction, money, time } from "./api";
import { StatusBadge } from "./StatusBadge";

type Notice = { tone: "ok" | "warn" | "bad"; text: string } | null;

export function Detail({ id, reviewer }: { id: number; reviewer: string }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["request", id], queryFn: () => api.detail(id) });
  const [notice, setNotice] = useState<Notice>(null);
  const [note, setNote] = useState("");
  const mine = useRef(false); // true while *this* reviewer's decision is in flight

  // Honest concurrent state: if the action is decided by someone else while this view is open,
  // say so explicitly instead of silently swapping the buttons out.
  const prevAction = useRef<Action | null>(null);
  useEffect(() => {
    const a = q.data?.action ?? null;
    const prev = prevAction.current;
    if (prev && a && prev.status === "pending_approval" && a.status !== "pending_approval" && !mine.current) {
      setNotice({
        tone: "warn",
        text: `While you were viewing, ${a.decidedBy ?? "another reviewer"} ${a.status === "rejected" ? "rejected" : "approved"} this action. It was handled once; there is nothing left for you to do.`,
      });
    }
    prevAction.current = a;
  }, [q.data?.action]);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["request", id] });
    void qc.invalidateQueries({ queryKey: ["queue"] });
  };

  const decide = useMutation({
    mutationFn: (d: "approve" | "reject") => {
      mine.current = true;
      return api.decide(q.data!.action!.id, d, reviewer, note);
    },
    onSuccess: (res) => {
      if (res.outcome === "executed") setNotice({ tone: "ok", text: `Approved and executed: ${describeAction(res.action)}.` });
      else if (res.outcome === "rejected") setNotice({ tone: "ok", text: "Rejected. Nothing was executed." });
      else
        setNotice({
          tone: "bad",
          text: `Approved, but execution was blocked by a guardrail re-check: ${res.error?.message}. Nothing was executed.`,
        });
      setNote("");
    },
    onError: (e) => {
      if (e instanceof ApiError && e.code === "ACTION_ALREADY_DECIDED") {
        setNotice({ tone: "warn", text: `${e.message} Your click did not execute anything. The view has been refreshed.` });
      } else {
        setNotice({ tone: "bad", text: `Request failed: ${(e as Error).message}` });
      }
    },
    onSettled: () => {
      refresh();
      setTimeout(() => (mine.current = false), 3000);
    },
  });

  const close = useMutation({
    mutationFn: () => api.close(id, reviewer, note),
    onSuccess: () => setNotice({ tone: "ok", text: "Escalation closed." }),
    onError: (e) => setNotice({ tone: "warn", text: (e as Error).message }),
    onSettled: refresh,
  });

  if (q.isLoading) return <section className="detail muted pad">Loading…</section>;
  if (q.isError || !q.data) return <section className="detail banner error">Could not load request: {(q.error as Error)?.message}</section>;
  const d = q.data;
  const run = d.runs[d.runs.length - 1];
  const actionOrder = d.action ? d.orders.find((o) => o.id === d.action!.orderId) : undefined;

  return (
    <section className="detail">
      <div className="detail-head">
        <h2>
          Request #{d.request.id} <StatusBadge status={d.request.status} />
        </h2>
        <div className="muted small">
          {d.customer.name} · {d.customer.email} · customer #{d.customer.id} · {d.customer.orderCount} orders · received{" "}
          {time(d.request.createdAt)}
        </div>
      </div>

      {notice && (
        <div className={`banner ${notice.tone}`}>
          {notice.text}
          <button className="link" onClick={() => setNotice(null)}>
            dismiss
          </button>
        </div>
      )}
      {q.isRefetchError && <div className="banner bad">Live refresh failed; the data below may be stale.</div>}

      <blockquote className="customer-msg">{d.request.message}</blockquote>

      {/* ---------- decision summary ---------- */}
      <div className="card">
        <h3>Agent decision</h3>
        {d.request.status === "processing" || d.request.status === "received" ? (
          <p className="muted">The agent is still working on this request…</p>
        ) : (
          <>
            <p>
              <strong>{labelForDecision(d.request.decision)}</strong>
              {run && <span className="muted small"> · {run.model} · {run.iterations} model turns · {d.toolCalls.length} tool calls</span>}
            </p>
            {d.request.escalationReason && (
              <div className="escalation">
                <span className="label">Why it needs a human</span>
                {d.request.escalationReason}
              </div>
            )}
            {run?.reasoning && (
              <div>
                <span className="label">Agent's reasoning</span>
                <p className="prewrap">{run.reasoning}</p>
              </div>
            )}
            {run?.error && <div className="banner bad">Agent error: {run.error}</div>}
            {d.request.customerReply && (
              <div>
                <span className="label">Draft reply to customer</span>
                <p className="reply prewrap">{d.request.customerReply}</p>
              </div>
            )}
          </>
        )}
      </div>

      {/* ---------- proposed action + controls ---------- */}
      {d.action && (
        <ActionCard
          action={d.action}
          order={actionOrder}
          reviewer={reviewer}
          note={note}
          setNote={setNote}
          busy={decide.isPending}
          onDecide={(x) => decide.mutate(x)}
        />
      )}
      {!d.action && d.request.status === "escalated" && (
        <div className="card">
          <h3>No action proposed</h3>
          <p className="muted">The agent escalated without proposing an action. Handle it manually, then close the escalation.</p>
          <div className="controls">
            <input className="note" placeholder="Note (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
            <button disabled={!reviewer || close.isPending} onClick={() => close.mutate()}>
              Close escalation
            </button>
          </div>
          {!reviewer && <p className="small warn-text">Enter your reviewer name (top right) to act.</p>}
        </div>
      )}

      {/* ---------- orders ---------- */}
      {d.orders.map((o) => (
        <OrderCard key={o.id} order={o} highlight={o.id === d.action?.orderId} />
      ))}
      {d.orders.length === 0 && (
        <div className="card muted">No order of this customer was identified in this request.</div>
      )}

      {/* ---------- trace ---------- */}
      <Trace d={d} />
    </section>
  );
}

function labelForDecision(dec: string | null) {
  switch (dec) {
    case "resolved":
      return "Handled automatically";
    case "escalated":
      return "Escalated to a human";
    case "declined":
      return "Declined (not permitted by store rules)";
    default:
      return dec ?? "—";
  }
}

function ActionCard(props: {
  action: Action;
  order: OrderDetail | undefined;
  reviewer: string;
  note: string;
  setNote: (s: string) => void;
  busy: boolean;
  onDecide: (d: "approve" | "reject") => void;
}) {
  const { action: a, order: o } = props;
  const pending = a.status === "pending_approval";
  const checks = o ? factChecks(a, o) : [];
  const blocking = checks.some((c) => !c.ok);

  return (
    <div className={`card action ${pending ? "pending" : ""}`}>
      <h3>Proposed action</h3>
      <p className="action-title">{describeAction(a)}</p>
      <dl className="kv">
        <dt>Agent's justification</dt>
        <dd>{a.reason}</dd>
        <dt>Policy</dt>
        <dd>{a.requiresApproval ? a.approvalReason : "Within autonomous limits; executed by the agent"}</dd>
      </dl>

      {pending && checks.length > 0 && (
        <ul className="checks">
          {checks.map((c) => (
            <li key={c.label} className={c.ok ? "ok" : "bad"}>
              {c.ok ? "✓" : "✗"} {c.label}
            </li>
          ))}
        </ul>
      )}
      {pending && blocking && (
        <div className="banner warn">
          The order no longer satisfies the rules for this action. If you approve, the backend will block execution.
        </div>
      )}

      {pending ? (
        <>
          <div className="controls">
            <input className="note" placeholder="Note (optional)" value={props.note} onChange={(e) => props.setNote(e.target.value)} />
            <button className="approve" disabled={!props.reviewer || props.busy} onClick={() => props.onDecide("approve")}>
              {props.busy ? "Working…" : `Approve: ${verb(a)}`}
            </button>
            <button className="reject" disabled={!props.reviewer || props.busy} onClick={() => props.onDecide("reject")}>
              Reject
            </button>
          </div>
          {!props.reviewer && <p className="small warn-text">Enter your reviewer name (top right) to approve or reject.</p>}
        </>
      ) : (
        <div className={`outcome ${a.status}`}>
          {a.status === "executed" &&
            (a.decidedBy
              ? `Approved by ${a.decidedBy} at ${time(a.decidedAt)}; executed once at ${time(a.executedAt)}.`
              : `Executed automatically by the agent at ${time(a.executedAt)}.`)}
          {a.status === "rejected" && `Rejected by ${a.decidedBy} at ${time(a.decidedAt)}. Nothing was executed.`}
          {a.status === "failed" &&
            `Approved by ${a.decidedBy} at ${time(a.decidedAt)}, but blocked at execution: ${a.error}. Nothing was executed.`}
          {a.decisionNote && <div className="small">Note: {a.decisionNote}</div>}
        </div>
      )}
    </div>
  );
}

function verb(a: Action) {
  if (a.type === "refund") return `refund ${money(a.params.amountCents)}`;
  if (a.type === "cancel") return "cancel order";
  return "send replacement";
}

/** Informational pre-checks for the reviewer. The backend re-checks all of these under a row lock. */
function factChecks(a: Action, o: OrderDetail) {
  const c: { label: string; ok: boolean }[] = [];
  if (a.type === "refund") {
    const amt = a.params.amountCents ?? 0;
    c.push({ label: `Amount ${money(amt)} ≤ paid ${money(o.amountPaidCents)}`, ok: amt <= o.amountPaidCents });
    c.push({ label: `No previous refund (refunded so far: ${money(o.refundedCents)})`, ok: o.refundedCents === 0 });
    c.push({ label: `Order is ${o.status}`, ok: o.status === "shipped" || o.status === "delivered" });
  }
  if (a.type === "cancel") {
    c.push({ label: `Order has not shipped (status: ${o.status})`, ok: o.status === "pending" || o.status === "processing" });
  }
  if (a.type === "replacement") {
    c.push({ label: `Order delivered (status: ${o.status})`, ok: o.status === "delivered" });
  }
  const others = o.otherActions.filter((x) => x.status === "pending_approval" || x.status === "executed");
  if (others.length) {
    c.push({
      label: `Other actions on this order: ${others.map((x) => `#${x.id} ${x.type} (${x.status})`).join(", ")}`,
      ok: !others.some((x) => x.type === a.type && x.status === "executed"),
    });
  }
  return c;
}

function OrderCard({ order: o, highlight }: { order: OrderDetail; highlight: boolean }) {
  return (
    <div className={`card order ${highlight ? "highlight" : ""}`}>
      <h3>
        Order #{o.id} <span className={`ostatus ${o.status}`}>{o.status}</span>
      </h3>
      <div className="order-grid">
        <div>
          <span className="label">Paid</span>
          {money(o.amountPaidCents)}
        </div>
        <div>
          <span className="label">Refunded</span>
          {money(o.refundedCents)}
        </div>
        <div>
          <span className="label">Placed</span>
          {time(o.placedAt)}
        </div>
        <div>
          <span className="label">Shipped</span>
          {time(o.shippedAt)}
        </div>
        <div>
          <span className="label">Delivered</span>
          {time(o.deliveredAt)}
        </div>
        {o.cancelledAt && (
          <div>
            <span className="label">Cancelled</span>
            {time(o.cancelledAt)}
          </div>
        )}
      </div>
      <table className="items">
        <thead>
          <tr>
            <th>SKU</th>
            <th>Item</th>
            <th>Qty</th>
            <th>Unit</th>
          </tr>
        </thead>
        <tbody>
          {o.items.map((i) => (
            <tr key={i.id}>
              <td>{i.sku}</td>
              <td>{i.name}</td>
              <td>{i.quantity}</td>
              <td>{money(i.unitPriceCents)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {o.refunds.length > 0 && (
        <p className="small">
          Refunds:{" "}
          {o.refunds.map((r) => `#${r.id} ${money(r.amountCents)} by ${r.executedBy} (${time(r.createdAt)})`).join("; ")}
        </p>
      )}
    </div>
  );
}

function Trace({ d }: { d: RequestDetail }) {
  const run = d.runs[d.runs.length - 1];
  return (
    <details className="card trace">
      <summary>
        <h3>Agent trace and audit log</h3>
        <span className="muted small">
          {d.toolCalls.length} tool calls
          {d.toolCalls.some((t) => t.isError) && ` · ${d.toolCalls.filter((t) => t.isError).length} refused`}
          {run && ` · ${run.inputTokens + run.outputTokens} tokens`}
        </span>
      </summary>
      <ol className="calls">
        {d.toolCalls.map((t) => {
          const notes = run?.notes.filter((n) => n.turn === t.iteration && t === d.toolCalls.find((x) => x.iteration === t.iteration));
          return (
            <li key={t.id} className={t.isError ? "err" : ""}>
              {notes?.map((n, i) => (
                <div key={i} className="note-line">
                  {n.kind === "thinking" ? "💭" : "💬"} {n.text}
                </div>
              ))}
              <div>
                <code>{t.toolName}</code>({JSON.stringify(t.input)})
                {t.isError && <span className="pill bad">{t.errorCode}</span>}
                <span className="muted small"> turn {t.iteration} · {t.durationMs}ms</span>
              </div>
              <pre>{JSON.stringify(t.output, null, 2)}</pre>
            </li>
          );
        })}
      </ol>
      <h4>Audit log</h4>
      <ul className="audit">
        {d.events.map((e) => (
          <li key={e.id}>
            <span className="muted small">{time(e.createdAt)}</span> <code>{e.event}</code> by {e.actor}
            {e.details != null && <span className="muted small"> {JSON.stringify(e.details)}</span>}
          </li>
        ))}
      </ul>
    </details>
  );
}

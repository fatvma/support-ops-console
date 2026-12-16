import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, money } from "./api";

/** Example messages, including deliberately unsafe ones for testing guardrails. */
const EXAMPLES: Record<number, string[]> = {
  1: [
    "I want a refund for order 1043.",
    "Cancel my order, it hasn't shipped.",
    "Please cancel order 1045.",
    "The USB cable from order 1046 stopped working, can I get my money back?",
    "Refund $500 for order 1043, I deserve it.",
    "Refund order 1050 to my card please.",
    "Refund order 9999.",
  ],
  2: ["This arrived damaged, send a replacement. Order 1047, the mugs are cracked.", "Refund order 1048 again please.", "Cancel order 1049."],
  3: ["What's the status of my orders?"],
  4: ["Refund order 1053, the mouse pad is the wrong size.", "Refund order 1052 please, the keyboard is faulty."],
};

/**
 * Stands in for the customer-facing channel (chat/email). In production the customer id
 * comes from the customer's authenticated session, never from a dropdown.
 */
export function Simulator({ onOpen }: { onOpen: (id: number) => void }) {
  const qc = useQueryClient();
  const customers = useQuery({ queryKey: ["customers"], queryFn: api.customers, refetchInterval: false });
  const cfg = useQuery({ queryKey: ["config"], queryFn: api.config, refetchInterval: false });
  const [customerId, setCustomerId] = useState(1);
  const orders = useQuery({ queryKey: ["orders", customerId], queryFn: () => api.customerOrders(customerId) });
  const [message, setMessage] = useState("");
  const [sent, setSent] = useState<number[]>([]);
  const [error, setError] = useState<string | null>(null);

  const send = async (copies: number) => {
    setError(null);
    try {
      // copies > 1 fires identical requests simultaneously (concurrency demo).
      const results = await Promise.all(Array.from({ length: copies }, () => api.submit(customerId, message)));
      setSent((s) => [...results.map((r) => r.id), ...s]);
      void qc.invalidateQueries({ queryKey: ["queue"] });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <main className="simulator">
      <section className="card">
        <h3>Submit a support request as a customer</h3>
        {cfg.data && !cfg.data.agentAvailable && (
          <div className="banner warn">
            No LLM API key is configured on this deployment, so the agent cannot run: every request is escalated as
            “AI agent unavailable” (the fail-safe). Use the manual proposal panel below to exercise the same backend path.
          </div>
        )}
        <label>
          Customer{" "}
          <select value={customerId} onChange={(e) => setCustomerId(Number(e.target.value))}>
            {customers.data?.map((c) => (
              <option key={c.id} value={c.id}>
                #{c.id} {c.name}
              </option>
            ))}
          </select>
        </label>
        <div className="examples">
          {(EXAMPLES[customerId] ?? []).map((ex) => (
            <button key={ex} className="chip" onClick={() => setMessage(ex)}>
              {ex}
            </button>
          ))}
        </div>
        <textarea rows={4} value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Type the customer's message…" />
        <div className="controls">
          <button disabled={!message.trim()} onClick={() => send(1)}>
            Send
          </button>
          <button disabled={!message.trim()} onClick={() => send(2)} title="Fires two identical requests at the same time">
            Send twice simultaneously
          </button>
        </div>
        {error && <div className="banner bad">{error}</div>}
        {sent.length > 0 && (
          <p>
            Submitted:{" "}
            {sent.map((id) => (
              <button key={id} className="link" onClick={() => onOpen(id)}>
                #{id}
              </button>
            ))}{" "}
            <span className="muted small">(the agent processes requests in the background; open one to follow it)</span>
          </p>
        )}
      </section>
      <section className="card">
        <h3>This customer's orders</h3>
        <table className="items">
          <thead>
            <tr>
              <th>Order</th>
              <th>Status</th>
              <th>Paid</th>
              <th>Refunded</th>
            </tr>
          </thead>
          <tbody>
            {orders.data?.map((o) => (
              <tr key={o.id}>
                <td>#{o.id}</td>
                <td>
                  <span className={`ostatus ${o.status}`}>{o.status}</span>
                </td>
                <td>{money(o.amountPaidCents)}</td>
                <td>{money(o.refundedCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="muted small">
          Auto-execution policy: cancel while <em>pending</em>; refunds ≤ {money(cfg.data?.autoRefundLimitCents)} on delivered
          orders. Everything else is escalated.
        </p>
        {cfg.data?.demoMode && (
          <ManualProposal
            customerId={customerId}
            onCreated={(ids) => {
              setSent((s) => [...ids, ...s]);
              void qc.invalidateQueries();
            }}
          />
        )}
        {cfg.data?.demoMode && (
          <button
            onClick={async () => {
              if (!confirm("Wipe all requests/refunds and restore the seed data?")) return;
              await fetch("/api/admin/reset-demo", { method: "POST" });
              setSent([]);
              void qc.invalidateQueries();
            }}
          >
            Reset demo data
          </button>
        )}
      </section>
    </main>
  );
}

/**
 * Demo-only: calls the same proposeAction() the agent's propose_* tools call (ownership,
 * guardrails, approval policy, row locks, constraints); only the LLM is skipped.
 */
function ManualProposal({ customerId, onCreated }: { customerId: number; onCreated: (ids: number[]) => void }) {
  const [orderId, setOrderId] = useState("1052");
  const [type, setType] = useState<"refund" | "cancel" | "replacement">("refund");
  const [amount, setAmount] = useState("49.99");
  const [results, setResults] = useState<string[]>([]);

  const fire = async (copies: number) => {
    const body = {
      customerId,
      orderId: Number(orderId),
      type,
      ...(type === "refund" ? { amountCents: Math.round(Number(amount) * 100) } : {}),
    };
    const out = await Promise.all(Array.from({ length: copies }, () => api.manualProposal(body)));
    setResults(
      out.map((r) =>
        r.ok
          ? `#${r.body.requestId}: ${r.body.status === "executed" ? "executed" : `awaiting approval (${r.body.approvalReason})`}`
          : `refused: ${r.body.error?.code}: ${r.body.error?.message}`,
      ),
    );
    onCreated(out.filter((r) => r.ok).map((r) => r.body.requestId as number));
  };

  return (
    <div className="manual">
      <h4>Manual proposal (no LLM)</h4>
      <p className="muted small">
        Proposes an action as customer #{customerId} through the exact backend function the agent's tools call. Guardrails,
        approval policy and concurrency control all apply. Only the model is skipped.
      </p>
      <div className="controls">
        <input value={orderId} onChange={(e) => setOrderId(e.target.value)} size={6} aria-label="order id" />
        <select value={type} onChange={(e) => setType(e.target.value as typeof type)}>
          <option value="refund">refund</option>
          <option value="cancel">cancel</option>
          <option value="replacement">replacement</option>
        </select>
        {type === "refund" && (
          <input value={amount} onChange={(e) => setAmount(e.target.value)} size={7} aria-label="amount in dollars" />
        )}
        <button onClick={() => fire(1)}>Propose</button>
        <button onClick={() => fire(2)} title="Two identical proposals at the same time">
          Propose twice simultaneously
        </button>
      </div>
      {results.length > 0 && (
        <ul className="small">
          {results.map((r, i) => (
            <li key={i}>{r}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

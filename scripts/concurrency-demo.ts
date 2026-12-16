/**
 * Fires the two concurrency scenarios against a running deployment and prints the refunds table.
 *
 *   BASE_URL=https://your-app.onrender.com npm run demo:concurrency
 *   MODE=agent BASE_URL=...  npm run demo:concurrency   # go through the LLM agent (needs ANTHROPIC_API_KEY on the server)
 *
 * Default MODE=manual uses POST /api/demo/proposals (DEMO_MODE=true): the same proposeAction() the agent's
 * tools call, without the LLM.
 *
 * Scenario A: two simultaneous refunds for order 1053 ($22.00, within the auto limit) → one refund row.
 * Scenario B: refund for order 1052 ($49.99) needs approval → two reviewers approve simultaneously →
 *             one 200 + one 409, one refund row.
 * The script resets demo data first.
 */
const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const MODE = process.env.MODE === "agent" ? "agent" : "manual";

async function j(path: string, init?: RequestInit) {
  const res = await fetch(BASE + path, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  return { status: res.status, body: (await res.json()) as any };
}

/** Returns the support request id (or null) plus a one-line outcome. */
async function requestRefund(orderId: number, amountCents: number): Promise<{ id: number | null; line: string }> {
  if (MODE === "agent") {
    const r = await j("/api/support-requests?wait=true", {
      method: "POST",
      body: JSON.stringify({ customerId: 4, message: `Please refund order ${orderId}, the item is faulty.` }),
    });
    return { id: r.body.id, line: `#${r.body.id} → ${r.body.status}` };
  }
  const r = await j("/api/demo/proposals", {
    method: "POST",
    body: JSON.stringify({ customerId: 4, orderId, type: "refund", amountCents }),
  });
  return r.status === 200
    ? { id: r.body.requestId, line: `HTTP 200 #${r.body.requestId} → ${r.body.status}` }
    : { id: null, line: `HTTP ${r.status} ${r.body.error?.code}` };
}

async function refundsFor(orderId: number) {
  const { body } = await j("/api/refunds");
  return (body as { orderId: number }[]).filter((r) => r.orderId === orderId);
}

console.log(`Target: ${BASE}  (mode: ${MODE})\n`);
const reset = await j("/api/admin/reset-demo", { method: "POST", body: "{}" });
console.log(reset.status === 200 ? "Demo data reset.\n" : `Reset failed or DEMO_MODE off (HTTP ${reset.status}); using current data.\n`);

console.log("Scenario A: two simultaneous refund requests for order 1053");
const a = await Promise.all([requestRefund(1053, 2200), requestRefund(1053, 2200)]);
a.forEach((r, i) => console.log(`  request ${i + 1}: ${r.line}`));
console.log(`  refund rows for order 1053: ${(await refundsFor(1053)).length}  (expected 1)\n`);

console.log("Scenario B: refund for order 1052 needs approval; two reviewers approve simultaneously");
const b = await requestRefund(1052, 4999);
console.log(`  proposal: ${b.line}`);
const detail = b.id ? await j(`/api/support-requests/${b.id}`) : null;
const actionId = detail?.body.action?.status === "pending_approval" ? detail.body.action.id : undefined;
if (!actionId) {
  console.log("  No pending action found.");
} else {
  const approve = (who: string) => j(`/api/actions/${actionId}/approve`, { method: "POST", headers: { "x-reviewer": who }, body: "{}" });
  const [x, y] = await Promise.all([approve("demo-reviewer-1"), approve("demo-reviewer-2")]);
  console.log(`  approval 1: HTTP ${x.status} ${x.body.outcome ?? x.body.error?.code}`);
  console.log(`  approval 2: HTTP ${y.status} ${y.body.outcome ?? y.body.error?.code}`);
}
console.log(`  refund rows for order 1052: ${(await refundsFor(1052)).length}  (expected 1)`);

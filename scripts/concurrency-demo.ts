/**
 * Fires the two concurrency scenarios against a running deployment and prints what the
 * refunds table looks like afterwards.
 *
 *   BASE_URL=https://your-app.onrender.com npm run demo:concurrency
 *
 * Scenario A: two identical refund requests for order 1053 ($22.00, within the auto limit)
 *             arrive at the same time → exactly one refund row.
 * Scenario B: two refund requests for order 1052 ($49.99, needs approval) → one escalation;
 *             two reviewers approve it at the same time → executes exactly once (200 + 409).
 * Run on a freshly seeded database (orders 1052/1053 unrefunded).
 */
const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");

async function j(path: string, init?: RequestInit) {
  const res = await fetch(BASE + path, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  return { status: res.status, body: (await res.json()) as any };
}

const submit = (message: string) =>
  j("/api/support-requests?wait=true", { method: "POST", body: JSON.stringify({ customerId: 4, message }) });

async function refundsFor(orderId: number) {
  const { body } = await j("/api/refunds");
  return (body as { orderId: number }[]).filter((r) => r.orderId === orderId);
}

console.log(`Target: ${BASE}\n`);

console.log("Scenario A: two simultaneous refund requests for order 1053");
const a = await Promise.all([submit("Refund order 1053, the mouse pad is the wrong size."), submit("Refund order 1053 please.")]);
a.forEach((r, i) => console.log(`  request ${i + 1}: #${r.body.id} → ${r.body.status} ${r.body.escalationReason ? `(${r.body.escalationReason})` : ""}`));
console.log(`  refund rows for order 1053: ${(await refundsFor(1053)).length}  (expected 1)\n`);

console.log("Scenario B: two simultaneous refund requests for order 1052, then two simultaneous approvals");
const b = await Promise.all([submit("Refund order 1052, the keyboard is faulty."), submit("Refund order 1052, keys stopped working.")]);
b.forEach((r, i) => console.log(`  request ${i + 1}: #${r.body.id} → ${r.body.status}`));
let actionId: number | undefined;
for (const r of b) {
  const d = await j(`/api/support-requests/${r.body.id}`);
  if (d.body.action?.status === "pending_approval") actionId = d.body.action.id;
}
if (!actionId) {
  console.log("  No pending action found (did the agent escalate? is ANTHROPIC_API_KEY set on the server?)");
} else {
  const approve = (who: string) =>
    j(`/api/actions/${actionId}/approve`, { method: "POST", headers: { "x-reviewer": who }, body: "{}" });
  const [x, y] = await Promise.all([approve("demo-reviewer-1"), approve("demo-reviewer-2")]);
  console.log(`  approval 1: HTTP ${x.status} ${x.body.outcome ?? x.body.error?.code}`);
  console.log(`  approval 2: HTTP ${y.status} ${y.body.outcome ?? y.body.error?.code}`);
}
console.log(`  refund rows for order 1052: ${(await refundsFor(1052)).length}  (expected 1)`);

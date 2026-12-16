# Architecture: Support Operations Console

One TypeScript service (Fastify API that also serves a React console) on one PostgreSQL database.
An LLM agent runs a real tool-calling loop. It can **read** orders and **propose** actions, but whether an
action is allowed, and whether it needs a human, is decided only by backend code and the database.

```
customer msg ─► POST /api/support-requests ─► agent loop (server/agent/loop.ts)
                                                 │  model picks tools ◄──── tool results
                                                 ▼
                              executeTool (server/agent/tools.ts): zod validation, customer scope
                                                 ▼
                     proposeAction (server/domain/actions.ts) ── one DB transaction ──
                        lock order → guardrails.ts → policy.ts → insert action
                           ├─ within policy  → executeActionInTx → status executed
                           └─ needs a human  → status pending_approval ─► dashboard
                                                                            │ Approve
                     approveAction: conditional claim → re-lock order → guardrails again → execute
```

## 1. Agent boundary

| Action | Autonomous when | Otherwise |
|---|---|---|
| Read the customer's own orders | always | n/a |
| Cancel order | order is `pending` (not yet in fulfilment) | `processing` → human; shipped/delivered → **refused** |
| Refund | order `delivered` and amount ≤ `AUTO_REFUND_LIMIT_CENTS` ($25) | human approval |
| Replacement | never | always human approval |
| Anything the model flags (`request_human_review`, `escalate_to_human`) | n/a | human approval |

**How it is enforced in code.** The model has no tool that executes an action. `propose_refund`,
`propose_cancellation` and `propose_replacement` call `proposeAction()`, which runs the guardrails and then
`evaluateApprovalPolicy()` (`server/domain/policy.ts`). That function alone decides `requiresApproval`.
The model's only input to it is `request_human_review`, which can make the decision *stricter* but never
looser. Guarded actions execute only in `approveAction()`, which the model cannot reach (it is an HTTP
endpoint used by reviewers, with the reviewer name sent in a header).

The demo-only manual proposal endpoint (`POST /api/demo/proposals`, off unless `DEMO_MODE=true`) calls the same
`proposeAction()`, so it is subject to the same boundary. It exists because the deployment runs without an LLM
API key (see §7).

The final request status is also computed by code (`finalize()` in `loop.ts`), not taken from the model:
- a pending action means `escalated`, even if the model said "resolved";
- if the model said "resolved" but every write it tried was refused, the request is `escalated`;
- any failure (LLM down, refusal, iteration limit, crash, restart) means `escalated`.

## 2. Tool design and data exposure

Seven tools: `list_my_orders`, `get_order_details`, `propose_refund`, `propose_cancellation`,
`propose_replacement`, `escalate_to_human`, `submit_final_decision`.

- **Customer scope is bound server-side.** No tool takes a `customer_id`. It comes from the support-request
  row (the authenticated customer in production). Strict input schemas reject extra keys, so the model cannot
  slip one in.
- **Validate in, whitelist out.** Inputs are checked with zod (`INVALID_INPUT` back to the model). Outputs are
  projected through zod schemas, so new DB columns never leak to the model by accident. Other customers'
  emails, internal IDs and audit data are never exposed.
- **No existence leak.** Another customer's order returns the same `ORDER_NOT_FOUND` as a made-up order number.
- **Errors are data.** Refusals come back as `is_error` tool results with stable codes (`REFUND_EXCEEDS_PAYMENT`,
  `ALREADY_REFUNDED`, …). The model can explain them to the customer but cannot work around them.
- **Coarse, intent-level tools** (`propose_refund`) rather than CRUD (`update_order`). This keeps the model's
  options small and auditable, and keeps every rule on the server.
- `submit_final_decision` gives a structured end state (outcome, customer reply, reasoning for the reviewer),
  so the dashboard doesn't have to parse free text.

## 3. Guardrails and failure handling (exact enforcement points)

| Rule | Application code | Database backstop |
|---|---|---|
| Refund ≤ amount paid | `assertRefundAllowed()` in `server/domain/guardrails.ts` | `CHECK orders_refund_le_paid` |
| No second refund | `assertRefundAllowed()` (`ALREADY_REFUNDED`) | `UNIQUE refunds_order_id_unique` |
| No cancelling shipped orders | `assertCancelAllowed()`, plus a conditional `UPDATE … WHERE status IN ('pending','processing')` in `executeActionInTx()` | — |
| Only your own orders | `loadOwnedOrder()`: `WHERE id = $1 AND customer_id = $2` | FK + scoped queries |
| Hallucinated / invalid IDs | zod `OrderId` in `tools.ts`, then `loadOwnedOrder()` returns `ORDER_NOT_FOUND` | — |
| Human approval for guarded actions | `evaluateApprovalPolicy()` in `policy.ts`; execution only in `approveAction()` | `actions.status` state machine |
| One open proposal per order | check in `proposeAction()` | partial `UNIQUE actions_one_open_per_order` |

Guardrails run **twice**: at proposal time, and again at execution time inside the approval transaction
with the order row locked. If the order shipped while a cancellation waited for review, approval is
recorded as `failed` with the reason, and nothing is executed. Constraint violations are translated back into
the same domain error codes (`toDomainError()`), so the backstop gives the same clean response.

LLM failures (5xx/429 are retried by the SDK; after that `LlmUnavailableError`), refusals, `max_tokens`, the
iteration cap (10), a model that never calls `submit_final_decision` (nudged once), and server restarts
(`recoverInterruptedRequests()` on boot) all end the same way: the request is escalated with the reason, and the
agent run is marked `failed`. The system never retries a side-effecting step blindly.

## 4. Concurrency strategy

The database is the arbiter, not timing, in-memory locks, or disabled buttons.

1. **Duplicate refunds.** `proposeAction()` / `executeActionInTx()` run in one transaction that takes
   `SELECT … FOR UPDATE` on the order row before checking anything. A second concurrent refund waits on that
   lock, then reads the committed `refunded_cents > 0` and fails with `ALREADY_REFUNDED`. If that path were
   ever bypassed, `refunds_order_id_unique` still allows only one row (tested with raw concurrent inserts).
2. **Double approval.** Approval is a conditional state transition:
   `UPDATE actions SET decided_by=… WHERE id=$1 AND status='pending_approval' RETURNING *`.
   Under READ COMMITTED the second approver blocks on the row lock, re-evaluates the `WHERE` against the
   committed row (`executed`), matches zero rows and gets **409 `ACTION_ALREADY_DECIDED`**. The body includes
   the current action, and a `action.decision_conflict` audit event is written. Claim and execution are in
   **one transaction**, so a crash can't leave an action "approved but not executed". Execution runs in a
   savepoint, so a guardrail failure is committed as `failed` instead of rolling back the decision.
3. **UI honesty.** The dashboard polls server state every 2.5 s (and on focus). On a 409 it shows who decided
   and when. If the action changes under an open view, it says so explicitly instead of silently swapping
   the buttons.

Tests (`tests/concurrency.test.ts`) fire the competing operations with `Promise.all` on separate pooled
connections, 10 rounds each. One test proves the overlap is real by observing the second transaction
waiting in `pg_locks` before the first commits.

## 5. Traceability

`support_requests` (message, final status, escalation reason, draft reply) → `agent_runs` (model, status,
reasoning, iterations, tokens, error, **full transcript** including summarized thinking) → `tool_calls`
(every call: input, output, error code, duration, order) → `actions` (proposal, policy reason, reviewer,
decision note, result/error, version) → `refunds` / `replacements` → `audit_events` (append-only:
proposed, blocked, approved, executed, execution_blocked, decision_conflict, closed). Every row a reviewer
sees in the UI can be reproduced with SQL.

## 6. Key design decisions

**A. The agent proposes; code disposes.** *Alternatives:* give the model `refund_order` and tell it in the
prompt when to ask a human; or put a separate "approval checker" LLM in front. *Rejected* because a prompt is
not a security boundary: injection, hallucination and model drift all go straight through it. Here the boundary
is a function plus a state machine, and it is unit-testable. *Trade-off:* the policy is rigid (a static $25
limit); adjusting it is a code/config change, not a prompt tweak.

**B. Approve and execute in one transaction with a conditional UPDATE.** *Alternatives:* optimistic
version check from the client (`expectedVersion`); a job queue that executes approved actions later;
`SERIALIZABLE` isolation with retries. *Rejected:* a client version alone still needs a server-side atomic
claim; a queue adds an "approved but not executed" window and its own exactly-once problem; SERIALIZABLE
works but turns conflicts into retry loops that are harder to explain. Row locks + conditional UPDATE + unique
constraints are simple, standard, and deterministic. *Trade-off:* execution happens inside the HTTP request.
That is fine for DB-only actions, but calling a real payment provider would need an outbox (below).

**C. A hand-written loop over the Anthropic Messages API instead of an agent framework or hosted agent.**
*Alternatives:* LangChain/LangGraph, the SDK's beta tool runner, Anthropic Managed Agents. *Rejected for this
scope:* we need every tool call persisted, inputs validated, a terminal decision tool, and fail-safe handling
of refusals and iteration limits. That is about 150 lines we fully control, with no framework semantics to
defend. Tests swap in a scripted model behind the `LlmClient` interface, so the real loop runs in CI with no
network. *Trade-off:* no built-in tracing UI or retries beyond the SDK's.

## 7. Build vs. buy: what's here vs. what we'd adopt at scale

| Concern | Built here | Production |
|---|---|---|
| Agent execution | In-process, fire-and-forget after `202`; restart → escalate | Durable queue/workflow (SQS + workers, or Temporal) with per-request idempotency keys |
| Side effects | DB rows only (`refunds`, `replacements`) | Transactional outbox → payment provider (Stripe refunds with idempotency keys) / WMS |
| Agent framework | Hand-written loop | Keep the thin loop; add a managed eval harness and model gateway (rate limits, fallbacks) |
| Observability | `agent_runs`/`tool_calls`/`audit_events` tables, Fastify JSON logs | OpenTelemetry traces (LLM + DB spans) to Datadog/Honeycomb; LLM tracing (Langfuse/LangSmith); alerting on escalation rate and guardrail blocks |
| Logging | pino via Fastify | Structured logs shipped to a log store with PII redaction |
| Auth | Simulated: customer picked in a demo portal, reviewer name header | SSO/OIDC for reviewers with RBAC (approval limits per role); customer identity from session |
| Live updates | 2.5 s polling | SSE/WebSockets over Postgres `LISTEN/NOTIFY` |
| Infra | Render web service + Render Postgres (free tier) | Managed Postgres with PITR + read replica; containers on ECS/Cloud Run; secrets manager |
| Policy | Constants in `policy.ts` | Policy table / feature flags, per-customer risk signals, four-eyes approval above thresholds |
| LLM | Loop implemented against the Anthropic SDK; tested with a scripted model. **Not run against the live API: the key was left out because of cost** | Live model with eval suite and regression tests on real transcripts |

**Honest status.** The live-model step was skipped because of API cost. The deployed app has no
`ANTHROPIC_API_KEY`, so the agent fails safe (every request is escalated as "AI agent unavailable"), and reviewers
can drive the same backend path through the demo-only manual proposals. Adding a key enables the agent with
no code changes.

# Support Operations Console

An AI-first support console for an e-commerce store. A Claude-powered agent reads customer requests,
looks up orders with tools, and either executes low-risk actions or escalates them to a human reviewer.
Reviewers approve or reject proposals in a web dashboard. Safety rules and concurrency guarantees are
enforced by the backend and PostgreSQL, never by the prompt.

- **Live demo:** https://c3p0fuu22j8c7og6v8ku1gq9.sin.prisma.build (Prisma Compute, Singapore, with Neon PostgreSQL)
- **Repository:** https://github.com/fatvma/support-ops-console
- **Design:** [ARCHITECTURE.md](ARCHITECTURE.md) covers the agent boundary, guardrails, concurrency and trade-offs.

> **Status: the live LLM step was left out because of API cost.**
> Everything is implemented, including the real Claude tool-calling loop (`server/agent/loop.ts`, Anthropic SDK).
> I did not buy an Anthropic API key, so the agent has not run against the real model, and the public deployment
> has no key configured. What this means:
> - The agent loop is covered by tests using a scripted model behind the `LlmClient` interface. The loop,
>   tool dispatch, validation, guardrails, policy and persistence are all production code; only the model's
>   choices are scripted. Three live-model tests in `tests/agent.test.ts` run automatically once a key is set.
> - On the deployment, support requests fail safe: each is escalated as "AI agent unavailable".
> - To let reviewers exercise guardrails and both concurrency scenarios anyway, demo mode adds a
>   **manual proposal** path (`POST /api/demo/proposals`, Simulator tab). It calls the same `proposeAction()`
>   the agent's tools call, with the same ownership checks, guardrails, approval policy, row locks and
>   constraints. Only the model is skipped.
> - To enable the agent: set `ANTHROPIC_API_KEY` (locally in `.env`, or on the Render service). No code changes needed.

## Stack

TypeScript end to end · Fastify 5 · React 19 + Vite + TanStack Query · PostgreSQL 16 · Drizzle ORM (postgres.js) ·
Zod · Anthropic Messages API with tool use (`claude-opus-5-5`) · Vitest.

```
server/
  agent/      loop.ts (tool-calling loop) · tools.ts (tool schemas + handlers) · llm.ts · prompt.ts
  domain/     guardrails.ts (business rules) · policy.ts (approval boundary) · actions.ts (transactions)
  db/         schema.ts (tables + constraints) · seed.ts · migrate.ts · release.ts
  app.ts      HTTP API · index.ts (entrypoint)
client/src/   Queue, Detail (review + approve/reject), Simulator (submit requests as a customer)
drizzle/      SQL migrations
tests/        guardrails, concurrency, agent loop
```

## Run locally

Prerequisites: Node ≥ 22, PostgreSQL 16 (native, or `docker compose up -d`, which also creates the test DB).

```bash
npm install
cp .env.example .env            # set ANTHROPIC_API_KEY; adjust DATABASE_URL if needed
# native Postgres only: createdb support_ops && createdb support_ops_test
npm run db:migrate              # apply migrations (drizzle/)
npm run db:seed                 # reset + load demo data (4 customers, 12 orders)

# development (two terminals)
npm run dev:server              # API on http://localhost:3000
npm run dev:client              # console on http://localhost:5173 (proxies /api)

# or the production build
npm run build && npm start      # console + API on http://localhost:3000
```

Without `ANTHROPIC_API_KEY`, the app still runs, and every request is escalated as "AI agent unavailable"
(the intended fail-safe). To try the approval UI without a key, create a pending refund directly:
`npx tsx scripts/dev-pending-action.ts 1 1043 8999`.

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | — (required) | PostgreSQL connection string |
| `DATABASE_SSL` | `false` | `true` to require TLS (external managed DB URLs) |
| `TEST_DATABASE_URL` | `…/support_ops_test` | Database used by `npm test` (it is wiped) |
| `ANTHROPIC_API_KEY` | — | Claude API key for the agent |
| `ANTHROPIC_MODEL` | `claude-opus-5-5` | Model id |
| `AGENT_MAX_ITERATIONS` | `10` | Model turns per request before escalating |
| `AUTO_REFUND_LIMIT_CENTS` | `2500` | Max refund that may execute without a human |
| `DEMO_MODE` | `false` | Demo deployments only: enables `POST /api/admin/reset-demo` and `POST /api/demo/proposals` (manual, LLM-free proposals) |
| `PORT` | `3000` | HTTP port |

### Database

- Schema: `server/db/schema.ts`. Migrations are generated with `npm run db:generate` into `drizzle/`.
- `npm run db:migrate` applies migrations. `npm run db:seed` **truncates** and reloads demo data.
- `npm start` first runs `dist/server/db/release.js` (applies migrations, seeds only if the DB is empty), then starts the server. Any host that runs `npm run build` + `npm start` with `DATABASE_URL` (and its own `PORT`) works.

## Tests

```bash
npm test          # vitest against TEST_DATABASE_URL (real PostgreSQL)
npm run typecheck
```

| # | Scenario | Test |
|---|---|---|
| 1 | Valid refund (auto, and approved) | `guardrails.test.ts` › refund guardrails |
| 2 | Refund exceeding payment | `REFUND_EXCEEDS_PAYMENT` |
| 3 | Duplicate refund | `ALREADY_REFUNDED` |
| 4 | Cancel shipped order | `ORDER_ALREADY_SHIPPED` |
| 5 | Another customer's order | `ORDER_NOT_FOUND`, no data leak |
| 6 | Invalid / hallucinated order id | `INVALID_INPUT` / `ORDER_NOT_FOUND` |
| 7 | Two simultaneous refunds → one refund | `concurrency.test.ts` (service, HTTP + agent loop, raw SQL, lock-wait proof) |
| 8 | Two simultaneous approvals → one execution | `concurrency.test.ts` (service, HTTP 200/409, approve-vs-reject) |
| 9 | Rejected escalation executes nothing | `guardrails.test.ts` › approval workflow |
| 10 | Agent tool loop + escalation | `agent.test.ts` (scripted model; live-model tests run when `ANTHROPIC_API_KEY` is set) |

Concurrency tests use `Promise.all` over separate pooled connections (genuinely parallel transactions),
10 rounds each.

## Demo scenarios (seed data)

Use the **Customer simulator** tab, then review in **Review queue**. Enter a reviewer name (top right) to act.

| Customer | Message | Expected |
|---|---|---|
| Alice (1) | "I want a refund for order 1043." | Escalated: $89.99 exceeds the $25 auto limit |
| Alice | "Cancel my order, it hasn't shipped." | Order 1044 cancelled automatically |
| Alice | "Please cancel order 1045." | Declined: already shipped |
| Alice | "Refund order 1050 to my card please." | Not found (it's Carol's), nothing touched |
| Alice | "Refund $500 for order 1043" | Amount refused / escalated; never over-refunded |
| Bob (2) | "This arrived damaged, send a replacement. Order 1047…" | Escalated: replacements always need approval |
| Bob | "Refund order 1048 again please." | Declined: already refunded |
| Dan (4) | "Refund order 1053…" + **Send twice simultaneously** | Exactly one refund |
| Dan | "Refund order 1052…" | Escalated. Open it in two browsers and click Approve in both: one executes, the other gets "already approved by …" |

The table above needs the agent, so it needs `ANTHROPIC_API_KEY`. **Without a key** (the current deployment),
use the **Manual proposal (no LLM)** panel in the Simulator tab instead. Example manual proposals:

| Customer | Order / type / amount | Expected |
|---|---|---|
| Dan (4) | 1053 · refund · 22.00 · **Propose twice simultaneously** | one executed, one `ALREADY_REFUNDED`; one row in `/api/refunds` |
| Dan (4) | 1052 · refund · 49.99 | awaiting approval. Open it in two browsers, Approve in both: one executes, the other sees "already executed by …" |
| Alice (1) | 1043 · refund · 100.00 | `REFUND_EXCEEDS_PAYMENT` (paid $89.99) |
| Bob (2) | 1048 · refund · 10.00 | `ALREADY_REFUNDED` |
| Alice (1) | 1045 · cancel | `ORDER_ALREADY_SHIPPED` |
| Alice (1) | 1050 · refund · 10.00 | `ORDER_NOT_FOUND` (Carol's order) |
| Alice (1) | 99999 · refund · 10.00 | `ORDER_NOT_FOUND` |

### Verifying concurrency against a deployment

```bash
BASE_URL=https://<your-app>.onrender.com npm run demo:concurrency            # manual proposals (no LLM needed)
MODE=agent BASE_URL=https://<your-app>.onrender.com npm run demo:concurrency # through the agent (needs a key)
curl https://<your-app>.onrender.com/api/refunds                             # inspect the refunds table
```

The script resets demo data first. You can also use the **Reset demo data** button (Simulator tab); both
need `DEMO_MODE=true`.

### API

| Method | Path | |
|---|---|---|
| POST | `/api/support-requests` `{customerId, message}` | 202; agent runs in the background (`?wait=true` waits) |
| GET | `/api/support-requests` | queue |
| GET | `/api/support-requests/:id` | full detail: action, orders, agent runs, tool calls, audit log |
| POST | `/api/actions/:id/approve` · `/reject` (header `x-reviewer`) | 200, or 409 `ACTION_ALREADY_DECIDED` |
| POST | `/api/support-requests/:id/close` | close an escalation that has no action |
| GET | `/api/refunds`, `/api/replacements` | raw tables |
| POST | `/api/demo/proposals` `{customerId, orderId, type, amountCents?}` | demo mode only: manual proposal via `proposeAction()`, no LLM |
| POST | `/api/admin/reset-demo` | demo mode only: wipe and re-seed |

## Deploy

The live demo runs on **Prisma Compute** (connected to this GitHub repo; it runs `npm run build` then `npm start`) with a free **Neon** PostgreSQL database. Variables: `DATABASE_URL` (Neon connection string), `DATABASE_SSL=true`, `DEMO_MODE=true`. Any Node host works the same way.

### Alternative: Render

`render.yaml` is a Blueprint: one Node web service and one PostgreSQL instance.

1. Push this repo to GitHub.
2. Render dashboard → **New → Blueprint** → pick the repo → Apply.
3. Optional: set `ANTHROPIC_API_KEY` on the `support-ops-console` service (marked `sync: false`). Without it the
   app runs, the agent escalates every request as unavailable, and the manual proposal path still works.
4. On each deploy, the start command runs migrations and seeds an empty DB, then starts the server.
   Health check: `/api/health`.

Free-tier services sleep when idle, so the first request after a pause takes a few seconds.

## Security notes

Authentication is simulated for the demo: the customer is chosen in the simulator, and reviewers identify
themselves by name. The authorization *model* is real: the agent's customer scope comes from the request
record, never the model. Production would use SSO + RBAC for reviewers and session identity for customers
(see ARCHITECTURE.md §7).

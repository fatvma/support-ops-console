/**
 * Concurrency tests. Every scenario fires the competing operations with Promise.all, so each
 * runs in its own transaction on its own pooled connection, genuinely in parallel inside
 * PostgreSQL. A start barrier releases them together, and each scenario repeats several
 * times to cover different interleavings.
 */
import { eq, sql } from "drizzle-orm";
import postgres from "postgres";
import { beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../server/app.js";
import { actions, auditEvents, refunds } from "../server/db/schema.js";
import { seedDatabase } from "../server/db/seed.js";
import { approveAction, executeActionInTx, proposeAction, rejectAction } from "../server/domain/actions.js";
import { DomainError } from "../server/domain/errors.js";
import { DAN, ScriptedLlm, ctxFor, db, lastToolResults, message, newRequest, order, refundRows, toolUse } from "./helpers.js";

const ROUNDS = 10;

beforeEach(async () => {
  await seedDatabase(db);
});

/** Start all tasks at the same moment. */
async function race<T>(...tasks: (() => Promise<T>)[]): Promise<PromiseSettledResult<T>[]> {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const running = tasks.map((t) => gate.then(t));
  release();
  return Promise.allSettled(running);
}

const codeOf = (r: PromiseSettledResult<unknown>) =>
  r.status === "rejected" && r.reason instanceof DomainError ? r.reason.code : r.status;

describe("7. two simultaneous refund requests → exactly one refund", () => {
  it("auto-executable refunds racing on the same order", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      await seedDatabase(db);
      const a = await newRequest(DAN, "refund 1053");
      const b = await newRequest(DAN, "refund 1053 please");
      const results = await race(
        () => proposeAction(db, ctxFor(a.id, DAN), { type: "refund", orderId: 1053, amountCents: 2200, reason: "a", requestHumanReview: false }),
        () => proposeAction(db, ctxFor(b.id, DAN), { type: "refund", orderId: 1053, amountCents: 2200, reason: "b", requestHumanReview: false }),
      );
      const ok = results.filter((r) => r.status === "fulfilled");
      expect(ok).toHaveLength(1);
      expect((ok[0] as PromiseFulfilledResult<{ status: string }>).value.status).toBe("executed");
      const loser = results.find((r) => r.status === "rejected")!;
      expect(codeOf(loser)).toBe("ALREADY_REFUNDED");
      expect(await refundRows(1053)).toHaveLength(1);
      expect((await order(1053)).refundedCents).toBe(2200);
    }
  });

  it("large refunds racing: one goes to review, the other is refused, never two pending", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      await seedDatabase(db);
      const a = await newRequest(DAN);
      const b = await newRequest(DAN);
      const results = await race(
        () => proposeAction(db, ctxFor(a.id, DAN), { type: "refund", orderId: 1052, amountCents: 4999, reason: "a", requestHumanReview: false }),
        () => proposeAction(db, ctxFor(b.id, DAN), { type: "refund", orderId: 1052, amountCents: 4999, reason: "b", requestHumanReview: false }),
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(codeOf(results.find((r) => r.status === "rejected")!)).toBe("ACTION_ALREADY_PENDING_FOR_ORDER");
      const pending = await db.select().from(actions).where(eq(actions.status, "pending_approval"));
      expect(pending).toHaveLength(1);
    }
  });

  it("end-to-end: two concurrent HTTP support requests through the agent loop → one refund row", async () => {
    // Model stand-in: look up the order, then refund the full refundable amount it read.
    const policy: ConstructorParameters<typeof ScriptedLlm>[0] = (req, turn) => {
      const results = lastToolResults(req);
      if (turn === 1) return message([toolUse("get_order_details", { order_id: 1053 })]);
      if (turn === 2) {
        const details = results[0]!.content as { refundable_cents: number };
        return message([
          toolUse("propose_refund", {
            order_id: 1053, amount_cents: details.refundable_cents, reason: "customer request", request_human_review: false, concern: "",
          }),
        ]);
      }
      const r = results[0]!;
      return message([
        toolUse("submit_final_decision", {
          outcome: r.isError ? "declined" : "resolved",
          customer_reply: "done",
          reasoning_for_reviewer: JSON.stringify(r.content),
        }),
      ]);
    };
    // Two independent agent loops, each with its own model instance (own turn counter).
    const app1 = buildApp({ db, llm: new ScriptedLlm(policy) });
    const app2 = buildApp({ db, llm: new ScriptedLlm(policy) });
    const fire = (app: ReturnType<typeof buildApp>) =>
      app.inject({ method: "POST", url: "/api/support-requests?wait=true", payload: { customerId: DAN, message: "Refund order 1053" } });

    const [r1, r2] = await race(() => fire(app1), () => fire(app2));
    const statuses = [r1, r2].map((r) => (r as PromiseFulfilledResult<{ json: () => { status: string } }>).value.json().status).sort();
    expect(statuses).toEqual(["declined", "resolved"]);
    expect(await refundRows(1053)).toHaveLength(1);
    await app1.close();
    await app2.close();
  });

  it("demo endpoint (no LLM): two simultaneous manual proposals → one 200, one 422, one refund row", async () => {
    const app = buildApp({ db, llm: new ScriptedLlm(() => message([], "end_turn")), demoMode: true });
    const fire = () =>
      app.inject({ method: "POST", url: "/api/demo/proposals", payload: { customerId: DAN, orderId: 1053, type: "refund", amountCents: 2200 } });
    const results = await race(fire, fire);
    const res = results.map((r) => (r as PromiseFulfilledResult<Awaited<ReturnType<typeof fire>>>).value);
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 422]);
    expect(res.find((r) => r.statusCode === 422)!.json().error.code).toBe("ALREADY_REFUNDED");
    expect(await refundRows(1053)).toHaveLength(1);
    // guardrails apply on this path too
    const over = await app.inject({ method: "POST", url: "/api/demo/proposals", payload: { customerId: DAN, orderId: 1052, type: "refund", amountCents: 999999 } });
    expect(over.json().error.code).toBe("REFUND_EXCEEDS_PAYMENT");
    const notMine = await app.inject({ method: "POST", url: "/api/demo/proposals", payload: { customerId: DAN, orderId: 1043, type: "refund", amountCents: 100 } });
    expect(notMine.json().error.code).toBe("ORDER_NOT_FOUND");
    // and the endpoint does not exist outside demo mode
    const off = buildApp({ db, llm: new ScriptedLlm(() => message([], "end_turn")), demoMode: false });
    expect((await off.inject({ method: "POST", url: "/api/demo/proposals", payload: {} })).statusCode).toBe(404);
    await app.close();
    await off.close();
  });

  it("deterministic interleaving: second refund blocks on the order row lock, then sees the first one's commit", async () => {
    const a = await newRequest(DAN);
    const b = await newRequest(DAN);
    let releaseFirst!: () => void;
    const holdOpen = new Promise<void>((r) => (releaseFirst = r));

    // Transaction 1: refund executed but NOT yet committed (holds FOR UPDATE lock on order 1053).
    const first = db.transaction(async (tx) => {
      const [act] = await tx
        .insert(actions)
        .values({ supportRequestId: a.id, orderId: 1053, type: "refund", params: { amountCents: 2200 }, reason: "a", status: "pending_approval", requiresApproval: false })
        .returning();
      await executeActionInTx(tx, act!, DAN, "test:first");
      await holdOpen; // keep the transaction (and its lock) open
    });

    // Wait until transaction 1 holds the lock, then start the competing proposal.
    await new Promise((r) => setTimeout(r, 200));
    const second = proposeAction(db, ctxFor(b.id, DAN), {
      type: "refund", orderId: 1053, amountCents: 2200, reason: "b", requestHumanReview: false,
    }).then(
      () => "succeeded",
      (e: unknown) => (e instanceof DomainError ? e.code : String(e)),
    );

    // Prove the second transaction is genuinely waiting on a lock inside PostgreSQL.
    let waiting = 0;
    for (let i = 0; i < 40 && waiting === 0; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const rows = await db.execute<{ n: number }>(sql`select count(*)::int as n from pg_locks where not granted`);
      waiting = (rows as unknown as { n: number }[])[0]!.n;
    }
    expect(waiting).toBeGreaterThan(0);

    releaseFirst();
    await first;
    expect(await second).toBe("ALREADY_REFUNDED");
    expect(await refundRows(1053)).toHaveLength(1);
  });

  it("database alone (no application checks) admits only one refund row per order", async () => {
    // Two distinct actions so only refunds_order_id_unique can stop the second insert.
    const [r1, r2] = [await newRequest(DAN), await newRequest(DAN)];
    const mk = (supportRequestId: number) =>
      db
        .insert(actions)
        .values({ supportRequestId, orderId: 1052, type: "refund", params: { amountCents: 100 }, reason: "raw", status: "executed", requiresApproval: false })
        .returning();
    const [[a1], [a2]] = [await mk(r1.id), await mk(r2.id)];
    const url = process.env.DATABASE_URL!;
    const c1 = postgres(url, { max: 1 });
    const c2 = postgres(url, { max: 1 });
    try {
      const results = await race<unknown>(
        () => c1`insert into refunds (order_id, action_id, amount_cents, reason, executed_by) values (1052, ${a1!.id}, 100, 'raw1', 'test')`,
        () => c2`insert into refunds (order_id, action_id, amount_cents, reason, executed_by) values (1052, ${a2!.id}, 100, 'raw2', 'test')`,
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const failure = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(failure.reason.constraint_name).toBe("refunds_order_id_unique");
      expect(await refundRows(1052)).toHaveLength(1);
    } finally {
      await c1.end();
      await c2.end();
    }
  });
});

describe("8. two simultaneous approvals → action executes exactly once", () => {
  it("service level: one executes, the other gets ACTION_ALREADY_DECIDED", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      await seedDatabase(db);
      const req = await newRequest(DAN);
      const p = await proposeAction(db, ctxFor(req.id, DAN), {
        type: "refund", orderId: 1052, amountCents: 4999, reason: "x", requestHumanReview: false,
      });
      const results = await race(
        () => approveAction(db, p.actionId, "reviewer-A"),
        () => approveAction(db, p.actionId, "reviewer-B"),
      );
      const ok = results.filter((r) => r.status === "fulfilled") as PromiseFulfilledResult<{ outcome: string }>[];
      expect(ok).toHaveLength(1);
      expect(ok[0]!.value.outcome).toBe("executed");
      expect(codeOf(results.find((r) => r.status === "rejected")!)).toBe("ACTION_ALREADY_DECIDED");
      expect(await refundRows(1052)).toHaveLength(1);
      const conflicts = await db.select().from(auditEvents).where(eq(auditEvents.event, "action.decision_conflict"));
      expect(conflicts).toHaveLength(1); // the losing attempt is traceable
    }
  });

  it("HTTP level: one 200, one 409 carrying the current state", async () => {
    const app = buildApp({ db, llm: new ScriptedLlm(() => message([], "end_turn")) });
    const req = await newRequest(DAN);
    const p = await proposeAction(db, ctxFor(req.id, DAN), {
      type: "refund", orderId: 1052, amountCents: 4999, reason: "x", requestHumanReview: false,
    });
    const approve = (who: string) =>
      app.inject({ method: "POST", url: `/api/actions/${p.actionId}/approve`, headers: { "x-reviewer": who }, payload: {} });
    const results = await race(() => approve("alice"), () => approve("bob"));
    const responses = results.map((r) => (r as PromiseFulfilledResult<Awaited<ReturnType<typeof approve>>>).value);
    expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const loser = responses.find((r) => r.statusCode === 409)!.json();
    expect(loser.error.code).toBe("ACTION_ALREADY_DECIDED");
    expect(loser.error.action.status).toBe("executed");
    expect(await db.select().from(refunds).where(eq(refunds.orderId, 1052))).toHaveLength(1);
    await app.close();
  });

  it("approve vs reject racing: exactly one decision wins", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      await seedDatabase(db);
      const req = await newRequest(DAN);
      const p = await proposeAction(db, ctxFor(req.id, DAN), {
        type: "refund", orderId: 1052, amountCents: 4999, reason: "x", requestHumanReview: false,
      });
      const results = await race(
        () => approveAction(db, p.actionId, "reviewer-A"),
        () => rejectAction(db, p.actionId, "reviewer-B"),
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const [a] = await db.select().from(actions).where(eq(actions.id, p.actionId));
      const refundsNow = await refundRows(1052);
      if (a!.status === "executed") expect(refundsNow).toHaveLength(1);
      else expect(a!.status === "rejected" && refundsNow.length === 0).toBe(true);
    }
  });
});

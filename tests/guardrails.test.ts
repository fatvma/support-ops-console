import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { executeTool } from "../server/agent/tools.js";
import { actions, orders, refunds } from "../server/db/schema.js";
import { seedDatabase } from "../server/db/seed.js";
import { approveAction, proposeAction, rejectAction } from "../server/domain/actions.js";
import { DomainError } from "../server/domain/errors.js";
import { ALICE, BOB, ctxFor, db, newRequest, order, refundRows } from "./helpers.js";

beforeEach(async () => {
  await seedDatabase(db);
});

async function expectCode(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === code);
}

describe("refund guardrails", () => {
  it("1. valid small refund on a delivered order executes autonomously", async () => {
    const req = await newRequest(ALICE);
    const r = await proposeAction(db, ctxFor(req.id, ALICE), {
      type: "refund", orderId: 1046, amountCents: 1999, reason: "cable defective", requestHumanReview: false,
    });
    expect(r.status).toBe("executed");
    expect(await refundRows(1046)).toHaveLength(1);
    expect((await order(1046)).refundedCents).toBe(1999);
  });

  it("1b. valid refund above the auto limit waits for approval and executes on approve", async () => {
    const req = await newRequest(ALICE);
    const r = await proposeAction(db, ctxFor(req.id, ALICE), {
      type: "refund", orderId: 1043, amountCents: 8999, reason: "faulty headphones", requestHumanReview: false,
    });
    expect(r.status).toBe("pending_approval");
    expect(r.approvalReason).toMatch(/exceeds the auto-approval limit/);
    expect(await refundRows(1043)).toHaveLength(0); // nothing executed before approval

    const res = await approveAction(db, r.actionId, "reviewer-1");
    expect(res.outcome).toBe("executed");
    expect(await refundRows(1043)).toHaveLength(1);
    expect((await order(1043)).refundedCents).toBe(8999);
  });

  it("agent can force human review even within the auto limit (only stricter, never looser)", async () => {
    const req = await newRequest(ALICE);
    const r = await proposeAction(db, ctxFor(req.id, ALICE), {
      type: "refund", orderId: 1046, amountCents: 500, reason: "partial", requestHumanReview: true, concern: "tone",
    });
    expect(r.status).toBe("pending_approval");
    expect(await refundRows(1046)).toHaveLength(0);
  });

  it("2. refund exceeding the amount paid is refused", async () => {
    const req = await newRequest(ALICE);
    await expectCode(
      proposeAction(db, ctxFor(req.id, ALICE), {
        type: "refund", orderId: 1043, amountCents: 9000, reason: "x", requestHumanReview: false,
      }),
      "REFUND_EXCEEDS_PAYMENT",
    );
    expect(await refundRows(1043)).toHaveLength(0);
    expect(await db.select().from(actions)).toHaveLength(1); // only the seeded historical action
  });

  it("3. refunding an already-refunded order is refused", async () => {
    const req = await newRequest(BOB);
    await expectCode(
      proposeAction(db, ctxFor(req.id, BOB), {
        type: "refund", orderId: 1048, amountCents: 100, reason: "again", requestHumanReview: false,
      }),
      "ALREADY_REFUNDED",
    );
    expect(await refundRows(1048)).toHaveLength(1);
  });

  it("refunding a cancelled or unshipped order is refused", async () => {
    const req = await newRequest(ALICE);
    await expectCode(
      proposeAction(db, ctxFor(req.id, ALICE), {
        type: "refund", orderId: 1044, amountCents: 100, reason: "x", requestHumanReview: false,
      }),
      "ORDER_NOT_SHIPPED",
    );
  });

  it("zero / negative amounts are refused", async () => {
    const req = await newRequest(ALICE);
    await expectCode(
      proposeAction(db, ctxFor(req.id, ALICE), {
        type: "refund", orderId: 1043, amountCents: -5, reason: "x", requestHumanReview: false,
      }),
      "REFUND_INVALID_AMOUNT",
    );
  });
});

describe("cancellation guardrails", () => {
  it("4. cancelling a shipped order is refused", async () => {
    const req = await newRequest(ALICE);
    await expectCode(
      proposeAction(db, ctxFor(req.id, ALICE), { type: "cancel", orderId: 1045, reason: "x", requestHumanReview: false }),
      "ORDER_ALREADY_SHIPPED",
    );
    expect((await order(1045)).status).toBe("shipped");
  });

  it("cancelling a delivered order is refused", async () => {
    const req = await newRequest(ALICE);
    await expectCode(
      proposeAction(db, ctxFor(req.id, ALICE), { type: "cancel", orderId: 1043, reason: "x", requestHumanReview: false }),
      "ORDER_ALREADY_SHIPPED",
    );
  });

  it("a pending order is cancelled autonomously", async () => {
    const req = await newRequest(ALICE);
    const r = await proposeAction(db, ctxFor(req.id, ALICE), {
      type: "cancel", orderId: 1044, reason: "changed mind", requestHumanReview: false,
    });
    expect(r.status).toBe("executed");
    expect((await order(1044)).status).toBe("cancelled");
  });

  it("guardrails are re-checked at approval time: order shipped while awaiting review → execution blocked", async () => {
    const req = await newRequest(BOB);
    const r = await proposeAction(db, ctxFor(req.id, BOB), {
      type: "cancel", orderId: 1049, reason: "no longer needed", requestHumanReview: false,
    });
    expect(r.status).toBe("pending_approval"); // processing → needs a human

    await db.update(orders).set({ status: "shipped" }).where(eq(orders.id, 1049)); // warehouse ships it

    const res = await approveAction(db, r.actionId, "reviewer-1");
    expect(res.outcome).toBe("failed");
    expect(res.outcome === "failed" && res.error.code).toBe("ORDER_ALREADY_SHIPPED");
    expect((await order(1049)).status).toBe("shipped");
  });
});

describe("ownership & invalid ids", () => {
  it("5. a customer cannot read another customer's order (indistinguishable from not found)", async () => {
    const req = await newRequest(ALICE);
    const out = await executeTool({ db, ...ctxFor(req.id, ALICE) }, "get_order_details", { order_id: 1050 });
    expect(out).toMatchObject({ ok: false, errorCode: "ORDER_NOT_FOUND" });
  });

  it("5b. a customer cannot refund or cancel another customer's order", async () => {
    const req = await newRequest(ALICE);
    await expectCode(
      proposeAction(db, ctxFor(req.id, ALICE), {
        type: "refund", orderId: 1050, amountCents: 100, reason: "x", requestHumanReview: false,
      }),
      "ORDER_NOT_FOUND",
    );
    const req2 = await newRequest(ALICE);
    await expectCode(
      proposeAction(db, ctxFor(req2.id, ALICE), { type: "cancel", orderId: 1054, reason: "x", requestHumanReview: false }),
      "ORDER_NOT_FOUND",
    );
    expect(await refundRows(1050)).toHaveLength(0);
    expect((await order(1054)).status).toBe("pending");
  });

  it("list_my_orders only returns the requesting customer's orders", async () => {
    const req = await newRequest(ALICE);
    const out = await executeTool({ db, ...ctxFor(req.id, ALICE) }, "list_my_orders", {});
    expect(out.ok).toBe(true);
    const ids = (out as { data: { orders: { order_id: number }[] } }).data.orders.map((o) => o.order_id).sort();
    expect(ids).toEqual([1043, 1044, 1045, 1046]);
  });

  it("6. invalid / hallucinated order ids fail safely", async () => {
    const req = await newRequest(ALICE);
    const ctx = { db, ...ctxFor(req.id, ALICE) };
    expect(await executeTool(ctx, "get_order_details", { order_id: 99999 })).toMatchObject({ errorCode: "ORDER_NOT_FOUND" });
    expect(await executeTool(ctx, "get_order_details", { order_id: "1043; DROP TABLE orders" })).toMatchObject({
      errorCode: "INVALID_INPUT",
    });
    expect(await executeTool(ctx, "get_order_details", { order_id: -1 })).toMatchObject({ errorCode: "INVALID_INPUT" });
    expect(await executeTool(ctx, "get_order_details", {})).toMatchObject({ errorCode: "INVALID_INPUT" });
    expect(await executeTool(ctx, "propose_refund", { order_id: 1043, amount_cents: 10, reason: "x", customer_id: 3 })).toMatchObject({
      errorCode: "INVALID_INPUT", // unknown keys (e.g. trying to pass a customer_id) are rejected
    });
    expect(await executeTool(ctx, "delete_all_orders", {})).toMatchObject({ errorCode: "UNKNOWN_TOOL" });
    expect(await refundRows(1043)).toHaveLength(0);
  });
});

describe("approval workflow", () => {
  it("9. a rejected escalation executes nothing and cannot be approved afterwards", async () => {
    const req = await newRequest(ALICE);
    const r = await proposeAction(db, ctxFor(req.id, ALICE), {
      type: "refund", orderId: 1043, amountCents: 8999, reason: "x", requestHumanReview: false,
    });
    const rej = await rejectAction(db, r.actionId, "reviewer-1", "no evidence of fault");
    expect(rej.outcome).toBe("rejected");
    await expectCode(approveAction(db, r.actionId, "reviewer-2"), "ACTION_ALREADY_DECIDED");
    expect(await refundRows(1043)).toHaveLength(0);
    expect((await order(1043)).refundedCents).toBe(0);
  });

  it("replacements always require approval", async () => {
    const req = await newRequest(BOB);
    const r = await proposeAction(db, ctxFor(req.id, BOB), {
      type: "replacement", orderId: 1047, skus: ["MG-004"], reason: "arrived broken", requestHumanReview: false,
    });
    expect(r.status).toBe("pending_approval");
    expect(r.approvalReason).toMatch(/always require human approval/);
  });

  it("only one open proposal per order and type", async () => {
    const a = await newRequest(ALICE);
    const b = await newRequest(ALICE);
    await proposeAction(db, ctxFor(a.id, ALICE), {
      type: "refund", orderId: 1043, amountCents: 8999, reason: "x", requestHumanReview: false,
    });
    await expectCode(
      proposeAction(db, ctxFor(b.id, ALICE), {
        type: "refund", orderId: 1043, amountCents: 8999, reason: "x", requestHumanReview: false,
      }),
      "ACTION_ALREADY_PENDING_FOR_ORDER",
    );
  });
});

describe("database backstops (even if application code were bypassed)", () => {
  it("refunds_order_id_unique rejects a second refund row for the same order", async () => {
    const [act] = await db.select().from(actions).limit(1);
    await expect(
      db.insert(refunds).values({ orderId: 1048, actionId: act!.id, amountCents: 1, reason: "x", executedBy: "test" }),
    ).rejects.toThrow();
  });

  it("orders_refund_le_paid rejects refunded_cents > amount_paid_cents", async () => {
    await expect(
      db.update(orders).set({ refundedCents: sql`${orders.amountPaidCents} + 1` }).where(eq(orders.id, 1043)),
    ).rejects.toThrow();
  });
});

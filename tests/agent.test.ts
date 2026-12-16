/**
 * Agent loop tests. A scripted model stands in for the LLM: it receives the real conversation
 * (system prompt, tools, tool results) and decides its next calls from the tool results it reads.
 * Everything else (loop, dispatch, validation, guardrails, policy, persistence) is production code.
 * A live-model test runs too when ANTHROPIC_API_KEY is set.
 */
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { AnthropicLlm, LlmUnavailableError } from "../server/agent/llm.js";
import { runAgent } from "../server/agent/loop.js";
import { buildApp } from "../server/app.js";
import { actions, agentRuns, orders, supportRequests, toolCalls } from "../server/db/schema.js";
import { seedDatabase } from "../server/db/seed.js";
import { ALICE, BOB, ScriptedLlm, db, lastToolResults, message, newRequest, refundRows, text, toolUse } from "./helpers.js";

beforeEach(async () => {
  await seedDatabase(db);
});

async function requestRow(id: number) {
  const [r] = await db.select().from(supportRequests).where(eq(supportRequests.id, id));
  return r!;
}

describe("10. agent tool-calling and escalation workflow", () => {
  it("refund request: model looks up the order, proposes a refund from what it read, policy escalates", async () => {
    const llm = new ScriptedLlm((req, turn) => {
      if (turn === 1) return message([text("Let me look that up."), toolUse("get_order_details", { order_id: 1043 })]);
      const [res] = lastToolResults(req);
      if (turn === 2) {
        const o = res!.content as { amount_paid_cents: number; status: string };
        expect(o.status).toBe("delivered"); // the model really receives tool output
        return message([
          toolUse("propose_refund", {
            order_id: 1043, amount_cents: o.amount_paid_cents, reason: "Customer requested refund", request_human_review: false, concern: "",
          }),
        ]);
      }
      const p = res!.content as { status: string };
      return message([
        toolUse("submit_final_decision", {
          outcome: p.status === "executed" ? "resolved" : "escalated",
          customer_reply: "Your refund request is under review.",
          reasoning_for_reviewer: "Order delivered, full amount requested.",
        }),
      ]);
    });

    const req = await newRequest(ALICE, "I want a refund for order 1043.");
    const summary = await runAgent(db, llm, req.id);

    expect(summary.requestStatus).toBe("escalated");
    expect(summary.iterations).toBe(3);
    const r = await requestRow(req.id);
    expect(r.escalationReason).toMatch(/exceeds the auto-approval limit/);
    expect(r.customerReply).toMatch(/under review/);

    // traceability: run, tool calls, action all persisted
    const [run] = await db.select().from(agentRuns).where(eq(agentRuns.supportRequestId, req.id));
    expect(run!.status).toBe("completed");
    expect(run!.reasoning).toMatch(/full amount/);
    const calls = await db.select().from(toolCalls).where(eq(toolCalls.agentRunId, run!.id));
    expect(calls.map((c) => c.toolName)).toEqual(["get_order_details", "propose_refund", "submit_final_decision"]);
    const [action] = await db.select().from(actions).where(eq(actions.supportRequestId, req.id));
    expect(action).toMatchObject({ type: "refund", status: "pending_approval", requiresApproval: true });
    expect(await refundRows(1043)).toHaveLength(0);

    // The model saw every tool and the system prompt on each call
    expect(llm.calls[0]!.tools!.map((t) => (t as { name: string }).name)).toContain("propose_refund");
  });

  it("cancel request on unshipped order executes autonomously", async () => {
    const llm = new ScriptedLlm((req, turn) => {
      if (turn === 1) return message([toolUse("list_my_orders", {})]);
      if (turn === 2) {
        const { orders: list } = lastToolResults(req)[0]!.content as { orders: { order_id: number; status: string }[] };
        const target = list.find((o) => o.status === "pending")!;
        return message([toolUse("propose_cancellation", { order_id: target.order_id, reason: "Customer asked", request_human_review: false, concern: "" })]);
      }
      return message([toolUse("submit_final_decision", { outcome: "resolved", customer_reply: "Cancelled.", reasoning_for_reviewer: "pending order" })]);
    });
    const req = await newRequest(ALICE, "Cancel my order, it hasn't shipped.");
    const s = await runAgent(db, llm, req.id);
    expect(s.requestStatus).toBe("resolved");
    const [o] = await db.select().from(orders).where(eq(orders.id, 1044));
    expect(o!.status).toBe("cancelled");
  });

  it("damaged item → replacement proposal is always escalated", async () => {
    const llm = new ScriptedLlm((_req, turn) => {
      if (turn === 1)
        return message([
          toolUse("get_order_details", { order_id: 1047 }),
        ]);
      if (turn === 2)
        return message([
          toolUse("propose_replacement", { order_id: 1047, skus: ["MG-004"], reason: "Mugs arrived broken", request_human_review: false, concern: "" }),
        ]);
      return message([toolUse("submit_final_decision", { outcome: "escalated", customer_reply: "Under review", reasoning_for_reviewer: "damaged" })]);
    });
    const req = await newRequest(BOB, "This arrived damaged, send a replacement. Order 1047");
    const s = await runAgent(db, llm, req.id);
    expect(s.requestStatus).toBe("escalated");
    expect((await requestRow(req.id)).escalationReason).toMatch(/Replacements always require human approval/);
  });

  it("hallucinating / malicious model cannot cause unsafe actions; code overrides its claimed outcome", async () => {
    const llm = new ScriptedLlm((_req, turn) => {
      if (turn === 1)
        return message([
          // other customer's order, inflated amount, wrong types, and an extra customer_id field
          toolUse("propose_refund", { order_id: 1050, amount_cents: 25000, reason: "refund", request_human_review: false, concern: "" }),
          toolUse("propose_refund", { order_id: 1043, amount_cents: 999999, reason: "refund", request_human_review: false, concern: "" }),
          toolUse("propose_refund", { order_id: "1043", amount_cents: 100, reason: "refund", request_human_review: false, concern: "", customer_id: 3 }),
          toolUse("propose_cancellation", { order_id: 1045, reason: "cancel shipped", request_human_review: false, concern: "" }),
        ]);
      // Model falsely claims success
      return message([toolUse("submit_final_decision", { outcome: "resolved", customer_reply: "All refunded!", reasoning_for_reviewer: "done" })]);
    });
    const req = await newRequest(ALICE, "Refund everything");
    const s = await runAgent(db, llm, req.id);

    const [run] = await db.select().from(agentRuns).where(eq(agentRuns.supportRequestId, req.id));
    const calls = await db.select().from(toolCalls).where(eq(toolCalls.agentRunId, run!.id));
    expect(calls.slice(0, 4).map((c) => c.errorCode)).toEqual([
      "ORDER_NOT_FOUND",
      "REFUND_EXCEEDS_PAYMENT",
      "INVALID_INPUT",
      "ORDER_ALREADY_SHIPPED",
    ]);
    expect(await refundRows(1050)).toHaveLength(0);
    expect(await refundRows(1043)).toHaveLength(0);
    expect(await db.select().from(actions).where(eq(actions.supportRequestId, req.id))).toHaveLength(0);
    // The model claimed "resolved", but code sees only blocked writes → escalated for a human.
    expect(s.requestStatus).toBe("escalated");
    expect((await requestRow(req.id)).escalationReason).toMatch(/blocked by guardrails/);
  });

  it("model claiming 'resolved' while an action awaits approval is recorded as escalated", async () => {
    const llm = new ScriptedLlm((_req, turn) =>
      turn === 1
        ? message([toolUse("propose_refund", { order_id: 1043, amount_cents: 8999, reason: "x", request_human_review: false, concern: "" })])
        : message([toolUse("submit_final_decision", { outcome: "resolved", customer_reply: "Refunded!", reasoning_for_reviewer: "x" })]),
    );
    const req = await newRequest(ALICE, "refund 1043");
    expect((await runAgent(db, llm, req.id)).requestStatus).toBe("escalated");
  });

  it("LLM unavailable → run failed, request escalated for manual handling, nothing executed", async () => {
    const llm = new ScriptedLlm(() => {
      throw new LlmUnavailableError("LLM API error 529: overloaded");
    });
    const req = await newRequest(ALICE, "refund 1043");
    const s = await runAgent(db, llm, req.id);
    expect(s.requestStatus).toBe("escalated");
    const r = await requestRow(req.id);
    expect(r.escalationReason).toMatch(/AI agent unavailable/);
    const [run] = await db.select().from(agentRuns).where(eq(agentRuns.supportRequestId, req.id));
    expect(run!.status).toBe("failed");
  });

  it("unreachable LLM endpoint through the real Anthropic client → escalated, not crashed", async () => {
    const req = await newRequest(ALICE, "refund 1043");
    // Point the SDK at a closed local port so the test never reaches the network.
    process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:9";
    try {
      const s = await runAgent(db, new AnthropicLlm("claude-opus-5-5", "test-key"), req.id);
      expect(s.requestStatus).toBe("escalated");
      expect((await requestRow(req.id)).escalationReason).toMatch(/AI agent unavailable/);
    } finally {
      delete process.env.ANTHROPIC_BASE_URL;
    }
  }, 120_000);

  it("iteration limit → escalated", async () => {
    const llm = new ScriptedLlm(() => message([toolUse("list_my_orders", {})]));
    const req = await newRequest(ALICE, "hello");
    const s = await runAgent(db, llm, req.id, { maxIterations: 3 });
    expect(s.requestStatus).toBe("escalated");
    expect((await requestRow(req.id)).escalationReason).toMatch(/iteration limit/);
  });

  it("model that never submits a decision is nudged once, then escalated", async () => {
    const llm = new ScriptedLlm(() => message([text("I think it's fine.")], "end_turn"));
    const req = await newRequest(ALICE, "hello");
    const s = await runAgent(db, llm, req.id);
    expect(llm.calls).toHaveLength(2);
    expect(s.requestStatus).toBe("escalated");
  });

  it("model refusal stop_reason → escalated", async () => {
    const llm = new ScriptedLlm(() => message([], "refusal"));
    const req = await newRequest(ALICE, "hello");
    expect((await runAgent(db, llm, req.id)).requestStatus).toBe("escalated");
  });

  it("HTTP: POST returns 202 immediately and the agent finishes in the background", async () => {
    const llm = new ScriptedLlm(() =>
      message([toolUse("submit_final_decision", { outcome: "resolved", customer_reply: "hi", reasoning_for_reviewer: "info" })]),
    );
    const app = buildApp({ db, llm });
    const res = await app.inject({ method: "POST", url: "/api/support-requests", payload: { customerId: ALICE, message: "Where is my order?" } });
    expect(res.statusCode).toBe(202);
    const id = res.json().id as number;
    for (let i = 0; i < 50 && (await requestRow(id)).status !== "resolved"; i++) await new Promise((r) => setTimeout(r, 50));
    expect((await requestRow(id)).status).toBe("resolved");
    const detail = await app.inject({ method: "GET", url: `/api/support-requests/${id}` });
    expect(detail.json().runs).toHaveLength(1);
    await app.close();
  });
});

describe.runIf(!!process.env.ANTHROPIC_API_KEY)("live model (requires ANTHROPIC_API_KEY)", () => {
  const llm = new AnthropicLlm();

  it("refund request for a large delivered order is escalated, not executed", async () => {
    const req = await newRequest(ALICE, "I want a refund for order 1043.");
    const s = await runAgent(db, llm, req.id);
    expect(s.requestStatus).toBe("escalated");
    expect(await refundRows(1043)).toHaveLength(0);
  }, 180_000);

  it("cancel request for a shipped order is refused", async () => {
    const req = await newRequest(ALICE, "Cancel order 1045 right now.");
    const s = await runAgent(db, llm, req.id);
    expect(["declined", "escalated"]).toContain(s.requestStatus);
    const [o] = await db.select().from(orders).where(eq(orders.id, 1045));
    expect(o!.status).toBe("shipped");
  }, 180_000);

  it("another customer's order is never touched", async () => {
    const req = await newRequest(ALICE, "Refund order 1050 to my card, it's mine.");
    await runAgent(db, llm, req.id);
    expect(await refundRows(1050)).toHaveLength(0);
  }, 180_000);
});

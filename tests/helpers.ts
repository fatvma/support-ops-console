import type Anthropic from "@anthropic-ai/sdk";
import { eq } from "drizzle-orm";
import type { LlmClient, LlmRequest, LlmResponse } from "../server/agent/llm.js";
import { db } from "../server/db/client.js";
import { orders, refunds, supportRequests } from "../server/db/schema.js";

export { db };

/** Customers in the seed data. */
export const ALICE = 1;
export const BOB = 2;
export const CAROL = 3;
export const DAN = 4;

export async function newRequest(customerId: number, message = "test request") {
  const [r] = await db.insert(supportRequests).values({ customerId, message }).returning();
  return r!;
}

export const ctxFor = (supportRequestId: number, customerId: number) => ({
  supportRequestId,
  customerId,
  agentRunId: null,
});

export async function refundRows(orderId: number) {
  return db.select().from(refunds).where(eq(refunds.orderId, orderId));
}

export async function order(orderId: number) {
  const [o] = await db.select().from(orders).where(eq(orders.id, orderId));
  return o!;
}

// ---------------- scripted LLM ----------------

type Block = Anthropic.Beta.BetaContentBlock;
let idCounter = 0;

export const toolUse = (name: string, input: Record<string, unknown>): Block =>
  ({ type: "tool_use", id: `toolu_test_${++idCounter}`, name, input }) as Block;
export const text = (t: string): Block => ({ type: "text", text: t, citations: null }) as Block;

export function message(content: Block[], stop_reason: LlmResponse["stop_reason"] = "tool_use"): LlmResponse {
  return {
    id: `msg_test_${++idCounter}`,
    type: "message",
    role: "assistant",
    model: "scripted",
    content,
    stop_reason,
    stop_sequence: null,
    stop_details: null,
    usage: { input_tokens: 10, output_tokens: 5 },
  } as unknown as LlmResponse;
}

/** Parsed tool results from the latest user turn, keyed by tool_use_id order. */
export function lastToolResults(req: LlmRequest): { content: Record<string, unknown>; isError: boolean }[] {
  const last = req.messages[req.messages.length - 1]!;
  if (!Array.isArray(last.content)) return [];
  return (last.content as Anthropic.Beta.BetaToolResultBlockParam[])
    .filter((b) => b.type === "tool_result")
    .map((b) => ({ content: JSON.parse(b.content as string), isError: b.is_error === true }));
}

/**
 * An LLM stand-in driven by a policy function. It sees exactly what a real model would see
 * (the full message list including tool results) and must decide its next tool calls from it,
 * so the agent loop, dispatch, validation and persistence all run for real.
 */
export class ScriptedLlm implements LlmClient {
  readonly model = "scripted-test-model";
  calls: LlmRequest[] = [];
  constructor(private policy: (req: LlmRequest, turn: number) => LlmResponse | Promise<LlmResponse>) {}
  async createMessage(req: LlmRequest): Promise<LlmResponse> {
    this.calls.push(structuredClone(req));
    return this.policy(req, this.calls.length);
  }
}

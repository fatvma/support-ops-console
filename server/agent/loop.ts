/**
 * AGENT LOOP — a real model-driven tool-calling loop.
 *
 * Each iteration sends the conversation to the model; the MODEL chooses which tools to call
 * (or none). We execute every requested tool through executeTool() (validation, ownership,
 * guardrails, policy), persist each call to tool_calls, feed results back, and repeat until the
 * model calls submit_final_decision or a hard limit is reached.
 *
 * The final request status is computed by CODE from what actually happened in the database
 * (pending action → escalated, executed action → resolved), not taken on faith from the model.
 * Any failure (LLM down, refusal, iteration limit, crash) fails SAFE: the request is escalated
 * to a human and nothing is executed that wasn't already validated and committed.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { eq } from "drizzle-orm";
import { config } from "../config.js";
import type { Db } from "../db/client.js";
import { actions, agentRuns, customers, supportRequests, toolCalls } from "../db/schema.js";
import { audit, setRequestStatus } from "../domain/actions.js";
import { type LlmClient, LlmUnavailableError } from "./llm.js";
import { SYSTEM_PROMPT, renderCustomerMessage } from "./prompt.js";
import { executeTool, type FinalDecision, toolDefinitions } from "./tools.js";

type Msg = Anthropic.Beta.BetaMessageParam;

export interface RunAgentOptions {
  maxIterations?: number;
}

export interface AgentRunSummary {
  agentRunId: number;
  requestStatus: string;
  decision: string;
  iterations: number;
}

export async function runAgent(
  db: Db,
  llm: LlmClient,
  supportRequestId: number,
  opts: RunAgentOptions = {},
): Promise<AgentRunSummary> {
  const maxIterations = opts.maxIterations ?? config.AGENT_MAX_ITERATIONS;
  const [request] = await db.select().from(supportRequests).where(eq(supportRequests.id, supportRequestId));
  if (!request) throw new Error(`Support request ${supportRequestId} not found`);
  const [customer] = await db.select().from(customers).where(eq(customers.id, request.customerId));

  await setRequestStatus(db, supportRequestId, "processing");
  const [run] = await db.insert(agentRuns).values({ supportRequestId, model: llm.model }).returning();
  const runId = run!.id;
  const ctx = { db, supportRequestId, customerId: request.customerId, agentRunId: runId };

  const messages: Msg[] = [{ role: "user", content: renderCustomerMessage(customer!.name, request.message) }];
  const escalations: string[] = [];
  const blockedWrites: string[] = []; // error codes of refused propose_* calls
  let finalDecision: FinalDecision | null = null;
  let seq = 0;
  let iterations = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let nudged = false;
  let failure: string | null = null;

  const saveProgress = () =>
    db
      .update(agentRuns)
      .set({ iterations, inputTokens, outputTokens, transcript: messages as never })
      .where(eq(agentRuns.id, runId));

  try {
    while (!finalDecision) {
      if (iterations >= maxIterations) {
        failure = `Agent reached the iteration limit (${maxIterations}) without a final decision.`;
        break;
      }
      iterations++;
      const response = await llm.createMessage({
        max_tokens: 16000,
        system: SYSTEM_PROMPT,
        tools: toolDefinitions,
        messages,
        thinking: { type: "adaptive", display: "summarized" },
        output_config: { effort: "medium" },
      });
      inputTokens += response.usage.input_tokens;
      outputTokens += response.usage.output_tokens;
      messages.push({ role: "assistant", content: response.content as Anthropic.Beta.BetaContentBlockParam[] });

      if (response.stop_reason === "refusal") {
        failure = `Model declined to process the request${response.stop_details?.category ? ` (${response.stop_details.category})` : ""}.`;
        break;
      }
      if (response.stop_reason === "max_tokens") {
        failure = "Model response was truncated (max_tokens).";
        break;
      }

      const toolUses = response.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
      if (toolUses.length === 0) {
        // Model ended its turn without the required terminal tool: nudge once, then fail safe.
        if (nudged) {
          failure = "Agent ended without calling submit_final_decision.";
          break;
        }
        nudged = true;
        messages.push({
          role: "user",
          content: "You must finish by calling submit_final_decision. If you are unsure, escalate.",
        });
        await saveProgress();
        continue;
      }

      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const use of toolUses) {
        const started = Date.now();
        const outcome = await executeTool(ctx, use.name, use.input);
        const payload = outcome.ok ? outcome.data : { error_code: outcome.errorCode, message: outcome.message };
        await db.insert(toolCalls).values({
          agentRunId: runId,
          seq: ++seq,
          iteration: iterations,
          toolUseId: use.id,
          toolName: use.name,
          input: use.input as never,
          output: payload as never,
          isError: !outcome.ok,
          errorCode: outcome.ok ? null : outcome.errorCode,
          durationMs: Date.now() - started,
        });
        if (outcome.ok && outcome.escalation) escalations.push(outcome.escalation);
        if (!outcome.ok && use.name.startsWith("propose_")) blockedWrites.push(outcome.errorCode);
        if (outcome.ok && outcome.terminal) finalDecision = outcome.terminal;
        results.push({
          type: "tool_result",
          tool_use_id: use.id,
          content: JSON.stringify(payload),
          ...(outcome.ok ? {} : { is_error: true }),
        });
      }
      messages.push({ role: "user", content: results });
      await saveProgress();
    }
  } catch (e) {
    failure =
      e instanceof LlmUnavailableError
        ? `AI agent unavailable: ${e.message}`
        : `Agent error: ${(e as Error).message ?? String(e)}`;
  }

  return finalize(db, {
    runId,
    supportRequestId,
    finalDecision,
    escalations,
    blockedWrites,
    failure,
    iterations,
    inputTokens,
    outputTokens,
    messages,
  });
}

async function finalize(
  db: Db,
  r: {
    runId: number;
    supportRequestId: number;
    finalDecision: FinalDecision | null;
    escalations: string[];
    blockedWrites: string[];
    failure: string | null;
    iterations: number;
    inputTokens: number;
    outputTokens: number;
    messages: Msg[];
  },
): Promise<AgentRunSummary> {
  const [action] = await db.select().from(actions).where(eq(actions.supportRequestId, r.supportRequestId));

  // Code decides the status from database facts; the model's stated outcome is only a hint.
  let status: "resolved" | "declined" | "escalated";
  let escalationReason: string | null = null;
  if (action?.status === "pending_approval") {
    status = "escalated";
    escalationReason = [action.approvalReason, ...r.escalations].filter(Boolean).join("; ");
  } else if (r.failure) {
    status = "escalated";
    escalationReason = `${r.failure} Needs manual handling.`;
  } else if (r.escalations.length > 0 || r.finalDecision?.outcome === "escalated") {
    status = "escalated";
    escalationReason = r.escalations.join("; ") || "Agent escalated to a human reviewer.";
  } else if (action?.status === "executed") {
    status = "resolved";
  } else if (r.finalDecision!.outcome === "resolved" && r.blockedWrites.length > 0) {
    // The model claims success but every action it tried was refused: don't trust the claim.
    status = "escalated";
    escalationReason = `Agent reported 'resolved' but its proposed action(s) were blocked by guardrails (${[
      ...new Set(r.blockedWrites),
    ].join(", ")}). Check the reply before it is sent.`;
  } else {
    status = r.finalDecision!.outcome === "resolved" ? "resolved" : "declined";
  }

  await db
    .update(agentRuns)
    .set({
      status: r.failure ? "failed" : "completed",
      decision: status,
      reasoning: r.finalDecision?.reasoning ?? null,
      error: r.failure,
      iterations: r.iterations,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      transcript: r.messages as never,
      finishedAt: new Date(),
    })
    .where(eq(agentRuns.id, r.runId));

  await setRequestStatus(db, r.supportRequestId, status, {
    decision: status,
    escalationReason,
    customerReply: r.finalDecision?.customerReply ?? null,
  });
  await audit(db, {
    supportRequestId: r.supportRequestId,
    actionId: action?.id ?? null,
    actor: "agent",
    event: r.failure ? "agent.failed" : "agent.completed",
    details: { status, escalationReason, failure: r.failure, iterations: r.iterations },
  });

  return { agentRunId: r.runId, requestStatus: status, decision: status, iterations: r.iterations };
}

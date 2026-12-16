import Anthropic from "@anthropic-ai/sdk";
import { config } from "../config.js";

export type LlmRequest = Omit<Anthropic.Beta.MessageCreateParamsNonStreaming, "model">;
export type LlmResponse = Anthropic.Beta.BetaMessage;

/**
 * Minimal seam between the agent loop and the model provider. Production uses
 * AnthropicLlm; tests inject a scripted implementation, so the loop, tool dispatch,
 * validation, guardrails and persistence are exercised for real without network calls.
 */
export interface LlmClient {
  readonly model: string;
  createMessage(req: LlmRequest): Promise<LlmResponse>;
}

export class LlmUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LlmUnavailableError";
  }
}

export class AnthropicLlm implements LlmClient {
  private client: Anthropic;
  constructor(
    readonly model: string = config.ANTHROPIC_MODEL,
    apiKey: string | undefined = config.ANTHROPIC_API_KEY,
  ) {
    // SDK retries 429/5xx/connection errors (maxRetries) with backoff; timeout bounds a hung call.
    this.client = new Anthropic({ apiKey, maxRetries: 3, timeout: 120_000 });
  }

  async createMessage(req: LlmRequest): Promise<LlmResponse> {
    try {
      return await this.client.beta.messages.create({
        ...req,
        model: this.model,
        // If the model declines on a safety classifier, the API re-runs the request on a
        // fallback model inside the same call instead of failing the support request.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      });
    } catch (e) {
      if (e instanceof Anthropic.APIError) {
        throw new LlmUnavailableError(`LLM API error${e.status ? ` ${e.status}` : ""}: ${e.message}`, { cause: e });
      }
      throw new LlmUnavailableError(`LLM call failed: ${(e as Error).message}`, { cause: e });
    }
  }
}

export function defaultLlm(): LlmClient {
  return new AnthropicLlm();
}

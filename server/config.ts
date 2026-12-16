import "dotenv/config";
import { z } from "zod";

const Env = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  DATABASE_SSL: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  ANTHROPIC_API_KEY: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() ? v.trim() : undefined)),
  ANTHROPIC_MODEL: z.string().default("claude-opus-5-5"),
  AGENT_MAX_ITERATIONS: z.coerce.number().int().min(1).max(30).default(10),
  /** Refunds at or below this amount (on delivered orders) may execute without a human. */
  AUTO_REFUND_LIMIT_CENTS: z.coerce.number().int().min(0).default(2500),
  /** Demo deployments only: enables re-seeding and manual (LLM-free) proposals for reviewers. */
  DEMO_MODE: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
});

export const config = Env.parse(process.env);
export type Config = typeof config;

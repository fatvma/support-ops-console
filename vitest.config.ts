import "dotenv/config";
import { defineConfig } from "vitest/config";

const testDb = process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/support_ops_test";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    globalSetup: ["tests/global-setup.ts"],
    // All test files share one test database; run files one at a time.
    // (Concurrency *inside* a test is real: parallel transactions on separate pool connections.)
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    env: {
      NODE_ENV: "test",
      DATABASE_URL: testDb,
      AUTO_REFUND_LIMIT_CENTS: "2500",
    },
  },
});

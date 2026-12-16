import { describe, expect, it } from "vitest";
import { type DbOrTx, ensureDbConnection, isConnectionError } from "../server/db/client.js";

/** Fake client whose first N `execute` calls fail with the given error. */
function flaky(failures: number, error: unknown) {
  let calls = 0;
  const client = {
    execute: async () => {
      calls++;
      if (calls <= failures) throw error;
      return [];
    },
  } as unknown as DbOrTx;
  return { client, calls: () => calls };
}

describe("ensureDbConnection (dead sockets after idle)", () => {
  it("retries past dropped connections until one answers", async () => {
    const f = flaky(2, Object.assign(new Error("closed"), { code: "CONNECTION_CLOSED" }));
    await ensureDbConnection(f.client);
    expect(f.calls()).toBe(3);
  });

  it("recognises driver errors wrapped by drizzle (error.cause.code)", () => {
    expect(isConnectionError({ cause: { code: "ECONNRESET" } })).toBe(true);
    expect(isConnectionError({ code: "23505" })).toBe(false);
  });

  it("does not retry non-connection errors", async () => {
    const f = flaky(5, Object.assign(new Error("syntax"), { code: "42601" }));
    await expect(ensureDbConnection(f.client)).rejects.toThrow("syntax");
    expect(f.calls()).toBe(1);
  });

  it("gives up after the attempt limit", async () => {
    const f = flaky(10, Object.assign(new Error("closed"), { code: "CONNECTION_CLOSED" }));
    await expect(ensureDbConnection(f.client, 3)).rejects.toThrow("closed");
    expect(f.calls()).toBe(3);
  });
});

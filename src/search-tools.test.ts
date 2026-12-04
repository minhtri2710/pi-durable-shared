import assert from "node:assert/strict";
import test from "node:test";
import { execWithTimeout } from "./search-tools.ts";

test("a timeout in milliseconds reaches exec as seconds, with the other options kept", async () => {
  const seen: unknown[] = [];
  const onOutput = () => {};
  const env = { exec: async (argv: unknown, options: unknown) => { seen.push([argv, options]); return { ok: true, value: { exitCode: 0 } }; } };
  await execWithTimeout(env as never, ["rg", "x"], { timeoutMs: 30_000, onOutput }, {} as never);
  assert.deepEqual(seen, [[["rg", "x"], { onOutput, timeout: 30 }]]);
});

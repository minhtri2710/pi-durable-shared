import assert from "node:assert/strict";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";

const calls = Number(process.argv[2] ?? 500);
assert.ok(Number.isSafeInteger(calls) && calls > 0, "expected a positive call count");
const memory = () => {
  const { heapUsed, rss } = process.memoryUsage();
  return { hostHeapMiB: Math.round(heapUsed / 1048576), rssMiB: Math.round(rss / 1048576) };
};
const ms = (n: number) => Math.round(n * 100) / 100;
for (const size of [0, 100]) {
  const tools = Array.from({ length: size }, (_, i) => ({ name: "tool_" + i, description: "Local benchmark", execute: async () => i }));
  const sandbox = new CodemodeSandbox({ memoryLimitBytes: 256 * 1024 * 1024, tools });
  try {
    const seed = await sandbox.execute('store("held", "x".repeat(100000))');
    if (!seed.ok) throw new Error(seed.error.message);
    const store = seed.storeWrites.set;
    const code = size ? 'return [load("held").length, ALL_TOOLS.length, await tools.tool_99({})]' : 'return [load("held").length, ALL_TOOLS.length, -1]';
    const samples = [], times: number[] = [];
    for (let i = 1; i <= calls; i++) {
      const start = performance.now();
      const result = await sandbox.execute(code, { store });
      times.push(performance.now() - start);
      if (!result.ok) throw new Error(result.error.message);
      assert.deepEqual(result.value, [100000, size, size - 1]);
      if (i % 50 === 0 || i === calls) samples.push({ call: i, ...memory() });
    }
    times.sort((a, b) => a - b);
    const percentile = (p: number) => ms(times[Math.ceil(times.length * p) - 1]);
    console.log(JSON.stringify({ calls, tools: size, p50Ms: percentile(.5), p95Ms: percentile(.95), samples }));
    for (const code of ['store("held", 0); while (true) {}', 'await new Promise(() => {})']) {
      const start = performance.now();
      const result = await sandbox.execute(code, { store, timeoutMs: 250 });
      const stopped = performance.now();
      assert.ok(!result.ok && (result.error.kind === "timeout" || (code.startsWith("await") && result.error.kind === "script")), JSON.stringify(result));
      const next = await sandbox.execute('return load("held").length', { store, timeoutMs: 2000 });
      assert.ok(next.ok && next.value === 100000);
      console.log({ reason: result.error.kind, stopMs: ms(stopped - start), recoveryMs: ms(performance.now() - stopped) });
    }
  } finally { await sandbox.close(); }
}

import assert from "node:assert/strict";
import test from "node:test";
import { getDurableRuntime } from "./durable-runtime.ts";
import { closeWorkerHost, configureWorkerHost, holdWorkers, releaseWorkers } from "./worker-host.ts";

const context = (sessionId: string) => ({ cwd: process.cwd(), sessionManager: { getSessionId: () => sessionId, getSessionDir: () => "" }, modelRegistry: { getAll: () => [], getProvider: () => undefined } }) as never;
const held = (holder: string) => ["pi-worker-mcp", "pi-worker-codemode"].map((key) => [...((globalThis as any)[Symbol.for(key)]?.holders ?? [])].includes(holder));

test("configureWorkerHost wires settings without registering mcp_servers_change", () => {
  const events: string[] = [];
  configureWorkerHost({ on: (event: string) => { events.push(event); }, getSettings: () => ({}) } as never);
  assert.deepEqual(events, [], "must not register mcp_servers_change and suppress Pi's unhandled-server diagnostic");
});

test("closeWorkerHost gives back the claims after the close settles, even when it fails, and throws the failure", async () => {
  const ctx = context(`memory-${crypto.randomUUID()}`), holder = `pi-test:${(ctx as any).sessionManager.getSessionId()}`;
  holdWorkers("pi-test", ctx);
  const runtime = await getDurableRuntime(ctx, "pi-test"), close = runtime.harness.close.bind(runtime.harness);
  let heldWhileClosing: boolean[] | undefined;
  runtime.harness.close = (async (context: never) => { heldWhileClosing = held(holder); await close(context); throw new Error("close broke"); }) as never;
  await assert.rejects(closeWorkerHost(ctx, "pi-test"), /close broke/);
  assert.deepEqual(heldWhileClosing, [true, true]);
  assert.deepEqual(held(holder), [false, false]);
  holdWorkers("pi-test", ctx);
  await releaseWorkers("pi-test", ctx);
  assert.deepEqual(held(holder), [false, false]);
});

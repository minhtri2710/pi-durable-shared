import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, defineExtension, Harness, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { closeDurableRuntime, getDurableRuntime, hasDurableRuntime, withBashTimeout, WORKER_BASH_TIMEOUT_SECONDS } from "./durable-runtime.ts";
import { registerWorkerExtension } from "./worker-extensions.ts";
import { processState } from "./process-state.ts";

const TestState = defineDoc<{ value: number }>({ kind: "shared.runtime-test", version: 1, scope: "session", initial: () => ({ value: 0 }), checkpointWhen: () => false });
const context = (sessionId: string, dir = "") => ({ cwd: process.cwd(), sessionManager: { getSessionId: () => sessionId, getSessionDir: () => dir }, modelRegistry: { getAll: () => [], getProvider: () => undefined } }) as any;

test("a runtime with no session directory uses memory storage and shares concurrent opens", async () => {
  const ctx = context(`memory-${crypto.randomUUID()}`);
  assert.equal(await hasDurableRuntime(ctx, "shared-test"), false);
  const [first, second] = await Promise.all([getDurableRuntime(ctx, "shared-test"), getDurableRuntime(ctx, "shared-test")]);
  assert.equal(first.harness, second.harness);
  await first.harness.commit(async (tx) => { (await tx.doc(TestState)).value = 7; }, BACKGROUND_CONTEXT);
  assert.equal((await second.harness.snapshot(TestState, BACKGROUND_CONTEXT))?.value, 7);
  await closeDurableRuntime(ctx, "shared-test");
  assert.equal(await hasDurableRuntime(ctx, "shared-test"), false);
});

test("an open or close in flight is shared with another copy of the module, as after a /reload", async () => {
  const copy = "./durable-runtime.ts?copy";
  const other: typeof import("./durable-runtime.ts") = await import(copy);
  const ctx = context(`memory-${crypto.randomUUID()}`);
  const opening = getDurableRuntime(ctx, "shared-test");
  assert.equal(await other.hasDurableRuntime(ctx, "shared-test"), true);
  await opening;
  await other.closeDurableRuntime(ctx, "shared-test");
  assert.equal(await hasDurableRuntime(ctx, "shared-test"), false);
  const reopening = getDurableRuntime(ctx, "shared-test");
  await other.closeDurableRuntime(ctx, "shared-test");
  await assert.rejects(reopening, /closed while opening/);
});

test("a shutdown while an open is pending closes that runtime and does not reopen it", async () => {
  const ctx = context(`memory-${crypto.randomUUID()}`);
  const opening = getDurableRuntime(ctx, "shared-test");
  await closeDurableRuntime(ctx, "shared-test");
  await assert.rejects(opening, /closed while opening/);
  assert.equal(await hasDurableRuntime(ctx, "shared-test"), false);
});

test("a failed open closes its storage and releases the lock; a lock left by a dead process is reclaimed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shared-lock-"));
  const ctx = context(`disk-${crypto.randomUUID()}`, dir);
  const real = Harness.open;
  const { SqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite");
  const closeStorage = SqliteStorage.prototype.close;
  const events: string[] = [];
  let storage: any;
  try {
    // A failed open closes its storage before it releases the lock.
    SqliteStorage.prototype.close = function (this: any, context) { events.push(`close:${readdirSync(dir).some((name) => name.endsWith(".lock"))}`); return closeStorage.call(this, context); };
    (Harness as any).open = async (opened: any) => { storage = opened; throw new Error("open failed"); };
    await assert.rejects(getDurableRuntime(ctx, "shared-test"), /open failed/);
    (Harness as any).open = real;
    assert.equal(storage.closed, true);
    assert.deepEqual(events, ["close:true"]);
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".lock")), []);
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    const sqlite = (await readdir(dir)).find((name) => name.endsWith(".sqlite"))!;
    await writeFile(join(dir, `${sqlite}.lock`), String(dead));
    await getDurableRuntime(ctx, "shared-test");
    await closeDurableRuntime(ctx, "shared-test");
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".lock")), []);
  } finally {
    (Harness as any).open = real;
    SqliteStorage.prototype.close = closeStorage;
    await rm(dir, { recursive: true, force: true });
  }
});

test("processState gives every copy of the module the same object under the key as given", async () => {
  const key = `shared-test.${crypto.randomUUID()}`;
  const copy = "./process-state.ts?copy";
  const other: typeof import("./process-state.ts") = await import(copy);
  const first = processState(key, () => ({ n: 1 }));
  assert.equal(other.processState(key, () => ({ n: 2 })), first, "the second init never runs");
  assert.equal((globalThis as Record<symbol, unknown>)[Symbol.for(key)], first);
});

test("a changed workers.mcp extension is replaced and a dropped one is removed; others keep install-if-missing", async () => {
  const ctx = context(`memory-${crypto.randomUUID()}`);
  const mcp = (name: string) => defineExtension({ name: `workers.mcp.${name}`, tools: [] }) as Extension<ToolRegistration>;
  const plain = (name: string) => defineExtension({ name, tools: [] }) as Extension<ToolRegistration>;
  const a1 = mcp("a"), b1 = mcp("b"), p1 = plain("plain");
  const runtime = await getDurableRuntime(ctx, "shared-test", [a1, b1, p1]);
  const a2 = mcp("a"), p2 = plain("plain");
  await getDurableRuntime(ctx, "shared-test", [a2, p2]);
  const snapshot = runtime.registry.snapshot();
  assert.equal(snapshot.extension("workers.mcp.a"), a2);
  assert.equal(snapshot.extension("workers.mcp.b"), undefined);
  assert.equal(snapshot.extension("plain"), p1);
  await closeDurableRuntime(ctx, "shared-test");
});

test("a registered worker extension is installed by the next getDurableRuntime, and removed after it is unregistered", async () => {
  const ctx = context(`memory-${crypto.randomUUID()}`);
  const name = `workers.ext.test-${crypto.randomUUID()}`;
  const extension = defineExtension({ name, tools: [] }) as Extension<ToolRegistration>;
  const unregister = registerWorkerExtension(extension);
  try {
    const runtime = await getDurableRuntime(ctx, "shared-test");
    assert.equal(runtime.registry.snapshot().extension(name), extension);
    unregister();
    assert.equal(runtime.registry.snapshot().extension(name), extension, "uninstalled by the next getDurableRuntime, not at once");
    await getDurableRuntime(ctx, "shared-test");
    assert.equal(runtime.registry.snapshot().extension(name), undefined);
  } finally {
    unregister();
    await closeDurableRuntime(ctx, "shared-test");
  }
});

test("a worker extension must carry the workers.ext. prefix", () => {
  assert.throws(() => registerWorkerExtension(defineExtension({ name: "plain", tools: [] }) as Extension<ToolRegistration>), /workers\.ext\./);
});

test("worker bash defaults to a 600 second timeout and an explicit one wins", async () => {
  const seen: unknown[] = [];
  const bash = { name: "bash", description: "Run a command.", execute: async (args: { timeout?: number }) => { seen.push(args.timeout); return "ok"; } };
  const other = { name: "read", description: "Read.", execute: async () => "read" };
  const wrapped = withBashTimeout({ name: "coding-tools", tools: [bash, other] } as any);
  const [wrappedBash, wrappedOther] = wrapped.tools as any[];
  await wrappedBash.execute({ command: "true" }, {}, {});
  await wrappedBash.execute({ command: "true", timeout: 1800 }, {}, {});
  assert.deepEqual(seen, [WORKER_BASH_TIMEOUT_SECONDS, 1800]);
  assert.equal(WORKER_BASH_TIMEOUT_SECONDS, 600);
  assert.match(wrappedBash.description, /600 seconds/);
  assert.equal(wrappedOther, other);
});

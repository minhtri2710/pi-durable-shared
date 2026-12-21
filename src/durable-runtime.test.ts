import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { processLockState } from "@earendil-works/chord/workers/child";
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { CompactionTask, defineDoc, defineExtension, Harness, hook, ProviderDoc, type Conversation, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { closeDurableRuntime, flushDurableUsage, getDurableRuntime, hasDurableRuntime, syncRuntimeModels, workerCodingTools } from "./durable-runtime.ts";
import { configureWorkerWarming, workerWarmingStatus } from "./worker-warming.ts";
import { modelLoad, resetModelLoad } from "./levels.ts";
import { WORKER_MCP_NAME } from "./guards-host.ts";
import { registerWorkerExtension } from "./worker-extensions.ts";
import { processState } from "./process-state.ts";
import { sessionLockName } from "./session-lock.ts";
import { databasePath, durableTraces } from "./session-store.ts";
import { closeWorkerMcp, invalidateWorkerMcp, workerMcpReady } from "./mcp-tools.ts";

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

test("a failed open closes its storage before it releases the lock, and the store opens again", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shared-lock-"));
  const ctx = context(`disk-${crypto.randomUUID()}`, dir);
  const real = Harness.open;
  const { SqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite");
  const closeStorage = SqliteStorage.prototype.close;
  const lockState = async () => processLockState(sessionLockName(join(await realpath(dir), basename(databasePath(ctx, "shared-test").path))), BACKGROUND_CONTEXT);
  const events: string[] = [];
  let storage: any;
  try {
    SqliteStorage.prototype.close = async function (this: any, context) { events.push(`close:${await lockState()}`); return closeStorage.call(this, context); };
    (Harness as any).open = async (opened: any) => { storage = opened; throw new Error("open failed"); };
    await assert.rejects(getDurableRuntime(ctx, "shared-test"), /open failed/);
    (Harness as any).open = real;
    assert.equal(storage.closed, true);
    assert.deepEqual(events, ["close:held"]);
    assert.equal(await lockState(), "free");
    await getDurableRuntime(ctx, "shared-test");
    assert.equal(await lockState(), "held");
    await closeDurableRuntime(ctx, "shared-test");
    assert.equal(await lockState(), "free");
    assert.deepEqual((await readdir(dir)).filter((name) => /\.(lock|tmp)/.test(name)), [], "no lock files beside the store");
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

test("an open runtime's workers.mcp extensions follow the servers as they change, never a host's copy; others keep install-if-missing", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "shared-mcp-"));
  const ctx = context(`memory-${crypto.randomUUID()}`);
  t.after(async () => { await closeDurableRuntime(ctx, "shared-test"); await closeWorkerMcp(); await rm(dir, { recursive: true, force: true }); });
  const server = { command: process.execPath, args: [join(import.meta.dirname, "mcp-fixture-server.mjs")] };
  await writeFile(join(dir, "mcp.json"), JSON.stringify({ mcpServers: { a: server, b: server } }));
  const first = await workerMcpReady(dir);
  const stale = defineExtension({ name: "workers.mcp.a", tools: [] }) as Extension<ToolRegistration>;
  const plain = (name: string) => defineExtension({ name, tools: [] }) as Extension<ToolRegistration>;
  const p1 = plain("plain");
  const runtime = await getDurableRuntime(ctx, "shared-test", [stale, p1]);
  assert.deepEqual(["workers.mcp.a", "workers.mcp.b"].map((name) => runtime.registry.snapshot().extension(name)), first.extensions, "the servers' own, not the host's copy");
  await getDurableRuntime(ctx, "shared-test", [plain("plain")]);
  assert.equal(runtime.registry.snapshot().extension("plain"), p1);
  await writeFile(join(dir, "mcp.json"), JSON.stringify({ mcpServers: { a: server } }));
  invalidateWorkerMcp();
  await workerMcpReady(dir);
  assert.equal(runtime.registry.snapshot().extension("workers.mcp.b"), undefined, "a removed server leaves the open runtime without another open");
  assert.equal(runtime.registry.snapshot().extension("workers.mcp.a"), first.extensions[0]);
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
  const bash = (await workerCodingTools()).tools!.find((tool) => tool.name === "bash") as any;
  const seen: unknown[] = [];
  const api = { env: { exec: async (_command: string, options: { timeout?: number }) => { seen.push(options.timeout); return { ok: true, value: { exitCode: 0 } }; } }, output() {}, diagnostic() {}, retainedOutput: () => ({ text: "", truncated: false }) };
  await bash.execute({ command: "true" }, api, {});
  await bash.execute({ command: "true", timeout: 1800 }, api, {});
  assert.deepEqual(seen, [600, 1800]);
  assert.match(bash.description, /600 seconds/);
  assert.match(bash.parameters.properties.timeout.description, /600 seconds/);
  assert.doesNotMatch(bash.parameters.properties.timeout.description, /no default timeout/i);
});

test("worker read has a description without the opening Devin's content filter rejects, and still reads a file", async (t) => {
  const read = (await workerCodingTools()).tools!.find((tool) => tool.name === "read") as any;
  assert.doesNotMatch(read.description, /Read the contents of a file|text files and images/);
  assert.match(read.description, /^Read a file\. Supports text and image files \(.*\)\. Images are sent as attachments\./);
  const dir = await mkdtemp(join(tmpdir(), "worker-read-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "a.txt"), "hello\n");
  const result = await read.execute({ path: "a.txt" }, { env: new NodeExecutionEnv({ cwd: dir }), diagnostic() {}, output() {} }, {});
  assert.equal(result.structuredOutput, "hello\n");
});

test("syncRuntimeModels falls back to getApiKeyAndHeaders when hasConfiguredAuth lags", async () => {
  const { createModels, fauxProvider } = await import("@earendil-works/pi-ai");
  const faux = fauxProvider({ provider: "p", models: [{ id: "m1" }, { id: "m2" }] });
  const target = createModels();
  const source = {
    getAll: () => faux.models,
    getProvider: () => ({ name: "P", baseUrl: "https://p.example", headers: { "x-p": "1" } }),
    hasConfiguredAuth: () => false,
    getApiKeyAndHeaders: async (model: { id: string }) => model.id === "m2" ? { ok: true, apiKey: "k-m2" } : { ok: false },
    stream: faux.provider.stream,
    streamSimple: faux.provider.streamSimple,
  } as any;
  syncRuntimeModels({ models: target }, source);
  const provider = target.getProvider("p")!;
  assert.equal(provider.baseUrl, "https://p.example");
  assert.deepEqual(provider.headers, { "x-p": "1" });
  assert.deepEqual(await provider.auth.apiKey!.check!({} as any), { type: "api_key", source: "Pi session" });
  assert.equal((await provider.auth.apiKey!.resolve!({} as any))?.auth.apiKey, "k-m2");
});

test("the worker MCP auth resolver keeps the registry it was set with, not whatever the ctx holds after a reload", async () => {
  const ctx = context(`memory-${crypto.randomUUID()}`) as { modelRegistry?: unknown };
  const registry = { getAll: () => [], getProvider: () => undefined, getApiKeyForProvider: async (provider: string) => `key-${provider}` };
  ctx.modelRegistry = registry;
  await getDurableRuntime(ctx as never, "shared-test");
  ctx.modelRegistry = undefined;
  const state = (globalThis as Record<symbol, { authResolver?: (provider: string) => Promise<string | undefined> } | undefined>)[Symbol.for(WORKER_MCP_NAME)];
  assert.equal(await state?.authResolver?.("acme"), "key-acme");
  await closeDurableRuntime(ctx as never, "shared-test");
});

/**
 * A ModelRegistry with one model that caches prompts for five minutes, answering each request with the next reply. Every
 * answer reports a 500k-token cache read, so the next request's prompt is large enough that an idle refresh pays.
 */
function warmRegistry(replies: string[]) {
  const model = {
    id: "warm-model", name: "warm-model", api: "warm-api", provider: "warm", baseUrl: "", reasoning: false, input: ["text"],
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, contextWindow: 1_000_000, maxTokens: 8192, promptCache: { short: 300 },
  } as unknown as Model<Api>;
  const calls: SimpleStreamOptions[] = [];
  const registry = {
    calls,
    model,
    getAll: () => [model],
    getProvider: () => undefined,
    hasConfiguredAuth: () => true,
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "key" }),
    streamSimple(_model: Model<Api>, _context: unknown, options?: SimpleStreamOptions) {
      calls.push(options!);
      const stream = createAssistantMessageEventStream();
      const text = options?.maxTokens === 1 ? "." : replies.shift() ?? "done";
      const message = { role: "assistant", content: [{ type: "text", text }], api: "warm-api", provider: "warm", model: "warm-model", stopReason: "stop", timestamp: Date.now(),
        usage: { input: 10, output: 1, cacheRead: 500_000, cacheWrite: 0, totalTokens: 500_011, cost: { input: 0.01, output: 0.01, cacheRead: 0.05, cacheWrite: 0, total: 0.07 } } } as AssistantMessage;
      queueMicrotask(() => stream.push({ type: "done", reason: "stop", message }));
      return stream;
    },
  };
  return registry;
}

/** Submits `content` and waits until the run, with its afterRun hooks, is over. */
async function run(worker: Conversation, content: string) {
  await worker.submit({ type: "input", content }, BACKGROUND_CONTEXT);
  await worker.waitForIdle(BACKGROUND_CONTEXT);
}

test("a runtime on a session with a directory records content-free durable traces beside its store, readable after its close", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shared-telemetry-"));
  const registry = warmRegistry(["TELEMETRY-SECRET-ANSWER"]);
  const ctx = { ...context(`disk-${crypto.randomUUID()}`, dir), modelRegistry: registry };
  try {
    assert.equal(await durableTraces(ctx, "shared-test"), "No telemetry recorded yet.");
    const runtime = await getDurableRuntime(ctx, "shared-test");
    const worker = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "warm", modelId: "warm-model" }, extensions: [] } }, BACKGROUND_CONTEXT);
    await run(worker, "TELEMETRY-SECRET-PROMPT");
    await closeDurableRuntime(ctx, "shared-test");
    const path = databasePath(ctx, "shared-test").telemetryPath!;
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const traces = await durableTraces(ctx, "shared-test", 20);
    assert.match(traces, /pi\.durable\.submit/);
    assert.match(traces, /pi\.durable\.phase/);
    const stored = (await readFile(path)).toString("latin1") + (await readFile(`${path}-wal`).catch(() => Buffer.alloc(0))).toString("latin1");
    assert.doesNotMatch(stored + traces, /TELEMETRY-SECRET/, "no prompt or answer reaches the telemetry");
    assert.equal(await durableTraces(context("memory-x"), "shared-test"), "No telemetry: a session without a directory records none.");
  } finally { await closeDurableRuntime(ctx, "shared-test"); await rm(dir, { recursive: true, force: true }); }
});

test("a telemetry file that cannot open leaves the runtime open without telemetry", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "shared-telemetry-"));
  const ctx = context(`disk-${crypto.randomUUID()}`, dir);
  const warned = t.mock.method(console, "warn", () => {});
  try {
    await mkdir(databasePath(ctx, "shared-test").telemetryPath!);
    const runtime = await getDurableRuntime(ctx, "shared-test");
    await runtime.harness.commit(async (tx) => { (await tx.doc(TestState)).value = 1; }, BACKGROUND_CONTEXT);
    assert.equal((await runtime.harness.snapshot(TestState, BACKGROUND_CONTEXT))?.value, 1);
    assert.match(String(warned.mock.calls[0]?.arguments[0]), /telemetry off for shared-test/);
    await closeDurableRuntime(ctx, "shared-test");
  } finally { await closeDurableRuntime(ctx, "shared-test"); await rm(dir, { recursive: true, force: true }); }
});

async function warmWorker(t: TestContext, replies: string[] = [], extensions: Extension<ToolRegistration>[] = []) {
  configureWorkerWarming(() => "idle");
  t.after(() => configureWorkerWarming(() => "off"));
  const registry = warmRegistry(replies);
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), modelRegistry: registry };
  const runtime = await getDurableRuntime(ctx, "shared-warm-test", extensions);
  t.after(() => closeDurableRuntime(ctx, "shared-warm-test"));
  const worker = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "warm", modelId: "warm-model" }, compaction: { keepRecentTokens: 1 } } }, BACKGROUND_CONTEXT);
  const sessionId = (await runtime.harness.snapshot(ProviderDoc, worker.id, BACKGROUND_CONTEXT))!.sessionId;
  return { ctx, runtime, registry, worker, sessionId };
}

test("a worker counts as load on its model while its run makes requests, and stops counting when the run ends", async (t) => {
  resetModelLoad();
  t.after(resetModelLoad);
  const { registry, worker } = await warmWorker(t);
  const during: number[] = [];
  const stream = registry.streamSimple.bind(registry);
  // A real provider builds its request body through onPayload, where pi-durable runs beforeProviderRequest.
  registry.streamSimple = (model, context, options) => {
    const out = createAssistantMessageEventStream();
    void (async () => {
      await options?.onPayload?.({}, model);
      during.push(modelLoad().get("warm/warm-model") ?? 0);
      for await (const event of stream(model, context, options)) out.push(event);
    })();
    return out;
  };
  await run(worker, "go");
  assert.deepEqual(during, [1], "counted once while its request ran");
  assert.equal(modelLoad().get("warm/warm-model"), undefined, "released after the run");
});

test("a worker request is warmed under its provider sessionId, and the finished run settles it to idle", async (t) => {
  const { registry, worker, sessionId } = await warmWorker(t);
  await run(worker, "go");
  assert.equal(registry.calls.at(-1)?.sessionId, sessionId);
  assert.equal(workerWarmingStatus(sessionId)?.phase, "idle");
});

test("a warm refresh replays through the session registry, not the wrapper, and its usage is flushed as cache_warm", async (t) => {
  const { runtime, registry, worker, sessionId } = await warmWorker(t);
  await run(worker, "go");
  // The second request's context carries the first answer's reported usage; its warm timer is the mocked one.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await run(worker, "again");
  const startedAt = workerWarmingStatus(sessionId)!.startedAt;
  const requests = registry.calls.length;
  t.mock.timers.tick(270_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(registry.calls.length, requests + 1);
  assert.equal(registry.calls.at(-1)?.maxTokens, 1);
  assert.equal(workerWarmingStatus(sessionId)?.startedAt, startedAt, "the refresh did not pass the wrapper, which would have restarted the run");
  const appended: any[] = [];
  await flushDurableUsage(runtime, { appendUsage: (record) => appended.push(record) }, "test");
  const warm = appended.filter((record) => record.kind === "cache_warm");
  assert.equal(warm.length, 1);
  assert.equal(warm[0].provider, "warm");
  assert.equal(warm[0].model, "warm-model");
  assert.equal(warm[0].usage.cacheRead, 500_000);
});

test("worker usage that appendUsage rejects is reported by the next flush, and reported usage is not reported again", async (t) => {
  configureWorkerWarming(() => "off");
  const { runtime, worker } = await warmWorker(t);
  await run(worker, "go");
  await flushDurableUsage(runtime, { appendUsage: () => { throw new Error("session closed"); } }, "test");
  const appended: any[] = [];
  const append = { appendUsage: (record: any) => appended.push(record) };
  await flushDurableUsage(runtime, append, "test");
  assert.deepEqual(appended.map((record) => [record.kind, record.provider, record.model, record.usage.cacheRead]), [["test", "warm", "warm-model", 500_000]]);
  await flushDurableUsage(runtime, append, "test");
  assert.equal(appended.length, 1);
});

test("flushed usage is not marked billed by the provider, since the durable total cannot tell", async (t) => {
  configureWorkerWarming(() => "off");
  const { runtime, registry, worker } = await warmWorker(t);
  const streamSimple = registry.streamSimple.bind(registry);
  // The first answer is billed by the provider and the second is a catalog estimate; the harness total keeps the first one's flag.
  let billed = true;
  registry.streamSimple = (model, context, options) => {
    const stream = streamSimple(model, context, options);
    const result = stream.result.bind(stream);
    stream.result = async () => { const message = await result(); message.usage.cost.totalFromProvider = billed; billed = false; return message; };
    return stream;
  };
  await run(worker, "go");
  await run(worker, "again");
  const appended: any[] = [];
  await flushDurableUsage(runtime, { appendUsage: (record) => appended.push(record) }, "test");
  assert.equal(appended.length, 1);
  assert.equal(appended[0].usage.cost.totalFromProvider, undefined);
});

test("a compaction stops warming its conversation", async (t) => {
  // Decides the summary itself after the warming hook ran, so no summary request reaches the model.
  const summarize = defineExtension({ name: "summarize", hooks: [hook(CompactionTask, { beforeCompact: () => ({ kind: "summary", summary: "short" }) })] }) as Extension<ToolRegistration>;
  const { runtime, registry, worker, sessionId } = await warmWorker(t, ["first answer ".repeat(50)], [summarize]);
  await run(worker, "go");
  await run(worker, "again");
  assert.ok(workerWarmingStatus(sessionId));
  const requests = registry.calls.length;
  await runtime.harness.waitForTask(await worker.compact(undefined, BACKGROUND_CONTEXT), BACKGROUND_CONTEXT);
  assert.equal(registry.calls.length, requests, "no summary request");
  assert.equal(workerWarmingStatus(sessionId), undefined);
});

test("closing the runtime cancels its warming", async (t) => {
  const { ctx, worker, sessionId } = await warmWorker(t);
  await run(worker, "go");
  assert.ok(workerWarmingStatus(sessionId));
  await closeDurableRuntime(ctx, "shared-warm-test");
  assert.equal(workerWarmingStatus(sessionId), undefined);
});

test("a conversation that does not select the warming extension is not warmed", async (t) => {
  const { runtime, sessionId: _ } = await warmWorker(t);
  const other = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "warm", modelId: "warm-model" }, extensions: [] } }, BACKGROUND_CONTEXT);
  const sessionId = (await runtime.harness.snapshot(ProviderDoc, other.id, BACKGROUND_CONTEXT))!.sessionId;
  await run(other, "go");
  assert.equal(workerWarmingStatus(sessionId), undefined);
});

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Context, type Model, type SimpleStreamOptions, type Usage } from "@earendil-works/pi-ai";
import { cancelWorkerWarmingForOwner, configureWorkerWarming, normalizeCacheWarmingSetting, noteWorkerRequest, settleWorkerConversation, stopWorkerWarming, takeWorkerWarmUsage, armWorkerRequest, type WorkerWarmingMode } from "./worker-warming.ts";

// Five-minute cache: a refresh is due after 270 s (90% of the TTL).
const DELAY = 270_000;
const model = {
  id: "m", name: "m", api: "anthropic-messages", provider: "p", baseUrl: "", reasoning: false, input: ["text"],
  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, contextWindow: 1_000_000, maxTokens: 8192, promptCache: { short: 300 },
} as unknown as Model<Api>;

const usage = (input: number, cost = 0.1): Usage => ({ input, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: input + 1, cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost } });
const assistant = (tokens: number): AssistantMessage => ({ role: "assistant", content: [], api: "anthropic-messages", provider: "p", model: "m", usage: usage(tokens), stopReason: "stop", timestamp: 0 }) as AssistantMessage;
const context = (tokens: number): Context => ({ messages: [{ role: "user", content: "hi", timestamp: 0 }, assistant(tokens), { role: "user", content: "next", timestamp: 0 }] });

/** A source registry that answers every request at once (a cache hit on the whole prompt), or never when `hang`; records each call's options. */
function fakeSource(hang = false) {
  const calls: SimpleStreamOptions[] = [];
  return {
    calls,
    streamSimple(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) {
      calls.push(options!);
      const stream = createAssistantMessageEventStream();
      if (!hang) queueMicrotask(() => stream.push({ type: "done", reason: "stop", message: { ...assistant(0), usage: { ...usage(10), cacheRead: 1_000_000 } } }));
      return stream;
    },
  };
}

let session = 0;
function setup(t: TestContext, mode: WorkerWarmingMode = "idle") {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  configureWorkerWarming(() => mode);
  const sessionId = "s" + ++session, owner = {};
  t.after(() => { stopWorkerWarming(sessionId); configureWorkerWarming(() => "off"); });
  return { sessionId, owner };
}

async function advance(t: TestContext, ms: number) {
  t.mock.timers.tick(ms);
  // setImmediate is not mocked: it runs after the refresh's promise chain settled.
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test("normalizeCacheWarmingSetting maps pi's setting values", () => {
  assert.equal(normalizeCacheWarmingSetting(undefined), "idle");
  assert.equal(normalizeCacheWarmingSetting(true), "idle");
  assert.equal(normalizeCacheWarmingSetting(false), "off");
  assert.equal(normalizeCacheWarmingSetting("off"), "off");
  assert.equal(normalizeCacheWarmingSetting("streaming"), "streaming");
  assert.equal(normalizeCacheWarmingSetting("idle"), "idle");
  for (const invalid of ["bogus", "", null, 1, {}]) assert.equal(normalizeCacheWarmingSetting(invalid), "off", String(invalid));
});

test("a request is refreshed at 90% of the TTL with a one-token cap, and again after each refresh", async (t) => {
  const { sessionId, owner } = setup(t);
  const source = fakeSource();
  armWorkerRequest(sessionId);
  noteWorkerRequest(sessionId, { model, context: context(200_000), options: { sessionId, maxTokens: 4096 }, source, owner });
  await advance(t, DELAY - 1);
  assert.equal(source.calls.length, 0);
  await advance(t, 1);
  assert.equal(source.calls.length, 1);
  assert.equal(source.calls[0]!.maxTokens, 1);
  assert.equal(source.calls[0]!.sessionId, sessionId);
  await advance(t, DELAY);
  assert.equal(source.calls.length, 2);
});

test("settling switches to idle economics and stops 30 minutes after the request", async (t) => {
  const { sessionId, owner } = setup(t);
  const source = fakeSource();
  // Large enough that an idle refresh still pays for itself.
  armWorkerRequest(sessionId);
  noteWorkerRequest(sessionId, { model, context: context(1_000_000), options: { sessionId }, source, owner });
  settleWorkerConversation(sessionId);
  for (let i = 0; i < 10; i++) await advance(t, DELAY);
  // Refreshes at 270 s .. 1620 s; the next one (1890 s) is past the 1800 s idle cap.
  assert.equal(source.calls.length, 6);
});

test("idle economics that do not pay stop without a replay", async (t) => {
  const { sessionId, owner } = setup(t);
  const source = fakeSource();
  armWorkerRequest(sessionId);
  noteWorkerRequest(sessionId, { model, context: context(200_000), options: { sessionId }, source, owner });
  settleWorkerConversation(sessionId);
  await advance(t, DELAY);
  await advance(t, DELAY);
  assert.equal(source.calls.length, 0);
});

test("settling in streaming mode stops warming", async (t) => {
  const { sessionId, owner } = setup(t, "streaming");
  const source = fakeSource();
  armWorkerRequest(sessionId);
  noteWorkerRequest(sessionId, { model, context: context(1_000_000), options: { sessionId }, source, owner });
  settleWorkerConversation(sessionId);
  await advance(t, DELAY);
  assert.equal(source.calls.length, 0);
});

test("stop cancels the scheduled refresh", async (t) => {
  const { sessionId, owner } = setup(t);
  const source = fakeSource();
  armWorkerRequest(sessionId);
  noteWorkerRequest(sessionId, { model, context: context(200_000), options: { sessionId }, source, owner });
  stopWorkerWarming(sessionId);
  await advance(t, DELAY);
  assert.equal(source.calls.length, 0);
});

test("mode off, a model without a cache TTL, or caching disabled never start", async (t) => {
  const off = setup(t, "off");
  const source = fakeSource();
  armWorkerRequest(off.sessionId);
  noteWorkerRequest(off.sessionId, { model, context: context(200_000), options: {}, source, owner: off.owner });
  configureWorkerWarming(() => "idle");
  armWorkerRequest("no-ttl");
  noteWorkerRequest("no-ttl", { model: { ...model, promptCache: undefined } as Model<Api>, context: context(200_000), options: {}, source, owner: off.owner });
  armWorkerRequest("none");
  noteWorkerRequest("none", { model, context: context(200_000), options: { cacheRetention: "none" }, source, owner: off.owner });
  await advance(t, DELAY * 2);
  assert.equal(source.calls.length, 0);
});

test("warm usage accumulates once per refresh and is taken once", async (t) => {
  const { sessionId, owner } = setup(t);
  const source = fakeSource();
  armWorkerRequest(sessionId);
  noteWorkerRequest(sessionId, { model, context: context(200_000), options: { sessionId }, source, owner });
  await advance(t, DELAY);
  await advance(t, DELAY);
  assert.equal(source.calls.length, 2);
  const take = (from: object) => { const rows: { provider: string; model: string; usage: Usage }[] = []; takeWorkerWarmUsage(from, (row) => rows.push(row)); return rows; };
  takeWorkerWarmUsage(owner, () => { throw new Error("append failed"); });
  const rows = take(owner);
  assert.equal(rows.length, 1, "a row whose report failed is offered again");
  assert.equal(rows[0]!.provider, "p");
  assert.equal(rows[0]!.model, "m");
  assert.equal(rows[0]!.usage.input, 20);
  assert.ok(Math.abs(rows[0]!.usage.cost.total - 0.2) < 1e-9);
  assert.deepEqual(take(owner), []);
  assert.deepEqual(take({}), []);
});

test("warm usage under a key without a provider is dropped, not reported as a broken provider/model", async (t) => {
  const { sessionId, owner } = setup(t);
  const source = fakeSource();
  const streamSimple = source.streamSimple;
  source.streamSimple = (...args) => {
    const stream = streamSimple(...args), result = stream.result.bind(stream);
    stream.result = async () => ({ ...(await result()), provider: "" });
    return stream;
  };
  armWorkerRequest(sessionId);
  noteWorkerRequest(sessionId, { model, context: context(200_000), options: { sessionId }, source, owner });
  await advance(t, DELAY);
  assert.equal(source.calls.length, 1);
  const rows: unknown[] = [];
  takeWorkerWarmUsage(owner, (row) => rows.push(row));
  assert.deepEqual(rows, []);
  takeWorkerWarmUsage(owner, () => assert.fail("the malformed key was deleted"));
});

test("an arm no request took is dropped by a settle or a stop, so a later unarmed request is not warmed", async (t) => {
  const { sessionId, owner } = setup(t);
  const source = fakeSource();
  armWorkerRequest(sessionId);
  settleWorkerConversation(sessionId);
  noteWorkerRequest(sessionId, { model, context: context(200_000), options: { sessionId }, source, owner });
  armWorkerRequest(sessionId);
  stopWorkerWarming(sessionId);
  noteWorkerRequest(sessionId, { model, context: context(200_000), options: { sessionId }, source, owner });
  await advance(t, DELAY);
  assert.equal(source.calls.length, 0);
});

test("cancelling an owner aborts its refresh in flight and leaves other owners' runs", async (t) => {
  const { sessionId, owner } = setup(t);
  const hanging = fakeSource(true), other = fakeSource();
  armWorkerRequest(sessionId);
  noteWorkerRequest(sessionId, { model, context: context(200_000), options: { sessionId }, source: hanging, owner });
  armWorkerRequest(sessionId + "-other");
  noteWorkerRequest(sessionId + "-other", { model, context: context(200_000), options: {}, source: other, owner: {} });
  t.after(() => stopWorkerWarming(sessionId + "-other"));
  await advance(t, DELAY);
  assert.equal(hanging.calls.length, 1);
  assert.equal(hanging.calls[0]!.signal!.aborted, false);
  cancelWorkerWarmingForOwner(owner);
  assert.equal(hanging.calls[0]!.signal!.aborted, true);
  await advance(t, DELAY);
  assert.equal(other.calls.length, 2);
});

test("a new request for the same conversation replaces its run", async (t) => {
  const { sessionId, owner } = setup(t);
  const first = fakeSource(), second = fakeSource();
  armWorkerRequest(sessionId);
  noteWorkerRequest(sessionId, { model, context: context(200_000), options: { sessionId }, source: first, owner });
  await advance(t, DELAY / 2);
  armWorkerRequest(sessionId);
  noteWorkerRequest(sessionId, { model, context: context(200_000), options: { sessionId }, source: second, owner });
  await advance(t, DELAY / 2);
  assert.equal(first.calls.length, 0);
  await advance(t, DELAY / 2);
  assert.equal(second.calls.length, 1);
});

test("first-turn prompt estimation includes systemPrompt and tools, and ignores errored assistant usage", async (t) => {
  const { sessionId, owner } = setup(t);
  const source = fakeSource();
  // 200k tokens worth of system prompt (~700k chars at 3.5 chars/token), with an errored assistant message whose usage must be ignored by estimateContextTokens.
  const errored = { ...assistant(10), stopReason: "error" as const };
  const ctx: Context = { systemPrompt: "s".repeat(700_000), messages: [{ role: "user", content: "hi", timestamp: 0 }, errored, { role: "user", content: "retry", timestamp: 1 }] };
  armWorkerRequest(sessionId);
  noteWorkerRequest(sessionId, { model, context: ctx, options: { sessionId }, source, owner });
  await advance(t, DELAY);
  assert.equal(source.calls.length, 1);
});

test("a request that was not armed is not warmed, and an arm is taken by one request", async (t) => {
  const { sessionId, owner } = setup(t);
  const source = fakeSource();
  noteWorkerRequest(sessionId, { model, context: context(200_000), options: { sessionId }, source, owner });
  armWorkerRequest(sessionId);
  noteWorkerRequest(sessionId, { model, context: context(200_000), options: { sessionId }, source, owner });
  noteWorkerRequest(sessionId, { model, context: context(200_000), options: { sessionId }, source, owner });
  await advance(t, DELAY);
  assert.equal(source.calls.length, 0);
});

import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";

/**
 * A second host, as Pi loads one: this package's sources beside a pi-durable of their own, everything else shared.
 * Both are real copies on disk, so their modules, and what pi-durable keeps in them, are apart from this package's.
 */
function secondHost() {
  const dir = mkdtempSync(join(tmpdir(), "codemode-host-"));
  process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  const root = join(import.meta.dirname, ".."), modules = join(root, "node_modules"), own = join(dir, "node_modules");
  mkdirSync(join(own, "@earendil-works"), { recursive: true });
  for (const name of readdirSync(modules)) if (name !== "@earendil-works" && !name.startsWith(".")) symlinkSync(join(modules, name), join(own, name));
  for (const name of readdirSync(join(modules, "@earendil-works"))) {
    const from = join(modules, "@earendil-works", name), to = join(own, "@earendil-works", name);
    if (name === "pi-durable") cpSync(from, to, { recursive: true }); else symlinkSync(from, to);
  }
  cpSync(join(root, "src"), join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  return dir;
}

async function load(dir: string) {
  const own = (path: string) => import(pathToFileURL(join(dir, path)).href);
  return {
    codemode: await own("src/worker-codemode.ts") as typeof import("./worker-codemode.ts"),
    runtime: await own("src/durable-runtime.ts") as typeof import("./durable-runtime.ts"),
    durable: await own("node_modules/@earendil-works/pi-durable/dist/index.js") as typeof import("@earendil-works/pi-durable"),
  };
}
type Host = Awaited<ReturnType<typeof load>>;
const otherDir = secondHost();
const first = await load(join(import.meta.dirname, "..")), second = await load(otherDir);

/** A tool that parks for `ms` once, so the script calling it parks too. */
const napping = ({ durable }: Host) => durable.defineExtension({
  name: "nap",
  tools: [durable.defineTool({
    name: "nap",
    description: "sleeps",
    parameters: { type: "object", properties: { ms: { type: "number" } } } as never,
    replay: "safe",
    async execute(args: any, api: any) {
      if (!api.checkpoint) return { kind: "sleep" as const, until: api.now() + args.ms, checkpoint: {} };
      return { output: [{ type: "text" as const, text: "woke" }] };
    },
  })],
});

/** One session: every call with it reaches the same runtime. */
const context = () => {
  const id = `memory-${crypto.randomUUID()}`;
  return { cwd: tmpdir(), sessionManager: { getSessionId: () => id, getSessionDir: () => "" }, modelRegistry: { getAll: () => [], getProvider: () => undefined } } as never;
};

/** A worker of `host`'s runtime whose model runs one script that naps `ms` under a `timeout`. */
async function script(host: Host, ctx: never, name: string, ms: number, timeout: number) {
  const extensions = [host.codemode.workerCodemode(), napping(host)] as never[];
  const runtime = await host.runtime.getDurableRuntime(ctx, name, extensions);
  const faux = fauxProvider();
  runtime.models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage([fauxToolCall("codemode", { code: `// @options: {"timeout_ms": ${timeout}}\nreturn await tools.nap({ ms: ${ms} })` })], { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
  const model = faux.getModel();
  const worker = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions } }, BACKGROUND_CONTEXT);
  const submission = await worker.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT);
  const parked = async () => {
    const graph = await runtime.harness.watchTaskGraph(BACKGROUND_CONTEXT);
    const asleep = (value: typeof graph.value) => Object.values(value.tasks).some((task) => task.kind === "pi.codemode.deadline" && task.state.status === "sleeping");
    if (!asleep(graph.value)) await new Promise<void>((resolve) => graph.start(async (call) => { if (call.kind === "value" && asleep(call.value)) resolve(); }));
    await graph.stop();
  };
  const result = async () => {
    await submission.wait(BACKGROUND_CONTEXT);
    return JSON.stringify((await worker.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT)).items.filter((entry: any) => entry.kind === "pi.tool-result"));
  };
  return { worker, parked, result };
}

for (const [order, hosts] of [["this package's host first", [first, second]], ["the other host first", [second, first]]] as const) {
  test(`each host's runtime ends its own timed script, woken, timed out or aborted: ${order}`, async () => {
    const ran = new Set<unknown>(), start = CodemodeSandbox.prototype.start;
    CodemodeSandbox.prototype.start = function (this: CodemodeSandbox, ...args: Parameters<typeof start>) { ran.add(this); return start.apply(this, args); };
    const open: [Host, never, string][] = [];
    try {
      // Both extensions exist before either runs, the first host's built first.
      for (const host of hosts) host.codemode.workerCodemode();
      for (const [index, host] of hosts.entries()) {
        const ctx = context(), name = `codemode-${index}`;
        open.push([host, ctx, name]);
        const woken = await (await script(host, ctx, name, 300, 60_000)).result();
        assert.match(woken, /woke/);
        assert.doesNotMatch(woken, /defineSignal/);
        const late = await (await script(host, ctx, name, 60_000, 500)).result();
        assert.match(late, /deadline|timed? ?out/i);
        assert.doesNotMatch(late, /defineSignal/);
        const stopped = await script(host, ctx, name, 60_000, 60_000);
        await stopped.parked();
        await stopped.worker.abort(BACKGROUND_CONTEXT);
        const aborted = await stopped.result();
        assert.match(aborted, /abort/i);
        assert.doesNotMatch(aborted, /defineSignal/);
      }
      assert.equal(ran.size, 1, "one sandbox for both");
    } finally {
      CodemodeSandbox.prototype.start = start;
      for (const [host, ctx, name] of open) await host.runtime.closeDurableRuntime(ctx, name);
      await first.codemode.closeWorkerCodemode();
    }
  });
}

test("the copies share one sandbox and one inline budget, each removes its own extension, and the last holder closes both", async () => {
  let reads = 0, closed = 0;
  const close = CodemodeSandbox.prototype.close;
  CodemodeSandbox.prototype.close = function (this: CodemodeSandbox) { closed++; return close.call(this); };
  try {
    first.codemode.configureWorkerCodemode(() => { reads++; return 5_000; });
    first.codemode.holdWorkerCodemode("first");
    second.codemode.holdWorkerCodemode("second");
    const own = first.codemode.workerCodemode();
    assert.deepEqual(second.codemode.codemodeAgent(undefined).agent, {}, "the second host has none installed yet");
    const other = second.codemode.workerCodemode();
    assert.notEqual(other, own);
    assert.equal(reads, 1, "the budget is the sandbox's, read when it is created");
    for (const [host, extension] of [[first, own], [second, other]] as const) {
      assert.equal(host.codemode.workerCodemode(), extension);
      assert.equal((host.codemode.codemodeAgent(undefined).agent as { extensions: { remove: unknown[] } }).extensions.remove[0], extension);
    }
    await first.codemode.releaseWorkerCodemode("first");
    assert.equal(closed, 0);
    await second.codemode.releaseWorkerCodemode("second");
    assert.equal(closed, 1);
    assert.notEqual(first.codemode.workerCodemode(), own, "a new sandbox gets new extensions");
  } finally {
    CodemodeSandbox.prototype.close = close;
    first.codemode.configureWorkerCodemode(() => undefined);
    await first.codemode.closeWorkerCodemode();
  }
});

test("a host loaded again, as by /reload, finds the extension its pi-durable built before", async () => {
  try {
    for (const [host, dir] of [[first, join(import.meta.dirname, "..")], [second, otherDir]] as const) {
      const built = host.codemode.workerCodemode();
      const again = await import(pathToFileURL(join(dir, "src/worker-codemode.ts")).href + "?reload") as typeof import("./worker-codemode.ts");
      assert.notEqual(again.workerCodemode, host.codemode.workerCodemode, "a separate module instance");
      assert.equal(again.workerCodemode(), built);
    }
  } finally { await first.codemode.closeWorkerCodemode(); }
});

test("an open runtime keeps the extension it installed when another pi-durable offers its own, as after a /reload that loaded a new one", async () => {
  const ctx = context();
  try {
    const own = first.codemode.workerCodemode(), other = second.codemode.workerCodemode();
    await first.runtime.getDurableRuntime(ctx, "codemode-kept", [own]);
    const { registry } = await first.runtime.getDurableRuntime(ctx, "codemode-kept", [other]);
    assert.equal(registry.snapshot().extension(own.name), own);
  } finally { await first.runtime.closeDurableRuntime(ctx, "codemode-kept"); await first.codemode.closeWorkerCodemode(); }
});

test("scripts of both hosts together never exceed the limit, and all of them finish", async () => {
  const limit = 2, before = process.env.PI_CODEMODE_MAX_WORKERS;
  const hosts = [first, second, first, second];
  // Per script: its gate tool is entered, the gate opens, its codemode call settles.
  const step = () => { let resolve!: () => void; const promise = new Promise<void>((done) => { resolve = done; }); return { promise, resolve }; };
  const steps = () => hosts.map(step);
  const entered = steps(), opened = steps(), settled = steps(), all = step();
  const running = new Set<number>(), seen = new Set<number>();
  let calls = 0;
  /** The host's extension, reporting when each call is made, gets past the queue, and settles. */
  const watched = (host: Host) => {
    const extension = host.codemode.workerCodemode();
    return { ...extension, tools: extension.tools!.map((tool: any) => ({ ...tool, execute(args: any, api: any, context: any) {
      const id = Number(/id: (\d)/.exec(args.code)![1]);
      const result = tool.execute(args, new Proxy(api, { get(target, key) {
        const value = Reflect.get(target, key);
        if (typeof value !== "function") return value;
        if (key !== "agent") return value.bind(target);
        // A script asks for its agent first thing once it has a slot.
        return (...rest: unknown[]) => { if (!seen.has(id)) { seen.add(id); running.add(id); } return value.apply(target, rest); };
      } }), context);
      const done = () => { running.delete(id); settled[id].resolve(); };
      result.then(done, done);
      if (++calls === hosts.length) all.resolve();
      return result;
    } })) };
  };
  const gate = ({ durable }: Host) => durable.defineExtension({
    name: "gate",
    tools: [durable.defineTool({
      name: "gate",
      description: "waits to be opened",
      parameters: { type: "object", properties: { id: { type: "number" } } } as never,
      replay: "safe",
      async execute(args: any) { entered[args.id].resolve(); await opened[args.id].promise; return { output: [{ type: "text" as const, text: "passed" }] }; },
    })],
  });
  /** Once the microtasks have run, every script that was given a slot has asked for its agent. */
  const quiet = () => new Promise<void>((resolve) => setImmediate(resolve));
  const open: [Host, never, string][] = [];
  process.env.PI_CODEMODE_MAX_WORKERS = String(limit);
  try {
    const results: (() => Promise<string>)[] = [];
    for (const [id, host] of hosts.entries()) {
      const ctx = context(), name = `codemode-queue-${id}`, extensions = [watched(host), gate(host)] as never[];
      open.push([host, ctx, name]);
      const runtime = await host.runtime.getDurableRuntime(ctx, name, extensions);
      const faux = fauxProvider();
      runtime.models.setProvider(faux.provider);
      faux.setResponses([fauxAssistantMessage([fauxToolCall("codemode", { code: `return await tools.gate({ id: ${id} })` })], { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
      const model = faux.getModel();
      const worker = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions } }, BACKGROUND_CONTEXT);
      const submission = await worker.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT);
      results.push(async () => {
        await submission.wait(BACKGROUND_CONTEXT);
        return JSON.stringify((await worker.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT)).items.filter((entry: any) => entry.kind === "pi.tool-result"));
      });
    }
    await all.promise;
    for (let finished = 0; finished < hosts.length; finished++) {
      await quiet();
      assert.equal(running.size, Math.min(limit, hosts.length - finished), `scripts past the queue after ${finished} finished`);
      const [id] = running;
      await entered[id].promise;
      opened[id].resolve();
      await settled[id].promise;
    }
    for (const result of results) assert.match(await result(), /passed/);
  } finally {
    for (const step of opened) step.resolve();
    if (before === undefined) delete process.env.PI_CODEMODE_MAX_WORKERS; else process.env.PI_CODEMODE_MAX_WORKERS = before;
    for (const [host, ctx, name] of open) await host.runtime.closeDurableRuntime(ctx, name);
    await first.codemode.closeWorkerCodemode();
  }
});

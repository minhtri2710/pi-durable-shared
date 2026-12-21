import assert from "node:assert/strict";
import test from "node:test";
import { createSemaphore } from "./semaphore.ts";
import { queued } from "./worker-codemode.ts";

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a semaphore past its limit makes callers wait in order, and a release hands the slot on", async () => {
  const semaphore = createSemaphore(() => 2);
  const order: string[] = [];
  const first = await semaphore.acquire(), second = await semaphore.acquire();
  const third = semaphore.acquire().then((release) => { order.push("third"); return release; });
  const fourth = semaphore.acquire().then((release) => { order.push("fourth"); return release; });
  await tick();
  assert.deepEqual([semaphore.active, semaphore.waiting, order], [2, 2, []]);
  first();
  first();
  await tick();
  assert.deepEqual([semaphore.active, semaphore.waiting, order], [2, 1, ["third"]], "releasing twice frees one slot");
  second();
  await tick();
  assert.deepEqual(order, ["third", "fourth"]);
  (await third)(); (await fourth)();
  assert.equal(semaphore.active, 0);
});

test("a waiter whose signal aborts leaves the queue and never takes a slot", async () => {
  const semaphore = createSemaphore(() => 1);
  const held = await semaphore.acquire();
  const controller = new AbortController();
  const waiting = semaphore.acquire(controller.signal);
  const next = semaphore.acquire();
  controller.abort(new Error("stopped"));
  await assert.rejects(waiting, /stopped/);
  assert.equal(semaphore.waiting, 1);
  await assert.rejects(semaphore.acquire(controller.signal), /stopped/, "an aborted signal is refused at once");
  held();
  (await next)();
  assert.deepEqual([semaphore.active, semaphore.waiting], [0, 0]);
});

test("the limit is read at each release, so a raised limit admits waiters", async () => {
  let limit = 1;
  const semaphore = createSemaphore(() => limit);
  const held = await semaphore.acquire();
  const waiting = semaphore.acquire();
  limit = 2;
  held();
  (await waiting)();
  assert.equal(semaphore.active, 0);
});

test("the code mode tool waits for a slot instead of throwing, runs one script per slot, and frees the slot when the script fails", async () => {
  const semaphore = createSemaphore(() => 1);
  let running = 0, peak = 0;
  const gates: (() => void)[] = [];
  const tool = { name: "codemode", execute: async (args: { fail?: boolean }) => {
    running++; peak = Math.max(peak, running);
    await new Promise<void>((resolve) => gates.push(resolve));
    running--;
    if (args.fail) throw new Error("script failed");
    return "ok";
  } };
  const [held] = queued({ name: "codemode", tools: [tool] } as never, semaphore).tools! as unknown as { execute(...call: unknown[]): Promise<unknown> }[];
  const first = held.execute({ fail: true }, {}, {}), second = held.execute({}, {}, {});
  await tick();
  assert.deepEqual([running, semaphore.waiting], [1, 1]);
  gates.shift()!();
  await assert.rejects(first, /script failed/);
  await tick();
  assert.deepEqual([running, semaphore.waiting], [1, 0], "the failure freed the slot for the waiting script");
  gates.shift()!();
  assert.equal(await second, "ok");
  assert.equal(peak, 1);
  // A cancelled call that is still queued never starts its script.
  const blocker = held.execute({}, {}, {});
  const controller = new AbortController();
  const cancelled = held.execute({}, {}, { abortSignal: controller.signal });
  await tick();
  controller.abort(new Error("cancelled"));
  await assert.rejects(cancelled, /cancelled/);
  gates.shift()!();
  await blocker;
  assert.deepEqual([running, semaphore.active], [0, 0]);
});

test("queued wraps the tool named codemode even when it is not tools[0]", async () => {
  const semaphore = createSemaphore(() => 1);
  const other = { name: "helper", execute: async () => "helper-ok" };
  const codemode = { name: "codemode", execute: async () => { assert.equal(semaphore.active, 1); return "codemode-ok"; } };
  const wrapped = queued({ name: "codemode", tools: [other, codemode] } as never, semaphore);
  assert.equal(wrapped.tools![0], other, "non-codemode tools are untouched");
  assert.equal(await (wrapped.tools![1] as any).execute({}, {}, {}), "codemode-ok");
  assert.equal(semaphore.active, 0);
});

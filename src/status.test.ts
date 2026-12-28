import assert from "node:assert/strict";
import test from "node:test";
import { defineDoc } from "@earendil-works/pi-durable";
import { formatElapsed, plain, preview, sessionHolder, stopStatus, trackStatus, type StatusHolder } from "./status.ts";

const Doc = defineDoc<{ n: number }>({ kind: "status.test", version: 1, scope: "session", initial: () => ({ n: 0 }), checkpointWhen: () => false });
const view = (extra: object = {}) => ({ doc: Doc, status: "s", widget: "w", render: (value: { n: number }) => ({ status: value.n ? `n=${value.n}` : undefined, lines: value.n ? [`line ${value.n}`] : [] }), ...extra });

function fakeRuntime() {
  let listener: ((call: { kind: string }) => Promise<void>) | undefined, closed: () => void = () => {};
  const watch = { value: { n: 1 }, stopped: 0, closed: new Promise<void>((resolve) => { closed = resolve; }), start: (fn: typeof listener) => { listener = fn; }, stop: async () => { watch.stopped++; } };
  const runtime = { harness: { commit: async (fn: (tx: unknown) => Promise<void>) => { await fn({ doc: async () => ({}) }); }, watchDoc: async () => watch } } as never;
  return { runtime, watch, push: async (n: number) => { watch.value = { n }; await listener?.({ kind: "value" }); }, end: () => closed() };
}
function fakeUi() {
  const calls: unknown[][] = [];
  const rawWidgets: unknown[] = [];
  return { calls, rawWidgets, ui: { setStatus: (...args: unknown[]) => calls.push(["status", ...args]), setWidget: (key: string, content: unknown) => { rawWidgets.push(content); calls.push(["widget", key, typeof content === "function" ? (content as any)().render(40) : content]); } } as never };
}

test("tracking shows the status and checklist, redraws on each commit and clears when stopped", async () => {
  const { runtime, push } = fakeRuntime(), { ui, calls } = fakeUi(), holder: StatusHolder = {};
  await trackStatus(holder, ui, runtime, view());
  assert.deepEqual(calls.slice(-2), [["status", "s", "n=1"], ["widget", "w", ["line 1"]]]);
  await push(2);
  assert.deepEqual(calls.slice(-2), [["status", "s", "n=2"], ["widget", "w", ["line 2"]]]);
  stopStatus(holder, view(), ui);
  assert.equal(holder.tracked, undefined);
  assert.deepEqual(calls.slice(-2), [["status", "s", undefined], ["widget", "w", undefined]]);
  const before = calls.length;
  await push(3);
  assert.equal(calls.length, before, "a change after the stop leaves the cleared status cleared");
});

test("the same runtime is tracked once, and concurrent asks start one watcher", async () => {
  const { runtime, watch } = fakeRuntime(), { ui } = fakeUi(), holder: StatusHolder = {};
  await Promise.all([trackStatus(holder, ui, runtime, view()), trackStatus(holder, ui, runtime, view())]);
  assert.equal(watch.stopped, 0);
  await trackStatus(holder, ui, runtime, view());
  assert.equal(watch.stopped, 0);
  stopStatus(holder, view(), ui);
  assert.equal(watch.stopped, 1);
});

test("a watcher that ends clears its own status, an extra change source redraws and is released on stop", async () => {
  const { runtime, end } = fakeRuntime(), { ui, calls } = fakeUi(), holder: StatusHolder = {};
  let redraw: (() => void) | undefined, released = 0;
  await trackStatus(holder, ui, runtime, view({ onChange: (fn: () => void) => { redraw = fn; return () => { released++; }; } }));
  const drawn = calls.length;
  redraw!();
  assert.equal(calls.length, drawn + 2);
  end();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(holder.tracked, undefined);
  assert.equal(released, 1);
  assert.deepEqual(calls.slice(-2), [["status", "s", undefined], ["widget", "w", undefined]]);
});

test("a runtime whose document cannot be watched leaves no claim behind", async () => {
  const { ui } = fakeUi(), holder: StatusHolder = {};
  const runtime = { harness: { commit: async () => { throw new Error("closed"); }, watchDoc: async () => undefined } } as never;
  await trackStatus(holder, ui, runtime, view());
  assert.equal(holder.tracked, undefined);
});

test("text helpers remove control characters, cut a preview to one line, and name a session's claim", () => {
  assert.equal(plain("a\u001b[31mb\nc"), plain("a\u001b[31mb") + "\nc");
  assert.doesNotMatch(plain("x\u0007y"), /\u0007/);
  assert.equal(preview("a   b\n c", 20), "a b c");
  assert.equal(preview("x".repeat(30), 10), "xxxxxxx...");
  assert.equal(sessionHolder("pi-swarm", { sessionManager: { getSessionId: () => "s1" } } as never), "pi-swarm:s1");
});

test("formatElapsed gives seconds, minutes with seconds, then hours with minutes", () => {
  assert.deepEqual([0, 45_999, 192_000, 3_900_000, -5].map(formatElapsed), ["0s", "45s", "3m12s", "1h05m", "0s"]);
});

test("trackStatus passes a component factory in tui mode and string[] in non-tui modes such as rpc", async () => {
  const tuiRun = fakeRuntime(), tuiUi = fakeUi(), tuiHolder: StatusHolder = {};
  await trackStatus(tuiHolder, tuiUi.ui, tuiRun.runtime, view(), "tui");
  assert.equal(typeof tuiUi.rawWidgets.at(-1), "function");
  stopStatus(tuiHolder, view(), tuiUi.ui);

  const rpcRun = fakeRuntime(), rpcUi = fakeUi(), rpcHolder: StatusHolder = {};
  await trackStatus(rpcHolder, rpcUi.ui, rpcRun.runtime, view(), "rpc");
  assert.deepEqual(rpcUi.rawWidgets.at(-1), ["line 1"]);
  await rpcRun.push(0);
  assert.equal(rpcUi.rawWidgets.at(-1), undefined);
  stopStatus(rpcHolder, view(), rpcUi.ui);
});

test("preview cuts no surrogate pair in half", () => {
  for (const before of [5, 6]) {
    const cut = preview("a".repeat(before) + "\u{1F600}".repeat(4), 10);
    assert.ok(!/\p{Cs}/u.test(cut) && cut.length <= 10 && cut.endsWith("..."), JSON.stringify(cut));
  }
});

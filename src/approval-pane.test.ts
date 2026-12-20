import assert from "node:assert/strict";
import test from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { type DetailUpdate, openApprovalPane, type PaneRow, type PaneSpec } from "./approval-pane.ts";

const PAGE_DOWN = "\u001b[6~", DOWN = "\u001b[B", ESC = "\u001b";
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
type Item = PaneRow & { title: string };
const LONG = Array.from({ length: 60 }, (_, index) => `echo line-${index + 1}`).join("\n");

function harness(initial: Item[], overrides: Partial<PaneSpec<Item[], Item>> = {}) {
  let items = initial, changed: (() => void) | undefined, unsubscribed = false;
  const calls = { blocked: [] as unknown[], decided: [] as unknown[], stopped: [] as string[], notices: [] as string[], details: [] as string[], unwatched: [] as string[], hosted: [] as string[] };
  const shows = new Map<string, (update: DetailUpdate) => void>();
  const spec: PaneSpec<Item[], Item> = {
    host: "demo", noun: "item", listRows: 5, nonInteractive: "needs a tui", emptyNotice: "none",
    load: async () => items, rows: (view) => view, subscribe: (listener) => { changed = listener; return () => { unsubscribed = true; }; },
    decide: async (taskId, allow) => { calls.decided.push([taskId, allow]); return "delivered"; },
    detail: { name: "detail", watch: (id, show) => { calls.details.push(id); shows.set(id, show); show({ lines: [`detail of ${id}`] }); return () => { calls.unwatched.push(id); }; } },
    stop: { label: "stop", confirm: (row) => `Stop ${row.title}? y/n`, acting: (row) => `Stopping ${row.title}`, run: async (id) => { calls.stopped.push(id); } },
    title: (_view, rows, waiting) => `Demo · ${rows.length} total${waiting ? ` · ${waiting} awaiting approval` : ""}`,
    rule: (current) => current ? `about ${current.title}` : "",
    body: ({ current, detail }) => current ? [detail?.join("\n") ?? "Loading...", "board line"] : ["nothing"],
    hints: () => ["h custom"],
    key: (data) => { if (data !== "h") return false; calls.hosted.push(data); return true; },
    ...overrides,
  };
  const run = async (body: (pane: any) => Promise<void>, mode = "tui", rows = 40) => {
    initTheme();
    let closed = false;
    const ui = {
      notify: (message: string) => calls.notices.push(message),
      custom: async (factory: Function, options: { blocked?: unknown }) => {
        calls.blocked.push(options.blocked);
        const tui = { terminal: { rows }, requestRender: () => {} };
        const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text };
        const pane = factory(tui, theme, new KeybindingsManager(TUI_KEYBINDINGS), () => { closed = true; });
        await tick();
        try { await body(pane); } finally { pane.dispose(); }
      },
    };
    await openApprovalPane({ mode, ui } as never, spec);
    return { closed };
  };
  return { run, calls, show: (id: string, update: DetailUpdate) => shows.get(id)!(update), set: (next: Item[]) => { items = next; changed?.(); }, unsubscribed: () => unsubscribed };
}
const item = (id: string, extra: Partial<Item> = {}): Item => ({ id, title: `T${id}`, active: true, label: `● T${id}`, parked: [], ...extra });

test("a non-interactive session is told so, and an empty list opens nothing", async () => {
  const h = harness([item("a")]);
  await h.run(async () => assert.fail("no pane"), "print");
  assert.deepEqual(h.calls.notices, ["needs a tui"]);
  const empty = harness([]);
  await empty.run(async () => assert.fail("no pane"));
  assert.deepEqual(empty.calls.notices, ["none"]);
});

test("the pane lists rows in a closed frame, loads the selected one's detail, follows pushed changes and takes the host's keys", async () => {
  const h = harness([item("a", { parked: [{ taskId: 7, command: "git push" }] }), item("b")]);
  await h.run(async (pane) => {
    const screen = pane.render(100).join("\n");
    assert.match(screen, /Demo · 2 total · 1 awaiting approval/);
    assert.match(screen, /demo:7 waits: git push/);
    assert.match(screen, /about Ta/);
    assert.match(screen, /detail of a/);
    assert.match(screen, /h custom/);
    for (const line of pane.render(100)) assert.match(line, /^[╭│├╰].*[╮│┤╯]$/);
    pane.handleInput(DOWN);
    await tick();
    assert.match(pane.render(100).join("\n"), /detail of b/);
    assert.deepEqual(h.calls.details.slice(-1), ["b"]);
    pane.handleInput("h");
    assert.deepEqual(h.calls.hosted, ["h"]);
    h.set([item("b", { title: "Renamed", label: "● Renamed" })]);
    await tick();
    assert.match(pane.render(100).join("\n"), /Renamed/);
    pane.handleInput(ESC);
  });
  assert.equal(h.unsubscribed(), true);
});

test("d denies at once, a asks with the whole command and allows only on y, any other key goes back", async () => {
  const h = harness([item("a", { parked: [{ taskId: 7, command: "git push" }] })]);
  await h.run(async (pane) => {
    pane.handleInput("d"); await tick();
    assert.deepEqual(h.calls.decided, [[7, false]]);
    pane.handleInput("a");
    assert.match(pane.render(100).join("\n"), /Allow demo:7\?/);
    pane.handleInput("n");
    assert.deepEqual(h.calls.decided, [[7, false]]);
    pane.handleInput("a"); pane.render(100);
    pane.handleInput("y"); await tick();
    assert.deepEqual(h.calls.decided, [[7, false], [7, true]]);
  });
});

test("a command longer than the pane is allowed only after its end has been on screen, and a page moves by the rows shown", async () => {
  const h = harness([item("a", { parked: [{ taskId: 9, command: LONG }] })]);
  await h.run(async (pane) => {
    pane.handleInput("a");
    const first = pane.render(100).join("\n");
    assert.match(first, /echo line-1\b/);
    assert.doesNotMatch(first, /echo line-60\b/);
    pane.handleInput("y");
    assert.match(pane.render(100).join("\n"), /Read the command to its end/);
    assert.deepEqual(h.calls.decided, []);
    const seen = new Set<number>();
    for (let page = 0; page < 20 && !pane.render(100).join("\n").includes("echo line-60"); page++) {
      for (const match of pane.render(100).join("\n").matchAll(/echo line-(\d+)\b/g)) seen.add(Number(match[1]));
      pane.handleInput(PAGE_DOWN);
    }
    for (const match of pane.render(100).join("\n").matchAll(/echo line-(\d+)\b/g)) seen.add(Number(match[1]));
    assert.equal(seen.size, 60, "no line skipped between pages");
    pane.handleInput("y"); await tick();
    assert.deepEqual(h.calls.decided, [[9, true]]);
  });
});

test("x then y stops the selected row, any other key does not, and a row that cannot be stopped offers no x", async () => {
  const h = harness([item("a"), item("b", { active: false })]);
  await h.run(async (pane) => {
    pane.handleInput("x");
    assert.match(pane.render(100).join("\n"), /Stop Ta\? y\/n/);
    pane.handleInput("n");
    assert.deepEqual(h.calls.stopped, []);
    pane.handleInput("x"); pane.handleInput("y"); await tick();
    assert.deepEqual(h.calls.stopped, ["a"]);
    pane.handleInput(DOWN); await tick();
    assert.doesNotMatch(pane.render(100).join("\n"), /x stop/);
    pane.handleInput("x");
    assert.doesNotMatch(pane.render(100).join("\n"), /Stop Tb/);
  });
});

test("one detail watch is open, for the selected row: it shows each update, moves with the selection and closes with the pane", async () => {
  const h = harness([item("a"), item("b")]);
  await h.run(async (pane) => {
    assert.deepEqual(h.calls.details, ["a"]);
    h.show("a", { lines: ["first", "second\nthird"] });
    assert.match(pane.render(100).join("\n"), /first[\s\S]*third/);
    h.show("a", { error: new Error("gone") });
    assert.match(pane.render(100).join("\n"), /Could not load the detail: gone/);
    pane.handleInput(DOWN);
    assert.deepEqual([h.calls.details, h.calls.unwatched], [["a", "b"], ["a"]]);
    h.show("a", { lines: ["stale"] });
    assert.doesNotMatch(pane.render(100).join("\n"), /stale/);
    h.set([item("b"), item("c")]);
    await tick();
    assert.deepEqual(h.calls.details, ["a", "b"], "a reload keeps the open watch");
  });
  assert.deepEqual(h.calls.unwatched, ["a", "b"]);
});

test("the detail watch stops while a parked command is shown for approval and opens again after", async () => {
  const h = harness([item("a", { parked: [{ taskId: 7, command: "git push" }] })]);
  await h.run(async (pane) => {
    pane.handleInput("a");
    assert.deepEqual(h.calls.unwatched, ["a"]);
    pane.handleInput("n");
    assert.deepEqual(h.calls.details, ["a", "a"]);
    assert.match(pane.render(100).join("\n"), /detail of a/);
  });
});

test("without decide the pane shows no parked command and a and d do nothing", async () => {
  const h = harness([item("a", { parked: [{ taskId: 7, command: "git push" }] })], { decide: undefined });
  await h.run(async (pane) => {
    pane.handleInput("a"); pane.handleInput("d"); await tick();
    const screen = pane.render(100).join("\n");
    assert.doesNotMatch(screen, /waits:/);
    assert.doesNotMatch(screen, /a\/d allow\/deny/);
    assert.deepEqual(h.calls.decided, []);
  });
});

test("a row label never puts control characters on the screen", async () => {
  const h = harness([item("a", { label: "● \u001b[31mred\u0007" })]);
  await h.run(async (pane) => {
    const screen = pane.render(100).join("\n");
    assert.match(screen, /● .*red/);
    assert.doesNotMatch(screen, /\u001b|\u0007/);
  });
});

test("on a terminal too short for any command row, y does not allow what was never shown; once it fits, the end must be read", async () => {
  const h = harness([item("a", { parked: [{ taskId: 4, command: "git push --force" }] })]);
  await h.run(async (pane) => {
    pane.handleInput("a"); pane.render(100);
    pane.handleInput("y"); await tick();
    assert.deepEqual(h.calls.decided, []);
    assert.match(pane.render(100).join("\n"), /Terminal too small/);
  }, "tui", 8);
  const roomy = harness([item("a", { parked: [{ taskId: 4, command: "git push --force" }] })]);
  await roomy.run(async (pane) => {
    pane.handleInput("a");
    const lines = pane.render(100);
    assert.match(lines.join("\n"), /git push --force/);
    assert.ok(lines.length <= Math.floor(40 * 0.9), "the pane fits the rows the overlay allows");
    pane.handleInput("y"); await tick();
    assert.deepEqual(roomy.calls.decided, [[4, true]]);
  });
});

test("a decision that finishes after the pane closed does not load the closed pane's list again", async () => {
  let loads = 0, finish: (value: string) => void = () => {};
  const rows = [item("a", { parked: [{ taskId: 7, command: "git push" }] })];
  const h = harness(rows, { load: async () => { loads++; return rows; }, decide: () => new Promise<string>((resolve) => { finish = resolve; }) });
  await h.run(async (pane) => { pane.handleInput("d"); });
  const before = loads;
  finish("delivered"); await tick(); await tick();
  assert.equal(loads, before);
});

test("a body taller than the pane shows which lines are on screen, and one that fits shows none", async () => {
  const many = Array.from({ length: 50 }, (_, index) => "body-" + (index + 1));
  const h = harness([item("a")], { body: () => many });
  await h.run(async (pane) => {
    const [, from, to] = pane.render(100).join("\n").match(/lines (\d+)-(\d+)\/50/) ?? assert.fail("no position");
    assert.equal(from, "1");
    assert.ok(pane.render(100).join("\n").includes("body-" + to));
    pane.handleInput(PAGE_DOWN);
    const [, nextFrom] = pane.render(100).join("\n").match(/lines (\d+)-\d+\/50/) ?? assert.fail("no position");
    assert.ok(Number(nextFrom) > 1 && Number(nextFrom) <= Number(to) + 1);
    for (const line of pane.render(100)) assert.match(line, /^[╭│├╰].*[╮│┤╯]$/);
  });
  const short = harness([item("a")]);
  await short.run(async (pane) => { assert.doesNotMatch(pane.render(100).join("\n"), /lines \d+-\d+\//); });
});

test("the pane reports itself blocked on a permission when it opens with a parked call it can answer, else on a question", async () => {
  const parked = [item("a", { parked: [{ taskId: 7, command: "git push" }] })];
  const asks = harness(parked);
  await asks.run(async () => {});
  const unanswerable = harness(parked, { decide: undefined });
  await unanswerable.run(async () => {});
  const idle = harness([item("a")]);
  await idle.run(async () => {});
  assert.deepEqual([asks, unanswerable, idle].map((h) => h.calls.blocked), [
    [{ kind: "permission", message: "Demo · 1 total · 1 awaiting approval" }],
    [{ kind: "question", message: "Demo · 1 total · 1 awaiting approval" }],
    [{ kind: "question", message: "Demo · 1 total" }],
  ]);
});


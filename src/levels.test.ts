import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { clearModelCooldowns, cooldownFile, demoteModel, MAX_MODEL_COOLDOWN_MS, MODEL_COOLDOWN_MS, modelCooldowns, resetTime } from "./cooldowns.ts";
import { clearModelBusy, fallbackModel, formatLevelsPrompt, formatModelFallback, isTransientModelError, markModelBusy, MODEL_LOAD_TTL_MS, modelLoad, onModelFallback, parseLevels, parsePresets, presetLevels, rankEntries, reportModelFallback, readLevels, registerLevelsProvider, reservePick, resetModelLoad, resolveLevel, type LevelsConfig } from "./levels.ts";

const DIR = mkdtempSync(join(tmpdir(), "levels-"));
process.once("exit", () => rmSync(DIR, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = DIR;

const registry = (known: string[], authenticated: string[]) => ({
  find: (provider: string, id: string) => known.includes(`${provider}/${id}`) ? { provider, id } : undefined,
  hasConfiguredAuth: (model: { provider: string; id: string }) => authenticated.includes(`${model.provider}/${model.id}`),
}) as never;

test("parseLevels keeps valid entries and names the bad value", () => {
  assert.deepEqual(parseLevels({ hard: [{ model: "a/b", thinking: "high", max: 2 }, { model: "c/d" }] }, "f"), { hard: [{ model: "a/b", thinking: "high", max: 2 }, { model: "c/d" }] });
  assert.deepEqual(parseLevels(undefined, "f"), {});
  for (const [raw, message] of [
    [[], /levels in f must be an object/],
    [{ extreme: [] }, /unknown level "extreme"/],
    [{ easy: { model: "a/b" } }, /levels.easy in f must be an array/],
    [{ easy: ["a/b"] }, /levels.easy\[0\] in f must be an object/],
    [{ easy: [{ model: "ab" }] }, /model must be "provider\/id"/],
    [{ easy: [{ model: "a/b c" }] }, /model must be "provider\/id"/],
    [{ easy: [{ model: "a/b", thinking: "huge" }] }, /thinking must be one of/],
    ...[0, -1, 1.5, "2", null].map((max) => [{ easy: [{ model: "a/b", max }] }, /levels.easy\[0\] in f max must be a positive integer/] as const),
  ] as const) assert.throws(() => parseLevels(raw, "f"), message);
});

test("readLevels is the registered provider's levels, and none without a provider even when pi-utils.json exists", () => {
  writeFileSync(join(DIR, "pi-utils.json"), JSON.stringify({ levels: { easy: [{ model: "a/b" }] } }));
  assert.deepEqual(readLevels(), {});
  const first = registerLevelsProvider(() => ({ easy: [{ model: "a/b", thinking: "low" }] }));
  assert.deepEqual(readLevels(), { easy: [{ model: "a/b", thinking: "low" }] });
  const second = registerLevelsProvider(() => ({ hard: [{ model: "c/d" }] }));
  first();
  assert.deepEqual(readLevels(), { hard: [{ model: "c/d" }] }, "a stale unregister leaves the replacement");
  second();
  assert.deepEqual(readLevels(), {});
  const failing = registerLevelsProvider(() => { throw new Error("broken"); });
  assert.deepEqual(readLevels(), {});
  failing();
});

test("resolveLevel picks the first known, authenticated model of the level and is undefined otherwise", () => {
  const levels = { hard: [{ model: "a/missing" }, { model: "a/locked", thinking: "max" as const }, { model: "a/ok", thinking: "high" as const }, { model: "a/later" }] };
  const models = registry(["a/locked", "a/ok", "a/later"], ["a/ok", "a/later"]);
  assert.deepEqual(resolveLevel(models, "hard", levels), { provider: "a", modelId: "ok", spec: "a/ok", thinking: "high" });
  assert.equal(resolveLevel(models, "easy", levels), undefined);
  assert.equal(resolveLevel(models, undefined, levels), undefined);
  assert.equal(resolveLevel(registry([], []), "hard", levels), undefined);
});

test("formatLevelsPrompt lists configured levels in order and is undefined when none is set", () => {
  assert.equal(formatLevelsPrompt({}), undefined);
  assert.equal(formatLevelsPrompt({ easy: [] }), undefined);
  const text = formatLevelsPrompt({ medium: [{ model: "c/d" }], hard: [{ model: "a/b", thinking: "high" }, { model: "e/f" }] })!;
  assert.match(text, /least busy available model[^\n]*\n- medium: c\/d\n- hard: a\/b \(high\), e\/f\nPick the lowest level that fits: easy for [^\n]*; medium for [^\n]*; hard for [^\n]*\. A worker starts without this session's context[^\n]*$/);
  assert.doesNotMatch(text, /\n- easy/);
});

test("isTransientModelError: a model error that waiting or another model can get past is transient; an abort, auth or bad request is not", () => {
  for (const detail of [
    "429 model_cooldown: all credentials for faux-1 are cooling down",
    "rate_limit_error: Too many requests",
    "503 Service Unavailable",
    "overloaded_error",
    "insufficient_quota",
    "503 Service Unavailable connecting to 127.0.0.1:403",
    "429 rate limit (request_id: req-401)",
    "502 Bad Gateway at offset 400",
    "429 Too many requests, retry after 400 ms",
    "429 exit code 400",
  ]) assert.equal(isTransientModelError("model_error", detail), true, detail);
  for (const [reason, detail] of [
    ["aborted", undefined],
    ["model_error", "401 Unauthorized"],
    ["model_error", "400 invalid_request_error: max_tokens too large"],
    ["model_error", "403 Forbidden: rate limited project"],
    ["model_error", "HTTP 400 rate limit"],
    ["model_error", "HTTP/1.1 403 overloaded"],
    ["model_error", { status: 400, message: "rate limit" }],
    ["model_error", { statusCode: 401, message: "rate limit" }],
    ["model_error", { error: { code: 403, message: "rate limit" } }],
    ["model_error", { message: "400 bad request rate limit" }],
    ["model_error", "provider down"],
    ["turn_limit", "429"],
  ] as const) assert.equal(isTransientModelError(reason, detail), false, `${reason} ${JSON.stringify(detail)}`);
});

test("fallbackModel takes the next usable model of the levels listing the current one, skipping tried ones, and gives up outside any level", () => {
  const reg = { find: (provider: string, id: string) => ({ provider, id }), hasConfiguredAuth: (model: { provider: string }) => model.provider !== "nokey" } as any;
  const levels = { easy: [{ model: "p/w" }], medium: [{ model: "p/x" }, { model: "nokey/y" }, { model: "p/z", thinking: "high" as const }], hard: [{ model: "p/z" }, { model: "p/v" }] };
  const next = (current: string, attempted: string[] = []) => { clearModelCooldowns(); return fallbackModel(levels, reg, { provider: current.split("/")[0], modelId: current.split("/")[1] }, attempted, undefined)?.spec; };
  clearModelCooldowns();
  try {
    assert.deepEqual(fallbackModel(levels, reg, { provider: "p", modelId: "x" }, [], undefined), { provider: "p", modelId: "z", spec: "p/z", thinking: "high" });
    assert.equal(next("p/z"), "p/x");
    assert.equal(next("p/z", ["p/x"]), "p/v");
    assert.equal(next("p/x", ["p/z"]), undefined);
    assert.equal(next("p/unlisted"), undefined);
    assert.equal(fallbackModel({}, reg, { provider: "p", modelId: "x" }, [], undefined), undefined, "no levels, no fallback");
  } finally { clearModelCooldowns(); }
});

test("demoteModel and fallbackModel push a rate-limited model to the end of its levels without losing rotation when all are demoted", () => {
  const reg = registry(["p/a", "p/b", "p/c"], ["p/a", "p/b", "p/c"]);
  const levels = { medium: [{ model: "p/a" }, { model: "p/b" }, { model: "p/c" }] };
  // Every model idle at each pick, so only demotion orders them.
  const resolve = () => { resetModelLoad(); return resolveLevel(reg, "medium", levels)?.spec; };
  const fallback = (modelId: string) => { resetModelLoad(); return fallbackModel(levels, reg, { provider: "p", modelId }, [], undefined)?.spec; };
  clearModelCooldowns();
  try {
    assert.equal(resolve(), "p/a");
    assert.equal(fallback("a"), "p/b");
    assert.equal(resolve(), "p/b", "p/a is now at the end");
    assert.equal(fallback("b"), "p/c");
    assert.equal(resolve(), "p/c", "order is now [p/c, p/a, p/b]");
    demoteModel("p/c");
    assert.equal(resolve(), "p/a", "all demoted rotates back to the earliest demoted model");
  } finally { clearModelCooldowns(); resetModelLoad(); }
});

test("resolveLevel spreads picks over a level by load: least busy first, ties in configured order, demoted models still last", () => {
  const reg = registry(["p/a", "p/b", "p/c"], ["p/a", "p/b", "p/c"]);
  const levels = { hard: [{ model: "p/a" }, { model: "p/b" }, { model: "p/c" }] };
  const pick = () => resolveLevel(reg, "hard", levels)?.spec;
  clearModelCooldowns(); resetModelLoad();
  try {
    assert.deepEqual([pick(), pick(), pick(), pick()], ["p/a", "p/b", "p/c", "p/a"], "picks made together spread, then wrap in configured order");
    resetModelLoad();
    markModelBusy("main", "p/a");
    assert.equal(pick(), "p/b", "a model the main session runs on is avoided");
    resetModelLoad();
    for (const key of ["w1", "w2", "w3"]) markModelBusy(key, "p/b");
    demoteModel("p/a");
    assert.deepEqual([pick(), pick(), pick()], ["p/c", "p/c", "p/c"], "p/c until its load reaches p/b's, while the idle demoted p/a waits");
    assert.equal(pick(), "p/b", "tied at three, configured order decides");
  } finally { clearModelCooldowns(); resetModelLoad(); }
});

test("a model at its max is passed over for less loaded or busier uncapped ones, and still picked when every model is full", () => {
  const reg = registry(["p/a", "p/b", "p/c"], ["p/a", "p/b", "p/c"]);
  const levels = { hard: [{ model: "p/a", max: 2 }, { model: "p/b" }, { model: "p/c", max: 1 }] };
  const pick = () => resolveLevel(reg, "hard", levels)?.spec;
  clearModelCooldowns(); resetModelLoad();
  try {
    markModelBusy("main", "p/a");
    markModelBusy("w1", "p/a");
    for (const key of ["w2", "w3", "w4"]) markModelBusy(key, "p/b");
    assert.equal(pick(), "p/c", "p/a is at its max of two, its main-session conversation included");
    assert.deepEqual([pick(), pick()], ["p/b", "p/b"], "p/c is full now, so the uncapped p/b takes picks though busier than p/a");
    clearModelBusy("w1");
    assert.equal(pick(), "p/a", "below its max again, p/a is the least busy");
    const capped = { hard: [{ model: "p/a", max: 1 }, { model: "p/c", max: 1 }] };
    resetModelLoad();
    markModelBusy("x1", "p/a"); markModelBusy("x2", "p/a"); markModelBusy("x3", "p/c");
    assert.equal(resolveLevel(reg, "hard", capped)?.spec, "p/c", "every model full: the least busy one, never no model");
    demoteModel("p/c");
    assert.equal(resolveLevel(reg, "hard", capped)?.spec, "p/a", "a model in cooldown still ranks after a full one");
  } finally { clearModelCooldowns(); resetModelLoad(); }
});

test("load ends when cleared or after its TTL, and a conversation's first request takes over the pick made for it", () => {
  resetModelLoad();
  try {
    const now = Date.now();
    markModelBusy("w1", "p/a", MODEL_LOAD_TTL_MS, now);
    markModelBusy("w2", "p/b", 1000, now);
    assert.deepEqual([...modelLoad(now)], [["p/a", 1], ["p/b", 1]]);
    assert.deepEqual([...modelLoad(now + 1000)], [["p/a", 1]], "the TTL passed: a cancelled or crashed worker stops counting");
    clearModelBusy("w1");
    assert.equal(modelLoad(now).size, 0);
    const reg = registry(["p/a", "p/b"], ["p/a", "p/b"]);
    assert.equal(resolveLevel(reg, "hard", { hard: [{ model: "p/a" }, { model: "p/b" }] })?.spec, "p/a");
    markModelBusy("worker", "p/a");
    markModelBusy("worker", "p/a");
    assert.deepEqual([...modelLoad()], [["p/a", 1]], "the pick and its worker's requests count once");
  } finally { resetModelLoad(); }
});

test("today's skim case: the main session runs on astra and three hard tasks start together; the picks spread and astra waits for its turn", () => {
  const astra = "cliproxyapi/gpt-6.3-astra", opus = "claude-code/claude-opus-5-5", neon = "cliproxyapi/devin/gemini-4-neon";
  const reg = registry([astra, opus, neon], [astra, opus, neon]);
  const hard = (...models: string[]) => ({ hard: models.map((model) => ({ model })) });
  const run = (levels: ReturnType<typeof hard>) => {
    resetModelLoad();
    markModelBusy("main:skim", astra);
    const picks = [1, 2, 3].map(() => resolveLevel(reg, "hard", levels)!.spec);
    // Each worker's first request takes over the pick made for it: the load stays one per conversation.
    picks.forEach((model, i) => markModelBusy("worker:" + i, model));
    return { picks, load: Object.fromEntries(modelLoad()) };
  };
  clearModelCooldowns();
  try {
    const now = run(hard(opus, astra, neon));
    assert.deepEqual(now.picks, [opus, neon, opus], "astra, busy with the main session, gets none of them");
    assert.deepEqual(now.load, { [astra]: 1, [opus]: 2, [neon]: 1 });
    const before = run(hard(astra, opus, neon));
    assert.deepEqual(before.picks.slice(0, 2).sort(), [neon, opus].sort(), "with astra first, the idle models still go first");
    assert.ok(Object.values(before.load).every((n) => n <= 2), "four conversations over three models: none holds more than two");
    assert.deepEqual(before.load, { [astra]: 2, [opus]: 1, [neon]: 1 }, "astra gets a worker only once every model is as busy");
  } finally { clearModelCooldowns(); resetModelLoad(); }
});

test("a demoted model is skipped for the cooldown, then ranks by load and configured order again", (t) => {
  const reg = registry(["p/a", "p/b"], ["p/a", "p/b"]);
  const levels = { hard: [{ model: "p/a" }, { model: "p/b" }] };
  const pick = () => { resetModelLoad(); return resolveLevel(reg, "hard", levels)?.spec; };
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  clearModelCooldowns();
  try {
    demoteModel("p/a");
    assert.equal(pick(), "p/b");
    t.mock.timers.tick(MODEL_COOLDOWN_MS - 1);
    assert.equal(pick(), "p/b", "still cooling down");
    t.mock.timers.tick(1);
    assert.equal(pick(), "p/a", "after the cooldown the configured order is back");
  } finally { clearModelCooldowns(); resetModelLoad(); }
});

test("a reported model switch reaches every listener until it unsubscribes, and a throwing listener stops neither the others nor the report", () => {
  const seen: string[] = [];
  const offBroken = onModelFallback(() => { throw new Error("broken"); });
  const off = onModelFallback((event) => seen.push(`${event.sessionId} ${event.worker} ${event.from}>${event.to ?? "none"}`));
  try {
    reportModelFallback({ sessionId: "s1", worker: "swarm builder-1", from: "p/a", to: "p/b", reason: "429" });
    off();
    reportModelFallback({ sessionId: "s1", worker: "main session", from: "p/b", reason: "429" });
    assert.deepEqual(seen, ["s1 swarm builder-1 p/a>p/b"]);
  } finally { off(); offBroken(); }
});

test("formatModelFallback names the worker, both models, a clipped reason and the cooldown, or what was tried when none is left", (t) => {
  assert.equal(formatModelFallback({ sessionId: "s", worker: "teamwork task 2 (worker)", from: "p/astra", to: "p/opus", reason: "429 model_cooldown:\n  all credentials are cooling down" }),
    "[model fallback] teamwork task 2 (worker): p/astra failed (429 model_cooldown: all credentials are cooling down); continuing on p/opus.", "no cooldown recorded, so none is claimed");
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  t.after(() => clearModelCooldowns());
  demoteModel("p/astra", '429: {"reset_seconds":326480}');
  assert.equal(formatModelFallback({ sessionId: "s", worker: "w", from: "p/astra", to: "p/opus", reason: "429" }),
    "[model fallback] w: p/astra failed (429); continuing on p/opus. p/astra is skipped for 3d 18h 42m.");
  assert.equal(formatModelFallback({ sessionId: "s", worker: "main session", from: "p/opus", reason: "", tried: ["p/astra", "p/opus"] }),
    "[model fallback] main session: p/opus failed (temporary error); no other model of its levels is left (tried p/astra, p/opus).");
  const long = formatModelFallback({ sessionId: "s", worker: "w", from: "p/a", to: "p/b", reason: "x".repeat(500) });
  assert.match(long, /\(x{199}…\)/, "the reason is clipped to one short line");
  assert.doesNotMatch(formatModelFallback({ sessionId: "s", worker: "w", from: "p/a", to: "p/b", reason: "\u{1F600}".repeat(200) }), /\p{Surrogate}/u, "and not inside a character");
});

test("fallbackModel prefers the least busy model of the failed model's levels", () => {
  const reg = registry(["p/a", "p/b", "p/c"], ["p/a", "p/b", "p/c"]);
  const levels = { hard: [{ model: "p/a" }, { model: "p/b" }, { model: "p/c" }] };
  clearModelCooldowns(); resetModelLoad();
  try {
    markModelBusy("w1", "p/b");
    assert.equal(fallbackModel(levels, reg, { provider: "p", modelId: "a" }, [], undefined)?.spec, "p/c");
  } finally { clearModelCooldowns(); resetModelLoad(); }
});

test("resolveLevel reserve: false previews without reserving a pick load slot", () => {
  const reg = registry(["p/a", "p/b"], ["p/a", "p/b"]);
  const levels = { hard: [{ model: "p/a" }, { model: "p/b" }] };
  clearModelCooldowns(); resetModelLoad();
  try {
    assert.equal(resolveLevel(reg, "hard", levels, { reserve: false })?.spec, "p/a");
    assert.equal(modelLoad().size, 0, "preview does not add a pick slot");
    assert.equal(resolveLevel(reg, "hard", levels, { reserve: false })?.spec, "p/a");
    assert.equal(resolveLevel(reg, "hard", levels)?.spec, "p/a");
    assert.equal(modelLoad().get("p/a"), 1, "default reserve: true records the pick slot");
    assert.equal(resolveLevel(reg, "hard", levels, { reserve: false })?.spec, "p/b");
    assert.equal(modelLoad().get("p/b"), undefined, "second preview still leaves p/b unreserved");
  } finally { clearModelCooldowns(); resetModelLoad(); }
});

test("reservePick counts a pick until released, and a conversation starting on the model takes its place", () => {
  resetModelLoad();
  try {
    const release = reservePick("p/a");
    reservePick("p/a");
    assert.equal(modelLoad().get("p/a"), 2);
    release();
    assert.equal(modelLoad().get("p/a"), 1);
    markModelBusy("conversation", "p/a");
    assert.equal(modelLoad().get("p/a"), 1, "the conversation replaced the remaining pick");
  } finally { resetModelLoad(); }
});

test("fallbackModel options.skip excludes matching entries without skipping other candidates", () => {
  const reg = registry(["p/a", "p/b", "p/c"], ["p/a", "p/b", "p/c"]);
  const levels = { hard: [{ model: "p/a" }, { model: "p/b", thinking: "low" as const }, { model: "p/c", thinking: "high" as const }] };
  clearModelCooldowns(); resetModelLoad();
  try {
    const skipped: string[] = [];
    const picked = fallbackModel(levels, reg, { provider: "p", modelId: "a" }, [], undefined, {
      skip: (entry) => { skipped.push(entry.model); return entry.thinking === "low" ? "too low" : undefined; },
    });
    assert.equal(picked?.spec, "p/c");
    assert.deepEqual(skipped, ["p/b", "p/c"]);
    assert.equal(fallbackModel(levels, reg, { provider: "p", modelId: "a" }, [], undefined, { skip: () => "no" }), undefined);
  } finally { clearModelCooldowns(); resetModelLoad(); }
});

test("fallbackModel options.anyLevel goes on to the other levels only when its own have none left, harder ones first, and onSkip names what it passed over", () => {
  const reg = registry(["p/e", "p/m", "p/m2", "p/h", "p/locked"], ["p/e", "p/m", "p/m2", "p/h"]);
  const levels = { easy: [{ model: "p/e" }], medium: [{ model: "p/m" }, { model: "p/m2" }], hard: [{ model: "p/gone" }, { model: "p/locked" }, { model: "p/h" }] };
  const next = (modelId: string, attempted: string[], options?: Parameters<typeof fallbackModel>[5]) => { clearModelCooldowns(); resetModelLoad(); return fallbackModel(levels, reg, { provider: "p", modelId }, attempted, undefined, options)?.spec; };
  try {
    assert.equal(next("m", [], { anyLevel: true }), "p/m2", "its own level first");
    assert.equal(next("m", ["p/m2"]), undefined, "without anyLevel it stays in its levels");
    const skipped: string[][] = [], onSkip = (...skip: string[]) => { skipped.push(skip); };
    assert.equal(next("m", ["p/m2"], { anyLevel: true, onSkip }), "p/h");
    assert.deepEqual(skipped, [["p/gone", "unknown model"], ["p/locked", "no credentials"]]);
    assert.equal(next("m", ["p/m2", "p/h"], { anyLevel: true }), "p/e");
    assert.equal(next("e", [], { anyLevel: true }), "p/m", "the nearest harder level");
    assert.equal(next("h", [], { anyLevel: true }), "p/m", "the nearest easier level");
    assert.equal(next("m", [], { anyLevel: true, skip: (entry) => entry.model === "p/e" ? undefined : "no" }), "p/e");
    assert.equal(next("unlisted", [], { anyLevel: true }), undefined);
  } finally { clearModelCooldowns(); resetModelLoad(); }
});

const quota = registry(["g/e", "g/h", "g/h2", "c/e", "c/h", "l/h"], ["g/e", "g/h", "g/h2", "c/e", "c/h", "l/h"]);
const presetsConfig = (active: string) => parsePresets([
  { name: "gpt", levels: { easy: [{ model: "g/e" }], hard: [{ model: "g/h", max: 1 }, { model: "g/h2" }] } },
  { name: "claude", levels: { easy: [{ model: "c/e" }], hard: [{ model: "c/h", thinking: "high" }, { model: "g/h", thinking: "low" }] } },
  { name: "local", levels: { hard: [{ model: "l/h" }] } },
], active, "f");
const hardPick = (levels: LevelsConfig) => resolveLevel(quota, "hard", levels, { reserve: false })?.spec;

test("parsePresets keeps ordered presets and names the file and the bad field", () => {
  assert.deepEqual(parsePresets(undefined, undefined, "f"), { presets: [] });
  assert.deepEqual(parsePresets([{ name: "a" }], "a", "f"), { presets: [{ name: "a", levels: {} }], active: "a" });
  for (const [presets, active, message] of [
    [{}, undefined, /presets in f must be an array/],
    [["gpt"], "gpt", /presets\[0\] in f must be an object/],
    [[{ name: "" }], "", /presets\[0\]\.name in f must be a non-empty name/],
    [[{ name: "my gpt" }], "my gpt", /presets\[0\]\.name in f must be a non-empty name/],
    [[{ name: "a" }, { name: "a" }], "a", /presets\[1\]\.name in f repeats "a"/],
    [[{ name: "a" }], "b", /activePreset in f must be the name/],
    [[{ name: "a" }], undefined, /activePreset in f must be the name/],
    [undefined, "a", /activePreset in f must be the name/],
    [[{ name: "a", levels: { hard: [{ model: "x" }] } }], "a", /presets\[0\]\.levels\.hard\[0\] in f model must be/],
    [[{ name: "a", levels: [] }], "a", /presets\[0\]\.levels in f must be an object/],
  ] as const) assert.throws(() => parsePresets(presets, active, "f"), message);
});

test("presetLevels lists each level active preset first, then the following ones wrapping round, keeping a repeated model's best rank", () => {
  assert.deepEqual(presetLevels(presetsConfig("claude")), {
    easy: [{ model: "c/e", preset: 0 }, { model: "g/e", preset: 2 }],
    hard: [{ model: "c/h", thinking: "high", preset: 0 }, { model: "g/h", thinking: "low", preset: 0 }, { model: "l/h", preset: 1 }, { model: "g/h2", preset: 2 }],
  });
  assert.deepEqual(presetLevels({ presets: [] }), {});
});

test("picks stay on the active preset while busy or full, borrow when it cools or lacks auth, and return afterwards", (t) => {
  const levels = presetLevels(presetsConfig("gpt"));
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  clearModelCooldowns(); resetModelLoad();
  try {
    for (const key of ["a", "b", "c"]) { markModelBusy("h" + key, "g/h"); markModelBusy("h2" + key, "g/h2"); }
    assert.equal(hardPick(levels), "g/h2", "busy and full models are still the active preset's");
    demoteModel("g/h2", "429 reset after 2h");
    assert.equal(hardPick(levels), "g/h", "full, but not cooling");
    demoteModel("g/h", "429 reset after 1h");
    assert.equal(hardPick(levels), "c/h", "the next preset's same level");
    assert.equal(resolveLevel(quota, "easy", levels, { reserve: false })?.spec, "g/e", "other levels are unaffected");
    demoteModel("c/h", "429 reset after 3h");
    assert.equal(hardPick(levels), "l/h");
    demoteModel("l/h", "429 reset after 4h");
    assert.equal(hardPick(levels), "g/h", "all cooling: the earliest end");
    t.mock.timers.tick(3_600_000);
    assert.equal(hardPick(levels), "g/h", "quota is back: the active preset again");
    const noGpt = registry(["g/h", "g/h2", "c/h"], ["c/h"]);
    assert.equal(resolveLevel(noGpt, "hard", levels, { reserve: false })?.spec, "c/h", "no auth borrows too");
    clearModelCooldowns(); resetModelLoad();
    assert.deepEqual(rankEntries(presetLevels(presetsConfig("local")).hard!).map((entry) => entry.model), ["l/h", "g/h", "g/h2", "c/h"], "wraps to the first preset");
  } finally { clearModelCooldowns(); resetModelLoad(); }
});

test("fallbackModel stays in the level across presets, cools the failed model for the stated time and returns to the active preset", () => {
  const levels = presetLevels(presetsConfig("gpt"));
  const next = (spec: string, attempted: string[], failure: string) => fallbackModel(levels, quota, { provider: spec.split("/")[0], modelId: spec.split("/")[1] }, attempted, failure)?.spec;
  clearModelCooldowns(); resetModelLoad();
  try {
    assert.equal(next("g/h", [], "429 reset after 5h"), "g/h2");
    assert.equal(next("g/h2", ["g/h"], "429 reset after 5h"), "c/h");
    assert.equal(next("c/h", [], "429 reset after 1m"), "l/h", "from a borrowed preset, past the cooling active one");
    clearModelCooldowns("g/h2");
    resetModelLoad();
    assert.equal(next("l/h", [], "503"), "g/h2", "the active preset as soon as it is usable");
  } finally { clearModelCooldowns(); resetModelLoad(); }
});

test("formatLevelsPrompt names each level's nearest preset and says others are borrowed, whatever is cooling", () => {
  const levels = presetLevels(presetsConfig("gpt")), text = formatLevelsPrompt(levels)!;
  assert.match(text, /\n- easy: g\/e\n- hard: g\/h, g\/h2\n[^\n]*borrows/);
  demoteModel("g/h"); demoteModel("g/h2");
  try { assert.equal(formatLevelsPrompt(levels), text); } finally { clearModelCooldowns(); }
});

test("resetTime reads an error in time that grows with its length, not its square", () => {
  const started = performance.now();
  assert.equal(resetTime(`try again in${" ".repeat(100_000)}`), undefined);
  // About a millisecond; the square took tens of seconds.
  assert.ok(performance.now() - started < 5_000);
});

test("resetTime reads every reset form providers send", () => {
  const now = Date.parse("2026-12-22T06:36:33Z"), seconds = (n: number) => now + n * 1000;
  for (const [failure, expected] of [
    ['429: {"code":"model_cooldown","message":"All credentials for model gpt-6.3-astra are cooling down","reset_seconds":3679,"reset_time":"1h1m19s"}', seconds(3679)],
    [{ message: '429: {"code":"model_cooldown","reset_seconds":326480,"reset_time":"90h41m19s"}' }, seconds(326480)],
    ['429: {"type":"usage_limit_reached","resets_at":1797940000,"limit_window_minutes":300,"resets_in_seconds":3445}', seconds(3445)],
    ['429: {"type":"usage_limit_reached","resets_at":1797940000}', 1797940000_000],
    ["upstream said: This request would exceed your account's rate limit. (reset after 30h39m27s))", seconds(30 * 3600 + 39 * 60 + 27)],
    ['429: {"code":"1308","message":"Usage limit reached for 5 hour. Your limit will reset at 2026-12-22 19:12:44"}', Date.parse("2026-12-22T11:12:44Z")],
    ['429: {"code":"1310","message":"Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-12-28 15:08:19"}', Date.parse("2026-12-28T07:08:19Z")],
    ["Your limit will reset at 2026-12-22 19:12:44Z", Date.parse("2026-12-22T19:12:44Z")],
    ["You have hit your ChatGPT usage limit (team plan). Try again in ~57 min.", seconds(57 * 60)],
    ["429 Monthly Google AI Ultra allowance reached (resets in 12d 4h).", seconds(12 * 86400 + 4 * 3600)],
  ] as const) assert.equal(resetTime(failure, now), expected, JSON.stringify(failure));
  for (const failure of [
    undefined,
    "429 rate limit",
    '{"reset_seconds":0}',
    '{"reset_seconds":-5}',
    '{"reset_seconds":999999999}',
    '{"resets_at":1000000000}',
    "reset after 900h",
    "reset after soon",
    "reset at 2020-01-01 00:00:00",
    "reset at 2027-99-99 99:99:99",
    "Please retry in 500ms",
    "read: connection reset by peer",
  ]) assert.equal(resetTime(failure, now), undefined, String(failure));
});

test("a cooldown lasts until the stated reset or 30 minutes, and a later shorter error does not shorten it", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  clearModelCooldowns();
  try {
    demoteModel("p/a", '{"reset_seconds":326480}');
    demoteModel("p/a", "429");
    demoteModel("p/a", '{"reset_seconds":24}');
    demoteModel("p/b", '{"reset_seconds":999999999}');
    assert.deepEqual([...modelCooldowns()], [["p/a", 1_000_000 + 326_480_000], ["p/b", 1_000_000 + MODEL_COOLDOWN_MS]]);
    assert.deepEqual(JSON.parse(readFileSync(cooldownFile(), "utf8")), Object.fromEntries(modelCooldowns()), "model and end time only");
    assert.equal(statSync(cooldownFile()).mode & 0o777, 0o600);
    t.mock.timers.tick(MODEL_COOLDOWN_MS);
    demoteModel("p/c");
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(cooldownFile(), "utf8"))).sort(), ["p/a", "p/c"], "expired entries are dropped");
    assert.equal(clearModelCooldowns("p/a"), true);
    assert.deepEqual([...modelCooldowns().keys()], ["p/c"]);
    assert.ok(MAX_MODEL_COOLDOWN_MS > 31 * 86_400_000);
  } finally { clearModelCooldowns(); }
});

test("a broken, unwritable or read-only cooldown file never stops a pick", () => {
  const dir = process.env.PI_CODING_AGENT_DIR!, own = mkdtempSync(join(DIR, "broken-"));
  const levels = { hard: [{ model: "g/h" }, { model: "c/h" }] };
  process.env.PI_CODING_AGENT_DIR = own;
  try {
    writeFileSync(cooldownFile(), "{ not json");
    assert.equal(hardPick(levels), "g/h");
    demoteModel("g/h");
    assert.equal(hardPick(levels), "c/h", "a broken file is replaced");
    assert.equal(clearModelCooldowns(), true);

    chmodSync(cooldownFile(), 0o400);
    demoteModel("g/h");
    assert.equal(hardPick(levels), "c/h");

    clearModelCooldowns();
    chmodSync(own, 0o500);
    demoteModel("g/h");
    assert.equal(hardPick(levels), "c/h", "held in this process while the folder is read-only");
    assert.equal(clearModelCooldowns(), process.getuid?.() === 0);
    assert.equal(hardPick(levels), "g/h");

    chmodSync(own, 0o700);
    process.env.PI_CODING_AGENT_DIR = join(cooldownFile(), "not-a-folder");
    demoteModel("g/h");
    assert.equal(hardPick(levels), "c/h");
    clearModelCooldowns();
  } finally {
    chmodSync(own, 0o700);
    process.env.PI_CODING_AGENT_DIR = dir;
    clearModelCooldowns();
  }
});

test("two node processes share cooldowns through the agent directory without losing each other's", async () => {
  const own = mkdtempSync(join(DIR, "shared-")), dir = process.env.PI_CODING_AGENT_DIR!;
  const run = (script: string) => promisify(execFile)(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(new URL("./cooldowns.ts", import.meta.url).href)});\n${script}`], { env: { ...process.env, PI_CODING_AGENT_DIR: own } });
  process.env.PI_CODING_AGENT_DIR = own;
  try {
    demoteModel("p/here");
    await Promise.all(["a", "b"].map((id) => run(`for (let i = 0; i < 20; i++) m.demoteModel("p/${id}" + i, "reset after 1h");`)));
    assert.equal(modelCooldowns().size, 41, "this running process sees them, and nothing was overwritten");
    assert.equal((await run("console.log(m.modelCooldowns().size)")).stdout.trim(), "41");
    await run("m.clearModelCooldowns();");
    assert.equal(modelCooldowns().size, 0, "a clear reaches this process too");
  } finally { process.env.PI_CODING_AGENT_DIR = dir; }
});

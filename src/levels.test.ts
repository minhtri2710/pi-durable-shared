import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { demoteModel, fallbackModel, formatLevelsPrompt, isTransientModelError, parseLevels, readLevels, registerLevelsProvider, resetDemotedModels, resolveLevel } from "./levels.ts";

const DIR = mkdtempSync(join(tmpdir(), "levels-"));
process.once("exit", () => rmSync(DIR, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = DIR;

const registry = (known: string[], authenticated: string[]) => ({
  find: (provider: string, id: string) => known.includes(`${provider}/${id}`) ? { provider, id } : undefined,
  hasConfiguredAuth: (model: { provider: string; id: string }) => authenticated.includes(`${model.provider}/${model.id}`),
}) as never;

test("parseLevels keeps valid entries and names the bad value", () => {
  assert.deepEqual(parseLevels({ hard: [{ model: "a/b", thinking: "high" }, { model: "c/d" }] }, "f"), { hard: [{ model: "a/b", thinking: "high" }, { model: "c/d" }] });
  assert.deepEqual(parseLevels(undefined, "f"), {});
  for (const [raw, message] of [
    [[], /levels in f must be an object/],
    [{ extreme: [] }, /unknown level "extreme"/],
    [{ easy: { model: "a/b" } }, /levels.easy in f must be an array/],
    [{ easy: ["a/b"] }, /levels.easy\[0\] in f must be an object/],
    [{ easy: [{ model: "ab" }] }, /model must be "provider\/id"/],
    [{ easy: [{ model: "a/b c" }] }, /model must be "provider\/id"/],
    [{ easy: [{ model: "a/b", thinking: "huge" }] }, /thinking must be one of/],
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
  assert.match(text, /\n- medium: c\/d\n- hard: a\/b \(high\), e\/f$/);
  assert.doesNotMatch(text, /easy/);
});

test("isTransientModelError: a model error that waiting or another model can get past is transient; an abort, auth or bad request is not", () => {
  for (const detail of ["429 model_cooldown: all credentials for faux-1 are cooling down", "rate_limit_error: Too many requests", "503 Service Unavailable", "overloaded_error", "insufficient_quota"]) assert.equal(isTransientModelError("model_error", detail), true, detail);
  for (const [reason, detail] of [["aborted", undefined], ["model_error", "401 Unauthorized"], ["model_error", "400 invalid_request_error: max_tokens too large"], ["model_error", "403 Forbidden: rate limited project"], ["model_error", "provider down"], ["turn_limit", "429"]] as const) assert.equal(isTransientModelError(reason, detail), false, `${reason} ${detail}`);
});

test("fallbackModel takes the next usable model of the levels listing the current one, skipping tried ones, and gives up outside any level", () => {
  const reg = { find: (provider: string, id: string) => ({ provider, id }), hasConfiguredAuth: (model: { provider: string }) => model.provider !== "nokey" } as any;
  const levels = { easy: [{ model: "p/w" }], medium: [{ model: "p/x" }, { model: "nokey/y" }, { model: "p/z", thinking: "high" as const }], hard: [{ model: "p/z" }, { model: "p/v" }] };
  const next = (current: string, attempted: string[] = []) => { resetDemotedModels(); return fallbackModel(levels, reg, { provider: current.split("/")[0], modelId: current.split("/")[1] }, attempted)?.spec; };
  resetDemotedModels();
  try {
    assert.deepEqual(fallbackModel(levels, reg, { provider: "p", modelId: "x" }, []), { provider: "p", modelId: "z", spec: "p/z", thinking: "high" });
    assert.equal(next("p/z"), "p/x");
    assert.equal(next("p/z", ["p/x"]), "p/v");
    assert.equal(next("p/x", ["p/z"]), undefined);
    assert.equal(next("p/unlisted"), undefined);
    assert.equal(fallbackModel({}, reg, { provider: "p", modelId: "x" }, []), undefined, "no levels, no fallback");
  } finally { resetDemotedModels(); }
});

test("demoteModel and fallbackModel push a rate-limited model to the end of its levels without losing rotation when all are demoted", () => {
  const reg = registry(["p/a", "p/b", "p/c"], ["p/a", "p/b", "p/c"]);
  const levels = { medium: [{ model: "p/a" }, { model: "p/b" }, { model: "p/c" }] };
  resetDemotedModels();
  try {
    assert.equal(resolveLevel(reg, "medium", levels)?.spec, "p/a");
    assert.equal(fallbackModel(levels, reg, { provider: "p", modelId: "a" }, [])?.spec, "p/b");
    assert.equal(resolveLevel(reg, "medium", levels)?.spec, "p/b", "p/a is now at the end");
    assert.equal(fallbackModel(levels, reg, { provider: "p", modelId: "b" }, [])?.spec, "p/c");
    assert.equal(resolveLevel(reg, "medium", levels)?.spec, "p/c", "order is now [p/c, p/a, p/b]");
    demoteModel("p/c");
    assert.equal(resolveLevel(reg, "medium", levels)?.spec, "p/a", "all demoted rotates back to the earliest demoted model");
  } finally { resetDemotedModels(); }
});

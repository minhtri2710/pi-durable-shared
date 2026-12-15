import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { formatLevelsPrompt, parseLevels, readLevels, registerLevelsProvider, resolveLevel } from "./levels.ts";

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

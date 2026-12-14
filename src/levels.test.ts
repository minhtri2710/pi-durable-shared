import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { formatLevelsPrompt, parseLevels, readLevels, resolveLevel } from "./levels.ts";

const DIR = mkdtempSync(join(tmpdir(), "levels-"));
process.once("exit", () => rmSync(DIR, { recursive: true, force: true }));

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

test("readLevels is empty for a missing, levels-less or malformed file", () => {
  const file = join(DIR, "pi-utils.json");
  assert.deepEqual(readLevels(file), {});
  writeFileSync(file, JSON.stringify({ compact: { enabled: true } }));
  assert.deepEqual(readLevels(file), {});
  writeFileSync(file, "{ broken");
  assert.deepEqual(readLevels(file), {});
  writeFileSync(file, JSON.stringify({ levels: { easy: [{ model: "bad" }] } }));
  assert.deepEqual(readLevels(file), {});
  writeFileSync(file, JSON.stringify({ levels: { easy: [{ model: "a/b", thinking: "low" }] } }));
  assert.deepEqual(readLevels(file), { easy: [{ model: "a/b", thinking: "low" }] });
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

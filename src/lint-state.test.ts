import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const script = join(import.meta.dirname, "..", "bin", "lint-state.sh");
const root = mkdtempSync(join(tmpdir(), "lint-state-"));
process.once("exit", () => rmSync(root, { recursive: true, force: true }));
const lint = (files: Record<string, string>) => {
  const dir = mkdtempSync(join(root, "pkg-"));
  for (const [name, text] of Object.entries(files)) { mkdirSync(join(dir, name, ".."), { recursive: true }); writeFileSync(join(dir, name), text); }
  return spawnSync("sh", [script], { cwd: dir, encoding: "utf8" });
};

test("module state in any source file is reported, also one that defines no tool", () => {
  for (const line of ["let count = 0;", "export var seen = 1;", "const cache = new Map<string, number>();", "const ended = new Set<string>();", "const slot = (globalThis as any).x ??= {};", "shared ??= {};"]) {
    const result = lint({ "helper.ts": `${line}\n` });
    assert.equal(result.status, 1, line);
    assert.match(result.stdout, /helper\.ts:1:/);
  }
});

test("read-only constants, state inside a function, tests and declarations pass", () => {
  const result = lint({
    "a.ts": 'const WORDS = new Set(["a", "b"]);\nconst TABLE = new Map([["a", 1]]);\nconst LIMIT = 3;\nexport const NAMES: ReadonlySet<string> = new Set(["x"]);\nfunction f() {\n  let local = 0;\n  const seen = new Set<string>();\n  holder.job ??= 1;\n  return local + seen.size;\n}\n',
    "a.test.ts": "let counter = 0;\n",
    "types.d.ts": "declare let x: number;\n",
    "node_modules/dep/index.ts": "let hidden = 1;\n",
    "dist/out.ts": "let built = 1;\n",
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

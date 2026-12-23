import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const AGENT_DIR = mkdtempSync(join(tmpdir(), "rules-agent-"));
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "rules-root-")));
process.once("exit", () => { rmSync(AGENT_DIR, { recursive: true, force: true }); rmSync(ROOT, { recursive: true, force: true }); });
const { projectRules } = await import("./project-rules.ts");

test("rules come from the agent directory and each directory down to cwd, nearest last, cut from the far end", () => {
  const inner = join(ROOT, "pkg");
  mkdirSync(inner);
  assert.equal(projectRules(inner, AGENT_DIR), "");
  writeFileSync(join(AGENT_DIR, "AGENTS.md"), "user rule");
  writeFileSync(join(ROOT, "CLAUDE.md"), "repo rule");
  writeFileSync(join(inner, "AGENTS.md"), "package rule");
  const text = projectRules(inner, AGENT_DIR);
  assert.ok(text.indexOf("user rule") < text.indexOf("repo rule") && text.indexOf("repo rule") < text.indexOf("package rule"));
  const cut = projectRules(inner, AGENT_DIR, 20);
  assert.match(cut, /^\.\.\./);
  assert.match(cut, /package rule$/);
  assert.doesNotMatch(cut, /user rule/);
});

test("a cwd inside the agent directory lists its rules once", () => {
  writeFileSync(join(AGENT_DIR, "AGENTS.md"), "user rule");
  assert.equal(projectRules(AGENT_DIR, AGENT_DIR).split("user rule").length - 1, 1);
});

test("a symlinked or oversized rules file is not read as the worker's instructions", async () => {
  const { symlinkSync } = await import("node:fs");
  const dir = join(ROOT, "linked");
  mkdirSync(dir);
  writeFileSync(join(ROOT, "secret.txt"), "SECRET");
  symlinkSync(join(ROOT, "secret.txt"), join(dir, "AGENTS.md"));
  assert.doesNotMatch(projectRules(dir, AGENT_DIR), /SECRET/);
  rmSync(join(dir, "AGENTS.md"));
  writeFileSync(join(dir, "AGENTS.md"), "x".repeat(400 * 1024));
  assert.ok(projectRules(dir, AGENT_DIR, 1e9).length < 300 * 1024, "reads a bounded number of bytes");
});

test("large repo rules do not evict global user rules", () => {
  const dir = join(ROOT, "big-repo");
  mkdirSync(dir);
  writeFileSync(join(AGENT_DIR, "AGENTS.md"), "GLOBAL_SAFETY_RULE");
  writeFileSync(join(dir, "AGENTS.md"), "LOCAL_RULE ".repeat(1000));
  const rules = projectRules(dir, AGENT_DIR, 6000);
  assert.match(rules, /GLOBAL_SAFETY_RULE/);
  assert.match(rules, /LOCAL_RULE/);
  assert.ok(rules.length <= 6010);
});

test("a long global AGENTS.md reaches the worker whole with the default max", () => {
  const dir = join(ROOT, "long-global");
  mkdirSync(dir);
  writeFileSync(join(AGENT_DIR, "AGENTS.md"), `${"global rule line\n".repeat(600)}END_MARKER`);
  writeFileSync(join(dir, "AGENTS.md"), "local rule");
  const rules = projectRules(dir, AGENT_DIR);
  assert.ok(rules.length > 10000);
  assert.match(rules, /END_MARKER/);
  assert.match(rules, /local rule/);
});

test("precedence matches Pi: AGENTS.override.md beats AGENTS.md, and uppercase AGENTS.MD/CLAUDE.MD are read", () => {
  const overrideDir = join(ROOT, "override-test");
  mkdirSync(overrideDir);
  writeFileSync(join(overrideDir, "AGENTS.md"), "base agents");
  writeFileSync(join(overrideDir, "AGENTS.override.md"), "override agents");
  const over = projectRules(overrideDir, AGENT_DIR);
  assert.match(over, /override agents/);
  assert.doesNotMatch(over, /base agents/);

  const upperDir = join(ROOT, "upper-claude");
  mkdirSync(upperDir);
  writeFileSync(join(upperDir, "CLAUDE.MD"), "upper claude rule");
  assert.match(projectRules(upperDir, AGENT_DIR), /upper claude rule/);

  const upperAgentsDir = join(ROOT, "upper-agents");
  mkdirSync(upperAgentsDir);
  writeFileSync(join(upperAgentsDir, "AGENTS.MD"), "upper agents rule");
  writeFileSync(join(upperAgentsDir, "CLAUDE.MD"), "fallback claude");
  const upperAgents = projectRules(upperAgentsDir, AGENT_DIR);
  assert.match(upperAgents, /upper agents rule/);
  assert.doesNotMatch(upperAgents, /fallback claude/);
});

test("a worktree under .pi/worktrees reads its own copy of the repository's rules, and the main checkout's when it has none", () => {
  const main = join(ROOT, "main"), tree = join(main, ".pi", "worktrees", "swarm", "w-1"), inner = join(tree, "src");
  mkdirSync(inner, { recursive: true });
  writeFileSync(join(main, "AGENTS.md"), "main copy");
  assert.match(projectRules(inner, AGENT_DIR), /main copy/);
  writeFileSync(join(tree, "AGENTS.md"), "tree copy");
  const text = projectRules(inner, AGENT_DIR);
  assert.match(text, /tree copy/);
  assert.doesNotMatch(text, /main copy/);
});

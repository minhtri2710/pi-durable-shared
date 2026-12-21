import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWorktree } from "./worktree.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const root = realpathSync(mkdtempSync(join(tmpdir(), "worktree-")));
process.once("exit", () => rmSync(root, { recursive: true, force: true }));
const repo = join(root, "repo");
mkdirSync(join(repo, "pkg"), { recursive: true });
git(repo, "init", "-q");
git(repo, "config", "user.email", "t@example.com"); git(repo, "config", "user.name", "t");
writeFileSync(join(repo, "pkg", "a.txt"), "a");
git(repo, "add", "."); git(repo, "commit", "-qm", "chore: first");

test("a worktree lands beside the repository on a branch named for the host, keeps the sub directory, and undo removes only it", async () => {
  const tree = await createWorktree(join(repo, "pkg"), "swarm", "scout-1");
  assert.equal(tree.path, join(root, "repo.swarm-worktrees", "scout-1"));
  assert.equal(tree.branch, "swarm/scout-1");
  assert.equal(tree.cwd, join(tree.path, "pkg"));
  assert.equal(existsSync(join(tree.cwd, "a.txt")), true);
  assert.match(git(repo, "branch", "--list", tree.branch), /swarm\/scout-1/);
  await tree.undo();
  assert.equal(existsSync(tree.path), false);
  assert.equal(git(repo, "branch", "--list", tree.branch), "");
});

test("a directory that is no repository, or has no commit, is refused with a reason; the first error carries the host's hint", async () => {
  const plain = join(root, "plain");
  mkdirSync(plain);
  await assert.rejects(createWorktree(plain, "teamwork", "w-0", " (pass worktree: false to share the directory)"), /worktree needs a git repository \(pass worktree: false to share the directory\): /);
  const empty = join(root, "empty");
  mkdirSync(empty);
  git(empty, "init", "-q");
  await assert.rejects(createWorktree(empty, "teamwork", "w-0"), /at least one commit/);
});

test("a name that is not one safe path segment is refused before anything is created", async () => {
  for (const name of ["../escape", "a/b", "..", "a..b", "-x", ".hidden", "", "a b", "x.lock", "x."]) {
    await assert.rejects(createWorktree(repo, "swarm", name), /worktree name must be one path segment/, JSON.stringify(name));
  }
  assert.equal(existsSync(join(root, "repo.swarm-worktrees", "escape")), false);
  assert.equal(existsSync(join(root, "escape")), false);
  assert.equal(git(repo, "branch", "--list", "swarm/*"), "");
  const tree = await createWorktree(repo, "swarm", "w-1.a_b");
  assert.equal(tree.branch, "swarm/w-1.a_b");
  await tree.undo();
});

test("createWorktree respects an aborted AbortSignal without creating anything", async () => {
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  await assert.rejects(createWorktree(repo, "swarm", "aborted-1", "", controller.signal), /cancelled/);
  assert.equal(existsSync(join(root, "repo.swarm-worktrees", "aborted-1")), false);
  assert.equal(git(repo, "branch", "--list", "swarm/aborted-1"), "");
});

test("a failing git worktree add surfaces git's stderr message", async () => {
  const first = await createWorktree(repo, "swarm", "dup-branch");
  try {
    await assert.rejects(
      createWorktree(repo, "swarm", "dup-branch"),
      /git worktree failed \(\d+\):[\s\S]*already exists/i,
    );
  } finally {
    await first.undo();
  }
});

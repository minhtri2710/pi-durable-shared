import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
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

test("a worktree lands in the repository's .pi/worktrees, unseen by its status, on a branch named for the host, keeps the sub directory, and undo removes only it", async () => {
  const tree = await createWorktree(join(repo, "pkg"), "swarm", "scout-1");
  assert.equal(tree.path, join(repo, ".pi", "worktrees", "swarm", "scout-1"));
  assert.equal(tree.branch, "swarm/scout-1");
  assert.equal(git(repo, "status", "--porcelain"), "");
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
  assert.equal(existsSync(join(repo, ".pi", "worktrees", "swarm", "escape")), false);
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
  assert.equal(existsSync(join(repo, ".pi", "worktrees", "swarm", "aborted-1")), false);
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

test("a creation that fails or is aborted after git made the checkout leaves neither it nor its branch, and never removes what was there", async () => {
  const hooks = join(root, "hooks");
  mkdirSync(hooks);
  git(repo, "config", "core.hooksPath", hooks);
  const hook = (body: string) => writeFileSync(join(hooks, "post-checkout"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const left = () => [existsSync(join(repo, ".pi", "worktrees", "swarm")) ? readdirSync(join(repo, ".pi", "worktrees", "swarm")) : [], git(repo, "branch", "--list", "swarm/*"), git(repo, "worktree", "list").split("\n").length];
  try {
    hook("exit 1");
    await assert.rejects(createWorktree(repo, "swarm", "hook"), /git worktree failed/);
    assert.deepEqual(left(), [[], "", 1]);
    hook("sleep 10");
    await assert.rejects(createWorktree(repo, "swarm", "stopped", "", AbortSignal.timeout(1_000)));
    assert.deepEqual(left(), [[], "", 1]);
    hook("exit 0");
    git(repo, "branch", "swarm/mine");
    await assert.rejects(createWorktree(repo, "swarm", "mine"), /already exists/);
    assert.deepEqual(left(), [[], "swarm/mine", 1], "a branch from before the call stays");
    git(repo, "branch", "-D", "swarm/mine");
    const both = await Promise.allSettled([createWorktree(repo, "swarm", "twice"), createWorktree(repo, "swarm", "twice")]);
    const made = both.flatMap((item) => item.status === "fulfilled" ? [item.value] : []);
    assert.equal(made.length, 1);
    assert.equal(existsSync(join(made[0]!.path, "pkg", "a.txt")), true, "the call that lost does not remove the other's checkout");
    await made[0]!.undo();
  } finally { git(repo, "config", "--unset", "core.hooksPath"); }
});

test("a worktree made from an untracked directory has that directory", async () => {
  mkdirSync(join(repo, "untracked"));
  const tree = await createWorktree(join(repo, "untracked"), "swarm", "untracked");
  assert.equal(tree.cwd, join(tree.path, "untracked"));
  assert.equal(existsSync(tree.cwd), true);
  await tree.undo();
});

test("a worktree made from a linked one is in the main checkout, so removing the first keeps it", async () => {
  const first = await createWorktree(repo, "swarm", "first");
  const second = await createWorktree(first.cwd, "teamwork", "second");
  assert.equal(second.path, join(repo, ".pi", "worktrees", "teamwork", "second"));
  await first.undo();
  assert.equal(existsSync(join(second.path, "pkg", "a.txt")), true);
  await second.undo();
});

test("an empty directory left by a call that never made its checkout is used", async () => {
  mkdirSync(join(repo, ".pi", "worktrees", "swarm", "leftover"), { recursive: true });
  const tree = await createWorktree(repo, "swarm", "leftover");
  assert.equal(existsSync(join(tree.path, "pkg", "a.txt")), true);
  await tree.undo();
});

test("of two calls that overlap on one name, one succeeds and keeps its checkout", async () => {
  // A git that holds the first `worktree add` until released, so the second call runs while the first has claimed the name and made nothing.
  const bin = join(root, "bin"), held = join(root, "held"), release = join(root, "release");
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), path = process.env.PATH;
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1 $2" = "worktree add" ] && mkdir "${held}" 2>/dev/null; then while [ ! -e "${release}" ]; do sleep 0.05; done; fi\nexec "${real}" "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${path}`;
  try {
    const settle = (call: ReturnType<typeof createWorktree>) => call.then((tree) => ({ tree }), (error: Error) => ({ error }));
    const first = settle(createWorktree(repo, "swarm", "overlap"));
    while (!existsSync(held)) await delay(20);
    const second = settle(createWorktree(repo, "swarm", "overlap"));
    // Long enough for a second call that does not wait for the first to have made its checkout.
    await Promise.race([second, delay(2_000)]);
    writeFileSync(release, "");
    const made = (await Promise.all([first, second])).flatMap((item) => "tree" in item ? [item.tree] : []);
    assert.equal(made.length, 1);
    assert.equal(existsSync(join(made[0]!.path, "pkg", "a.txt")), true);
    await made[0]!.undo();
  } finally { process.env.PATH = path; writeFileSync(release, ""); }
});

test("no worktree is made through a link on the way to it", async () => {
  for (const [i, linked] of [".pi", ".pi/worktrees", ".pi/worktrees/swarm", ".pi/worktrees/swarm/w"].entries()) {
    const own = join(root, `linked-${i}`), outside = join(root, `linked-${i}-outside`);
    mkdirSync(own); mkdirSync(outside);
    git(own, "init", "-q");
    git(own, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "chore: first", "--allow-empty");
    mkdirSync(dirname(join(own, linked)), { recursive: true });
    symlinkSync(outside, join(own, linked));
    await assert.rejects(createWorktree(own, "swarm", "w"), /is a symbolic link/, linked);
    assert.deepEqual(readdirSync(outside), [], linked);
    assert.equal(git(own, "branch", "--list", "swarm/w"), "", linked);
  }
});

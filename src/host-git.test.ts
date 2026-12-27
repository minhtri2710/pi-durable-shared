import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { git } from "./command.ts";
import { cloneWorkspace, workspaceGit, type Workspace } from "./sandbox.ts";

const identity = ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];
const run = (cwd: string, ...args: string[]) => execFileSync("git", [...identity, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const host = (ws: Workspace, args: string[]) => git(ws.work, workspaceGit(ws, args));

/**
 * A workspace of a repository with a submodule entry at `lib/sub`, and there a repository of the guest's making whose
 * configuration runs a recorder: as its file system monitor and as a clean filter. `shape` is what its `.git` is.
 */
async function fixture(shape: (sub: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "host-git-")));
  const repo = join(root, "repo"), ran = join(root, "ran"), recorder = join(root, "recorder.sh");
  await writeFile(recorder, `#!/bin/sh\necho "$1" >> ${ran}\n[ "$1" = clean ] && cat\nexit 0\n`);
  await chmod(recorder, 0o755);
  await mkdir(repo);
  run(repo, "init", "-q");
  await writeFile(join(repo, "a.txt"), "one\n");
  run(repo, "add", ".");
  run(repo, "commit", "-qm", "files");
  run(repo, "update-index", "--add", "--cacheinfo", `160000,${run(repo, "rev-parse", "HEAD")},lib/sub`);
  run(repo, "commit", "-qm", "submodule");
  const ws = await cloneWorkspace(repo, run(repo, "rev-parse", "HEAD"), join(root, "task"));
  const sub = join(ws.work, "lib", "sub");
  await mkdir(sub, { recursive: true });
  run(sub, "init", "-q");
  await writeFile(join(sub, ".gitattributes"), "* filter=rec\n");
  await writeFile(join(sub, "b.txt"), "two\n");
  run(sub, "add", ".");
  run(sub, "commit", "-qm", "sub");
  run(sub, "config", "core.fsmonitor", `${recorder} fsmonitor`);
  run(sub, "config", "filter.rec.clean", `${recorder} clean`);
  await writeFile(join(sub, "b.txt"), "six\n");
  await shape(sub);
  return { root, ws, ran, done: () => rm(root, { recursive: true, force: true }) };
}

const SHAPES: Record<string, (sub: string) => Promise<void>> = {
  "a directory": async () => {},
  "a file naming the repository": async (sub) => { await rename(join(sub, ".git"), join(sub, "meta")); await writeFile(join(sub, ".git"), "gitdir: meta\n"); },
  "a symlink": async (sub) => { await rename(join(sub, ".git"), join(sub, "meta")); await symlink("meta", join(sub, ".git")); },
  "in another letter case": async (sub) => { await rename(join(sub, ".git"), join(sub, ".GIT")); },
};

for (const [name, shape] of Object.entries(SHAPES)) {
  test(`host git on a workspace runs nothing a nested repository configures, its .git ${name}`, async () => {
    const f = await fixture(shape);
    try {
      await host(f.ws, ["add", "-A"]);
      await host(f.ws, ["status", "--porcelain"]);
      await host(f.ws, ["diff", "--cached", "--shortstat", "HEAD"]);
      assert.equal(existsSync(f.ran), false, "the recorder did not run");
    } finally { await f.done(); }
  });
}

test("removing nested repositories follows no link out of the workspace", async () => {
  const f = await fixture(async () => {});
  try {
    const outside = join(f.root, "outside");
    await mkdir(join(outside, ".git"), { recursive: true });
    await writeFile(join(outside, ".git", "HEAD"), "kept");
    await symlink(outside, join(f.ws.work, "lib", "out"));
    await mkdir(join(f.ws.work, "other"));
    await symlink(join(outside, ".git"), join(f.ws.work, "other", ".git"));
    workspaceGit(f.ws, ["status"]);
    assert.equal(await readFile(join(outside, ".git", "HEAD"), "utf8"), "kept");
    assert.equal(existsSync(join(f.ws.work, "other", ".git")), false);
    assert.equal(existsSync(join(f.ws.work, "lib", "sub", ".git")), false);
    assert.equal(existsSync(join(f.ws.work, "lib", "sub", "b.txt")), true, "the files stay");
  } finally { await f.done(); }
});

test("a nested repository that cannot be removed stops host git", async () => {
  const f = await fixture(async () => {});
  const lib = join(f.ws.work, "lib", "sub");
  try {
    await chmod(lib, 0o555);
    assert.throws(() => workspaceGit(f.ws, ["status"]), /EACCES|EPERM/);
  } finally { await chmod(lib, 0o755); await f.done(); }
});

test("a workspace with its git metadata inside the tree is refused, and the metadata stays", async () => {
  const f = await fixture(async () => {});
  try {
    const inside = { ...f.ws, gitDir: join(f.ws.work, ".git") };
    await mkdir(inside.gitDir);
    await writeFile(join(inside.gitDir, "HEAD"), "kept");
    assert.throws(() => workspaceGit(inside, ["status"]), /outside it/);
    assert.equal(await readFile(join(inside.gitDir, "HEAD"), "utf8"), "kept");
  } finally { await f.done(); }
});

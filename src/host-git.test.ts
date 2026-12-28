import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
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

test("a nested repository that cannot be removed stops host git", async (t) => {
  const f = await fixture(async () => {});
  const lib = join(f.ws.work, "lib", "sub");
  try {
    await chmod(lib, 0o555);
    // As for a folder of another owner: its mode cannot be changed.
    t.mock.method(fs, "chmodSync", () => { throw Object.assign(new Error("EPERM: operation not permitted, chmod"), { code: "EPERM" }); });
    syncBuiltinESMExports();
    assert.throws(() => workspaceGit(f.ws, ["status"]), /EACCES|EPERM/);
    assert.throws(() => workspaceGit(f.ws, ["status"]), /a nested repository could not be removed/);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await chmod(lib, 0o755); await f.done(); }
});

for (const mode of [0o000, 0o111, 0o444, 0o555]) {
  test(`a folder of mode ${mode.toString(8)} does not end host git, and its files enter the change`, async () => {
    const f = await fixture(async () => {});
    const locked = join(f.ws.work, "locked");
    try {
      await mkdir(join(locked, "deep"), { recursive: true });
      await writeFile(join(locked, "deep", "new.txt"), "new\n");
      await chmod(join(locked, "deep"), mode);
      await chmod(locked, mode);
      await host(f.ws, ["add", "-A"]);
      assert.match(await host(f.ws, ["diff", "--cached", "--name-only", "HEAD"]), /^locked\/deep\/new\.txt$/m);
    } finally { await chmod(locked, 0o755); await chmod(join(locked, "deep"), 0o755); await f.done(); }
  });

  test(`a nested repository below a folder of mode ${mode.toString(8)}, or holding one, is removed`, async () => {
    const f = await fixture(async () => {});
    const lib = join(f.ws.work, "lib"), sub = join(lib, "sub"), inside = join(sub, ".git", "locked");
    try {
      await mkdir(inside);
      await writeFile(join(inside, "file"), "x");
      await chmod(inside, mode);
      await chmod(lib, mode);
      await host(f.ws, ["add", "-A"]);
      await host(f.ws, ["status", "--porcelain"]);
      assert.equal(existsSync(join(sub, ".git")), false);
      assert.equal(existsSync(f.ran), false, "the recorder did not run");
    } finally { await chmod(lib, 0o755); if (existsSync(inside)) await chmod(inside, 0o755); await f.done(); }
  });
}

test("no folder outside the workspace has its mode changed, through a link or otherwise", async () => {
  const f = await fixture(async () => {});
  const outside = join(f.root, "outside");
  try {
    await mkdir(outside);
    await chmod(outside, 0o500);
    await symlink(outside, join(f.ws.work, "out"));
    await symlink(outside, join(f.ws.work, "lib", ".git"));
    workspaceGit(f.ws, ["status"]);
    assert.equal((await stat(outside)).mode & 0o777, 0o500);
  } finally { await chmod(outside, 0o755); await f.done(); }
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

/** Other spellings of `path` that open the same folder: through a link, and where the disk allows it in another letter case. */
async function spellings(root: string, path: string) {
  const link = join(root, "alias");
  await symlink(root, link);
  const upper = join(root, "TASK", path.slice(join(root, "task").length + 1));
  return [join(link, path.slice(root.length + 1)), ...existsSync(upper) ? [upper] : []];
}

test("a git metadata folder inside the tree is refused however either is spelled, and stays", async () => {
  const f = await fixture(async () => {});
  try {
    const inside = join(f.ws.work, ".git");
    await mkdir(inside);
    await writeFile(join(inside, "HEAD"), "kept");
    for (const spelled of await spellings(f.root, f.ws.work)) {
      for (const ws of [{ ...f.ws, work: spelled, gitDir: inside }, { ...f.ws, gitDir: join(spelled, ".git") }]) {
        assert.throws(() => workspaceGit(ws, ["status"]), /outside it/, `${ws.work} ${ws.gitDir}`);
        assert.equal(await readFile(join(inside, "HEAD"), "utf8"), "kept");
      }
    }
  } finally { await f.done(); }
});

test("a git metadata folder that does not exist yet is refused inside a tree reached through a link", async () => {
  const f = await fixture(async () => {});
  try {
    const link = join(f.root, "alias");
    await symlink(f.root, link);
    const work = join(link, f.ws.work.slice(f.root.length + 1));
    for (const gitDir of [join(work, "meta"), join(work, "deeper", "meta")]) assert.throws(() => workspaceGit({ ...f.ws, work, gitDir }, ["init"]), /outside it/, gitDir);
  } finally { await f.done(); }
});

test("a file of mode 000 does not end git add, and enters the change; a link's target keeps its mode", async () => {
  const f = await fixture(async () => {});
  const outside = join(f.root, "outside"), locked = join(f.ws.work, "lib", "locked.txt");
  try {
    await writeFile(outside, "x");
    await chmod(outside, 0o000);
    await symlink(outside, join(f.ws.work, "out"));
    await writeFile(locked, "new\n");
    await chmod(locked, 0o000);
    await host(f.ws, ["add", "-A"]);
    assert.match(await host(f.ws, ["diff", "--cached", "--name-only", "HEAD"]), /^lib\/locked\.txt$/m);
    assert.equal((await stat(outside)).mode & 0o777, 0o000);
  } finally { await chmod(outside, 0o644); await f.done(); }
});

test("host git on a tree that is not there says so", async () => {
  const f = await fixture(async () => {});
  try {
    assert.throws(() => workspaceGit({ ...f.ws, work: join(f.root, "none") }, ["status"]), (error: Error) => /there is no folder there/.test(error.message) && !/nested repository/.test(error.message));
  } finally { await f.done(); }
});

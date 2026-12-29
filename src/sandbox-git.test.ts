import assert from "node:assert/strict";
import fs, { existsSync, rmSync, symlinkSync } from "node:fs";
import { chmod, mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { processState } from "./process-state.ts";
import { Sandbox, workspaceGit } from "./sandbox.ts";
import { fixture, vm } from "./sandbox-fixture.ts";

test("host git is refused while a guest can still write the workspace, and runs once every sandbox of it is closed", vm, async () => {
  const f = await fixture();
  const one = new Sandbox(f.ws, { network: false }), two = new Sandbox(f.ws, { network: false });
  try {
    assert.doesNotThrow(() => workspaceGit(f.ws, ["status"]), "a sandbox that never booted has no guest");
    await one.run("mkdir -p lib && (setsid sh -c 'while :; do mkdir -p lib/.git; sleep 0.1; done' >/dev/null 2>&1 &)");
    await two.run("true");
    assert.throws(() => workspaceGit(f.ws, ["status"]), /close it first/);
    await one.close();
    assert.throws(() => workspaceGit(f.ws, ["status"]), /close it first/, "the other is still open");
    await two.close();
    assert.doesNotThrow(() => workspaceGit(f.ws, ["status"]));
    assert.equal(existsSync(join(f.ws.work, "lib", ".git")), false, "what the closed guest left is gone");
  } finally { await one.close(); await two.close(); await f.done(); }
});

test("host git is refused while a sandbox is open on the same tree under another spelling", vm, async () => {
  const f = await fixture();
  const sandbox = new Sandbox(f.ws, { network: false });
  try {
    await sandbox.run("true");
    const link = join(f.root, "alias");
    await symlink(f.root, link);
    const upper = join(f.root, "TASK", "repo");
    for (const work of [join(link, "task", "repo"), ...existsSync(upper) ? [upper] : []]) assert.throws(() => workspaceGit({ ...f.ws, work }, ["status"]), /close it first/, work);
  } finally { await sandbox.close(); await f.done(); }
});

test("an open sandbox whose parent folder was locked or replaced does not stop host git on another tree", vm, async () => {
  const f = await fixture(), other = await fixture();
  const sandbox = new Sandbox(other.ws, { network: false });
  const parent = join(other.root, "task"), aside = join(other.root, "aside");
  try {
    await sandbox.run("true");
    await chmod(parent, 0o000);
    assert.doesNotThrow(() => workspaceGit(f.ws, ["status"]));
    assert.throws(() => workspaceGit(other.ws, ["status"]), /EACCES|close it first/);
    await chmod(parent, 0o755);
    await rename(parent, aside);
    await writeFile(parent, "");
    assert.doesNotThrow(() => workspaceGit(f.ws, ["status"]));
    assert.throws(() => workspaceGit(other.ws, ["status"]), /ENOTDIR|close it first/);
    await rm(parent);
    await rename(aside, parent);
  } finally { await chmod(parent, 0o755).catch(() => {}); await sandbox.close(); await f.done(); await other.done(); }
});

const lost = {
  "its parent is locked": async (gate: string) => { await chmod(gate, 0o000); },
  "a file has replaced the link": async (gate: string) => { await rm(join(gate, "link")); await writeFile(join(gate, "link"), ""); },
  "the link is removed": async (gate: string) => { await rm(join(gate, "link")); },
};
for (const [how, lose] of Object.entries(lost)) {
  test(`a sandbox opened through a link still refuses host git on its tree when ${how}`, vm, async () => {
    const f = await fixture();
    const gate = join(f.root, "gate");
    await mkdir(gate);
    await symlink(join(f.root, "task"), join(gate, "link"));
    const sandbox = new Sandbox({ ...f.ws, work: join(gate, "link", "repo") }, { network: false });
    try {
      await sandbox.run("true");
      await lose(gate);
      assert.throws(() => workspaceGit(f.ws, ["status"]), /close it first/);
    } finally { await chmod(gate, 0o755); await sandbox.close(); await f.done(); }
  });
}

test("a link changed while a sandbox boots does not move the tree its guest writes", vm, async () => {
  const f = await fixture();
  const link = join(f.root, "link"), elsewhere = join(f.root, "elsewhere");
  await mkdir(join(elsewhere, "repo"), { recursive: true });
  await symlink(join(f.root, "task"), link);
  const sandbox = new Sandbox({ ...f.ws, work: join(link, "repo") }, { network: false });
  try {
    const ran = sandbox.run("touch made");
    await new Promise(setImmediate);
    rmSync(link);
    symlinkSync(elsewhere, link);
    assert.equal((await ran).code, 0);
    assert.equal(existsSync(join(f.ws.work, "made")), true);
    assert.throws(() => workspaceGit(f.ws, ["status"]), /close it first/);
  } finally { await sandbox.close(); await f.done(); }
});

test("a tree renamed while its sandbox is open is still refused, and so is a folder put in its place", vm, async () => {
  const f = await fixture();
  const sandbox = new Sandbox(f.ws, { network: false });
  const moved = join(f.root, "moved");
  try {
    await sandbox.run("true");
    await rename(f.ws.work, moved);
    assert.equal((await sandbox.run("touch made")).code, 0);
    assert.equal(existsSync(join(moved, "made")), true, "the guest writes the folder, wherever it is moved to");
    assert.throws(() => workspaceGit({ ...f.ws, work: moved }, ["status"]), /close it first/);
    await mkdir(f.ws.work);
    assert.throws(() => workspaceGit(f.ws, ["status"]), /close it first/);
  } finally { await sandbox.close(); await f.done(); }
});

// An older copy of this package, which a /reload or another installed package leaves in the same process, records no tree.
test("a sandbox of an older copy of this package is not passed over when its path is lost", async () => {
  const f = await fixture();
  const running = processState("pi-durable-shared.sandboxes", () => new Set<object>());
  const link = join(f.root, "link");
  const older = { workspace: { ...f.ws, work: join(link, "repo") } };
  try {
    await symlink(join(f.root, "task"), link);
    running.add(older);
    assert.throws(() => workspaceGit(f.ws, ["status"]), /close it first/);
    await rm(link);
    assert.throws(() => workspaceGit(f.ws, ["status"]), /ENOENT/);
  } finally { running.delete(older); await f.done(); }
});

test("a later folder given the number of a sandbox's removed tree is not taken for it", vm, async (t) => {
  const f = await fixture(), other = await fixture();
  const sandbox = new Sandbox(f.ws, { network: false });
  const { VM } = await import("@earendil-works/gondolin");
  const close = VM.prototype.close;
  const left: InstanceType<typeof VM>[] = [];
  // Linux file systems give the number of a removed folder to a new one, unless something still holds it open.
  // A Mac's does not, so here the other tree is made to report that number whenever nothing holds the removed one.
  const real = { open: fs.openSync, close: fs.closeSync, stat: fs.statSync };
  const holders = new Set<number>();
  try {
    t.mock.method(fs, "openSync", (path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => { const fd = real.open(path, flags, mode); if (path === f.ws.work) holders.add(fd); return fd; });
    t.mock.method(fs, "closeSync", (fd: number) => { holders.delete(fd); real.close(fd); });
    syncBuiltinESMExports();
    await sandbox.run("true");
    const removed = real.stat(f.ws.work, { bigint: true });
    await rm(f.ws.work, { recursive: true });
    t.mock.method(fs, "statSync", (path: fs.PathLike, options?: fs.StatSyncOptions) => path === other.ws.work && !holders.size ? removed : real.stat(path, options));
    syncBuiltinESMExports();
    assert.doesNotThrow(() => workspaceGit(other.ws, ["status"]), "while the sandbox is open");
    VM.prototype.close = async function (this: InstanceType<typeof VM>) { left.push(this); throw new Error("the runner did not stop"); };
    await assert.rejects(sandbox.close(), /did not stop/);
    assert.doesNotThrow(() => workspaceGit(other.ws, ["status"]), "after its close failed");
    await mkdir(f.ws.work);
    assert.throws(() => workspaceGit(f.ws, ["status"]), /closing a sandbox of it failed/);
  } finally {
    t.mock.restoreAll(); syncBuiltinESMExports();
    VM.prototype.close = close; for (const vm of left) await vm.close();
    await sandbox.close().catch(() => {}); await f.done(); await other.done();
  }
});

test("a sandbox that closed holds its tree open no longer", vm, async (t) => {
  const f = await fixture();
  const sandbox = new Sandbox(f.ws, { network: false });
  const real = { open: fs.openSync, close: fs.closeSync };
  const holders = new Set<number>();
  try {
    t.mock.method(fs, "openSync", (path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => { const fd = real.open(path, flags, mode); if (path === f.ws.work) holders.add(fd); return fd; });
    t.mock.method(fs, "closeSync", (fd: number) => { holders.delete(fd); real.close(fd); });
    syncBuiltinESMExports();
    await sandbox.run("true");
    assert.equal(holders.size, 1);
    await sandbox.close();
    assert.equal(holders.size, 0);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await sandbox.close(); await f.done(); }
});

test("after a close that failed, host git is refused because the guest may still run", vm, async () => {
  const f = await fixture();
  const sandbox = new Sandbox(f.ws, { network: false });
  const { VM } = await import("@earendil-works/gondolin");
  const close = VM.prototype.close;
  const left: InstanceType<typeof VM>[] = [];
  try {
    await sandbox.run("true");
    VM.prototype.close = async function (this: InstanceType<typeof VM>) { left.push(this); throw new Error("the runner did not stop"); };
    await assert.rejects(sandbox.close(), /did not stop/);
    assert.throws(() => workspaceGit(f.ws, ["status"]), (error: Error) => /closing a sandbox of it failed.*the runner did not stop.*its guest may still run/.test(error.message) && !/close it first/.test(error.message));
  } finally { VM.prototype.close = close; for (const vm of left) await vm.close(); await f.done(); }
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { link, mkdtemp, readdir, readFile, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acquireLock, acquireSessionLock } from "./session-lock.ts";

test("reclaiming a dead process's lock does not remove the lock another Pi reclaimed meanwhile", async () => {
  const { unlinkSync, writeFileSync } = await import("node:fs");
  const dir = await mkdtemp(join(tmpdir(), "session-lock-")), lockPath = join(dir, "s.sqlite.lock");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid!, kill = process.kill;
  try {
    await writeFile(lockPath, String(dead));
    // Between this opener's read and its removal, another Pi (here: this pid, alive) reclaims the lock.
    (process as any).kill = (pid: number, signal?: number) => { if (pid === dead) { unlinkSync(lockPath); writeFileSync(lockPath, String(process.pid)); } return kill.call(process, pid, signal); };
    await assert.rejects(acquireLock(lockPath), /already open/);
    assert.equal(await readFile(lockPath, "utf8"), String(process.pid));
    assert.deepEqual(await readdir(dir), ["s.sqlite.lock"]);
  } finally {
    (process as any).kill = kill;
    await rm(dir, { recursive: true, force: true });
  }
});

test("releasing a session lock twice leaves the lock another acquisition made since", async () => {
  const dir = await mkdtemp(join(tmpdir(), "session-lock-")), lockPath = join(dir, "s.sqlite.lock");
  try {
    const first = await acquireSessionLock(lockPath);
    await first();
    const second = await acquireSessionLock(lockPath);
    await first();
    assert.equal(await readFile(lockPath, "utf8"), String(process.pid), "the second holder keeps its lock");
    await second();
    await assert.rejects(readFile(lockPath), /ENOENT/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a reclaim claim is as old as its link was made (ctime), not as old as the lock file's contents (mtime)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "session-lock-")), lockPath = join(dir, "s.sqlite.lock");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
  try {
    await writeFile(lockPath, String(dead));
    // A hard link, as the reclaimer makes: it has the lock's old mtime, but its ctime is now.
    const claim = `${lockPath}.${dead}`;
    await link(lockPath, claim);
    const longAgo = new Date(Date.now() - 3_600_000);
    await utimes(claim, longAgo, longAgo);
    await assert.rejects(acquireLock(lockPath), /is being reclaimed/, "a claim made a moment ago is another reclaimer's, whatever the file's mtime says");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

/** Runs `body` with `fs/promises`.`name` replaced, as session-lock.ts sees it through its named import. */
async function withFsHook(name: "stat" | "readFile", hook: (original: Function, ...args: any[]) => Promise<any>, body: () => Promise<void>) {
  const { createRequire, syncBuiltinESMExports } = await import("node:module");
  const fsp = createRequire(import.meta.url)("node:fs/promises");
  const original = fsp[name];
  fsp[name] = (...args: any[]) => hook(original, ...args);
  syncBuiltinESMExports();
  try { await body(); } finally { fsp[name] = original; syncBuiltinESMExports(); }
}

test("a lock another reclaimer wrote after this one claimed the dead lock is not removed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "session-lock-")), lockPath = join(dir, "s.sqlite.lock");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid!, claim = `${lockPath}.${dead}`;
  let replaced: number | undefined;
  try {
    await writeFile(lockPath, String(dead));
    // Once this reclaimer has read its claim, the other one removes the dead lock and writes its own.
    await withFsHook("readFile", async (original, path, ...rest) => {
      const text = await original(path, ...rest);
      if (path === claim && replaced === undefined) { await unlink(lockPath); await writeFile(lockPath, String(process.pid)); replaced = (await stat(lockPath)).ino; }
      return text;
    }, async () => { await assert.rejects(acquireLock(lockPath), /already open/); });
    assert.equal((await stat(lockPath)).ino, replaced, "the other reclaimer's lock is the one left");
    assert.deepEqual(await readdir(dir), ["s.sqlite.lock"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a stale claim replaced by another reclaimer's fresh one is left to it", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "session-lock-")), lockPath = join(dir, "s.sqlite.lock");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid!, claim = `${lockPath}.${dead}`;
  try {
    await writeFile(lockPath, String(dead));
    await link(lockPath, claim);
    // Every claim looks stale; each time this reclaimer has looked at the claim, another reclaimer makes a fresh one.
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 3_600_000 });
    let fresh = 0;
    await withFsHook("stat", async (original, path, ...rest) => {
      const info = await original(path, ...rest);
      if (path === claim) { await unlink(claim); await writeFile(`${claim}.next`, String(dead)); await link(`${claim}.next`, claim); await unlink(`${claim}.next`); fresh = (await original(claim)).ino; }
      return info;
    }, async () => { await assert.rejects(acquireLock(lockPath), /keeps changing/); });
    assert.equal((await stat(claim)).ino, fresh, "the newest claim stays");
    assert.equal(await readFile(lockPath, "utf8"), String(dead));
  } finally { await rm(dir, { recursive: true, force: true }); }
});


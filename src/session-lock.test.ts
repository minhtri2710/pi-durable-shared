import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { link, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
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

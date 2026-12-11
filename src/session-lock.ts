import { randomUUID } from "node:crypto";
import { link, readFile, stat, unlink, writeFile } from "node:fs/promises";

const errorCode = (error: unknown) => typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
const STALE_CLAIM_MS = 60_000;

/** Creates `lockPath` atomically with this process's pid, first removing a lock whose process is gone. Returns its inode. */
export async function acquireLock(lockPath: string): Promise<number | undefined> {
  const staged = `${lockPath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  await writeFile(staged, String(process.pid), { mode: 0o600, flag: "wx" });
  const ino = (await stat(staged).catch(() => undefined))?.ino;
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      try { await link(staged, lockPath); return ino; }
      catch (error: unknown) { if (errorCode(error) !== "EEXIST") throw error; }
      const contents = await readFile(lockPath, "utf8").catch((error: unknown) => { if (errorCode(error) === "ENOENT") return undefined; throw error; });
      if (contents === undefined) continue;
      if (!/^\d+$/.test(contents)) throw new Error("Durable runtime lock is incomplete; refusing to remove it");
      const pid = Number(contents);
      if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("Durable runtime lock has an invalid process ID");
      let alive = true;
      try { process.kill(pid, 0); } catch (check: unknown) { if (errorCode(check) === "ESRCH") alive = false; else if (errorCode(check) !== "EPERM") throw check; }
      if (alive) throw new Error(`Durable runtime already open for this Pi session (pid ${pid}); if that process is not Pi, remove ${lockPath}`);
      // Its process is gone. Removing the lock by path could remove one another reclaimer wrote since it was read, so one
      // reclaimer claims it first: a hard link named after the dead pid, which exists once. The claim holds the lock file
      // it linked, so reading it confirms that file is the dead one; the lock goes before the claim, so a late reclaimer's
      // link finds no lock or a live one.
      const claim = `${lockPath}.${pid}`;
      try { await link(lockPath, claim); }
      catch (error: unknown) {
        if (errorCode(error) === "ENOENT") continue;
        if (errorCode(error) === "EEXIST") {
          const claimInfo = await stat(claim).catch(() => undefined);
          // ctime, not mtime: a hard link is made without touching the file's mtime, which is when the lock was written, so only ctime says when this claim was made.
          if (claimInfo && Date.now() - claimInfo.ctimeMs >= STALE_CLAIM_MS) {
            // Only the stale claim just seen: one another reclaimer made since is its, and stays.
            await unlinkIfSame(claim, claimInfo.ino);
            continue;
          }
          throw new Error(`Durable runtime lock of exited pid ${pid} is being reclaimed; if no Pi opens this session, remove ${claim}`);
        }
        throw error;
      }
      const claimIno = (await stat(claim).catch(() => undefined))?.ino;
      if (claimIno === undefined) continue;
      try {
        // The lock goes only while it is still the file the claim links, so a lock written since its removal stays.
        if (await readFile(claim, "utf8") === contents) await unlinkIfSame(lockPath, claimIno);
      } finally {
        await unlinkIfSame(claim, claimIno);
      }
    }
    throw new Error("Durable runtime lock keeps changing; try again");
  } finally {
    await unlink(staged).catch((error: unknown) => { if (errorCode(error) !== "ENOENT") throw error; });
  }
}

/**
 * Removes `path` when it is still the file with inode `ino`. Narrows, not closes, the window between the check and the
 * removal: POSIX has no unlink of a given inode.
 */
async function unlinkIfSame(path: string, ino: number) {
  if ((await stat(path).catch(() => undefined))?.ino !== ino) return;
  await unlink(path).catch((error: unknown) => { if (errorCode(error) !== "ENOENT") throw error; });
}

/** Acquires `lockPath` with this process's id; the release removes it only while it still names this process. */
export async function acquireSessionLock(lockPath: string): Promise<() => Promise<void>> {
  const ino = await acquireLock(lockPath);
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    // Only the file this acquisition created: after a release the same pid may own a newer lock.
    if (ino === undefined || (await stat(lockPath).catch(() => undefined))?.ino !== ino) return;
    const owner = Number(await readFile(lockPath, "utf8").catch(() => ""));
    if (owner === process.pid) await unlink(lockPath).catch((error: unknown) => { if (errorCode(error) !== "ENOENT") throw error; });
  };
}

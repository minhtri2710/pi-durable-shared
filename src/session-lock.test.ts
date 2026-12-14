import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acquireSessionLock, sessionLockName } from "./session-lock.ts";

const fresh = async () => { const dir = await mkdtemp(join(tmpdir(), "session-lock-")); return { dir, store: join(dir, "s.sqlite") }; };

test("a second acquire of a held store fails at once, leaves no file, and acquires again after the release; a stale release frees nothing", async () => {
  const { dir, store } = await fresh();
  try {
    const first = await acquireSessionLock(store);
    const started = Date.now();
    await assert.rejects(acquireSessionLock(store), /already open/);
    assert.ok(Date.now() - started < 1_000, `the refusal took ${Date.now() - started} ms`);
    assert.deepEqual(await readdir(dir), [], "the lock leaves nothing beside the store");
    await first();
    const second = await acquireSessionLock(store);
    await first();
    await assert.rejects(acquireSessionLock(store), /already open/, "a second release of the first acquisition leaves the second's lock");
    await second();
    await (await acquireSessionLock(store))();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a lock held by a process that is killed is free at once, with nothing to reclaim", async () => {
  const { dir, store } = await fresh();
  // The child takes the lock as chord does for this name, says so, and holds it until killed.
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { processLock } from "@earendil-works/chord/workers/child";
    import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
    await processLock(${JSON.stringify(sessionLockName(store))}, BACKGROUND_CONTEXT);
    process.stdout.write("held\\n");
    setInterval(() => {}, 1 << 30);`], { cwd: import.meta.dirname, stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise<void>((resolve, reject) => { child.stdout!.on("data", (data) => { if (String(data).includes("held")) resolve(); }); child.once("exit", (code) => reject(new Error(`child exited ${code}`))); });
    const started = Date.now();
    await assert.rejects(acquireSessionLock(store), /already open/);
    assert.ok(Date.now() - started < 1_000, `the refusal took ${Date.now() - started} ms`);
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
    await (await acquireSessionLock(store))();
  } finally { child.kill("SIGKILL"); await rm(dir, { recursive: true, force: true }); }
});

import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, Harness } from "@earendil-works/pi-durable";
import { closeDurableRuntime, getDurableRuntime, hasDurableRuntime } from "./durable-runtime.ts";
import { processState } from "./process-state.ts";

const TestState = defineDoc<{ value: number }>({ kind: "shared.runtime-test", version: 1, scope: "session", initial: () => ({ value: 0 }), checkpointWhen: () => false });
const context = (sessionId: string, dir = "") => ({ cwd: process.cwd(), sessionManager: { getSessionId: () => sessionId, getSessionDir: () => dir }, modelRegistry: { getAll: () => [], getProvider: () => undefined } }) as any;

test("a runtime with no session directory uses memory storage and shares concurrent opens", async () => {
  const ctx = context(`memory-${crypto.randomUUID()}`);
  assert.equal(await hasDurableRuntime(ctx, "shared-test"), false);
  const [first, second] = await Promise.all([getDurableRuntime(ctx, "shared-test"), getDurableRuntime(ctx, "shared-test")]);
  assert.equal(first.harness, second.harness);
  await first.harness.commit(async (tx) => { (await tx.doc(TestState)).value = 7; }, BACKGROUND_CONTEXT);
  assert.equal((await second.harness.snapshot(TestState, BACKGROUND_CONTEXT))?.value, 7);
  await closeDurableRuntime(ctx, "shared-test");
  assert.equal(await hasDurableRuntime(ctx, "shared-test"), false);
});

test("an open or close in flight is shared with another copy of the module, as after a /reload", async () => {
  const copy = "./durable-runtime.ts?copy";
  const other: typeof import("./durable-runtime.ts") = await import(copy);
  const ctx = context(`memory-${crypto.randomUUID()}`);
  const opening = getDurableRuntime(ctx, "shared-test");
  assert.equal(await other.hasDurableRuntime(ctx, "shared-test"), true);
  await opening;
  await other.closeDurableRuntime(ctx, "shared-test");
  assert.equal(await hasDurableRuntime(ctx, "shared-test"), false);
  const reopening = getDurableRuntime(ctx, "shared-test");
  await other.closeDurableRuntime(ctx, "shared-test");
  await assert.rejects(reopening, /closed while opening/);
});

test("a shutdown while an open is pending closes that runtime and does not reopen it", async () => {
  const ctx = context(`memory-${crypto.randomUUID()}`);
  const opening = getDurableRuntime(ctx, "shared-test");
  await closeDurableRuntime(ctx, "shared-test");
  await assert.rejects(opening, /closed while opening/);
  assert.equal(await hasDurableRuntime(ctx, "shared-test"), false);
});

test("a failed open closes its storage and releases the lock; a lock left by a dead process is reclaimed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shared-lock-"));
  const ctx = context(`disk-${crypto.randomUUID()}`, dir);
  const real = Harness.open;
  const { SqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite");
  const closeStorage = SqliteStorage.prototype.close;
  const events: string[] = [];
  let storage: any;
  try {
    // A failed open closes its storage before it releases the lock.
    SqliteStorage.prototype.close = function (this: any, context) { events.push(`close:${readdirSync(dir).some((name) => name.endsWith(".lock"))}`); return closeStorage.call(this, context); };
    (Harness as any).open = async (opened: any) => { storage = opened; throw new Error("open failed"); };
    await assert.rejects(getDurableRuntime(ctx, "shared-test"), /open failed/);
    (Harness as any).open = real;
    assert.equal(storage.closed, true);
    assert.deepEqual(events, ["close:true"]);
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".lock")), []);
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    const sqlite = (await readdir(dir)).find((name) => name.endsWith(".sqlite"))!;
    await writeFile(join(dir, `${sqlite}.lock`), String(dead));
    await getDurableRuntime(ctx, "shared-test");
    await closeDurableRuntime(ctx, "shared-test");
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".lock")), []);
  } finally {
    (Harness as any).open = real;
    SqliteStorage.prototype.close = closeStorage;
    await rm(dir, { recursive: true, force: true });
  }
});

test("processState gives every copy of the module the same object under the key as given", async () => {
  const key = `shared-test.${crypto.randomUUID()}`;
  const copy = "./process-state.ts?copy";
  const other: typeof import("./process-state.ts") = await import(copy);
  const first = processState(key, () => ({ n: 1 }));
  assert.equal(other.processState(key, () => ({ n: 2 })), first, "the second init never runs");
  assert.equal((globalThis as Record<symbol, unknown>)[Symbol.for(key)], first);
});

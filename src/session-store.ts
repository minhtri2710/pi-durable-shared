import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, mkdir, open, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { createSqliteTelemetry, type SqliteTelemetry } from "@earendil-works/chord/telemetry-sqlite";
import { openTelemetryStore } from "@earendil-works/chord/telemetry-sqlite/node";
import { renderTrace } from "@earendil-works/pi-telemetry/render";
import { MemoryStorage, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { acquireSessionLock } from "./session-lock.ts";

export type SessionStore = { storage: Storage; releaseLock: () => Promise<void>; path: string; persistent: boolean };

/**
 * The session-scoped store path: SQLite beside the session directory, or a memory key when the session has none; and
 * the path of its telemetry SQLite, beside it, for a session with a directory.
 */
export function databasePath(ctx: ExtensionContext, namespace: string) {
  const sessionId = ctx.sessionManager.getSessionId();
  const dir = ctx.sessionManager.getSessionDir();
  const hash = createHash("sha256").update(sessionId).digest("hex").slice(0, 24);
  return { sessionId, path: dir ? join(dir, `${namespace}-${hash}.sqlite`) : `memory:${namespace}:${sessionId}`, telemetryPath: dir ? join(dir, `${namespace}-telemetry-${hash}.sqlite`) : undefined, persistent: Boolean(dir) };
}

/** Creates `path` owner-only, refusing a symlink, or makes an existing file so. */
async function ownerOnlyFile(path: string) {
  const file = await open(path, fsConstants.O_CREAT | fsConstants.O_APPEND | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
  await file.close();
  await chmod(path, 0o600);
}
/** SQLite's WAL and shared-memory files of `path`, owner-only like it. */
async function ownerOnlySidecars(path: string) {
  await chmod(`${path}-wal`, 0o600).catch(() => {});
  await chmod(`${path}-shm`, 0o600).catch(() => {});
}

/**
 * Opens the session's durable store: an owner-only SQLite file one process at a time may hold (a kernel lock, freed
 * when its process dies), or memory storage when the session has no directory. A failure closes what opened and
 * releases the lock.
 */
export async function openSessionStore(ctx: ExtensionContext, namespace: string): Promise<SessionStore> {
  const { path, persistent } = databasePath(ctx, namespace);
  if (!persistent) return { storage: new MemoryStorage(), releaseLock: async () => {}, path, persistent };
  const dir = ctx.sessionManager.getSessionDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // One lock per file, whatever symlink the session directory is reached through.
  const releaseLock = await acquireSessionLock(join(await realpath(dir), basename(path)));
  let storage: Storage | undefined;
  try {
    await ownerOnlyFile(path);
    storage = await openNodeSqliteStorage(path, { busyTimeoutMs: 5000 });
    await ownerOnlySidecars(path);
  } catch (error) { await storage?.close(BACKGROUND_CONTEXT).catch(() => {}); await releaseLock(); throw error; }
  return { storage, releaseLock, path, persistent };
}

/** A runtime's telemetry recorder and its close, which stops recording, drains it and closes its file. */
export type SessionTelemetry = { telemetry: SqliteTelemetry; close: () => Promise<void> };

/**
 * Records the durable runtime's telemetry (pi-durable's spans, events and metrics: IDs and metadata, never content) in
 * an owner-only SQLite beside the store, kept seven days. Only for a session with a directory; opened by the store's
 * lock holder. Telemetry is an aid: a failure to open it is reported and the runtime runs without it.
 */
export async function openSessionTelemetry(ctx: ExtensionContext, namespace: string): Promise<SessionTelemetry | undefined> {
  const { telemetryPath } = databasePath(ctx, namespace);
  if (!telemetryPath) return undefined;
  let db: Awaited<ReturnType<typeof openNodeSqliteDatabase>> | undefined;
  try {
    await ownerOnlyFile(telemetryPath);
    db = await openNodeSqliteDatabase(telemetryPath);
    const telemetry = await createSqliteTelemetry(db);
    await ownerOnlySidecars(telemetryPath);
    const opened = db;
    return { telemetry, close: async () => { try { await telemetry.close(); } finally { await opened.close(); } } };
  } catch (error) {
    await db?.close().catch(() => {});
    console.warn(`[pi-durable] telemetry off for ${namespace}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/**
 * The session's newest `limit` durable traces, newest first, rendered as text, read from its telemetry file (also while
 * a runtime of this or another process records it). What a runtime recorded in its last second shows after its flush.
 */
export async function durableTraces(ctx: ExtensionContext, namespace: string, limit = 5): Promise<string> {
  const { telemetryPath } = databasePath(ctx, namespace);
  if (!telemetryPath) return "No telemetry: a session without a directory records none.";
  const store = await openTelemetryStore(telemetryPath).catch((error: any) => { if (error?.code === "ENOENT" || /unable to open/i.test(String(error?.message))) return undefined; throw error; });
  if (!store) return "No telemetry recorded yet.";
  try {
    const { traces } = await store.findTraces({ limit });
    return traces.length ? traces.map((trace) => renderTrace(trace.spans)).join("\n\n") : "No telemetry recorded yet.";
  } finally { await store.close(); }
}

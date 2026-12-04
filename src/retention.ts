import { lstat, readdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processState } from "./process-state.ts";

/** Temporary files that MCP results spill into; see `sweepTempFiles`. */
export const MCP_TEMP_PREFIX = "pi-mcp-";
export const TEMP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Removes the files this package left in the temp directory: named `prefix`*, regular (never a link), owned by the
 * current user, mode 0600 as they were written, and last changed more than `maxAgeMs` ago. Anything else in a shared
 * temp directory is not ours to remove. Returns the files removed.
 */
export async function sweepTempFiles(options: { dir?: string; prefix?: string; maxAgeMs?: number; now?: number } = {}): Promise<string[]> {
  const { dir = tmpdir(), prefix = MCP_TEMP_PREFIX, maxAgeMs = TEMP_MAX_AGE_MS, now = Date.now() } = options;
  const uid = process.getuid?.();
  const removed: string[] = [];
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!name.startsWith(prefix)) continue;
    const file = join(dir, name);
    try {
      const info = await lstat(file);
      if (!info.isFile() || (uid !== undefined && info.uid !== uid) || (info.mode & 0o777) !== 0o600 || now - info.mtimeMs <= maxAgeMs) continue;
      await unlink(file);
      removed.push(file);
    } catch { /* gone already, or not ours to remove */ }
  }
  return removed;
}

/** One sweep per process, however many copies of this module ask: the first MCP connection starts it. */
export function sweepTempFilesOnce() {
  const state = processState("pi-durable-shared.temp-sweep", () => ({ started: false }));
  if (state.started) return;
  state.started = true;
  void sweepTempFiles().catch(() => {});
}

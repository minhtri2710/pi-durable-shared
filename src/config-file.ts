import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** The file's JSON object, or undefined when the file is missing. Anything else malformed throws and names the file, so a bad file is never overwritten. */
export function readJsonObject(file: string): Record<string, unknown> | undefined {
  let text: string;
  try { text = readFileSync(file, "utf8").replace(/^\uFEFF/, ""); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (error) { throw new Error(`${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} must be a JSON object`);
  return parsed as Record<string, unknown>;
}

/**
 * Replaces the file's content with `text`: written beside the real file (a symlink keeps its link and its target changes)
 * and renamed over it, so a crash, a second writer or a reader at the same moment never sees an empty or half-written
 * file. The file's mode is kept; a new file gets `mode` (less the umask). `wx`, so a file or link planted at the
 * temporary name is never followed.
 */
export function writeFileAtomic(file: string, text: string, mode = 0o600) {
  let target = file;
  try { target = realpathSync(file); mode = statSync(target).mode & 0o777; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  mkdirSync(dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(temporary, text, { encoding: "utf-8", flag: "wx", mode });
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** Writes `value` as the file's JSON with writeFileAtomic, 0o600 for a new file. */
export function writeJsonAtomic(file: string, value: unknown) {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** Reads the file's object (empty when missing), lets `change` edit it and writes it back, so keys this version does not know stay. */
export function updateJsonObject(file: string, change: (raw: Record<string, unknown>) => void) {
  const raw = readJsonObject(file) ?? {};
  change(raw);
  writeJsonAtomic(file, raw);
}

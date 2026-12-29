import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readJsonObject, writeJsonAtomic } from "./config-file.ts";
import { processState } from "./process-state.ts";

// Loaded on first use, as in mcp-oauth.ts: proper-lockfile installs signal-exit's process listeners when it loads.
const require = createRequire(import.meta.url);
const lockfile = (): typeof import("proper-lockfile") => require("proper-lockfile");

/** How long a model is skipped when its error states no reset time. */
export const MODEL_COOLDOWN_MS = 30 * 60_000;
/** The longest reset an error is believed about: just over the longest quota window, a month. */
export const MAX_MODEL_COOLDOWN_MS = 32 * 24 * 60 * 60_000;
const UNIT_MS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };

// The forms seen in provider errors, the most exact first. The quotes may be escaped, as in a stringified JSON body.
const RESETS: readonly [RegExp, (match: RegExpExecArray, now: number) => number][] = [
  [/(?:reset_seconds|resets_in_seconds)[\\"'\s:=]+(\d+(?:\.\d+)?)/i, (match, now) => now + Number(match[1]) * 1000],
  [/resets_at[\\"'\s:=]+(\d{9,10})(?!\d)/i, (match) => Number(match[1]) * 1000],
  // "(reset after 30h39m27s)", "Resets in 5h 18m".
  [/\bresets?\s+(?:after|in)\s+((?:\d+(?:\.\d+)?\s*[dhms](?![a-z])\s*)+)/i, (match, now) =>
    [...match[1].matchAll(/([\d.]+)\s*([dhms])/gi)].reduce((sum, [, count, unit]) => sum + Number(count) * UNIT_MS[unit.toLowerCase() as keyof typeof UNIT_MS], now)],
  [/try again in\s+(?:~\s*)?(\d+)\s*min/i, (match, now) => now + Number(match[1]) * 60_000],
  // Z.ai names a date without a zone. It is China time (UTC+8): its 5-hour limit errors logged at 06:36Z and 11:07Z
  // both reset at "19:12:44", which is within five hours of both only there.
  [/\breset at\s+(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d(?::\d\d)?)\s*(Z|[+-]\d\d:?\d\d)?/i, (match) => Date.parse(`${match[1]}T${match[2]}${match[3] ?? "+08:00"}`)],
];

/** When the quota or limit `failure` (an error's text or detail) reports ends, or undefined when it states no time that is ahead and within MAX_MODEL_COOLDOWN_MS. */
export function resetTime(failure: unknown, now = Date.now()): number | undefined {
  const text = typeof failure === "string" ? failure : JSON.stringify(failure ?? "");
  for (const [pattern, until] of RESETS) {
    const match = pattern.exec(text);
    const time = match ? until(match, now) : NaN;
    if (time > now && time <= now + MAX_MODEL_COOLDOWN_MS) return Math.ceil(time);
  }
  return undefined;
}

// Cooldowns this process could not write to the file yet. Its own key: older copies of this package keep maps of other
// shapes under "pi-durable-shared.demoted-models" and "pi-durable-shared.model-cooldown".
const unsaved = processState("pi-durable-shared.model-cooldown-until", () => new Map<string, number>());

/** The file every Pi process shares cooldowns through: `{ "provider/id": end time in ms }`. */
export const cooldownFile = () => join(getAgentDir(), "model-cooldowns.json");

/** The cooldowns still running at `now`: `provider/id` to end time, from the file and what is not written there yet. */
export function modelCooldowns(now = Date.now()): Map<string, number> {
  let stored: Record<string, unknown> = {};
  try { stored = readJsonObject(cooldownFile()) ?? {}; } catch { /* A broken or unreadable file holds no cooldown; the next write replaces it. */ }
  const result = new Map<string, number>();
  for (const [model, until] of [...Object.entries(stored), ...unsaved]) {
    if (typeof until === "number" && until > now && until <= now + MAX_MODEL_COOLDOWN_MS) result.set(model, Math.max(until, result.get(model) ?? 0));
  }
  return result;
}

const LOCK_ATTEMPTS = 25, LOCK_DELAY_MS = 20, LOCK_STALE_MS = 5000;
function lock(file: string) {
  for (let attempt = 1; ; attempt++) {
    try { return lockfile().lockSync(file, { realpath: false, stale: LOCK_STALE_MS }); } catch (error) {
      if ((error as { code?: string }).code !== "ELOCKED" || attempt === LOCK_ATTEMPTS) throw error;
      // Synchronous, as picks are.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_DELAY_MS);
    }
  }
}

/** Rewrites the file under its lock, so no other process's entry is lost. False when it cannot be written. */
function save(change: (cooldowns: Map<string, number>) => void, now: number): boolean {
  try {
    const file = cooldownFile();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const release = lock(file);
    try {
      const cooldowns = modelCooldowns(now);
      change(cooldowns);
      writeJsonAtomic(file, Object.fromEntries(cooldowns));
      unsaved.clear();
    } finally { release(); }
    return true;
  } catch { return false; }
}

/**
 * Makes picks try other models before `spec` (`provider/id`) until the reset time `failure` states, or for
 * MODEL_COOLDOWN_MS when it states none, in every Pi process. A cooldown already known to end later stays.
 */
export function demoteModel(spec: string, failure?: unknown, now = Date.now()): void {
  unsaved.set(spec, Math.max(resetTime(failure, now) ?? now + MODEL_COOLDOWN_MS, unsaved.get(spec) ?? 0));
  save(() => {}, now);
}

/** Ends the cooldown of `spec`, or of every model, as after buying quota. False when the file could not be rewritten. */
export function clearModelCooldowns(spec?: string): boolean {
  if (spec === undefined) unsaved.clear();
  else unsaved.delete(spec);
  return save((cooldowns) => { if (spec === undefined) cooldowns.clear(); else cooldowns.delete(spec); }, Date.now());
}

import type { JsonValue } from "@earendil-works/chord/json";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { MODEL_THINKING_LEVELS, type ModelThinkingLevel } from "@earendil-works/pi-ai/providers/model-schema";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { parseModel } from "./model.ts";
import { processState } from "./process-state.ts";

export const TASK_LEVELS = ["easy", "medium", "hard"] as const;
export type TaskLevel = (typeof TASK_LEVELS)[number];
export type LevelEntry = { model: string; thinking?: ModelThinkingLevel };
/** Each level's models in order of preference; a level that is not set has no preset. */
export type LevelsConfig = Partial<Record<TaskLevel, LevelEntry[]>>;
export type ResolvedLevel = { provider: string; modelId: string; spec: string; thinking?: ModelThinkingLevel };

const THINKING: readonly string[] = MODEL_THINKING_LEVELS;

/** The `levels` value of `file` checked: keys easy|medium|hard, each an array of { model: "provider/id", thinking? }. Anything else throws and names the file. */
export function parseLevels(raw: unknown, file: string): LevelsConfig {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`levels in ${file} must be an object`);
  const result: LevelsConfig = {};
  for (const [level, entries] of Object.entries(raw)) {
    if (!(TASK_LEVELS as readonly string[]).includes(level)) throw new Error(`levels in ${file} has unknown level "${level}"; use ${TASK_LEVELS.join(", ")}`);
    if (!Array.isArray(entries)) throw new Error(`levels.${level} in ${file} must be an array`);
    result[level as TaskLevel] = entries.map((entry, index) => {
      const where = `levels.${level}[${index}] in ${file}`;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`${where} must be an object`);
      const { model, thinking } = entry as { model?: unknown; thinking?: unknown };
      if (typeof model !== "string" || /\s/.test(model) || !parseModel(model)) throw new Error(`${where} model must be "provider/id"`);
      if (thinking !== undefined && (typeof thinking !== "string" || !THINKING.includes(thinking))) throw new Error(`${where} thinking must be one of ${MODEL_THINKING_LEVELS.join(", ")}`);
      return { model, ...(thinking !== undefined ? { thinking: thinking as ModelThinkingLevel } : {}) };
    });
  }
  return result;
}

// Process-wide, so a /reload and every copy of this package see the same provider.
const provider = processState("pi-durable-shared.levels-provider", () => ({} as { get?: () => LevelsConfig }));

/**
 * Makes `get` the source of every `readLevels()` in the process; pi-utils, which owns the levels config, registers it.
 * Registering again replaces the earlier provider. Returns the function that unregisters it; unregistering after a
 * replacement leaves the replacement in place.
 */
export function registerLevelsProvider(get: () => LevelsConfig): () => void {
  provider.get = get;
  return () => { if (provider.get === get) delete provider.get; };
}

/** The registered provider's levels, or none when no provider is registered or it throws, so delegation never stops on levels. */
export function readLevels(): LevelsConfig {
  try { return provider.get?.() ?? {}; } catch { return {}; }
}

function usableEntry(registry: Pick<ModelRegistry, "find" | "hasConfiguredAuth">, entry: Readonly<LevelEntry>): ResolvedLevel | undefined {
  const parsed = parseModel(entry.model), model = parsed && registry.find(parsed.provider, parsed.modelId);
  return parsed && model && registry.hasConfiguredAuth(model) ? { ...parsed, spec: entry.model, ...(entry.thinking ? { thinking: entry.thinking } : {}) } : undefined;
}

// Process-wide, so a /reload and every copy of this package share demotions.
const demoted = processState("pi-durable-shared.demoted-models", () => ({ seq: 0, order: new Map<string, number>() }));

/** Moves `spec` (`provider/id`) to the end of any level that lists it, process-wide, so later picks try the other models first without touching the config file. */
export function demoteModel(spec: string): void {
  demoted.order.set(spec, ++demoted.seq);
}

/** Clears every model demotion in this process. */
export function resetDemotedModels(): void {
  demoted.order.clear();
  demoted.seq = 0;
}

/** A conversation that sent no request for this long no longer counts as load: a cancelled or crashed worker cannot hold it. */
export const MODEL_LOAD_TTL_MS = 15 * 60_000;
/** A pick counts as load until its conversation's first request takes over, or for this long. */
export const MODEL_PICK_TTL_MS = 2 * 60_000;
// Process-wide, so a /reload and every copy of this package count the same conversations: key -> model and expiry.
const PICK = "pick:";
const load = processState("pi-durable-shared.model-load", () => ({ seq: 0, busy: new Map<string, { model: string; until: number }>() }));

/** Counts `key` (one conversation: a worker's, or the main session's) as running on `model` (`provider/id`) until `clearModelBusy` or the TTL. */
export function markModelBusy(key: string, model: string, ttlMs = MODEL_LOAD_TTL_MS, now = Date.now()): void {
  if (!key.startsWith(PICK) && load.busy.get(key)?.model !== model) {
    // A conversation newly on `model` is most likely the one its oldest pending pick was made for: it takes that pick's place.
    for (const [other, entry] of load.busy) if (other.startsWith(PICK) && entry.model === model) { load.busy.delete(other); break; }
  }
  load.busy.set(key, { model, until: now + ttlMs });
}
export function clearModelBusy(key: string): void {
  load.busy.delete(key);
}
/** Clears every counted conversation and pick in this process. */
export function resetModelLoad(): void {
  load.busy.clear();
}
/** How many live conversations and picks count on each model now; expired ones are dropped. */
export function modelLoad(now = Date.now()): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [key, { model, until }] of load.busy) {
    if (until <= now) load.busy.delete(key);
    else counts.set(model, (counts.get(model) ?? 0) + 1);
  }
  return counts;
}

/** Entries with demoted models last (most recently demoted last), then the least busy first, then in configured order. */
function orderedEntries(entries: readonly LevelEntry[], now = Date.now()): LevelEntry[] {
  const busy = modelLoad(now);
  return entries
    .map((entry, index) => ({ entry, index, rank: demoted.order.get(entry.model) ?? 0, busy: busy.get(entry.model) ?? 0 }))
    .sort((a, b) => a.rank - b.rank || a.busy - b.busy || a.index - b.index)
    .map((item) => item.entry);
}

/** Counts a pick until its conversation's requests take over, so picks made together before any request spread too. */
function picked(usable: ResolvedLevel): ResolvedLevel {
  markModelBusy(PICK + ++load.seq, usable.spec, MODEL_PICK_TTL_MS);
  return usable;
}

/**
 * The least busy model of `level` that the registry knows and has auth for (models demoted after a transient error last,
 * ties in configured order), or undefined when the level is unset or none is usable. The pick counts as load for a while.
 */
export function resolveLevel(registry: Pick<ModelRegistry, "find" | "hasConfiguredAuth">, level: TaskLevel | undefined, levels: LevelsConfig = readLevels()): ResolvedLevel | undefined {
  if (!level) return undefined;
  for (const entry of orderedEntries(levels[level] ?? [])) {
    const usable = usableEntry(registry, entry);
    if (usable) return picked(usable);
  }
  return undefined;
}

const SWITCHABLE = /cool(?:ing)?.?down|quota|usage.?limit|(?<![a-z0-9])529(?![a-z0-9])/i;
const PERMANENT = /(?<![a-z0-9])(?:400|401|403)(?![a-z0-9])|unauthori[sz]ed|forbidden|invalid.?api.?key|authentication/i;
/**
 * Whether a model run that settled with `reason` and `detail` failed on its model for a while rather than for
 * good, so another model may go on: a model error pi-ai would retry (429, 5xx, overloaded, rate limits, transport), or a
 * cooldown, quota or usage limit, which waiting on the same model does not end soon. An abort, an auth or a bad request is not.
 */
export function isTransientModelError(reason: string, detail?: JsonValue) {
  if (reason !== "model_error") return false;
  const text = typeof detail === "string" ? detail : JSON.stringify(detail ?? "");
  return !PERMANENT.test(text) && (SWITCHABLE.test(text) || isRetryableAssistantError({ stopReason: "error", errorMessage: text } as AssistantMessage));
}
/**
 * The next model to run on after `current` failed: demotes `current` to the end of its levels for later picks, then
 * returns the least busy usable model (known, with auth, preferring non-demoted ones) of the levels that list `current`,
 * skipping `current` and `attempted`; undefined when `current` is in no level or none is left.
 */
export function fallbackModel(levels: Readonly<LevelsConfig>, registry: Pick<ModelRegistry, "find" | "hasConfiguredAuth">, current: Readonly<{ provider: string; modelId: string }>, attempted: readonly string[]): ResolvedLevel | undefined {
  const spec = `${current.provider}/${current.modelId}`;
  const candidates = TASK_LEVELS.flatMap((level) => levels[level]?.some((item) => item.model === spec) ? levels[level]! : []);
  if (!candidates.length) return undefined;
  demoteModel(spec);
  for (const entry of orderedEntries(candidates)) {
    if (entry.model === spec || attempted.includes(entry.model)) continue;
    const usable = usableEntry(registry, entry);
    if (usable) return picked(usable);
  }
  return undefined;
}

/** The configured levels as a prompt section, or undefined when none has a model, so an unset config costs no tokens. */
export function formatLevelsPrompt(levels: LevelsConfig): string | undefined {
  const lines = TASK_LEVELS.filter((level) => levels[level]?.length).map((level) => `- ${level}: ${levels[level]!.map((entry) => entry.thinking ? `${entry.model} (${entry.thinking})` : entry.model).join(", ")}`);
  return lines.length ? [
    "Task difficulty levels (pass level to a delegation tool to use the least busy available model of that level, or pick one of its models yourself; unset levels use the default):",
    ...lines,
    "Pick the lowest level that fits: easy for lookups, reading and mechanical edits; medium for a bounded change with clear checks; hard for design, refactors across modules and hard debugging. A worker starts without this session's context and loads it again, so work this session already holds the context for is cheaper done here.",
  ].join("\n") : undefined;
}

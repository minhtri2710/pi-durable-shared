import type { JsonValue } from "@earendil-works/chord/json";
import { type AssistantMessage, isRetryableAssistantError, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { demoteModel, modelCooldowns } from "./cooldowns.ts";
import { parseModel } from "./model.ts";
import { processState } from "./process-state.ts";

export const TASK_LEVELS = ["easy", "medium", "hard"] as const;
export type TaskLevel = (typeof TASK_LEVELS)[number];
/**
 * `max`: how many conversations may run on the model before picks prefer the level's other models; never a hard stop.
 * `preset`: set by presetLevels, how far the entry's preset is from the active one (0); picks borrow from a later
 * preset only when every model of the earlier ones is unusable or cooling down.
 */
export type LevelEntry = { model: string; thinking?: ModelThinkingLevel; max?: number; preset?: number };
/** Each level's models in order of preference; a level that is not set has no models. */
export type LevelsConfig = Partial<Record<TaskLevel, LevelEntry[]>>;
export type ResolvedLevel = { provider: string; modelId: string; spec: string; thinking?: ModelThinkingLevel };

/** pi-ai's thinking levels in its order; Pi's extension loader does not supply the pi-ai subpath that exports them. A level pi-ai's type lacks or adds fails the typecheck here. */
export const MODEL_THINKING_LEVELS: readonly ModelThinkingLevel[] = Object.keys({ off: 0, minimal: 0, low: 0, medium: 0, high: 0, xhigh: 0, max: 0 } satisfies Record<ModelThinkingLevel, 0>) as ModelThinkingLevel[];
const THINKING: readonly string[] = MODEL_THINKING_LEVELS;

/** `raw`, the value at `at` of `file`, checked: keys easy|medium|hard, each an array of { model: "provider/id", thinking?, max? }. Anything else throws and names the file and field. */
export function parseLevels(raw: unknown, file: string, at = "levels"): LevelsConfig {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${at} in ${file} must be an object`);
  const result: LevelsConfig = {};
  for (const [level, entries] of Object.entries(raw)) {
    if (!(TASK_LEVELS as readonly string[]).includes(level)) throw new Error(`${at} in ${file} has unknown level "${level}"; use ${TASK_LEVELS.join(", ")}`);
    if (!Array.isArray(entries)) throw new Error(`${at}.${level} in ${file} must be an array`);
    result[level as TaskLevel] = entries.map((entry, index) => {
      const where = `${at}.${level}[${index}] in ${file}`;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`${where} must be an object`);
      const { model, thinking, max } = entry as { model?: unknown; thinking?: unknown; max?: unknown };
      if (typeof model !== "string" || /\s/.test(model) || !parseModel(model)) throw new Error(`${where} model must be "provider/id"`);
      if (thinking !== undefined && (typeof thinking !== "string" || !THINKING.includes(thinking))) throw new Error(`${where} thinking must be one of ${MODEL_THINKING_LEVELS.join(", ")}`);
      if (max !== undefined && (typeof max !== "number" || !Number.isSafeInteger(max) || max < 1)) throw new Error(`${where} max must be a positive integer`);
      return { model, ...(thinking !== undefined ? { thinking: thinking as ModelThinkingLevel } : {}), ...(max !== undefined ? { max } : {}) };
    });
  }
  return result;
}

export type Preset = { name: string; levels: LevelsConfig };
/** The presets in the order they are borrowed from, and the name of the one picks prefer. */
export type PresetsConfig = { presets: Preset[]; active?: string };

/**
 * The `presets` and `activePreset` values of `file` checked: an array of { name, levels? } with distinct names without
 * spaces, and the name of one of them (absent only when there is none). Anything else throws and names the file and field.
 */
export function parsePresets(rawPresets: unknown, rawActive: unknown, file: string): PresetsConfig {
  if (rawPresets !== undefined && !Array.isArray(rawPresets)) throw new Error(`presets in ${file} must be an array`);
  const names = new Set<string>();
  const presets = (rawPresets ?? []).map((preset: unknown, index: number): Preset => {
    const where = `presets[${index}]`;
    if (!preset || typeof preset !== "object" || Array.isArray(preset)) throw new Error(`${where} in ${file} must be an object`);
    const { name, levels } = preset as { name?: unknown; levels?: unknown };
    if (typeof name !== "string" || !/^[^\s\p{Cc}]+$/u.test(name)) throw new Error(`${where}.name in ${file} must be a non-empty name without spaces`);
    if (names.has(name)) throw new Error(`${where}.name in ${file} repeats "${name}"`);
    names.add(name);
    return { name, levels: parseLevels(levels, file, `${where}.levels`) };
  });
  if (!presets.length && rawActive === undefined) return { presets };
  if (typeof rawActive !== "string" || !names.has(rawActive)) throw new Error(`activePreset in ${file} must be the name of one of its presets`);
  return { presets, active: rawActive };
}

/**
 * The levels picks read: per level the active preset's models, then those of the presets after it in list order,
 * wrapping round, each marked with that rank. A model listed twice in a level keeps its best one.
 */
export function presetLevels({ presets, active }: Readonly<PresetsConfig>): LevelsConfig {
  const start = Math.max(0, presets.findIndex((preset) => preset.name === active));
  const ordered = [...presets.slice(start), ...presets.slice(0, start)], result: LevelsConfig = {};
  for (const level of TASK_LEVELS) {
    const entries = new Map<string, LevelEntry>();
    ordered.forEach((preset, rank) => {
      for (const entry of preset.levels[level] ?? []) if (!entries.has(entry.model)) entries.set(entry.model, { ...entry, preset: rank });
    });
    if (entries.size) result[level] = [...entries.values()];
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

/**
 * `entries` of a level in the order picks try them: models not cooling down first, then the earlier preset, then those
 * below their `max`, then the least busy, then configured order. Models cooling down follow, the one whose cooldown
 * ends first ahead. So a busy or full model never makes a pick borrow from another preset, and a full or cooling one is
 * still picked when nothing else is usable.
 */
export function rankEntries(entries: readonly LevelEntry[], now = Date.now()): LevelEntry[] {
  const busy = modelLoad(now), cooling = modelCooldowns(now);
  return entries
    .map((entry, index) => {
      const load = busy.get(entry.model) ?? 0;
      return { entry, index, until: cooling.get(entry.model) ?? 0, preset: entry.preset ?? 0, full: entry.max !== undefined && load >= entry.max ? 1 : 0, busy: load };
    })
    .sort((a, b) => a.until - b.until || a.preset - b.preset || a.full - b.full || a.busy - b.busy || a.index - b.index)
    .map((item) => item.entry);
}

/**
 * Counts a pick of `spec` as load until its conversation's requests take over, or for MODEL_PICK_TTL_MS, so picks made
 * together before any request spread too. Returns the release, for a pick whose worker never starts.
 */
export function reservePick(spec: string): () => void {
  const key = PICK + ++load.seq;
  markModelBusy(key, spec, MODEL_PICK_TTL_MS);
  return () => clearModelBusy(key);
}
function picked(usable: ResolvedLevel): ResolvedLevel {
  reservePick(usable.spec);
  return usable;
}

/**
 * The first model of `level` in rankEntries order that the registry knows and has auth for, or undefined when the level
 * is unset or none is usable. The pick counts as load for a while.
 */
export function resolveLevel(registry: Pick<ModelRegistry, "find" | "hasConfiguredAuth">, level: TaskLevel | undefined, levels: LevelsConfig = readLevels(), options?: { reserve?: boolean }): ResolvedLevel | undefined {
  if (!level) return undefined;
  const reserve = options?.reserve ?? true;
  for (const entry of rankEntries(levels[level] ?? [])) {
    const usable = usableEntry(registry, entry);
    if (usable) return reserve ? picked(usable) : usable;
  }
  return undefined;
}

const SWITCHABLE = /cool(?:ing)?.?down|quota|usage.?limit|(?<![a-z0-9])529(?![a-z0-9])/i;
const PERMANENT = /(?:\b(?:http(?:\/\d(?:\.\d)?)?|status(?:[\s_-]*code)?|error(?:[\s_-]*code)?|(?<!exit\s)code)["'\s:=]+|^\s*["']?)(?:400|401|403)(?![a-z0-9])(?!(?:\s*(?:ms|s|sec|seconds?|bytes?|chars?|lines?|tokens?)\b))|\b(?:400|401|403)\s+(?:bad[\s_-]*request|invalid[\s_-]*request(?:[\s_-]*error)?)|unauthori[sz]ed|forbidden|invalid.?api.?key|authentication/i;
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
 * The next model to run on after `current` failed with `failure` (the error's text or detail): cools `current` down
 * (demoteModel), then returns the first usable model (known, with auth) in rankEntries order of the levels that list
 * `current`, skipping `current`, `attempted`, and any entry `skip` gives a reason against; undefined when `current` is in no level or
 * none is left. With `anyLevel`, the other levels follow once those have none: harder ones first, then easier, the nearest
 * first. `onSkip` hears of each model passed over, except those tried, and why.
 */
export function fallbackModel(
  levels: Readonly<LevelsConfig>,
  registry: Pick<ModelRegistry, "find" | "hasConfiguredAuth">,
  current: Readonly<{ provider: string; modelId: string }>,
  attempted: readonly string[],
  failure: JsonValue | undefined,
  options?: { anyLevel?: boolean; skip?: (entry: LevelEntry) => string | undefined; onSkip?: (model: string, reason: string) => void }
): ResolvedLevel | undefined {
  const spec = `${current.provider}/${current.modelId}`;
  const own = TASK_LEVELS.filter((level) => levels[level]?.some((item) => item.model === spec));
  if (!own.length) return undefined;
  demoteModel(spec, failure);
  const hardest = TASK_LEVELS.indexOf(own.at(-1)!);
  const others = options?.anyLevel ? [...TASK_LEVELS.slice(hardest + 1), ...TASK_LEVELS.slice(0, hardest).reverse()].filter((level) => !own.includes(level)) : [];
  for (const entry of [own, ...others.map((level) => [level])].flatMap((group) => rankEntries(group.flatMap((level) => levels[level] ?? [])))) {
    if (entry.model === spec || attempted.includes(entry.model)) continue;
    const refused = options?.skip?.(entry), usable = refused ? undefined : usableEntry(registry, entry);
    if (usable) return picked(usable);
    const parsed = parseModel(entry.model);
    options?.onSkip?.(entry.model, refused ?? (parsed && registry.find(parsed.provider, parsed.modelId) ? "no credentials" : "unknown model"));
  }
  return undefined;
}

/** A model switch after a temporary error: who switched, for which session, from what, to what (none when no model is left), and why. */
export type ModelFallback = { sessionId: string; worker: string; from: string; to?: string; reason: string; tried?: readonly string[] };
// Process-wide, so the extension that owns the session (pi-utils) hears the switches of every package copy's workers.
const fallbacks = processState("pi-durable-shared.model-fallbacks", () => new Set<(event: ModelFallback) => void>());

/** Calls `listener` with every reported model switch in this process; returns the function that stops it. */
export function onModelFallback(listener: (event: ModelFallback) => void): () => void {
  fallbacks.add(listener);
  return () => { fallbacks.delete(listener); };
}

/** Tells the listeners that `event.worker` of session `event.sessionId` moved off a model. A listener that throws never stops the switch. */
export function reportModelFallback(event: ModelFallback): void {
  for (const listener of [...fallbacks]) {
    try { listener(event); } catch { /* A broken listener does not undo or stop the switch. */ }
  }
}

const clipLine = (text: string, max: number) => { const line = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim(); return line.length > max ? `${line.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…` : line; };
/** `ms` rounded up to whole minutes, as "30m", "5h 18m" or "3d 18h 42m". */
const duration = (ms: number) => {
  const minutes = Math.ceil(ms / 60_000);
  return [[Math.floor(minutes / 1440), "d"], [Math.floor(minutes / 60) % 24, "h"], [minutes % 60, "m"]].filter(([count]) => count).map((part) => part.join("")).join(" ");
};
/** The one-line note a session keeps of a model switch. */
export function formatModelFallback(event: ModelFallback): string {
  const head = `[model fallback] ${clipLine(event.worker, 80)}: ${event.from} failed (${clipLine(event.reason, 200) || "temporary error"})`;
  const now = Date.now(), until = modelCooldowns(now).get(event.from);
  if (event.to) return `${head}; continuing on ${event.to}.${until ? ` ${event.from} is skipped for ${duration(until - now)}.` : ""}`;
  return `${head}; no other model of its levels is left${event.tried?.length ? ` (tried ${event.tried.join(", ")})` : ""}.`;
}

/**
 * The configured levels as a prompt section, or undefined when none has a model, so an unset config costs no tokens.
 * Each level names the models of its nearest preset; it does not change with cooldowns, so it stays cacheable.
 */
export function formatLevelsPrompt(levels: LevelsConfig): string | undefined {
  let borrowed = false;
  const lines = TASK_LEVELS.filter((level) => levels[level]?.length).map((level) => {
    const nearest = Math.min(...levels[level]!.map((entry) => entry.preset ?? 0));
    const own = levels[level]!.filter((entry) => (entry.preset ?? 0) === nearest);
    borrowed ||= own.length < levels[level]!.length;
    return `- ${level}: ${own.map((entry) => entry.thinking ? `${entry.model} (${entry.thinking})` : entry.model).join(", ")}`;
  });
  return lines.length ? [
    "Task difficulty levels (pass level to a delegation tool to use the least busy available model of that level, or pick one of its models yourself; unset levels use the default):",
    ...lines,
    ...(borrowed ? ["When a level's models above are out of quota or unavailable, a delegation by level borrows that level's model from another preset."] : []),
    "Pick the lowest level that fits: easy for lookups, reading and mechanical edits; medium for a bounded change" +
      " with clear checks; hard for design, refactors across modules and hard debugging. A worker starts without this" +
      " session's context and loads it again, so work this session already holds the context for is cheaper done here.",
  ].join("\n") : undefined;
}

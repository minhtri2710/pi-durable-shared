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

/** The first model of `level` that the registry knows and has auth for, or undefined when the level is unset or none is usable. */
export function resolveLevel(registry: Pick<ModelRegistry, "find" | "hasConfiguredAuth">, level: TaskLevel | undefined, levels: LevelsConfig = readLevels()): ResolvedLevel | undefined {
  if (!level) return undefined;
  for (const entry of levels[level] ?? []) {
    const parsed = parseModel(entry.model), model = parsed && registry.find(parsed.provider, parsed.modelId);
    if (parsed && model && registry.hasConfiguredAuth(model)) return { ...parsed, spec: entry.model, ...(entry.thinking ? { thinking: entry.thinking } : {}) };
  }
  return undefined;
}

/** The configured levels as a prompt section, or undefined when none has a model, so an unset config costs no tokens. */
export function formatLevelsPrompt(levels: LevelsConfig): string | undefined {
  const lines = TASK_LEVELS.filter((level) => levels[level]?.length).map((level) => `- ${level}: ${levels[level]!.map((entry) => entry.thinking ? `${entry.model} (${entry.thinking})` : entry.model).join(", ")}`);
  return lines.length ? `Task difficulty levels (pass level to a delegation tool to use the first available model of that level, or pick one of its models yourself; unset levels use the default):\n${lines.join("\n")}` : undefined;
}

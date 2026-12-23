import { getSystemMessageText, type Message, type ModelThinkingLevel, type ThinkingBudgets, type Usage } from "@earendil-works/pi-ai";

/**
 * Copies of pi-ai's `utils/estimate` and `api/simple-options` helpers. Pi's extension loader supplies only the pi-ai
 * root, compat, models, oauth and providers/all, so an extension that imports those two subpaths fails to load when Pi
 * installs it. token-estimate.test.ts compares the copies with the pinned pi-ai. Delete this module once a supplied
 * pi-ai entry exports these functions.
 */

const CHARS_PER_TOKEN = 3.5;
const IMAGE_CHARS = 4800;
const THINKING_BUDGETS = { minimal: 1024, low: 2048, medium: 8192, high: 16384 };

const charTokens = (chars: number) => Math.ceil(chars / CHARS_PER_TOKEN);
const usageTokens = (usage: Usage) => usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
const json = (value: unknown) => { try { return JSON.stringify(value) ?? "undefined"; } catch { return "[unserializable]"; } };
const toolTokens = (tools: readonly unknown[] | undefined) => tools?.length ? estimateTextTokens(json(tools)) : 0;

export function estimateTextTokens(text: string): number {
  return charTokens(text.length);
}

function messageTokens(message: Message): number {
  if (message.role === "system") return estimateTextTokens(getSystemMessageText(message)) + toolTokens(message.toolsAdded) + toolTokens(message.toolsRemoved);
  if (message.role === "assistant")
    return charTokens(
      message.content.reduce((
        sum, block) =>
          sum +
          (block.type === "text"
            ? block.text.length
            : block.type === "thinking"
              ? block.thinking.length
              : block.name.length + json(block.arguments).length),
        0));
  if (typeof message.content === "string") return estimateTextTokens(message.content);
  return charTokens(message.content.reduce((sum, block) => sum + (block.type === "text" ? block.text.length : IMAGE_CHARS), 0));
}

/** The last usage that still describes the messages before it, plus an estimate of those after it; an estimate of all when there is none. */
export function estimateContextTokens(messages: readonly Message[]): { tokens: number; lastUsageIndex: number | null } {
  let newest = Number.NEGATIVE_INFINITY, lastUsageIndex: number | null = null, tokens = 0;
  for (const [index, message] of messages.entries()) {
    // An answer older than a message before it was given to another prefix, for example one since compacted.
    if (message.role === "assistant" && message.timestamp >= newest && message.stopReason !== "aborted" && message.stopReason !== "error" && usageTokens(message.usage) > 0) {
      lastUsageIndex = index;
      tokens = usageTokens(message.usage);
    }
    newest = Math.max(newest, message.timestamp);
  }
  for (const message of messages.slice(lastUsageIndex === null ? 0 : lastUsageIndex + 1)) tokens += messageTokens(message);
  return { tokens, lastUsageIndex };
}

export function thinkingBudgetForLevel(level: Exclude<ModelThinkingLevel, "off">, custom?: ThinkingBudgets): number {
  return { ...THINKING_BUDGETS, ...custom }[level === "xhigh" || level === "max" ? "high" : level]!;
}

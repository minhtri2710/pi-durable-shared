import { type Api, type AssistantMessage, createAssistantMessageEventStream, type Message, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { estimateContextTokens, estimateTextTokens, thinkingBudgetForLevel } from "./token-estimate.ts";

/** Pi's input estimate is the last reported count plus 3.5 characters per token for what follows; this margin covers denser text. */
export const INPUT_MARGIN = 1.25;
/** Below this many affordable output tokens a request is not worth sending. */
export const MIN_OUTPUT_TOKENS = 256;
/** Under this output cap a reasoning request runs without thinking: providers need a thinking budget of at least 1024 tokens. */
const MIN_THINKING_CAP = 2048;

/** The highest catalog price per token, in dollars, of any input or output token of `model` (cache writes, 1-hour cache writes billed at twice the input price when cache writes apply, and price tiers included). */
function worstRates(model: Model<Api>) {
  const tiers = [model.cost, ...(model.cost.tiers ?? [])];
  const input = Math.max(...tiers.flatMap((rate) => [rate.input, rate.cacheRead, rate.cacheWrite, ...(rate.cacheWrite > 0 || model.api === "anthropic-messages" ? [rate.input * 2] : [])]));
  const output = Math.max(...tiers.map((rate) => rate.output), model.cost.imageOutput ?? 0);
  return { input: input / 1e6, output: output / 1e6 };
}

export type Capped = { options: SimpleStreamOptions; maxCostUsd: number } | { refused: string };

/**
 * Why `model`'s response would not keep to the output cap {@link capRequest} sets, or undefined when it would: its
 * adapter leaves the cap out by configuration, or rejects it for ChatGPT sign-in.
 */
export async function outputCapProblem(runtime: Pick<ModelRuntime, "getAuth">, model: Model<Api>, options?: SimpleStreamOptions): Promise<string | undefined> {
  if (model.api !== "openai-responses" && model.api !== "openai-codex-responses") return;
  if ((model.compat as { supportsMaxOutputTokens?: boolean } | undefined)?.supportsMaxOutputTokens === false) return "its adapter disables the output cap";
  if (model.api !== "openai-responses" || model.provider !== "openai") return;
  const resolved = await runtime.getAuth(model, { apiKey: options?.apiKey, env: options?.env, signal: options?.signal });
  const apiKey = options?.apiKey ?? resolved?.auth.apiKey;
  if ((resolved?.auth.baseUrl ?? model.baseUrl) === "https://api.openai.com/v1" && !apiKey?.startsWith("sk-")) {
    return "ChatGPT sign-in does not support the output cap; use an OpenAI API key";
  }
}

/**
 * Fits one request into `remainingUsd`: refuses it when its estimated input (with {@link INPUT_MARGIN}) at the worst input
 * price leaves too little for {@link MIN_OUTPUT_TOKENS}; otherwise caps its output tokens, thinking included, so the
 * worst-case cost of the request fits. A thinking budget is shrunk to half the cap, or thinking is dropped under
 * {@link MIN_THINKING_CAP}, because some providers add it to the cap.
 */
export function capRequest(model: Model<Api>, context: { messages: readonly Message[]; systemPrompt?: string }, options: SimpleStreamOptions | undefined, remainingUsd: number): Capped {
  const rates = worstRates(model);
  const estimate = estimateContextTokens(context.messages);
  // After the first turn, usageTokens reported by the last assistant message already includes the system prompt.
  const systemTokens = estimate.lastUsageIndex === null ? estimateTextTokens(context.systemPrompt ?? "") : 0;
  const input = Math.ceil((estimate.tokens + systemTokens) * INPUT_MARGIN);
  const inputUsd = input * rates.input;
  const room = rates.output > 0 ? Math.floor((remainingUsd - inputUsd) / rates.output) : Number.MAX_SAFE_INTEGER;
  if (room < MIN_OUTPUT_TOKENS) return { refused: `budget: the request (about ${input} input tokens, $${inputUsd.toFixed(4)}) leaves no room for an answer in the remaining $${Math.max(0, remainingUsd).toFixed(4)}` };
  const cap = Math.min(room, options?.maxTokens ?? model.maxTokens);
  let capped: SimpleStreamOptions = { ...options, maxTokens: cap };
  if (options?.reasoning) {
    if (cap < MIN_THINKING_CAP) capped = { ...capped, reasoning: undefined };
    else {
      const budget = Math.min(thinkingBudgetForLevel(options.reasoning, options.thinkingBudgets), Math.floor(cap / 2));
      capped = { ...capped, maxTokens: cap - budget, thinkingBudgets: { minimal: budget, low: budget, medium: budget, high: budget } };
    }
  }
  return { options: capped, maxCostUsd: inputUsd + cap * rates.output };
}

/** An assistant message that ends a request refused for budget, without sending it. */
export function refusal(model: Model<Api>, reason: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    stopReason: "error",
    errorMessage: reason,
    timestamp: Date.now()
  };
}

type Stream = (model: Model<Api>, context: any, options?: SimpleStreamOptions) => any;
/**
 * `stream` with every request first fitted into `remaining()` dollars by {@link capRequest}. A refused request is not
 * sent: `onRefuse` is called and the stream ends with an error message saying why.
 */
export function budgetedStream<S extends Stream>(stream: S, remaining: () => number, onRefuse: (reason: string) => void): S {
  return ((model, context, options) => {
    const capped = capRequest(model, context, options, remaining());
    if ("options" in capped) return stream(model, context, capped.options);
    onRefuse(capped.refused);
    const out = createAssistantMessageEventStream(), message = refusal(model, capped.refused);
    out.push({ type: "error", reason: "error", error: message });
    out.end(message);
    return out;
  }) as S;
}

import {
  CACHE_WARMING_MAX_AGE_MS,
  CACHE_WARMING_MAX_IDLE_AGE_MS,
  evaluateCacheWarming,
  getCacheWarmingDelayMs,
  getCacheWarmingRequestOptions,
  getPromptCacheTtlMs,
  isCacheWarmingReplayable,
  type Api,
  type AssistantMessageEventStream,
  type CacheWarmingPhase,
  type Context,
  type Model,
  type SimpleStreamOptions,
  type Usage,
} from "@earendil-works/pi-ai";
import { processState } from "./process-state.ts";

/**
 * Prompt-cache warming for durable worker conversations, the worker-side port of pi-coding-agent's CacheWarmer: the
 * last request of each worker conversation (keyed by its provider sessionId) is re-sent with a one-token output cap
 * shortly before the provider's cache entry expires, while pi-ai's economics say the refresh pays for itself.
 *
 * Settle detection is best-effort: a run that ends without a hook seeing it (a crash, or a close before `afterRun`)
 * keeps the "streaming" phase (continuation probability 1) until the one-hour cap. pi-ai streams never reject, so a
 * failed request is seen only through its error or aborted message.
 */

/** The session's `cacheWarming` setting: never, only while a worker run is active, or also after it settled. */
export type WorkerWarmingMode = "off" | "streaming" | "idle";
const MODES: readonly WorkerWarmingMode[] = ["off", "streaming", "idle"];

/** The registry a captured request is replayed through: the unwrapped one, so a refresh is never captured again. */
export type WarmSource = { streamSimple(model: Model<Api>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream };

export type WorkerRequest = { model: Model<Api>; context: Context; options: SimpleStreamOptions; source: WarmSource; owner: object };

type WarmRun = WorkerRequest & {
  phase: CacheWarmingPhase;
  ttlMs: number;
  delayMs: number;
  promptTokens: number;
  startedAt: number;
  nextWarmAt: number;
  refreshDeadlineAt: number;
  timer?: ReturnType<typeof setTimeout>;
  controller: AbortController;
};

const state = processState("pi-durable-shared.worker-warming", () => ({
  getMode: undefined as (() => WorkerWarmingMode) | undefined,
  runs: new Map<string, WarmRun>(),
  // Warm usage not yet flushed, per durable models object and "provider/model".
  usage: new WeakMap<object, Map<string, Usage>>(),
  // Conversations whose next request is warmed: armed by the hook before each request, taken by that request.
  armed: new Set<string>(),
}));

/** Sets where the warming mode comes from; the last caller wins. Until a host configures it, warming is off. */
export function configureWorkerWarming(getMode: () => WorkerWarmingMode) { state.getMode = getMode; }

/** Maps a raw `cacheWarming` setting to a mode: true or unset is "idle" (pi's default); false or unrecognized explicit values are "off". */
export function normalizeCacheWarmingSetting(value: unknown): WorkerWarmingMode {
  if (value === undefined || value === true) return "idle";
  if (value === false) return "off";
  return MODES.includes(value as WorkerWarmingMode) ? value as WorkerWarmingMode : "off";
}

function mode(): WorkerWarmingMode {
  // A getter reading a stale context fails closed.
  try { return state.getMode?.() ?? "off"; } catch { return "off"; }
}

/**
 * Arms the next request of conversation `sessionId` for warming: called right before the request by a hook of a
 * conversation whose settle and compaction signals reach this module. A conversation without them would be warmed with
 * streaming economics for an hour, so an unarmed request (also a compaction's summary request) is never warmed.
 */
export function armWorkerRequest(sessionId: string) { state.armed.add(sessionId); }

/** Starts warming the cache entry `request` writes, replacing the conversation's previous run. */
export function noteWorkerRequest(sessionId: string, request: WorkerRequest) {
  const armed = state.armed.delete(sessionId);
  endRun(sessionId);
  if (!armed || mode() === "off" || !isCacheWarmingReplayable(request.model, request.options)) return;
  const ttlMs = getPromptCacheTtlMs(request.model, request.options);
  const delayMs = ttlMs === undefined ? undefined : getCacheWarmingDelayMs(ttlMs);
  if (ttlMs === undefined || delayMs === undefined) return;
  const run: WarmRun = { ...request, phase: "streaming", ttlMs, delayMs, promptTokens: promptTokens(request.context), startedAt: Date.now(), nextWarmAt: 0, refreshDeadlineAt: 0, controller: new AbortController() };
  state.runs.set(sessionId, run);
  schedule(sessionId, run);
}

/**
 * The conversation's worker run settled: warm on with idle economics for at most 30 minutes from its request. An arm no
 * request took (the request failed before it was sent) is dropped, so it never warms a later unarmed request.
 */
export function settleWorkerConversation(sessionId: string) {
  state.armed.delete(sessionId);
  const run = state.runs.get(sessionId);
  if (!run) return;
  if (mode() !== "idle") { endRun(sessionId); return; }
  run.phase = "idle";
  if (pastDeadline(run)) endRun(sessionId);
}

/** Stops warming the conversation, aborts its refresh in flight, and drops an arm no request took. */
export function stopWorkerWarming(sessionId: string) {
  state.armed.delete(sessionId);
  endRun(sessionId);
}

/** Ends the conversation's run; an arm set for its next request stays. */
function endRun(sessionId: string) {
  const run = state.runs.get(sessionId);
  if (!run) return;
  state.runs.delete(sessionId);
  if (run.timer) clearTimeout(run.timer);
  run.controller.abort();
}

/** The conversation's warming run, if any: its phase and when the request that started it was sent. */
export function workerWarmingStatus(sessionId: string): { phase: CacheWarmingPhase; startedAt: number } | undefined {
  const run = state.runs.get(sessionId);
  return run && { phase: run.phase, startedAt: run.startedAt };
}

/** Stops every run a closing runtime (its durable models object) started. */
export function cancelWorkerWarmingForOwner(owner: object) {
  for (const [sessionId, run] of state.runs) if (run.owner === owner) endRun(sessionId);
}

/**
 * Hands `report` the warm usage of `owner`'s runs since the last call, one row per provider and model; a row is taken
 * only when `report` returns, so one it throws on is offered again by the next call.
 */
export function takeWorkerWarmUsage(owner: object, report: (row: { provider: string; model: string; usage: Usage }) => void) {
  const pending = state.usage.get(owner);
  if (!pending) return;
  for (const [key, usage] of [...pending]) {
    const slash = key.indexOf("/");
    if (slash < 1) { pending.delete(key); continue; }
    try { report({ provider: key.slice(0, slash), model: key.slice(slash + 1), usage }); } catch { continue; }
    pending.delete(key);
  }
  if (!pending.size && state.usage.get(owner) === pending) state.usage.delete(owner);
}

function pastDeadline(run: WarmRun) {
  const deadline = run.startedAt + (run.phase === "idle" ? CACHE_WARMING_MAX_IDLE_AGE_MS : CACHE_WARMING_MAX_AGE_MS);
  return Math.max(run.nextWarmAt, Date.now()) >= deadline;
}

function schedule(sessionId: string, run: WarmRun) {
  run.nextWarmAt = Date.now() + run.delayMs;
  // A timer can fire late after sleep; past half the remaining margin the refresh would be a full-price cache write.
  run.refreshDeadlineAt = run.nextWarmAt + Math.floor((run.ttlMs - run.delayMs) / 2);
  if (pastDeadline(run)) { stopWorkerWarming(sessionId); return; }
  run.timer = setTimeout(() => void refresh(sessionId, run), run.delayMs);
  run.timer.unref?.();
}

function current(sessionId: string, run: WarmRun) {
  if (state.runs.get(sessionId) !== run) return false;
  const now = mode();
  if (now === "off" || (now === "streaming" && run.phase === "idle")) { stopWorkerWarming(sessionId); return false; }
  return true;
}

async function refresh(sessionId: string, run: WarmRun) {
  run.timer = undefined;
  if (!current(sessionId, run)) return;
  if (Date.now() > run.refreshDeadlineAt || evaluateCacheWarming(run.model, run.promptTokens, run.phase).action === "stop") {
    stopWorkerWarming(sessionId);
    return;
  }
  try {
    const message = await run.source.streamSimple(run.model, run.context, getCacheWarmingRequestOptions(run.options, run.controller.signal)).result();
    if (message.stopReason !== "error" && message.stopReason !== "aborted") {
      addUsage(run.owner, message.provider + "/" + (message.responseModel ?? message.model), message.usage);
      const prompt = message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
      if (prompt > 0) run.promptTokens = prompt;
    }
  } catch {
    // Warming is best-effort and never affects the worker run.
  }
  if (current(sessionId, run)) schedule(sessionId, run);
}

function addUsage(owner: object, key: string, usage: Usage) {
  let pending = state.usage.get(owner);
  if (!pending) state.usage.set(owner, pending = new Map());
  const prev = pending.get(key);
  if (!prev) { pending.set(key, structuredClone(usage)); return; }
  const sum = (a: number | undefined, b: number | undefined) => a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
  const optional = (name: "cacheWrite1h" | "reasoning" | "imageOutput") => { const value = sum(prev[name], usage[name]); return value === undefined ? {} : { [name]: value }; };
  pending.set(key, {
    input: prev.input + usage.input,
    output: prev.output + usage.output,
    cacheRead: prev.cacheRead + usage.cacheRead,
    cacheWrite: prev.cacheWrite + usage.cacheWrite,
    totalTokens: prev.totalTokens + usage.totalTokens,
    ...optional("cacheWrite1h"),
    ...optional("reasoning"),
    ...optional("imageOutput"),
    cost: {
      input: prev.cost.input + usage.cost.input,
      output: prev.cost.output + usage.cost.output,
      cacheRead: prev.cost.cacheRead + usage.cost.cacheRead,
      cacheWrite: prev.cost.cacheWrite + usage.cost.cacheWrite,
      total: prev.cost.total + usage.cost.total,
      // A sum is the billed cost only when every part of it is.
      ...(prev.cost.totalFromProvider && usage.cost.totalFromProvider ? { totalFromProvider: true } : {}),
    },
  });
}

/**
 * Prompt size of a captured request: the provider-reported prompt and output of its last assistant message plus an
 * estimate (four characters a token) of what followed it, or an estimate of the whole request when it has none.
 */
function promptTokens(context: Context): number {
  const messages = context.messages;
  let index = messages.length - 1;
  while (index >= 0 && messages[index]!.role !== "assistant") index--;
  const last = index >= 0 ? messages[index] : undefined;
  const reported = last?.role === "assistant" ? last.usage.input + last.usage.cacheRead + last.usage.cacheWrite + last.usage.output : 0;
  const rest = reported > 0 ? messages.slice(index + 1) : [context.systemPrompt ?? "", context.tools ?? [], messages];
  return reported + Math.ceil(textLength(rest) / 4);
}

function textLength(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (Array.isArray(value)) return value.reduce((total: number, item) => total + textLength(item), 0);
  if (!value || typeof value !== "object") return typeof value === "number" ? String(value).length : 0;
  // Image bytes are billed by dimensions, not by their base64 length.
  if ((value as { type?: unknown }).type === "image") return 0;
  return Object.values(value).reduce((total: number, item) => total + textLength(item), 0);
}

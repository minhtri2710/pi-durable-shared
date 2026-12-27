import { access } from "node:fs/promises";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonRepresentation, JsonValue } from "@earendil-works/chord/json";
import { createModels, createProvider, type Api, type AssistantMessageEventStream, type Model, type MutableModels, type ProviderStreams, type Usage } from "@earendil-works/pi-ai";
import {
  CompactionTask,
  defineDoc,
  defineExtension,
  GenerationTask,
  Harness,
  hook,
  createRegistry,
  ProviderDoc,
  ToolTask,
  type Extension,
  type Harness as DurableHarness,
  type HookApi,
  type Registry,
  type Report,
  type TaskId,
  type ToolExecutionApi,
  type ToolRegistration
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import type { ExtensionAPI, ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { clearModelBusy, markModelBusy } from "./levels.ts";
import { onWorkerMcpChange, setWorkerMcpAuthResolver, workerMcpExtensions } from "./mcp-tools.ts";
import { processState } from "./process-state.ts";
import { readDescription } from "./read-description.ts";
import { databasePath, openSessionStore, openSessionTelemetry, type SessionStore, type SessionTelemetry } from "./session-store.ts";
import { MCP_PREFIX, WORKER_EXTENSION_PREFIX, workerExtensions } from "./worker-extensions.ts";
import { armWorkerRequest, cancelWorkerWarmingForOwner, noteWorkerRequest, settleWorkerConversation, stopWorkerWarming, takeWorkerWarmUsage } from "./worker-warming.ts";

// `settling` keys are the host package's id type: swarm's submission ids, teamwork's workflow ids.
/** `sessionId` is the Pi session that owns the runtime and delegated its workers. */
export type DurableRuntime = { harness: DurableHarness; registry: Registry; models: MutableModels; settling: Set<string | number>; sessionId: string };
type CachedRuntime = DurableRuntime & { releaseLock: () => Promise<void>; persistent: boolean; telemetry?: SessionTelemetry };
// Opens and closes in flight, process-wide like the runtimes, so an instance started by /reload sees them too.
const pending = processState("pi-durable-extension.opening", () => new Map<string, Promise<CachedRuntime>>());
const closing = processState("pi-durable-extension.closing", () => new Map<string, Promise<void>>());
const codingTools = processState("pi-durable-extension.coding-tools", () => ({ built: undefined as Promise<Extension<ToolRegistration>> | undefined }));

const UsageWatermarkDoc = defineDoc<{ reported: Record<string, JsonRepresentation<Usage>> } & Record<string, JsonValue>>({
  kind: "pi.ext.usage-watermark",
  version: 1,
  scope: "session",
  initial: () => ({ reported: {} }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase > 32,
});

const runtimes = () => processState("pi-durable-extension.runtimes", () => new Map<string, CachedRuntime>());

/** The conversation's provider sessionId, the key its requests are warmed under. */
const LOAD_KEY = "worker:";
async function providerSessionId(api: HookApi, context: Context) {
  return (await api.snapshot(ProviderDoc, api.conversationId, context))?.sessionId;
}

/**
 * Feeds worker-warming the signals of the conversations that select it (every one that keeps the default selection): each
 * request is armed for warming, a finished or failed run settles it, and a compaction stops it, since the summarized
 * prefix the cache entry holds is gone. A conversation that does not select it is never warmed.
 * It also counts each worker conversation as load on its model (levels.ts) from its requests until its run ends or fails,
 * so a level's next pick goes to a less busy model.
 */
const WarmingExtension = defineExtension({
  name: "pi.shared.warming",
  hooks: [
    hook(GenerationTask, {
      beforeRequest: async (_request, api, context) => {
        const sessionId = await providerSessionId(api, context);
        if (sessionId) armWorkerRequest(sessionId);
        return undefined;
      },
      beforeProviderRequest: async (request, api, context) => {
        const sessionId = await providerSessionId(api, context);
        if (sessionId) markModelBusy(LOAD_KEY + sessionId, `${request.model.provider}/${request.model.id}`);
        return undefined;
      },
      afterResponse: async (message, api, context) => {
        if (message.stopReason !== "error" && message.stopReason !== "aborted") return;
        const sessionId = await providerSessionId(api, context);
        if (sessionId) { settleWorkerConversation(sessionId); clearModelBusy(LOAD_KEY + sessionId); }
      },
      afterRun: async (_run, api, context) => {
        const sessionId = await providerSessionId(api, context);
        if (sessionId) { settleWorkerConversation(sessionId); clearModelBusy(LOAD_KEY + sessionId); }
        return undefined;
      },
    }),
    hook(CompactionTask, {
      beforeCompact: async (_compaction, api, context) => {
        const sessionId = await providerSessionId(api, context);
        if (sessionId) stopWorkerWarming(sessionId);
        return undefined;
      },
    }),
  ],
}) as Extension<ToolRegistration>;

/** What a worker's `bash` call with no `timeout` gets, in seconds. */
const WORKER_BASH_TIMEOUT_SECONDS = 600;
/** The longest a worker's `bash` call runs, in seconds: a larger `timeout`, most often milliseconds meant, is lowered to it. */
const WORKER_BASH_MAX_TIMEOUT_SECONDS = 3600;
/** How much of its output's end a script's timeout error holds, in characters. */
const WORKER_BASH_ERROR_OUTPUT_CHARS = 8000;
const PI_BACKGROUND_HINT = "run longer work with pi-background when that tool is available";
const BASH_TIMEOUT_NOTE = ` The timeout is in seconds. With no timeout a command is stopped after ${WORKER_BASH_TIMEOUT_SECONDS} seconds; the maximum is ${WORKER_BASH_MAX_TIMEOUT_SECONDS} seconds, and a larger timeout is lowered to it; ${PI_BACKGROUND_HINT}.`;

const BASH_TIMEOUT_PARAM_DESCRIPTION = `Timeout in seconds, not milliseconds (optional, defaults to ${WORKER_BASH_TIMEOUT_SECONDS} seconds, at most ${WORKER_BASH_MAX_TIMEOUT_SECONDS})`;

/** The lowered timeouts of a call's nested `bash` calls, for its own result: a script gets their values, not their diagnostics. */
const LoweredTimeoutsDoc = defineDoc<{ calls: number; largest: number }>({
  kind: "pi.shared.lowered-timeouts",
  version: 1,
  scope: "task",
  initial: () => ({ calls: 0, largest: 0 }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase > 32,
});

/** The task of the call that made this one, as a script's calls are made; undefined for a call of the model. */
async function parentTask(api: ToolExecutionApi, context: Context) {
  const input = (await api.getTask(api.taskId, context))?.input as { kind?: string; parent?: TaskId } | undefined;
  return input?.kind === "nested" ? input.parent : undefined;
}

/**
 * The error of a script's `bash` call that timed out: a script gets nothing of a failed call but its error. The first and
 * last line are `timedOut` alone, for whoever reads only one end; the output between them is the command's, not ours.
 */
function timeoutMessage(timedOut: string, notice: string | undefined, fullOutput: string | undefined, retained: { text: string; truncated: boolean }) {
  let text = retained.text.trimEnd();
  const cut = retained.truncated || text.length > WORKER_BASH_ERROR_OUTPUT_CHARS;
  // Not from the middle of a character written as two code units.
  if (text.length > WORKER_BASH_ERROR_OUTPUT_CHARS) text = text.slice(-WORKER_BASH_ERROR_OUTPUT_CHARS).replace(/^[\uDC00-\uDFFF]/, "");
  const output = text === "" && !cut ? "No output." : `${cut ? "The end of the output (earlier output was cut):" : "Output:"}\n${text}`;
  return [timedOut, notice, fullOutput, output, "", timedOut].filter((line) => line !== undefined).join("\n");
}

type ShellTool = ToolRegistration & { execute(args: any, api: any, context: any): Promise<any> };

/** `bash` with the worker's default and maximum timeout, and a script's timeout error holding the output. */
async function workerBash(tool: ShellTool, args: { timeout?: number }, api: ToolExecutionApi, context: Context) {
  const asked = args.timeout;
  // What is not a finite number of seconds is the tool's to refuse.
  const lowered = asked !== undefined && Number.isFinite(asked) && asked > WORKER_BASH_MAX_TIMEOUT_SECONDS;
  const timeout = lowered ? WORKER_BASH_MAX_TIMEOUT_SECONDS : asked ?? WORKER_BASH_TIMEOUT_SECONDS;
  const notice = lowered ? `The timeout is in seconds: ${asked} was asked, the maximum of ${WORKER_BASH_MAX_TIMEOUT_SECONDS} was used; ${PI_BACKGROUND_HINT}.` : undefined;
  if (notice) {
    api.diagnostic({ severity: "warn", code: "timeout_lowered", message: notice });
    const parent = await parentTask(api, context);
    if (parent !== undefined) await api.commit(async (tx) => {
      const doc = await tx.doc(LoweredTimeoutsDoc, parent);
      doc.calls++;
      doc.largest = Math.max(doc.largest, asked!);
    }, context);
  }
  let fullOutput: string | undefined;
  const watched = Object.create(api, { diagnostic: { value: (diagnostic: Parameters<ToolExecutionApi["diagnostic"]>[0]) => {
    if (diagnostic.code === "full_output") fullOutput = diagnostic.message;
    api.diagnostic(diagnostic);
  } } }) as ToolExecutionApi;
  try { return await tool.execute({ ...args, timeout }, watched, context); }
  catch (error) {
    const timedOut = `Command timed out after ${timeout} seconds`;
    // A call of the model already shows the output and the path beside its error.
    if (!(error instanceof Error) || error.message !== timedOut || await parentTask(api, context) === undefined) throw error;
    throw new Error(timeoutMessage(timedOut, notice, fullOutput, api.retainedOutput()), { cause: error });
  }
}

/** Says on a call's result that nested `bash` calls of it had their timeout lowered. */
const LoweredTimeoutsHook = hook(ToolTask, {
  afterTool: async (_call, result, api, context) => {
    const lowered = await api.snapshot(LoweredTimeoutsDoc, api.taskId, context);
    if (!lowered?.calls) return undefined;
    const message = `tools.bash: the timeout is in seconds; ${lowered.calls} call(s) asked for up to ${lowered.largest}, the maximum of ${WORKER_BASH_MAX_TIMEOUT_SECONDS} was used; ${PI_BACKGROUND_HINT}.`;
    return { ...result, diagnostics: [...(result.diagnostics ?? []), { severity: "warn" as const, code: "timeout_lowered", message }] };
  },
});

function withWorkerBashTimeoutSchema(parameters: ToolRegistration["parameters"]): ToolRegistration["parameters"] {
  const schema = parameters as { properties?: Record<string, Record<string, unknown>> } | undefined;
  if (!schema?.properties?.timeout) return parameters;
  return {
    ...schema,
    properties: {
      ...schema.properties,
      timeout: { ...schema.properties.timeout, description: BASH_TIMEOUT_PARAM_DESCRIPTION },
    },
  } as ToolRegistration["parameters"];
}

/** The coding tools with `bash` as `workerBash` runs it and `read` described as `readDescription` says. */
function forWorkers(extension: Extension<ToolRegistration>): Extension<ToolRegistration> {
  return {
    ...extension,
    hooks: [...(extension.hooks ?? []), LoweredTimeoutsHook],
    tools: extension.tools?.map((tool) => tool.name === "read" ? { ...tool, description: readDescription(tool.description) } : tool.name !== "bash" ? tool : {
      ...tool,
      description: tool.description + BASH_TIMEOUT_NOTE,
      parameters: withWorkerBashTimeoutSchema(tool.parameters),
      execute: (args: any, api: any, context: any) => workerBash(tool as ShellTool, args, api, context),
    }),
  };
}

/** Built-in coding tools (`read`, `write`, `edit`, `bash`) with pi-durable 1.11.0's lightweight WASM image
 * processor (pi-images); `bash` times out after 10 minutes unless the call passes a `timeout`, at most an hour, and
 * `read` has the description `readDescription` gives. */
export async function workerCodingTools(): Promise<Extension<ToolRegistration>> {
  // A failed build is not kept: the next call tries again.
  return codingTools.built ??= createNodePiImages()
    .then((images) => forWorkers(createCodingTools({ images }) as Extension<ToolRegistration>))
    .catch((error) => { codingTools.built = undefined; throw error; });
}

function diffUsage(latest: Usage, prev: Usage | undefined): Usage | undefined {
  const input = Math.max(0, latest.input - (prev?.input ?? 0));
  const output = Math.max(0, latest.output - (prev?.output ?? 0));
  const cacheRead = Math.max(0, latest.cacheRead - (prev?.cacheRead ?? 0));
  const cacheWrite = Math.max(0, latest.cacheWrite - (prev?.cacheWrite ?? 0));
  const totalTokens = Math.max(0, latest.totalTokens - (prev?.totalTokens ?? 0));
  const costInput = Math.max(0, latest.cost.input - (prev?.cost.input ?? 0));
  const costOutput = Math.max(0, latest.cost.output - (prev?.cost.output ?? 0));
  const costCacheRead = Math.max(0, latest.cost.cacheRead - (prev?.cost.cacheRead ?? 0));
  const costCacheWrite = Math.max(0, latest.cost.cacheWrite - (prev?.cost.cacheWrite ?? 0));
  const costTotal = Math.max(0, latest.cost.total - (prev?.cost.total ?? 0));
  const cacheWrite1h = latest.cacheWrite1h !== undefined ? Math.max(0, latest.cacheWrite1h - (prev?.cacheWrite1h ?? 0)) : undefined;
  const reasoning = latest.reasoning !== undefined ? Math.max(0, latest.reasoning - (prev?.reasoning ?? 0)) : undefined;
  const imageOutput = latest.imageOutput !== undefined ? Math.max(0, latest.imageOutput - (prev?.imageOutput ?? 0)) : undefined;
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0 && totalTokens === 0 && costTotal === 0) return undefined;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    ...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(imageOutput !== undefined ? { imageOutput } : {}),
    cost: {
      input: costInput,
      output: costOutput,
      cacheRead: costCacheRead,
      cacheWrite: costCacheWrite,
      // No `totalFromProvider`: pi-durable's usage sum keeps the first request's flag, so it cannot say whether this delta was billed.
      total: costTotal,
    },
  };
}

/**
 * Forwards any unreported durable worker model usage from `Harness.usage()` to the parent Pi session via
 * `pi.appendUsage()`, using a durable watermark doc so restarts and `/reload` never double-count. A row is reported inside the
 * commit that advances its watermark, and the watermark of a row `appendUsage` rejects stays put, so the next flush reports
 * it again instead of losing it; commits run one at a time, so flushes in parallel never report one delta twice.
 */
export async function flushDurableUsage(runtime: DurableRuntime, pi: Pick<ExtensionAPI, "appendUsage">, kind: string, note?: string): Promise<void> {
  // Warm usage is in memory only, never in the harness: what a crash loses was never reported, so nothing is counted twice.
  takeWorkerWarmUsage(runtime.models, (item) => pi.appendUsage({ kind: "cache_warm", provider: item.provider, model: item.model, usage: item.usage, note: `${kind} worker cache warming` }));
  let total;
  try { total = await runtime.harness.usage(BACKGROUND_CONTEXT); } catch { return; }
  const entries = Object.entries(total.models);
  if (!entries.length) return;
  try {
    await runtime.harness.commit(async (tx) => {
      const doc = await tx.doc(UsageWatermarkDoc);
      for (const [key, latest] of entries) {
        const prev = Object.hasOwn(doc.reported, key) ? (doc.reported[key] as Usage) : undefined;
        const delta = diffUsage(latest as Usage, prev);
        if (!delta) continue;
        const slash = key.indexOf("/");
        if (slash < 1) continue;
        try { pi.appendUsage({ kind, provider: key.slice(0, slash), model: key.slice(slash + 1), usage: delta, ...(note ? { note } : {}) }); } catch { continue; }
        doc.reported[key] = structuredClone(latest);
      }
    }, BACKGROUND_CONTEXT);
  } catch {}
}

/** Refreshes a durable runtime's model registry from the host session's, picking up providers registered after the runtime opened (such as after /reload). */
export function syncRuntimeModels(runtime: Pick<DurableRuntime, "models">, source: ModelRegistry) {
  syncModels(runtime.models, source);
}

function syncModels(target: MutableModels, source: ModelRegistry) {
  const groups = new Map<string, Model<Api>[]>();
  for (const model of source.getAll()) {
    const models = groups.get(model.provider) ?? [];
    models.push(model);
    groups.set(model.provider, models);
  }
  for (const provider of target.getProviders()) if (!groups.has(provider.id)) target.deleteProvider(provider.id);
  for (const [id, models] of groups) {
    const sourceProvider = source.getProvider(id);
    const api: ProviderStreams = {
      stream: (model, context, options) => source.stream(model, context, options) as AssistantMessageEventStream,
      // A worker request is captured for warming; a refresh goes to `source` directly, so it is never captured again.
      streamSimple: (model, context, options) => {
        const stream = source.streamSimple(model, context, options);
        if (options?.sessionId) noteWorkerRequest(options.sessionId, { model, context, options, source, owner: target });
        return stream;
      },
    };
    target.setProvider(createProvider<Api>({
      id,
      name: sourceProvider?.name ?? id,
      baseUrl: sourceProvider?.baseUrl,
      headers: sourceProvider?.headers,
      auth: {
        apiKey: {
          name: `Pi session auth (${id})`,
          // Check all provider models via hasConfiguredAuth first, then fall back to direct resolution when the auth cache lags (matching bridgeRuntime).
          async check() {
            if (models.some((model) => source.hasConfiguredAuth(model))) return { type: "api_key", source: "Pi session" };
            for (const model of models) if ((await source.getApiKeyAndHeaders(model)).ok) return { type: "api_key", source: "Pi session" };
            return undefined;
          },
          async resolve() {
            const preferred = models.find((candidate) => source.hasConfiguredAuth(candidate));
            const ordered = preferred ? [preferred, ...models.filter((candidate) => candidate !== preferred)] : models;
            for (const model of ordered) {
              const result = await source.getApiKeyAndHeaders(model);
              if (result.ok) return { auth: { apiKey: result.apiKey, headers: result.headers, baseUrl: result.baseUrl }, env: result.env, source: "Pi session" };
            }
            return undefined;
          },
        },
      },
      models,
      api,
    }));
  }
}

export async function hasDurableRuntime(ctx: ExtensionContext, namespace: string) {
  const { path, persistent } = databasePath(ctx, namespace);
  if (runtimes().has(path) || pending.has(path)) return true;
  if (!persistent) return false;
  try { await access(path); return true; }
  catch (error: any) { if (error.code === "ENOENT") return false; throw error; }
}

function defaultReport(report: Report) {
  if (report.kind === "storage_failed" || report.kind === "task_faulted") {
    const detail = report.error instanceof Error ? report.error.message : String(report.error);
    console.error(`[pi-durable] ${report.kind}: ${detail}`);
  }
}

const isManaged = (name: string) => name.startsWith(MCP_PREFIX) || name.startsWith(WORKER_EXTENSION_PREFIX);
/**
 * Makes the registry's `workers.mcp.*` extensions the worker MCP servers as they stand (`workerMcpExtensions()`), and its
 * `workers.ext.*` ones `extensions`' plus the registered worker extensions (so a caller cannot drop them): a changed one
 * (another object under the same name) is replaced, one no longer listed is uninstalled. A `workers.mcp.*` extension in
 * `extensions` is not used: a host's copy may be older than the server's state, and would bring back a pending namespace.
 * Each install publishes a registry and wakes every parked call, so an unchanged extension is left alone. Other
 * extensions are installed only when missing: one already there by name stays, also the copy an instance before /reload
 * installed (the guards and the board keep their per-instance state on globalThis, so an earlier copy reaches the live instance).
 */
export function syncWorkerMcpExtensions(registry: Registry, extensions: readonly Extension<ToolRegistration>[]) {
  extensions = [...extensions.filter((extension) => !extension.name.startsWith(MCP_PREFIX)), ...workerMcpExtensions(), ...workerExtensions()];
  const wanted = new Set(extensions.map((extension) => extension.name));
  for (const installed of registry.snapshot().installed()) if (isManaged(installed.name) && !wanted.has(installed.name)) registry.uninstall(installed);
  for (const extension of extensions) {
    const current = registry.snapshot().extension(extension.name);
    if (current === extension) continue;
    if (!current || isManaged(extension.name)) registry.install(extension);
  }
}

// A server that connects or fails changes its namespace in every open runtime at once, so a script's call parked on it wakes.
onWorkerMcpChange("pi-durable-shared.runtimes", () => { for (const runtime of runtimes().values()) syncWorkerMcpExtensions(runtime.registry, []); });

/** `options` apply when the runtime is created; a runtime already open keeps the settings it was opened with. */
export async function getDurableRuntime(
  ctx: ExtensionContext,
  namespace: string,
  extensions: readonly Extension<ToolRegistration>[] = [],
  options: { afterFailedRun?: "continue"; onReport?: (report: Report) => void } = {}
): Promise<DurableRuntime> {
  // Read once: a ctx goes stale after /reload, and the resolver outlives this call.
  const { modelRegistry } = ctx;
  if (typeof modelRegistry?.getApiKeyForProvider === "function") {
    setWorkerMcpAuthResolver((provider) => modelRegistry.getApiKeyForProvider(provider));
  }
  const { sessionId, path } = databasePath(ctx, namespace);
  let cached: CachedRuntime | undefined;
  const closingRuntime = closing.get(path);
  if (closingRuntime) await closingRuntime;
  cached = runtimes().get(path);
  if (!cached) {
    let opening = pending.get(path);
    if (!opening) {
      opening = createDurableRuntime(ctx, namespace, sessionId, path, extensions, options);
      pending.set(path, opening);
    }
    try { cached = await opening; }
    finally { if (pending.get(path) === opening) pending.delete(path); }
  }
  // A close that began while this open ran is a shutdown: its closer takes this runtime, so it is not reopened.
  const closingAgain = closing.get(path);
  if (closingAgain) { await closingAgain; throw new Error("Durable runtime closed while opening"); }
  if (runtimes().get(path) !== cached) throw new Error("Durable runtime closed while opening");
  if (cached.sessionId !== sessionId) throw new Error("Durable session identity mismatch");
  syncWorkerMcpExtensions(cached.registry, extensions);
  syncModels(cached.models, ctx.modelRegistry);
  cached.harness.resume();
  return cached;
}

async function createDurableRuntime(
  ctx: ExtensionContext,
  namespace: string,
  sessionId: string,
  path: string,
  extensions: readonly Extension<ToolRegistration>[],
  options: { afterFailedRun?: "continue"; onReport?: (report: Report) => void }
): Promise<CachedRuntime> {
  let store: SessionStore | undefined;
  let harness: DurableHarness | undefined;
  let telemetry: SessionTelemetry | undefined;
  try {
    store = await openSessionStore(ctx, namespace);
    telemetry = await openSessionTelemetry(ctx, namespace);
    const registry = createRegistry();
    for (const extension of [WarmingExtension, ...extensions.filter((extension) => !extension.name.startsWith(MCP_PREFIX)), ...workerMcpExtensions(), ...workerExtensions()]) registry.install(extension);
    const models = createModels();
    syncModels(models, ctx.modelRegistry);
    const { onReport, ...settings } = options;
    // Read once: the env callback outlives this call, and a ctx goes stale after /reload.
    const defaultCwd = ctx.cwd;
    harness = await Harness.open(
      store.storage,
      {
        models: () => models,
        registry,
        env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? defaultCwd }),
        onReport: onReport ?? defaultReport,
        settings: { restartLimit: 3, ...settings },
        ...(telemetry ? { telemetry: telemetry.telemetry } : {})
      },
      BACKGROUND_CONTEXT);
    const runtime = { harness, registry, models, sessionId, releaseLock: store.releaseLock, persistent: store.persistent, telemetry, settling: new Set<string | number>() };
    runtimes().set(path, runtime);
    harness.resume();
    return runtime;
  } catch (error) { await (harness ? harness.close(BACKGROUND_CONTEXT) : store?.storage.close(BACKGROUND_CONTEXT))?.catch(() => {}); await telemetry?.close().catch(() => {}); await store?.releaseLock(); throw error; }
}

/** Whether `runtime` is still the open one for this session, so a caller racing a shutdown does not keep a closed one. */
export function isOpen(ctx: ExtensionContext, namespace: string, runtime: DurableRuntime) { const { path } = databasePath(ctx, namespace); return runtimes().get(path) === runtime && !closing.has(path); }

export async function closeDurableRuntime(ctx: ExtensionContext, namespace: string) {
  const { path } = databasePath(ctx, namespace);
  const alreadyClosing = closing.get(path);
  if (alreadyClosing) return alreadyClosing;
  const found = runtimes().get(path), opening = pending.get(path);
  if (!found && !opening) return;
  // Registered before any await, so an open that finishes meanwhile sees the close and waits for it.
  const closingRuntime = (async () => {
    const runtime = found ?? await opening!.catch(() => undefined);
    if (!runtime) return;
    if (runtimes().get(path) === runtime) runtimes().delete(path);
    cancelWorkerWarmingForOwner(runtime.models);
    // The Harness ends its spans first; the telemetry then drains into its file, closed before the lock goes.
    try { await runtime.harness.close(BACKGROUND_CONTEXT); }
    finally {
      try { await runtime.telemetry?.close(); }
      catch (error) { console.warn(`[pi-durable] telemetry close failed: ${error instanceof Error ? error.message : String(error)}`); }
      finally { await runtime.releaseLock(); }
    }
  })().finally(() => closing.delete(path));
  closing.set(path, closingRuntime);
  await closingRuntime;
}

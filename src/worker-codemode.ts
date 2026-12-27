import { availableParallelism } from "node:os";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import type { Extension, ToolRegistration } from "@earendil-works/pi-durable";
import { CODEMODE_TOOL_NAME, createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { processState } from "./process-state.ts";
import { createSemaphore, type Semaphore } from "./semaphore.ts";

/**
 * Whether workers get code mode, and whether it is the only tool the model is offered, as Pi's settings say for the
 * session itself: `defaultTools` names `codemode` (a plain entry, or `+codemode` / `-codemode` applied in order), and
 * `codemode.mode: "only"` hides every other tool from the model, which then reaches them through scripts. Read when a
 * worker is created and stored with it, so a later change of the settings leaves running workers as they were.
 */
export type WorkerCodemode = { enabled: boolean; only: boolean };

const isToolModifier = (entry: string) => entry.startsWith("+") || entry.startsWith("-");

/** `inlineBudget` is not part of a worker's record: it belongs to the one sandbox, so pass it to `workerCodemode` when that is created. */
export function codemodeOf(settings: { defaultTools?: readonly string[]; codemode?: { mode?: string; inlineBudget?: number } }): WorkerCodemode & { inlineBudget?: number } {
  // Mirrors Pi's resolveDefaultTools (settings-manager.js): plain entries form the base first, then +name/-name modifiers apply in order.
  const entries = settings.defaultTools ?? [];
  const tools = entries.filter((entry) => !isToolModifier(entry));
  for (const entry of entries) {
    if (!isToolModifier(entry)) continue;
    const name = entry.slice(1);
    const index = tools.indexOf(name);
    if (entry.startsWith("+") && index === -1 && name) tools.push(name);
    else if (entry.startsWith("-") && index !== -1) tools.splice(index, 1);
  }
  const enabled = tools.includes(CODEMODE_TOOL_NAME);
  const budget = settings.codemode?.inlineBudget;
  return {
    enabled,
    only: enabled && settings.codemode?.mode === "only",
    ...(typeof budget === "number" && Number.isFinite(budget) && budget > 0 ? { inlineBudget: Math.floor(budget) } : {}),
  };
}

const DEFAULT_HEAP_BYTES = 256 * 1024 * 1024;

/** How many scripts run at once: `PI_CODEMODE_MAX_WORKERS`, else the larger of 4 and the cores. A script past it waits its turn. */
function maxWorkers() {
  const raw = Number(process.env.PI_CODEMODE_MAX_WORKERS);
  return Number.isInteger(raw) && raw > 0 ? raw : Math.max(4, availableParallelism());
}

const slots = processState("pi-worker-codemode.queue", () => createSemaphore(maxWorkers));

/**
 * The one sandbox of the process, and the code mode extension of each copy of pi-durable that asked for one. Each host
 * package can carry its own copy, and a runtime runs only an extension its own copy built: a signal the extension
 * defines is unknown to the others. Keyed by the copy's own function, so a module loaded again over the same pi-durable
 * finds the extension already built.
 */
type Open = { sandbox: CodemodeSandbox; inlineBudget: number | undefined; extensions: Map<typeof createCodemodeExtension, Extension<ToolRegistration>> };

// On globalThis, not module-local: a reloaded module must find the sandbox, not make a second.
const shared = processState("pi-worker-codemode", () => ({} as { open?: Open; holders?: Set<string>; inlineBudget?: () => number | undefined }));

/**
 * Sets where the sandbox reads Pi's `codemode.inlineBudget` when it is created: the one setting of Pi's that belongs to
 * the shared sandbox, not to a worker; the last caller wins. A sandbox already open keeps the budget it was created with.
 */
export function configureWorkerCodemode(inlineBudget: () => number | undefined) {
  shared.inlineBudget = inlineBudget;
}

function budget() {
  // A getter reading a stale context leaves the default budget.
  try { return shared.inlineBudget?.(); } catch { return undefined; }
}

/**
 * The code mode extension with its tool's `execute` held by the semaphore: a call over the limit waits for a free slot
 * (and leaves the queue when its signal aborts) instead of failing.
 */
// shortcut: pi-codemode's `acquireWorker` is synchronous and can only throw to deny, so the wait is placed around the tool's execute instead.
// It bounds scripts, which is what holds a worker each. Remove this wrapper and pass an async `acquireWorker` to the sandbox once pi-codemode supports one.
function codemodeToolOf(extension: Extension<ToolRegistration>): ToolRegistration {
  const tool = extension.tools?.find((candidate) => candidate.name === CODEMODE_TOOL_NAME);
  if (!tool) throw new Error(`code mode extension has no ${CODEMODE_TOOL_NAME} tool`);
  return tool;
}

export function queued(extension: Extension<ToolRegistration>, semaphore: Semaphore = slots): Extension<ToolRegistration> {
  const target = codemodeToolOf(extension);
  const tools = extension.tools!.map((tool) => tool !== target ? tool : {
    ...tool,
    async execute(args: never, api: never, context: never) {
      const release = await semaphore.acquire((context as { abortSignal?: AbortSignal } | undefined)?.abortSignal);
      try { return await (tool as { execute(...call: unknown[]): Promise<unknown> }).execute(args, api, context); } finally { release(); }
    },
  } as ToolRegistration);
  return { ...extension, tools };
}

/**
 * The code mode extension every runtime of this copy of pi-durable installs, over the one sandbox of the process,
 * created with the budget `configureWorkerCodemode` recorded.
 */
export function workerCodemode() {
  const open = shared.open ??= { inlineBudget: budget(), sandbox: new CodemodeSandbox({ memoryLimitBytes: DEFAULT_HEAP_BYTES }), extensions: new Map() };
  let extension = open.extensions.get(createCodemodeExtension);
  if (!extension) {
    const { sandbox, inlineBudget } = open;
    extension = queued(createCodemodeExtension({
      sandbox,
      models: false,
      ...(typeof inlineBudget === "number" && Number.isFinite(inlineBudget) && inlineBudget > 0 ? { inlineBudget: Math.floor(inlineBudget) } : {}),
    }) as Extension<ToolRegistration>);
    open.extensions.set(createCodemodeExtension, extension);
  }
  return extension;
}

/**
 * What a new worker's agent takes from `config`. Without code mode the extension is removed, its tool and its prompt
 * section both. With it, `tools` is the code mode tool for a host that names the enabled tools (a role's list), and in
 * `only` mode the model is offered nothing else. Scripts call the worker's enabled tools through the same hooks as a
 * direct call, so a role's tool list and the guards' approvals still bound what a script can do.
 */
export function codemodeAgent(config: WorkerCodemode | undefined) {
  // Without code mode only an extension a host already installed needs removing; the sandbox is not created for it.
  if (!config?.enabled) { const installed = shared.open?.extensions.get(createCodemodeExtension); return { tools: [] as ToolRegistration[], agent: installed ? { extensions: { remove: [installed] } } : {} }; }
  const extension = workerCodemode(), tool = codemodeToolOf(extension);
  return { tools: [tool], agent: config.only ? { modelTools: [tool] } : {} };
}

export async function closeWorkerCodemode() {
  const closing = shared.open;
  shared.open = undefined;
  await closing?.sandbox.close();
}
/** As `holdWorkerMcp`: `holder` uses the sandbox. */
export function holdWorkerCodemode(holder: string) { (shared.holders ??= new Set()).add(holder); }
/** As `releaseWorkerMcp`: the last holder closes the sandbox. */
export async function releaseWorkerCodemode(holder: string) {
  shared.holders?.delete(holder);
  if (!shared.holders?.size) await closeWorkerCodemode();
}

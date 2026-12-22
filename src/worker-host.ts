import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { closeDurableRuntime } from "./durable-runtime.ts";
import { holdWorkerMcp, releaseWorkerMcp } from "./mcp-tools.ts";
import { sessionHolder } from "./status.ts";
import { codemodeOf, configureWorkerCodemode, holdWorkerCodemode, releaseWorkerCodemode } from "./worker-codemode.ts";
import { configureWorkerWarming, normalizeCacheWarmingSetting } from "./worker-warming.ts";

/**
 * Wires a durable host to Pi at load: worker warming and the code mode budget read `pi`'s settings when used (the last
 * host loaded wins). Worker MCP reconciliation is driven by `mcp.json`/`mcp-auth.json` stat checks in `workerMcp()`,
 * so no `mcp_servers_change` listener is registered (registering one would suppress Pi's unhandled-server diagnostic).
 */
export function configureWorkerHost(pi: Pick<ExtensionAPI, "getSettings">) {
  configureWorkerWarming(() => normalizeCacheWarmingSetting(pi.getSettings()?.cacheWarming));
  configureWorkerCodemode(() => codemodeOf(pi.getSettings() as Parameters<typeof codemodeOf>[0]).inlineBudget);
}

/** The session claims the worker MCP connections and code mode sandbox for `pkg`; held before a runtime connects, so another session letting go cannot close them. */
export function holdWorkers(pkg: string, ctx: ExtensionContext) {
  const holder = sessionHolder(pkg, ctx);
  // Only a project the user trusts names servers to start, as in Pi; a context that cannot say is not trusted.
  holdWorkerMcp(holder, ctx.isProjectTrusted?.() === true ? ctx.cwd : undefined);
  holdWorkerCodemode(holder);
}

/** Gives back both claims of `holdWorkers`; the last holder closes them. Both are released before a failure is thrown. */
export async function releaseWorkers(pkg: string, ctx: ExtensionContext) {
  const holder = sessionHolder(pkg, ctx);
  for (const item of await Promise.allSettled([releaseWorkerMcp(holder), releaseWorkerCodemode(holder)])) if (item.status === "rejected") throw item.reason;
}

/**
 * Closes the session's runtime of `namespace`, then gives back its claims: its workers' tools use the MCP connections and
 * the sandbox until it has closed. A failed close still gives them back, and the first failure is thrown.
 */
export async function closeWorkerHost(ctx: ExtensionContext, namespace: string) {
  const settled = [...await Promise.allSettled([closeDurableRuntime(ctx, namespace)]), ...await Promise.allSettled([releaseWorkers(namespace, ctx)])];
  for (const item of settled) if (item.status === "rejected") throw item.reason;
}

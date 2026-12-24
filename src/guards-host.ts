import type { defineSignal, Extension, Harness, SignalResult } from "@earendil-works/pi-durable";

/** The state key of the worker MCP connections, kept by `mcp-tools`; pi-guards reads it as `WorkerMcpState`. */
export const WORKER_MCP_NAME = "pi-worker-mcp";
export const WORKER_MCP_KEY = Symbol.for(WORKER_MCP_NAME);
/** One server of the worker MCP state, as far as pi-guards reads it. */
export type WorkerMcpEntry = {
  readonly server: {
    /** The trusted project whose `.pi/mcp.json` defines or replaces the server; undefined for one of the user's own. */
    readonly project: string | undefined;
    /** SHA-256 of the server's definition, so an approval keyed on it holds for that definition only. */
    readonly fingerprint: string;
  };
  /** The server's tools: none until it has connected. */
  readonly extension: { readonly tools?: readonly { readonly name: string }[] };
  /** Those the server marks `readOnlyHint`. pi-guards runs them without asking when `server.project` is undefined. */
  readonly readOnly: readonly string[];
};
export type WorkerMcpState = { readonly entries?: ReadonlyMap<string, WorkerMcpEntry> };

/** Where pi-guards publishes its host contract on globalThis, so no host imports pi-guards. */
export const GUARDS_KEY = Symbol.for("pi-guards.host");

export type ParkedCall = { readonly taskId: number; readonly conversationId: number; readonly command: string; readonly reason: string };

/**
 * The contract between pi-guards and the Pi extensions that run durable workers (see pi-guards' registry.ts). A host
 * installs `extensions(name)` in its Harness, tells the guards the harness with `opened`, and answers parked calls with
 * `decide`. `untrustedPrefixes` are prefixes of user-role messages the host writes itself (gate feedback, peer posts):
 * the models that judge a call never read them as the human's intent.
 */
export type GuardsHost = {
  readonly version: 1;
  extensions(host: string, options?: { untrustedPrefixes?: readonly string[] }): readonly Extension[];
  opened(host: string, harness: Harness, signals: typeof defineSignal): void;
  closed(host: string): void;
  /** The host's parked calls as last seen in its task graph. */
  pending(host: string): readonly ParkedCall[];
  /** Calls `listener` after each change of `pending(host)`; returns the unsubscribe. */
  subscribe(host: string, listener: () => void): () => void;
  decide(host: string, taskId: number, allow: boolean, note?: string): Promise<SignalResult>;
  /** Held while the host shows and answers its own parked calls; the guards open no prompt for them meanwhile. */
  watch(host: string): () => void;
};

/** pi-guards' host contract when it is installed, read on every call so guards loaded by a later /reload are found. */
export function guards(): GuardsHost | undefined {
  const host = (globalThis as Record<symbol, GuardsHost | undefined>)[GUARDS_KEY];
  return host?.version === 1 ? host : undefined;
}

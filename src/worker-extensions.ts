import type { Extension, ToolRegistration } from "@earendil-works/pi-durable";
import { processState } from "./process-state.ts";

/** Every MCP server's extension is named `workers.mcp.<server>`; `syncWorkerMcpExtensions` installs and uninstalls only names with this prefix or `WORKER_EXTENSION_PREFIX`. */
export const MCP_PREFIX = "workers.mcp.";

/** Every registered worker extension is named `workers.ext.<name>`; `getDurableRuntime` installs and uninstalls only names with this prefix. */
export const WORKER_EXTENSION_PREFIX = "workers.ext.";

// Process-wide, so a /reload and every copy of this package see the same list.
const registered = () => processState("pi-durable-shared.worker-extensions", () => new Map<string, Extension<ToolRegistration>>());

/**
 * Offers `extension` to every durable worker: swarm workers, teamwork tasks, workflow agents and the orchestrator executor. A runtime
 * picks it up at its next `getDurableRuntime`. Registering a name again replaces the earlier extension. Returns the
 * function that unregisters it; the next `getDurableRuntime` uninstalls it. Unregistering after a replacement leaves
 * the replacement in place.
 */
export function registerWorkerExtension(extension: Extension<ToolRegistration>): () => void {
  if (!extension.name.startsWith(WORKER_EXTENSION_PREFIX)) throw new Error(`A worker extension is named "${WORKER_EXTENSION_PREFIX}<name>", got "${extension.name}"`);
  registered().set(extension.name, extension);
  return () => { if (registered().get(extension.name) === extension) registered().delete(extension.name); };
}

export function workerExtensions(): readonly Extension<ToolRegistration>[] {
  return [...registered().values()];
}

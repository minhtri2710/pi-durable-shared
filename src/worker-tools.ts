import type { ToolRegistration } from "@earendil-works/pi-durable";
import { workerCodingTools } from "./durable-runtime.ts";
import { workerMcp, workerMcpReady } from "./mcp-tools.ts";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import { searchTools } from "./search-tools.ts";
import { workerExtensions } from "./worker-extensions.ts";

/** The description for a schema's tools array: what a name may be. */
export const WORKER_TOOLS_DESCRIPTION =
  "One of read, bash, edit, write, grep, find, or mcp__<server>__<tool> of a server in the user's or the trusted" +
    " project's mcp.json, or a tool a worker extension offers (pi-background, pi-background-log, pi-background-wait" +
    " and pi-background-cancel when pi-background is installed; skill_search when pi-config is loaded);" +
    " mcp__<server>__* selects every tool of that connected server";

/** Whether a registered worker extension offers a tool named `name`, so a default tool list can add it without failing where it is absent. */
export function offeredWorkerTool(name: string): boolean {
  return workerExtensions().some((extension) => extension.tools?.some((tool) => tool.name === name));
}

type Served = Awaited<ReturnType<typeof workerMcp>>["served"];
/** The tool names of the server `server` stands for: its configured name, or the spelling its tool names use
 * (`my-srv` as `my_srv`). Matching the name prefix instead would also take the tools of a server whose name continues
 * it (`a` and `a__b`). */
const serverTools = (served: Served, server: string) => served.filter((item) => item.name === server || mcpNamespace(item.name) === `mcp__${server}`).flatMap((item) => (item.extension.tools ?? []).map((tool) => tool.name));

/**
 * The registrations for tool names: the built-in tools, and the MCP tools of the worker MCP servers (`agentDir` is
 * Pi's `getAgentDir()`); `mcp__<server>__*` stands for every connected tool of that server. Waits for servers still
 * connecting only when a name is not a built-in tool.
 */
export async function selectWorkerTools(names: string[], agentDir: string): Promise<ToolRegistration[]> {
  const coding = await workerCodingTools();
  const builtIn = [...coding.tools ?? [], ...searchTools(agentDir).tools ?? [], ...workerExtensions().flatMap((extension) => extension.tools ?? [])] as ToolRegistration[];
  const { tools: mcp, errors, served } = names.every((name) => builtIn.some((tool) => tool.name === name)) ? await workerMcp(agentDir) : await workerMcpReady(agentDir);
  const known = new Map([...builtIn.map((tool): [string, ToolRegistration] => [tool.name, tool]), ...mcp.map((tool): [string, ToolRegistration] => [tool.name, tool as ToolRegistration])]);
  // A server of mcp.json that did not connect has no tools here: its reason is part of the answer, or the name would just look misspelled.
  const unavailable = errors.length ? `. Worker MCP servers that are unavailable: ${errors.join("; ")}` : "";
  const expanded = [...new Set(names.flatMap((name) => {
    if (!/^mcp__.+__\*$/.test(name)) return [name];
    const server = name.slice(5, -3), matching = serverTools(served, server);
    if (!matching.length) throw new Error(`MCP server "${server}" has no connected tools for ${name}${unavailable}`);
    return matching;
  }))];
  if (expanded.some((name) => !known.has(name))) throw new Error(`Tools must be selected from ${[...known.keys()].join(", ")}${unavailable}`);
  return expanded.map((name) => known.get(name)!);
}

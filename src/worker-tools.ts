import type { ToolRegistration } from "@earendil-works/pi-durable";
import { workerCodingTools } from "./durable-runtime.ts";
import { workerMcp } from "./mcp-tools.ts";
import { SearchTools } from "./search-tools.ts";
import { workerExtensions } from "./worker-extensions.ts";

/** The description for a schema's tools array: what a name may be. */
export const WORKER_TOOLS_DESCRIPTION = "One of read, bash, edit, write, grep, find, or mcp__<server>__<tool> of a server in the user's mcp.json, or a tool a worker extension offers (pi-background, pi-background-log, pi-background-wait and pi-background-cancel when pi-background is installed); mcp__<server>__* selects every tool of that connected server";

/** The registrations for tool names: the built-in tools, and the MCP tools of the servers in the user's mcp.json; `mcp__<server>__*` stands for every connected tool of that server. */
export async function selectWorkerTools(names: string[]): Promise<ToolRegistration[]> {
  const [{ tools: mcp, errors }, coding] = await Promise.all([workerMcp(), workerCodingTools()]);
  const builtIn = [...coding.tools ?? [], ...SearchTools.tools ?? [], ...workerExtensions().flatMap((extension) => extension.tools ?? [])] as ToolRegistration[];
  const known = new Map([...builtIn.map((tool): [string, ToolRegistration] => [tool.name, tool]), ...mcp.map((tool): [string, ToolRegistration] => [tool.name, tool as ToolRegistration])]);
  // A server of mcp.json that did not connect has no tools here: its reason is part of the answer, or the name would just look misspelled.
  const unavailable = errors.length ? `. Worker MCP servers that are unavailable: ${errors.join("; ")}` : "";
  const expanded = [...new Set(names.flatMap((name) => {
    if (!/^mcp__.+__\*$/.test(name)) return [name];
    const prefix = name.slice(0, -1), matching = mcp.filter((tool) => tool.name.startsWith(prefix)).map((tool) => tool.name);
    if (!matching.length) throw new Error(`MCP server "${name.slice(5, -3)}" has no connected tools for ${name}${unavailable}`);
    return matching;
  }))];
  if (expanded.some((name) => !known.has(name))) throw new Error(`Tools must be selected from ${[...known.keys()].join(", ")}${unavailable}`);
  return expanded.map((name) => known.get(name)!);
}

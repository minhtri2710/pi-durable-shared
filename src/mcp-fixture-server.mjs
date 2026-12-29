// A minimal stdio MCP server for mcp-tools.test.ts: one tool, `echo`, answering line-delimited JSON-RPC.
// FIXTURE_DELAY_MS holds the answer to initialize that long; FIXTURE_GATE holds it until that file exists;
// FIXTURE_FAIL then exits, never answering.
// FIXTURE_TOOL names the tool instead of `echo`.
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
createInterface({ input: process.stdin }).on("line", async (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.method === "initialize" && process.env.FIXTURE_GATE) while (!existsSync(process.env.FIXTURE_GATE)) await delay(20);
  if (message.method === "initialize" && process.env.FIXTURE_FAIL) process.exit(1);
  else if (message.method === "initialize" && process.env.FIXTURE_DELAY_MS) setTimeout(() => send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } } }), Number(process.env.FIXTURE_DELAY_MS));
  else if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } } });
  else if (message.method === "tools/list") send({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: process.env.FIXTURE_TOOL ?? "echo", description: "Echoes text", ...(process.env.FIXTURE_READ_ONLY ? { annotations: { readOnlyHint: true } } : {}), inputSchema: { type: "object", properties: { text: { type: "string" }, ...(process.env.FIXTURE_ODD_PARAM ? { $filter: { type: "string" } } : {}) }, required: ["text"] } }] } });
  else if (message.method === "tools/call" && message.params.arguments.text === "die") process.exit(1);
  else if (message.method === "tools/call") send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: `echo: ${message.params.arguments.text}` }] } });
  else send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unknown method" } });
});

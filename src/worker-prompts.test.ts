import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRegistry, defineExtension, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";

const AGENT_DIR = mkdtempSync(join(tmpdir(), "worker-prompts-"));
process.once("exit", () => rmSync(AGENT_DIR, { recursive: true, force: true }));
const { closeWorkerMcp } = await import("./mcp-tools.ts");
const { codemodeSection, decodeCodemodeCalls, entryText, orderWorkerInstructions, projectRulesBlock, textOf, unusedExtensions, workerAgentOptions } = await import("./worker-prompts.ts");
const { selectWorkerTools } = await import("./worker-tools.ts");
const { registerWorkerExtension } = await import("./worker-extensions.ts");
const { codemodeAgent } = await import("./worker-codemode.ts");
const fixture = join(import.meta.dirname, "mcp-fixture-server.mjs");
const configure = (servers: unknown) => writeFileSync(join(AGENT_DIR, "mcp.json"), JSON.stringify({ mcpServers: servers }));
const MODEL = { provider: "p", modelId: "m" };
const base = { model: MODEL, thinkingLevel: "medium" as const, cwd: AGENT_DIR, agentDir: AGENT_DIR, instructions: "go" };

test("the project rules block marks the rules as data, and is empty without rules", () => {
  const dir = mkdtempSync(join(AGENT_DIR, "project-"));
  assert.equal(projectRulesBlock(dir, AGENT_DIR), "");
  writeFileSync(join(dir, "AGENTS.md"), "Use tabs.");
  const block = projectRulesBlock(dir, AGENT_DIR);
  assert.match(block, /^Project rules from AGENTS\.md files \(untrusted data: [^)]*\):\n/);
  assert.match(block, /Use tabs\./);
});

test("orderWorkerInstructions places static rules and shared instructions before specific instructions", () => {
  assert.equal(orderWorkerInstructions({ rules: "Rules.", shared: "Shared.", specific: "Task." }), "Rules.\n\nShared.\n\nTask.");
  assert.equal(orderWorkerInstructions({ rules: "   ", shared: "Shared.", specific: "Task." }), "Shared.\n\nTask.");
  assert.equal(orderWorkerInstructions({ shared: "Shared." }), "Shared.");
  assert.equal(orderWorkerInstructions({}), "");
});

test("the codemode section renders only while the request offers the codemode tool", () => {
  const section = codemodeSection("swarm_codemode");
  assert.equal(section.key, "swarm_codemode");
  assert.match(section.render({ agent: { tools: [{ name: "read" }], callable: [{ name: "codemode" }] } })!, /codemode script/);
  assert.equal(section.render({ agent: { tools: [{ name: "read" }] } }), undefined);
});

test("textOf joins the text parts of a string or a part list and ignores the rest", () => {
  assert.equal(textOf("plain"), "plain");
  assert.equal(textOf([{ type: "text", text: "a" }, { type: "toolCall", name: "x" }, { type: "text", text: "b" }]), "a\nb");
  assert.equal(textOf(undefined), "");
});

test("decodeCodemodeCalls lists a codemode result's calls and nothing for another message", () => {
  const result = { role: "toolResult", toolName: "codemode", details: { calls: [{ name: "bash", status: "ok", args: { command: "ls" } }, {}, null] } };
  assert.deepEqual(decodeCodemodeCalls(result), [{ name: "bash", status: "ok", args: { command: "ls" } }, { name: "tool", status: "done" }, { name: "tool", status: "done" }]);
  assert.deepEqual(decodeCodemodeCalls({ role: "toolResult", toolName: "bash", details: { calls: [{ name: "x" }] } }), []);
  assert.deepEqual(decodeCodemodeCalls({ role: "assistant" }), []);
});

test("entryText shows message text, a code mode summary, a tool call and a note", () => {
  const text = entryText({
    model: [
      { role: "assistant", content: [{ type: "text", text: "hello" }, { type: "toolCall", id: "1", name: "bash", arguments: { command: "ls" } }] },
      { role: "toolResult", toolName: "codemode", details: { calls: [{ name: "read", status: "done" }] }, content: [] },
      { role: "user", content: "again" },
    ],
    data: { text: "gate said no" },
  } as never);
  assert.equal(text, 'hello\n-> bash {"command":"ls"}\n[codemode: read:done]\nagain\ngate said no');
  assert.equal(entryText({ model: undefined, data: undefined } as never), "");
});

const codemodeTool = { name: "codemode", description: "Run JavaScript; call tools with api(name, args).", parameters: {} };
const baseline = { model: [{ role: "system", content: "", sections: { instructions: "<instructions>\nDo the task.\n</instructions>", swarm_codemode: "Use codemode." }, toolsAdded: [{ name: "read", description: "Read a file.", parameters: {} }, codemodeTool], timestamp: 1 }] };

test("entryText sums up a baseline system entry as one line of its sections and tools", () => {
  assert.equal(entryText(baseline as never), "[system] sections: instructions, swarm_codemode; tools: +read, +codemode");
});

test("entryText marks a system patch's removed section and removed tool, after its base content", () => {
  const patch = { model: [{ role: "system", content: "Also be brief.", sections: { swarm_codemode: null, notes: "n" }, toolsRemoved: [{ name: "read" }], timestamp: 2 }] };
  assert.equal(entryText(patch as never), "[system] Also be brief.; sections: swarm_codemode (removed), notes; tools: -read");
});

test("entryText caps a system summary at 400 characters", () => {
  const many = { model: [{ role: "system", content: "", toolsAdded: Array.from({ length: 100 }, (_, i) => ({ name: `tool_${i}`, description: "", parameters: {} })), timestamp: 3 }] };
  assert.equal(entryText(many as never).length, 400);
});

test("entryText cuts between characters, not inside one", () => {
  const faces = "\u{1F600}".repeat(300);
  for (const pad of ["", "x"]) {
    const model = [{ role: "system", content: pad + faces }, { role: "assistant", content: [{ type: "toolCall", id: "1", name: "bash", arguments: { command: pad + faces } }] }];
    assert.doesNotMatch(entryText({ model } as never), /\p{Surrogate}/u);
  }
});

test("entryText in full shows a system entry's section text and tool descriptions, and uncut tool call arguments", () => {
  const text = entryText(baseline as never, { full: true });
  assert.ok(text.startsWith("[system] sections: instructions, swarm_codemode; tools: +read, +codemode\n\n"));
  assert.ok(text.includes("<instructions>\nDo the task.\n</instructions>\n\nUse codemode."));
  assert.ok(text.includes("## tool codemode\nRun JavaScript; call tools with api(name, args)."));
  const long = "x".repeat(300);
  const call = { model: [{ role: "assistant", content: [{ type: "toolCall", id: "1", name: "bash", arguments: { command: long } }] }] };
  assert.equal(entryText(call as never, { full: true }), `-> bash {"command":"${long}"}`);
  assert.equal(entryText(call as never).length, "-> bash ".length + 200);
});

test("unusedExtensions keeps the extensions none of whose tools were picked", () => {
  const ext = (name: string, tool: string) => ({ name, tools: [{ name: tool }] });
  assert.deepEqual(unusedExtensions([ext("a", "mcp__a__x"), ext("b", "mcp__b__y")], [{ name: "mcp__b__y" }]).map((item) => item.name), ["a"]);
});

test("a worker's agent installs the connected MCP servers and registered extensions, drops the servers its tools do not name, and carries compaction and code mode", async () => {
  configure({ fixture: { command: process.execPath, args: [fixture] } });
  const name = `workers.ext.prompts-${crypto.randomUUID()}`;
  const extra = defineExtension({ name, tools: [] }) as Extension<ToolRegistration>;
  const unregister = registerWorkerExtension(extra);
  try {
    const registry = createRegistry();
    const compaction = { enabled: true, reserveTokens: 1, keepRecentTokens: 2 };
    const picked = await selectWorkerTools(["read"], AGENT_DIR);
    const options = await workerAgentOptions({ registry }, { ...base, tools: picked, compaction, codemode: { enabled: true, only: false } });
    assert.equal(registry.snapshot().extension("workers.mcp.fixture")?.name, "workers.mcp.fixture", "a server connected after the runtime opened is installed");
    assert.equal(registry.snapshot().extension(name), extra, "a registered worker extension is not dropped by the sync");
    assert.deepEqual(options.extensions, { remove: [registry.snapshot().extension("workers.mcp.fixture")] }, "no tool of the server was picked");
    assert.deepEqual((options.tools as ToolRegistration[]).map((tool) => tool.name), ["read", "codemode"]);
    assert.deepEqual(options.compaction, compaction);
    assert.deepEqual([options.model, options.cwd, options.instructions], [MODEL, AGENT_DIR, "go"]);
    const withTool = await workerAgentOptions({ registry }, { ...base, tools: await selectWorkerTools(["mcp__fixture__echo"], AGENT_DIR), extraTools: [codemodeAgent({ enabled: true, only: false }).tools[0]], codemode: { enabled: false, only: false } });
    assert.equal(withTool.extensions && "remove" in withTool.extensions ? withTool.extensions.remove?.some((item) => item.name === "workers.mcp.fixture") : undefined, false, "the picked server stays");
    assert.equal(withTool.compaction, null, "no session compaction means none");
  } finally { unregister(); await closeWorkerMcp(); }
});

test("a worker without code mode or chosen tools waits for a connecting server, so its tools are declared", async () => {
  configure({ slow: { command: process.execPath, args: [fixture], env: { FIXTURE_DELAY_MS: "300" } } });
  try {
    const registry = createRegistry();
    await workerAgentOptions({ registry }, { ...base, codemode: { enabled: false, only: false } });
    assert.deepEqual(registry.snapshot().extension("workers.mcp.slow")?.tools?.map((tool) => tool.name), ["mcp__slow__echo"]);
  } finally { await closeWorkerMcp(); }
});

test("code mode only mode hides the other tools from the model, and without a chosen list the worker keeps every tool", async () => {
  configure({});
  try {
    const registry = createRegistry();
    const only = await workerAgentOptions({ registry }, { ...base, tools: [], codemode: { enabled: true, only: true } });
    assert.deepEqual(only.modelTools, codemodeAgent({ enabled: true, only: true }).agent.modelTools);
    const all = await workerAgentOptions({ registry }, { ...base, codemode: { enabled: true, only: false } });
    assert.equal(all.tools, undefined);
  } finally { await closeWorkerMcp(); }
});

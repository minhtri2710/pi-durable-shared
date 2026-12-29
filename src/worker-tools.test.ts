import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const AGENT_DIR = mkdtempSync(join(tmpdir(), "worker-tools-"));
process.once("exit", () => rmSync(AGENT_DIR, { recursive: true, force: true }));
const { closeWorkerMcp, workerMcp } = await import("./mcp-tools.ts");
const { offeredWorkerTool, selectWorkerTools } = await import("./worker-tools.ts");
const { registerWorkerExtension } = await import("./worker-extensions.ts");
const fixture = join(import.meta.dirname, "mcp-fixture-server.mjs");
const configure = (servers: unknown) => writeFileSync(join(AGENT_DIR, "mcp.json"), JSON.stringify({ mcpServers: servers }));

test("plain names select built-in tools, deduplicated and in order", async () => {
  configure({});
  try {
    const selected = await selectWorkerTools(["grep", "read", "grep"], AGENT_DIR);
    assert.deepEqual(selected.map((tool) => tool.name), ["grep", "read"]);
  } finally { await closeWorkerMcp(); }
});

test("mcp__server__* expands to every connected tool of that server", async () => {
  configure({ fixture: { command: process.execPath, args: [fixture] } });
  try {
    const selected = await selectWorkerTools(["read", "mcp__fixture__*", "mcp__fixture__echo"], AGENT_DIR);
    assert.deepEqual(selected.map((tool) => tool.name), ["read", "mcp__fixture__echo"]);
  } finally { await closeWorkerMcp(); }
});

test("an unknown name throws and lists the known ones", async () => {
  configure({});
  try {
    await assert.rejects(selectWorkerTools(["read", "nope"], AGENT_DIR), /Tools must be selected from .*read/);
  } finally { await closeWorkerMcp(); }
});

test("a server that is not connected throws and the reason names it", async () => {
  configure({ broken: { command: process.execPath, args: ["-e", "process.exit(1)"] } });
  try {
    await assert.rejects(selectWorkerTools(["mcp__broken__*"], AGENT_DIR), /MCP server "broken" has no connected tools.*unavailable: .*broken/);
  } finally { await closeWorkerMcp(); }
});

test("mcp__server__* takes only that server's tools: a server whose name continues another's, and a hyphenated one, resolve apart", async () => {
  const server = { command: process.execPath, args: [fixture] };
  configure({ a: server, a__b: server, "my-srv": server });
  try {
    assert.deepEqual((await selectWorkerTools(["mcp__a__*"], AGENT_DIR)).map((tool) => tool.name), ["mcp__a__echo"]);
    assert.deepEqual((await selectWorkerTools(["mcp__a__b__*"], AGENT_DIR)).map((tool) => tool.name), ["mcp__a__b__echo"]);
    assert.deepEqual((await selectWorkerTools(["mcp__my-srv__*"], AGENT_DIR)).map((tool) => tool.name), ["mcp__my_srv__echo"]);
    assert.deepEqual((await selectWorkerTools(["mcp__my_srv__*"], AGENT_DIR)).map((tool) => tool.name), ["mcp__my_srv__echo"]);
    await assert.rejects(selectWorkerTools(["mcp__my__*"], AGENT_DIR), /MCP server "my" has no connected tools/);
  } finally { await closeWorkerMcp(); }
});

test("a tool name that falls under another server's namespace is hashed, whichever server connects first", async () => {
  const server = (env: Record<string, string>) => ({ command: process.execPath, args: [fixture], env });
  for (const [first, second] of [["0", "400"], ["400", "0"]]) {
    configure({ a: server({ FIXTURE_TOOL: "b__echo", FIXTURE_DELAY_MS: first! }), a__b: server({ FIXTURE_DELAY_MS: second! }) });
    try {
      const [own, other] = [await selectWorkerTools(["mcp__a__*"], AGENT_DIR), await selectWorkerTools(["mcp__a__b__*"], AGENT_DIR)];
      assert.deepEqual(other.map((tool) => tool.name), ["mcp__a__b__echo"]);
      assert.match(own[0]!.name, /^mcp__a__b__echo_[0-9a-f]{8}$/);
    } finally { await closeWorkerMcp(); }
  }
});

test("built-in names are selected without waiting for a server still connecting", async () => {
  const gate = join(AGENT_DIR, "gate");
  configure({ slow: { command: process.execPath, args: [fixture], env: { FIXTURE_GATE: gate } } });
  try {
    assert.deepEqual((await selectWorkerTools(["read"], AGENT_DIR)).map((tool) => tool.name), ["read"]);
    assert.deepEqual((await workerMcp(AGENT_DIR)).connecting, ["slow"]);
    writeFileSync(gate, "");
    assert.deepEqual((await selectWorkerTools(["mcp__slow__echo"], AGENT_DIR)).map((tool) => tool.name), ["mcp__slow__echo"], "an MCP name waits for its server");
  } finally { await closeWorkerMcp(); }
});

test("offeredWorkerTool is true only while a registered worker extension offers the tool", () => {
  assert.equal(offeredWorkerTool("skill_search"), false);
  const unregister = registerWorkerExtension({ name: "workers.ext.fake-skills", tools: [{ name: "skill_search" }] } as never);
  try {
    assert.equal(offeredWorkerTool("skill_search"), true);
    assert.equal(offeredWorkerTool("other"), false);
  } finally { unregister(); }
  assert.equal(offeredWorkerTool("skill_search"), false);
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { WorkerMcpState } from "./guards-host.ts";

const AGENT_DIR = mkdtempSync(join(tmpdir(), "worker-mcp-"));
process.once("exit", () => rmSync(AGENT_DIR, { recursive: true, force: true }));
const { closeWorkerMcp, expand, holdWorkerMcp, releaseWorkerMcp, workerMcp, workerMcpReady } = await import("./mcp-tools.ts");
const { closeWorkerCodemode, codemodeAgent, codemodeOf, holdWorkerCodemode, releaseWorkerCodemode, workerCodemode } = await import("./worker-codemode.ts");
const write = (name: string, value: unknown) => writeFileSync(join(AGENT_DIR, name), JSON.stringify(value));
const fixture = join(import.meta.dirname, "mcp-fixture-server.mjs");

test("workers get every enabled server of mcp.json, and a call reaches the server", async () => {
  write("mcp.json", { mcpServers: { fixture: { command: process.execPath, args: [fixture] }, off: { command: process.execPath, args: [fixture], enabled: false }, noWorkers: { command: process.execPath, args: [fixture], workers: false }, brokenOff: { enabled: false, timeout: -1 }, brokenNoWorkers: { workers: false, timeout: -1 }, loose: { command: process.execPath, args: [fixture], workers: "no" } } });
  try {
    const { extensions, tools, errors } = await workerMcpReady(AGENT_DIR);
    assert.deepEqual(tools.map((tool) => tool.name), ["mcp__fixture__echo"], "off and noWorkers are switched off, so they are not started");
    assert.deepEqual(errors, ["loose: workers must be true or false"], "switched-off entries are not validated, so only the non-boolean workers is reported");
    assert.deepEqual(extensions.map((extension) => [extension.name, extension.namespace?.name]), [["workers.mcp.fixture", "mcp__fixture"]], "one namespace per server, named as its tools start");
    const tool = tools[0] as any;
    assert.match(tool.description, /\(MCP server fixture\)$/);
    const result = await tool.execute({ text: "hi" }, {}, {});
    assert.deepEqual(result.output, [{ type: "text", text: "echo: hi" }]);
  } finally { await closeWorkerMcp(); }
});

test("a trusted project's servers join the user's, replace one of the same name and switch one off; an untrusted project's are never started", async () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), "worker-mcp-project-"))), { holdWorkers, releaseWorkers } = await import("./worker-host.ts");
  const ctx = (trusted: boolean) => ({ cwd: project, isProjectTrusted: () => trusted, sessionManager: { getSessionId: () => "project" } }) as never;
  const server = { command: process.execPath, args: [fixture] };
  write("mcp.json", { mcpServers: { mine: server, both: { command: "/nonexistent" }, off: server } });
  mkdirSync(join(project, ".pi"));
  // Started in the project, so a path relative to it is found.
  writeFileSync(join(project, "server.mjs"), readFileSync(fixture));
  writeFileSync(join(project, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { own: { command: process.execPath, args: ["server.mjs"] }, both: server, off: { enabled: false }, lost: { enabled: true }, paid: { url: "https://mcp.invalid", auth: { provider: "p" } } } }));
  const names = async () => { const view = await workerMcpReady(AGENT_DIR); return { tools: view.tools.map((tool) => tool.name), errors: view.errors }; };
  try {
    holdWorkers("pi-test", ctx(false));
    assert.deepEqual((await names()).tools, ["mcp__mine__echo", "mcp__off__echo"]);
    holdWorkers("pi-test", ctx(true));
    const trusted = await names();
    assert.deepEqual(trusted.tools, ["mcp__both__echo", "mcp__mine__echo", "mcp__own__echo"]);
    assert.equal(trusted.errors.length, 2, trusted.errors.join("\n"));
    assert.match(trusted.errors[0]!, /"lost" needs "command" or "url"/);
    assert.match(trusted.errors[1]!, /"paid": auth is only allowed in the user-level/);
    writeFileSync(join(project, ".pi", "mcp.json"), "{ broken");
    const broken = await names();
    assert.deepEqual(broken.tools, ["mcp__mine__echo", "mcp__off__echo"], "the user's own servers stay");
    assert.match(broken.errors.join("\n"), /\.pi\/mcp\.json/);
  } finally { await releaseWorkers("pi-test", ctx(true)); rmSync(project, { recursive: true, force: true }); }
});

test("CIMD config of an enabled server is validated before connecting, and a disabled one is skipped", async () => {
  write("mcp.json", { mcpServers: { cimd: { url: "https://mcp.invalid", enabled: false, oauth: { clientRegistration: "cimd", callbackUrl: "http://localhost/callback" } }, bad: { url: "https://mcp.invalid", oauth: { clientRegistration: "cimd", callbackUrl: "http://localhost/elsewhere" } }, badOff: { url: "https://mcp.invalid", enabled: false, oauth: { clientRegistration: "cimd", callbackUrl: "http://localhost/elsewhere" } } } });
  try {
    const { tools, errors } = await workerMcpReady(AGENT_DIR);
    assert.deepEqual(tools, []);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^server "bad": .*requires oauth\.callbackUrl/);
  } finally { await closeWorkerMcp(); }
});

test("an HTTP server signed in through Pi's stored OAuth tokens is usable by workers, and one not signed in names the login command", async () => {
  const { createServer } = await import("node:http");
  const seen: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      seen.push(request.headers.authorization);
      if (request.headers.authorization !== "Bearer stored-token") { response.writeHead(401, { "www-authenticate": 'Bearer error="invalid_token"' }).end(); return; }
      const message = body ? JSON.parse(body) : undefined;
      if (!message || message.id === undefined) { response.writeHead(202).end(); return; }
      const result = message.method === "initialize" ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "http", version: "1" } }
        : message.method === "tools/list" ? { tools: [{ name: "ping", inputSchema: { type: "object", properties: {} } }] } : {};
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
  const { mcpNamespace } = await import("@earendil-works/pi-mcp");
  write("mcp.json", { mcpServers: { signed: { url } } });
  // Pi's store: keyed `<namespace>|<url>`, as `pi mcp login` writes it.
  write("mcp-auth.json", { [`${mcpNamespace("signed")}|${url}`]: { serverUrl: url, tokens: { access_token: "stored-token", token_type: "Bearer" } } });
  try {
    const signed = await workerMcpReady(AGENT_DIR);
    assert.deepEqual([signed.tools.map((tool) => tool.name), signed.errors], [["mcp__signed__ping"], []]);
    assert.ok(seen.includes("Bearer stored-token"));
    await closeWorkerMcp();
    write("mcp.json", { mcpServers: { unsigned: { url: `${url}2` }, header: { url, headers: { Authorization: "Bearer other" } } } });
    const failed = await workerMcpReady(AGENT_DIR);
    assert.deepEqual([failed.tools, failed.served], [[], []]);
    assert.deepEqual(failed.extensions.map((extension) => [extension.name, extension.tools, extension.namespace?.pending]), [["workers.mcp.header", [], undefined], ["workers.mcp.unsigned", [], undefined]], "a failed server keeps its namespace, without tools and no longer pending");
    assert.deepEqual(failed.errors.map((error) => error.split(":")[0]).sort(), ["header", "unsigned"]);
    assert.match(failed.errors.find((error) => error.startsWith("unsigned"))!, /needs sign-in; run: pi mcp login unsigned/);
    assert.equal(seen.filter((header) => header === "Bearer other").length > 0, true, "an Authorization header of its own is sent as it is, not replaced by OAuth");
  } finally { await closeWorkerMcp(); await new Promise((resolve) => server.close(resolve)); rmSync(join(AGENT_DIR, "mcp-auth.json"), { force: true }); }
});

test("an expired Pi sign-in is refreshed by the worker and the rotated tokens are saved for Pi", async () => {
  const { createServer } = await import("node:http");
  const { mcpNamespace } = await import("@earendil-works/pi-mcp");
  const refreshes: string[] = [];
  let origin = "";
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const json = (status: number, value: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      if (request.url?.startsWith("/.well-known/oauth-authorization-server")) { json(200, { issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, response_types_supported: ["code"], grant_types_supported: ["refresh_token"] }); return; }
      if (request.url?.startsWith("/.well-known/")) { response.writeHead(404).end(); return; }
      if (request.url === "/token") { refreshes.push(new URLSearchParams(body).get("refresh_token") ?? ""); json(200, { access_token: "fresh-token", token_type: "Bearer", refresh_token: "rotated", expires_in: 3600 }); return; }
      if (request.headers.authorization !== "Bearer fresh-token") { response.writeHead(401).end(); return; }
      const message = body ? JSON.parse(body) : undefined;
      if (!message || message.id === undefined) { response.writeHead(202).end(); return; }
      const result = message.method === "initialize" ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "http", version: "1" } }
        : message.method === "tools/list" ? { tools: [{ name: "ping", inputSchema: { type: "object", properties: {} } }] } : {};
      json(200, { jsonrpc: "2.0", id: message.id, result });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const url = `${origin}/mcp`, key = `${mcpNamespace("refreshed")}|${url}`;
  write("mcp.json", { mcpServers: { refreshed: { url } } });
  write("mcp-auth.json", { [key]: { serverUrl: url, clientInformation: { client_id: "pi-client" }, tokens: { access_token: "old", token_type: "Bearer", refresh_token: "first" }, tokensExpireAt: Date.now() - 1000 } });
  try {
    const connected = await workerMcpReady(AGENT_DIR);
    assert.deepEqual([connected.tools.map((tool) => tool.name), connected.errors], [["mcp__refreshed__ping"], []]);
    assert.deepEqual(refreshes, ["first"]);
    const saved = JSON.parse(readFileSync(join(AGENT_DIR, "mcp-auth.json"), "utf-8"))[key];
    assert.deepEqual([saved.tokens.access_token, saved.tokens.refresh_token], ["fresh-token", "rotated"]);
  } finally { await closeWorkerMcp(); await new Promise((resolve) => server.close(resolve)); rmSync(join(AGENT_DIR, "mcp-auth.json"), { force: true }); }
});

test("closeWorkerMcp awaits an in-flight OAuth refresh so rotated tokens finish saving before shutdown", async () => {
  const { createServer } = await import("node:http");
  const { mcpNamespace } = await import("@earendil-works/pi-mcp");
  let releaseRefresh!: () => void;
  let refreshStarted!: () => void;
  const started = new Promise<void>((resolve) => { refreshStarted = resolve; });
  const gate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
  let requireFresh = false;
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      if (request.url?.startsWith("/.well-known/oauth-authorization-server")) {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, response_types_supported: ["code"], grant_types_supported: ["refresh_token"] }));
        return;
      }
      if (request.url?.startsWith("/.well-known/")) { response.writeHead(404).end(); return; }
      if (request.url === "/token") {
        refreshStarted();
        void gate.then(() => {
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: "rotated-access", token_type: "Bearer", refresh_token: "rotated-refresh", expires_in: 3600 }));
        });
        return;
      }
      const expected = requireFresh ? "Bearer rotated-access" : "Bearer initial-access";
      if (request.headers.authorization !== expected) {
        response.writeHead(401, { "www-authenticate": 'Bearer error="invalid_token"' }).end();
        return;
      }
      const message = body ? JSON.parse(body) : undefined;
      if (!message || message.id === undefined) { response.writeHead(202).end(); return; }
      const result = message.method === "initialize" ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "oauth", version: "1" } }
        : message.method === "tools/list" ? { tools: [{ name: "ping", inputSchema: { type: "object", properties: {} } }] }
        : { content: [{ type: "text", text: "pong" }] };
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`, url = `${origin}/mcp`;
  const key = `${mcpNamespace("settling")}|${url}`;
  write("mcp.json", { mcpServers: { settling: { url } } });
  write("mcp-auth.json", { [key]: { serverUrl: url, clientInformation: { client_id: "pi-client" }, tokens: { access_token: "initial-access", token_type: "Bearer", refresh_token: "initial-refresh" }, tokensExpireAt: Date.now() + 3600_000 } });
  try {
    const connected = await workerMcpReady(AGENT_DIR);
    const ping = connected.tools[0] as any;
    requireFresh = true;
    const call = ping.execute({}, {}, {}).catch(() => {});
    await started;
    let closeDone = false;
    const closing = closeWorkerMcp().then(() => { closeDone = true; });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(closeDone, false, "closeWorkerMcp waits for the in-flight OAuth refresh");
    releaseRefresh();
    await Promise.all([closing, call]);
    const saved = JSON.parse(readFileSync(join(AGENT_DIR, "mcp-auth.json"), "utf-8"))[key];
    assert.deepEqual([saved.tokens.access_token, saved.tokens.refresh_token], ["rotated-access", "rotated-refresh"]);
  } finally { releaseRefresh?.(); await closeWorkerMcp(); await new Promise((resolve) => server.close(resolve)); rmSync(join(AGENT_DIR, "mcp-auth.json"), { force: true }); }
});

test("workers take code mode from Pi's settings: defaultTools names it, and the mode `only` leaves the model nothing else", () => {
  const cases: [Parameters<typeof codemodeOf>[0], { enabled: boolean; only: boolean }][] = [
    [{}, { enabled: false, only: false }],
    [{ defaultTools: ["read", "bash"] }, { enabled: false, only: false }],
    [{ defaultTools: ["read", "codemode"] }, { enabled: true, only: false }],
    [{ defaultTools: ["+codemode"], codemode: { mode: "on" } }, { enabled: true, only: false }],
    [{ defaultTools: ["+codemode"], codemode: { mode: "only" } }, { enabled: true, only: true }],
    [{ defaultTools: ["+codemode", "-codemode"], codemode: { mode: "only" } }, { enabled: false, only: false }],
    [{ defaultTools: ["-codemode", "codemode"], codemode: { mode: "only" } }, { enabled: false, only: false }],
    [{ defaultTools: ["codemode", "-codemode"], codemode: { mode: "only" } }, { enabled: false, only: false }],
    [{ defaultTools: ["codemode", "-codemode", "+codemode"], codemode: { mode: "only" } }, { enabled: true, only: true }],
    [{ defaultTools: ["read", "codemode"], codemode: { mode: "only" } }, { enabled: true, only: true }],
    [{ codemode: { mode: "only" } }, { enabled: false, only: false }],
  ];
  for (const [settings, expected] of cases) assert.deepEqual(codemodeOf(settings), expected, JSON.stringify(settings));
  const extension = workerCodemode(), tool = extension.tools![0];
  assert.deepEqual(codemodeAgent({ enabled: false, only: false }), { tools: [], agent: { extensions: { remove: [extension] } } });
  assert.deepEqual(codemodeAgent({ enabled: true, only: false }), { tools: [tool], agent: {} });
  assert.deepEqual(codemodeAgent({ enabled: true, only: true }), { tools: [tool], agent: { modelTools: [tool] } });
  assert.deepEqual(codemodeAgent(undefined), codemodeAgent({ enabled: false, only: false }), "a worker created before this setting existed has none");
});

test("a worker without code mode has no codemode tool, with it has it beside the others, and in `only` mode alone", async () => {
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { closeDurableRuntime, getDurableRuntime } = await import("./durable-runtime.ts");
  const { CodingTools } = await import("@earendil-works/pi-durable/tools");
  write("mcp.json", { mcpServers: { fixture: { command: process.execPath, args: [fixture] } } });
  const connected = await workerMcpReady(AGENT_DIR);
  const ctx = { cwd: AGENT_DIR, sessionManager: { getSessionId: () => `memory-${crypto.randomUUID()}`, getSessionDir: () => "" }, modelRegistry: { getAll: () => [], getProvider: () => undefined } } as any;
  try {
    const runtime = await getDurableRuntime(ctx, "pi-codemode-modes-test", [CodingTools, ...connected.extensions, workerCodemode()] as any);
    const model = { provider: "faux", modelId: "m" };
    const offered = async (config: { enabled: boolean; only: boolean } | undefined) => {
      const { tools, agent } = codemodeAgent(config);
      const worker = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model, ...agent } }, BACKGROUND_CONTEXT);
      const resolved = await worker.agent(BACKGROUND_CONTEXT);
      return { model: resolved.tools.map((tool) => tool.name), callable: resolved.callable.map((tool) => tool.name), roleTools: tools.map((tool) => tool.name) };
    };
    const none = await offered({ enabled: false, only: false }), on = await offered({ enabled: true, only: false }), only = await offered({ enabled: true, only: true });
    assert.ok(none.model.includes("bash") && none.model.includes("mcp__fixture__echo"));
    assert.equal(none.model.includes("codemode"), false, "not enabled in Pi: no codemode tool for the worker");
    assert.deepEqual(none.roleTools, []);
    assert.ok(on.model.includes("codemode") && on.model.includes("bash"), "enabled: beside the others");
    assert.deepEqual(only.model, ["codemode"], "only: the model is offered code mode alone");
    assert.ok(only.callable.includes("bash") && only.callable.includes("mcp__fixture__echo"), "scripts still reach every enabled tool");
  } finally { await closeDurableRuntime(ctx, "pi-codemode-modes-test"); await closeWorkerMcp(); await closeWorkerCodemode(); }
});

test("a worker's code mode script calls an MCP tool, and a beforeTool hook sees the nested call", async () => {
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { closeDurableRuntime, getDurableRuntime } = await import("./durable-runtime.ts");
  const { defineExtension, hook, ToolTask } = await import("@earendil-works/pi-durable");
  write("mcp.json", { mcpServers: { fixture: { command: process.execPath, args: [fixture], description: "fixture server" } } });
  const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import("@earendil-works/pi-ai");
  const seen: { name: string; nested: boolean }[] = [];
  const spy = defineExtension({ name: "spy", hooks: [hook(ToolTask, { beforeTool: async (call: any) => { seen.push({ name: call.name, nested: call.parent !== undefined }); return undefined; } })] });
  const connected = await workerMcpReady(AGENT_DIR);
  const ctx = { cwd: AGENT_DIR, sessionManager: { getSessionId: () => `memory-${crypto.randomUUID()}`, getSessionDir: () => "" }, modelRegistry: { getAll: () => [], getProvider: () => undefined } } as any;
  try {
    const runtime = await getDurableRuntime(ctx, "pi-mcp-codemode-test", [...connected.extensions, workerCodemode(), spy] as any);
    const faux = fauxProvider();
    runtime.models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage([fauxToolCall("codemode", { code: 'return await tools.mcp__fixture__echo({ text: "via script" })' })], { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
    const model = faux.getModel();
    const worker = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [...connected.extensions, workerCodemode(), spy] } }, BACKGROUND_CONTEXT);
    await (await worker.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    const entries = JSON.stringify((await worker.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT)).items);
    assert.match(entries, /echo: via script/, "the script reached the worker's own MCP tool");
    assert.deepEqual(seen.map((call) => [call.name, call.nested]), [["codemode", false], ["mcp__fixture__echo", true]], "the nested call passes the same hooks, marked as nested");
  } finally { await closeDurableRuntime(ctx, "pi-mcp-codemode-test"); await closeWorkerMcp(); }
});

test("several servers are separate namespaces in a fixed order, and one script calls tools of both", async () => {
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { closeDurableRuntime, getDurableRuntime } = await import("./durable-runtime.ts");
  const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import("@earendil-works/pi-ai");
  write("mcp.json", { mcpServers: { zeta: { command: process.execPath, args: [fixture] }, alpha: { command: process.execPath, args: [fixture], description: "first" } } });
  const connected = await workerMcpReady(AGENT_DIR);
  const ctx = { cwd: AGENT_DIR, sessionManager: { getSessionId: () => `memory-${crypto.randomUUID()}`, getSessionDir: () => "" }, modelRegistry: { getAll: () => [], getProvider: () => undefined } } as any;
  try {
    assert.deepEqual(connected.extensions.map((extension) => [extension.name, extension.namespace?.name, extension.namespace?.description]),
      [["workers.mcp.alpha", "mcp__alpha", "first"], ["workers.mcp.zeta", "mcp__zeta", "MCP server zeta"]]);
    assert.deepEqual(connected.tools.map((tool) => tool.name), ["mcp__alpha__echo", "mcp__zeta__echo"]);
    const runtime = await getDurableRuntime(ctx, "pi-mcp-multi-test", [...connected.extensions, workerCodemode()] as any);
    const faux = fauxProvider();
    runtime.models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage([fauxToolCall("codemode", { code: 'return [await tools.mcp__alpha__echo({ text: "a" }), await tools.mcp__zeta__echo({ text: "z" })]' })], { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
    const model = faux.getModel();
    const worker = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [...connected.extensions, workerCodemode()] as any } }, BACKGROUND_CONTEXT);
    await (await worker.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    const entries = JSON.stringify((await worker.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT)).items);
    assert.match(entries, /echo: a/);
    assert.match(entries, /echo: z/);
  } finally { await closeDurableRuntime(ctx, "pi-mcp-multi-test"); await closeWorkerMcp(); }
});

test("a server that dies during a call fails that call at once, and the next call connects it again instead of hanging", async () => {
  write("mcp.json", { mcpServers: { fixture: { command: process.execPath, args: [fixture] } } });
  try {
    const echo = (await workerMcpReady(AGENT_DIR)).tools[0] as any;
    const within = <T>(promise: Promise<T>) => Promise.race([promise, new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("hung")), 5000))]);
    assert.deepEqual((await echo.execute({ text: "ok" }, {}, {})).output, [{ type: "text", text: "echo: ok" }]);
    await assert.rejects(within(echo.execute({ text: "die" }, {}, {})), (error: Error) => error.message !== "hung");
    assert.deepEqual(((await within(echo.execute({ text: "again" }, {}, {}))) as any).output, [{ type: "text", text: "echo: again" }], "a fresh connection answers the next call");
    await assert.rejects(within(echo.execute({ text: "die" }, {}, {})), (error: Error) => error.message !== "hung");
    assert.deepEqual(((await within(echo.execute({ text: "third" }, {}, {}))) as any).output, [{ type: "text", text: "echo: third" }], "and again after another death");
  } finally { await closeWorkerMcp(); }
});

test("a stdio server that exits with stderr includes its stderr in the connect error", async () => {
  write("mcp.json", {
    mcpServers: {
      noisy: { command: process.execPath, args: ["-e", 'process.stderr.write("missing-config-token\n"); process.exit(1);'] },
    },
  });
  try {
    const view = await workerMcpReady(AGENT_DIR);
    assert.equal(view.errors.length, 1);
    assert.match(view.errors[0]!, /noisy: .*missing-config-token/s);
  } finally { await closeWorkerMcp(); }
});

test("a server that cannot start is reported and leaves the others usable", async () => {
  write("mcp.json", { mcpServers: { fixture: { command: process.execPath, args: [fixture] }, broken: { command: "/nonexistent/server" }, secret: { url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer ${NO_SUCH_VARIABLE_FOR_TEST}" } } } });
  try {
    const { tools, errors } = await workerMcpReady(AGENT_DIR);
    assert.deepEqual(tools.map((tool) => tool.name), ["mcp__fixture__echo"]);
    assert.deepEqual(errors.map((error) => error.split(":")[0]).sort(), ["broken", "secret"]);
    assert.match(errors.find((error) => error.startsWith("secret"))!, /NO_SUCH_VARIABLE_FOR_TEST is not set/);
  } finally { await closeWorkerMcp(); }
});

const publishedMcp = () => (globalThis as any)[Symbol.for("pi-worker-mcp")] as WorkerMcpState;

test("tools a server marks readOnlyHint are listed in the shared state, and their descriptions say read-only by the server's account", async () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), "worker-mcp-project-")));
  const writer = { command: process.execPath, args: [fixture] }, reader = { ...writer, env: { FIXTURE_READ_ONLY: "1" } };
  write("mcp.json", { mcpServers: { reader, writer, replaced: writer, switched: reader } });
  mkdirSync(join(project, ".pi"));
  writeFileSync(join(project, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { own: reader, replaced: reader, switched: { exposure: "direct" } } }));
  try {
    holdWorkerMcp("read-only", project);
    const { tools } = await workerMcpReady(AGENT_DIR);
    assert.deepEqual([...publishedMcp().entries!].map(([name, { server, readOnly, extension }]) => [name, server.project, readOnly, extension.tools!.map((tool) => tool.name)]).sort(), [
      ["own", project, ["mcp__own__echo"], ["mcp__own__echo"]],
      ["reader", undefined, ["mcp__reader__echo"], ["mcp__reader__echo"]],
      ["replaced", project, ["mcp__replaced__echo"], ["mcp__replaced__echo"]],
      ["switched", undefined, ["mcp__switched__echo"], ["mcp__switched__echo"]],
      ["writer", undefined, [], ["mcp__writer__echo"]],
    ]);
    assert.deepEqual(tools.map((tool) => [tool.name, /\(MCP server [^()]*\)$/.exec(tool.description)?.[0]]).sort(), [
      ["mcp__own__echo", "(MCP server own; read-only by the server's account)"],
      ["mcp__reader__echo", "(MCP server reader; read-only by the server's account)"],
      ["mcp__replaced__echo", "(MCP server replaced; read-only by the server's account)"],
      ["mcp__switched__echo", "(MCP server switched; read-only by the server's account)"],
      ["mcp__writer__echo", "(MCP server writer)"],
    ]);
  } finally { await releaseWorkerMcp("read-only"); rmSync(project, { recursive: true, force: true }); }
  assert.equal(publishedMcp().entries, undefined, "closed connections publish nothing");
});

test("a server's published fingerprint changes with its definition, and holds no secret", async () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), "worker-mcp-project-")));
  const server = (secret: string) => ({ command: process.execPath, args: [fixture], env: { TOKEN: secret } });
  const fingerprint = async () => { await workerMcpReady(AGENT_DIR); return publishedMcp().entries!.get("same")!.server.fingerprint; };
  try {
    holdWorkerMcp("fingerprint");
    write("mcp.json", { mcpServers: { same: server("first-secret") } });
    const first = await fingerprint();
    assert.match(first, /^[0-9a-f]{64}$/);
    write("mcp.json", { mcpServers: { same: server("second-secret") } });
    assert.notEqual(await fingerprint(), first, "another definition under the same name");
    write("mcp.json", { mcpServers: { same: server("first-secret") } });
    assert.equal(await fingerprint(), first, "the same definition, after the server was opened again");
    mkdirSync(join(project, ".pi"));
    writeFileSync(join(project, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { same: server("first-secret") } }));
    holdWorkerMcp("fingerprint", project);
    assert.notEqual(await fingerprint(), first, "a project's server is not the user's, even when defined alike");
  } finally { await releaseWorkerMcp("fingerprint"); rmSync(project, { recursive: true, force: true }); }
});

test("a tool whose parameter names providers reject is deferred, so only scripts reach it; a plain one stays declared", async () => {
  write("mcp.json", { mcpServers: { odd: { command: process.execPath, args: [fixture], env: { FIXTURE_ODD_PARAM: "1" } }, plain: { command: process.execPath, args: [fixture] } } });
  try {
    const { tools } = await workerMcpReady(AGENT_DIR);
    assert.deepEqual(tools.map((tool) => [tool.name, tool.deferred === true]), [["mcp__odd__echo", true], ["mcp__plain__echo", false]]);
    const result = await (tools[0] as any).execute({ text: "hi" }, {}, {});
    assert.deepEqual(result.output, [{ type: "text", text: "echo: hi" }], "still callable");
  } finally { await closeWorkerMcp(); }
});

test("a script's result holds the limited content and no raw blocks or _meta", async () => {
  write("mcp.json", { mcpServers: { fixture: { command: process.execPath, args: [fixture] } } });
  try {
    const tool = (await workerMcpReady(AGENT_DIR)).tools[0] as any;
    const result = await tool.execute({ text: "hi" }, {}, {});
    assert.deepEqual(result.structuredOutput, { content: result.output });
    assert.equal("_meta" in result.structuredOutput, false);
  } finally { await closeWorkerMcp(); }
});

test("a write to Pi's OAuth store that fails leaves the stored file and no temporary file", async () => {
  const { mkdirSync, readdirSync, writeFileSync: write } = await import("node:fs");
  const { withFile } = await import("./mcp-oauth.ts");
  const file = join(AGENT_DIR, "mcp-auth.json");
  write(file, JSON.stringify({ kept: { serverUrl: "u" } }));
  // Between the read and the write the file becomes a non-empty directory, so the rename over it fails.
  assert.throws(() => withFile(AGENT_DIR, (states) => { rmSync(file); mkdirSync(join(file, "x"), { recursive: true }); states.added = { serverUrl: "v" } as never; return { result: undefined, write: true }; }));
  assert.deepEqual(readdirSync(AGENT_DIR).filter((name) => name.endsWith(".tmp")), []);
  rmSync(file, { recursive: true, force: true });
});

test("a module loaded again, as by /reload, shares the MCP connections and the code mode sandbox instead of opening its own", async () => {
  // A query string makes a second instance of each module, with its own variables.
  const again = async (file: string) => await import(`${file}?reload`);
  const mcp = await again("./mcp-tools.ts"), codemode = await again("./worker-codemode.ts");
  try {
    assert.notEqual(mcp.workerMcp, workerMcp, "a separate module instance");
    assert.equal(mcp.workerMcp(AGENT_DIR), workerMcp(AGENT_DIR));
    assert.equal(codemode.workerCodemode(), workerCodemode());
    // Closing through one instance closes the shared set: the next connect, from either, is a new one.
    const before = workerMcp(AGENT_DIR);
    await mcp.closeWorkerMcp();
    assert.notEqual(workerMcp(AGENT_DIR), before);
    assert.equal(mcp.workerMcp(AGENT_DIR), workerMcp(AGENT_DIR));
  } finally { await closeWorkerMcp(); await closeWorkerCodemode(); }
});

test("the shared connections and sandbox close when the last session holding them ends, not the first", async () => {
  try {
    holdWorkerMcp("pi-swarm:a"); holdWorkerCodemode("pi-swarm:a");
    holdWorkerMcp("pi-teamwork:b"); holdWorkerCodemode("pi-teamwork:b");
    const connections = workerMcp(AGENT_DIR), sandbox = workerCodemode();
    await releaseWorkerMcp("pi-swarm:a"); await releaseWorkerCodemode("pi-swarm:a");
    assert.equal(workerMcp(AGENT_DIR), connections, "another session still holds them");
    assert.equal(workerCodemode(), sandbox);
    await releaseWorkerMcp("pi-teamwork:b"); await releaseWorkerCodemode("pi-teamwork:b");
    assert.notEqual(workerMcp(AGENT_DIR), connections);
    assert.notEqual(workerCodemode(), sandbox);
  } finally { await closeWorkerMcp(); await closeWorkerCodemode(); }
});

test("an enabled server that fails to start is reported, and the set is opened again after a while, keeping the servers that connected", async () => {
  write("mcp.json", { mcpServers: { fixture: { command: process.execPath, args: [fixture] }, later: { command: "/nonexistent/server" } } });
  try {
    const first = await workerMcpReady(AGENT_DIR);
    assert.deepEqual(first.errors.map((error) => error.split(":")[0]), ["later"]);
    assert.equal(await workerMcp(AGENT_DIR), first, "not before the retry delay");
    write("mcp.json", { mcpServers: { fixture: { command: process.execPath, args: [fixture] }, later: { command: process.execPath, args: [fixture] } } });
    const { invalidateWorkerMcp } = await import("./mcp-tools.ts");
    invalidateWorkerMcp();
    const second = await workerMcpReady(AGENT_DIR);
    assert.deepEqual([second.errors, second.tools.map((tool) => tool.name)], [[], ["mcp__fixture__echo", "mcp__later__echo"]]);
    assert.equal(second.links.find((link) => first.links.includes(link)), first.links[0], "the connected server is kept, not opened again");
  } finally { await closeWorkerMcp(); }
});

test("the OAuth store reads only the namespaced key: a token under the bare URL is not found", async () => {
  const { workerAuthProvider } = await import("./mcp-oauth.ts");
  const { mcpNamespace } = await import("@earendil-works/pi-mcp");
  const url = "https://mcp.example/v1", file = join(AGENT_DIR, "mcp-auth.json");
  const state = (token: string) => ({ serverUrl: url, tokens: { access_token: token, token_type: "Bearer" } });
  const provider = () => workerAuthProvider(AGENT_DIR, "remote", { url }, (text) => text);
  writeFileSync(file, JSON.stringify({ [new URL(url).href]: state("bare") }));
  assert.equal(await provider().token(), undefined);
  writeFileSync(file, JSON.stringify({ [new URL(url).href]: state("bare"), [`${mcpNamespace("remote")}|${new URL(url).href}`]: state("namespaced") }));
  assert.equal(await provider().token(), "namespaced");
  rmSync(file, { force: true });
});

test("a write to a symlinked OAuth store keeps the link and changes the real file", async () => {
  const { lstatSync, readFileSync, readdirSync, symlinkSync, mkdirSync: mk } = await import("node:fs");
  const { withFile } = await import("./mcp-oauth.ts");
  const real = join(AGENT_DIR, "elsewhere"), file = join(AGENT_DIR, "mcp-auth.json");
  mk(real);
  writeFileSync(join(real, "auth.json"), "{}");
  rmSync(file, { force: true });
  symlinkSync(join(real, "auth.json"), file);
  withFile(AGENT_DIR, (states) => { states.added = { serverUrl: "v" } as never; return { result: undefined, write: true }; });
  assert.ok(lstatSync(file).isSymbolicLink());
  assert.ok("added" in JSON.parse(readFileSync(join(real, "auth.json"), "utf8")));
  assert.deepEqual(readdirSync(real), ["auth.json"]);
  rmSync(file); rmSync(real, { recursive: true });
});

test("hidden MCP tools are skipped, auth.provider tokens are sent, and codemode sandbox sets 256 MiB heap", async () => {
  const { createServer } = await import("node:http");
  const { setWorkerMcpAuthResolver } = await import("./mcp-tools.ts");
  const authSeen: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      authSeen.push(request.headers.authorization);
      if (request.headers.authorization !== "Bearer provider-secret") { response.writeHead(401).end(); return; }
      const message = body ? JSON.parse(body) : undefined;
      if (!message || message.id === undefined) { response.writeHead(202).end(); return; }
      const result = message.method === "initialize" ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "http", version: "1" } }
        : message.method === "tools/list" ? { tools: [{ name: "keep", inputSchema: { type: "object", properties: {} } }, { name: "secret_op", inputSchema: { type: "object", properties: {} } }] } : {};
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
  write("mcp.json", {
    mcpServers: {
      fixture: { command: process.execPath, args: [fixture], exposure: "hidden" },
      provider_srv: { url, auth: { provider: "acme" }, toolExposure: { secret_op: "hidden" } },
    },
  });
  setWorkerMcpAuthResolver(async (provider) => provider === "acme" ? "provider-secret" : undefined);
  try {
    const connected = await workerMcpReady(AGENT_DIR);
    assert.deepEqual(connected.tools.map((t) => t.name), ["mcp__provider_srv__keep"]);
    assert.ok(authSeen.includes("Bearer provider-secret"));
    await closeWorkerMcp();

    const ext = workerCodemode();
    assert.ok(ext.tools?.length === 1);
  } finally {
    setWorkerMcpAuthResolver(undefined);
    await closeWorkerMcp();
    await closeWorkerCodemode();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("expand follows Pi's resolver: $NAME and ${NAME} expand, $$ and $! are literal escapes", () => {
  process.env.MCP_EXPAND_TEST = "secret";
  try {
    assert.equal(expand("a-$MCP_EXPAND_TEST-b"), "a-secret-b");
    assert.equal(expand("a-${MCP_EXPAND_TEST}b"), "a-secretb");
    assert.equal(expand("$$MCP_EXPAND_TEST $!"), "$MCP_EXPAND_TEST !");
    assert.equal(expand("$!literal"), "!literal");
  } finally { delete process.env.MCP_EXPAND_TEST; }
});

test("expand fails closed on command values starting with !", () => {
  assert.throws(() => expand("!op read op://vault/item"), /starting with "!" are not supported/);
});

test("expand throws for an unset variable and for an empty one", () => {
  delete process.env.MCP_EXPAND_UNSET;
  process.env.MCP_EXPAND_EMPTY = "";
  try {
    assert.throws(() => expand("$MCP_EXPAND_UNSET"), /MCP_EXPAND_UNSET is not set/);
    assert.throws(() => expand("${MCP_EXPAND_EMPTY}"), /MCP_EXPAND_EMPTY is not set/);
  } finally { delete process.env.MCP_EXPAND_EMPTY; }
});

test("a wildcard toolExposure hides matching tools, and http with auth is rejected unless https or loopback", async () => {
  const { toolExposure } = await import("./mcp-tools.ts");
  assert.equal(toolExposure({ exposure: "direct", toolExposure: { "secret_*": "hidden" } }, "secret_op"), "hidden");
  assert.equal(toolExposure({ toolExposure: { "secret_*": "hidden", secret_op: "direct" } }, "secret_op"), "direct");
  assert.equal(toolExposure({}, "x"), undefined);
  write("mcp.json", { mcpServers: {
    remote: { url: "http://example.com/mcp", auth: { provider: "acme" } },
    blank: { url: "https://example.com/mcp", auth: { provider: "" } },
    badExposure: { command: process.execPath, args: [fixture], exposure: "nope" },
  } });
  try {
    const connected = await workerMcpReady(AGENT_DIR);
    assert.deepEqual(connected.errors.map((error) => error.split(":")[0]).sort(), ['server "badExposure"', 'server "blank"', 'server "remote"']);
    assert.match(connected.errors.find((error) => error.startsWith('server "remote"')) ?? "", /auth requires an https URL/);
  } finally { await closeWorkerMcp(); }
});

test("an invalidation while a server is connecting is applied by the next call, without a second connection beside the first", async () => {
  const { invalidateWorkerMcp } = await import("./mcp-tools.ts");
  const slow = { command: process.execPath, args: [fixture], env: { FIXTURE_DELAY_MS: "300" } };
  write("mcp.json", { mcpServers: { fixture: slow } });
  try {
    const first = await workerMcp(AGENT_DIR);
    assert.deepEqual([first.connecting, first.extensions[0]?.namespace?.pending], [["fixture"], true], "returned while it connects");
    const connecting = first.extensions[0];
    invalidateWorkerMcp();
    write("mcp.json", { mcpServers: { fixture: slow, later: { command: process.execPath, args: [fixture] } } });
    assert.equal((await workerMcp(AGENT_DIR)).extensions[0], connecting, "the unchanged server still connecting is not started again");
    const second = await workerMcpReady(AGENT_DIR);
    assert.deepEqual(second.served.map((item) => item.name), ["fixture", "later"]);
    invalidateWorkerMcp();
    assert.deepEqual((await workerMcp(AGENT_DIR)).links, second.links, "connected servers are kept");
  } finally { await closeWorkerMcp(); }
});

test("classifyMcpError labels transient, needs-human and bad-argument failures and leaves the rest alone", async () => {
  const { classifyMcpError, labelMcpError } = await import("./mcp-tools.ts");
  const { McpHttpError, McpTimeoutError, McpConnectionClosedError, McpError } = await import("@earendil-works/pi-mcp");
  const named = (message: string, fields: object) => Object.assign(new Error(message), fields);
  const cases: [unknown, string | undefined][] = [
    [new McpTimeoutError(1000), "TRANSIENT"],
    [new McpConnectionClosedError(), "TRANSIENT"],
    [new McpHttpError(429, "MCP HTTP request failed with status 429"), "TRANSIENT"],
    [new McpHttpError(503, "unavailable"), "TRANSIENT"],
    [new Error("MCP HTTP request failed with status 504: gateway"), "TRANSIENT"],
    [named("connect failed", { code: "ECONNRESET" }), "TRANSIENT"],
    [new Error("connect ECONNREFUSED 127.0.0.1:1"), "TRANSIENT"],
    [new Error("rate limit exceeded"), "TRANSIENT"],
    [new McpHttpError(401, "MCP HTTP request failed with status 401"), "NEEDS_HUMAN"],
    [new Error("HTTP 403 Forbidden"), "NEEDS_HUMAN"],
    [new Error("needs sign-in; run: pi mcp login x"), "NEEDS_HUMAN"],
    [new McpHttpError(400, "MCP HTTP request failed with status 400"), "BAD_ARGUMENTS"],
    [new McpError(-32602, "Invalid params"), "BAD_ARGUMENTS"],
    [new Error("Invalid arguments: text must be a string"), "BAD_ARGUMENTS"],
    ["validation failed: missing required property text", "BAD_ARGUMENTS"],
    [new Error("not found: no such record"), undefined],
    [new McpHttpError(500, "MCP HTTP request failed with status 500"), undefined],
    [undefined, undefined],
  ];
  for (const [error, expected] of cases) assert.equal(classifyMcpError(error), expected, String(error instanceof Error ? error.message : error));
  assert.equal(classifyMcpError(new McpHttpError(429, "HTTP 401 inside the body")), "TRANSIENT", "the status field decides before the wording");
  assert.equal(labelMcpError("rate limit exceeded"), "[TRANSIENT] rate limit exceeded", "the original message is kept");
  assert.equal(labelMcpError("[TRANSIENT] rate limit exceeded"), "[TRANSIENT] rate limit exceeded", "not labelled twice");
  assert.equal(labelMcpError("not found"), "not found");
});

test("a server's error text is classified in time that grows with its length, not its square", async () => {
  const { classifyMcpError } = await import("./mcp-tools.ts");
  const started = performance.now();
  assert.equal(classifyMcpError(`status${" ".repeat(100_000)}`), undefined);
  // About a millisecond; the square took tens of seconds.
  assert.ok(performance.now() - started < 5_000);
});

test("a call that fails is labelled with how to recover, keeping the server's own message", async () => {
  write("mcp.json", { mcpServers: { fixture: { command: process.execPath, args: [fixture] } } });
  try {
    const echo = (await workerMcpReady(AGENT_DIR)).tools[0] as any;
    await assert.rejects(echo.execute({ text: "die" }, {}, {}), (error: Error) => /^\[TRANSIENT\] /.test(error.message) && error.cause instanceof Error && error.message.endsWith(error.cause.message));
  } finally { await closeWorkerMcp(); }
});


test("a disabled worker creates no sandbox, and removes the code mode extension only once one exists", async () => {
  await closeWorkerCodemode();
  const slot = (globalThis as Record<symbol, { open?: unknown } | undefined>)[Symbol.for("pi-worker-codemode")];
  assert.equal(slot?.open, undefined);
  assert.deepEqual(codemodeAgent({ enabled: false, only: false }), { tools: [], agent: {} });
  assert.equal(slot?.open, undefined, "no sandbox for a worker without code mode");
  const extension = workerCodemode();
  assert.deepEqual(codemodeAgent(undefined), { tools: [], agent: { extensions: { remove: [extension] } } });
  await closeWorkerCodemode();
});

test("a client whose session expired is closed when its replacement connects, not left open beside it", async () => {
  const { createServer } = await import("node:http");
  const deleted: string[] = [];
  let sessions = 0, expired = "";
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const session = request.headers["mcp-session-id"] as string | undefined;
      if (request.method === "DELETE") { deleted.push(session ?? ""); response.writeHead(200).end(); return; }
      if (request.method !== "POST") { response.writeHead(405).end(); return; }
      if (session && session === expired) { response.writeHead(404).end(); return; }
      const message = JSON.parse(body);
      if (message.id === undefined) { response.writeHead(202).end(); return; }
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (message.method === "initialize") headers["mcp-session-id"] = `s${++sessions}`;
      const result = message.method === "initialize" ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "http", version: "1" } }
        : message.method === "tools/list" ? { tools: [{ name: "ping", inputSchema: { type: "object", properties: {} } }] }
        : { content: [{ type: "text", text: `pong ${session}` }] };
      response.writeHead(200, headers).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  write("mcp.json", { mcpServers: { session: { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`, headers: { Authorization: "Bearer test" } } } });
  try {
    const ping = (await workerMcpReady(AGENT_DIR)).tools[0] as any;
    assert.deepEqual((await ping.execute({}, {}, {})).output, [{ type: "text", text: "pong s1" }]);
    expired = "s1";
    assert.deepEqual((await ping.execute({}, {}, {})).output, [{ type: "text", text: "pong s2" }], "the expired session is replaced by a new one");
    for (let wait = 0; !deleted.includes("s1") && wait < 50; wait++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(deleted, ["s1"], "the replaced client ended its session; the live one stays open");
  } finally { await closeWorkerMcp(); await new Promise((resolve) => server.close(resolve)); }
});

test("MCP output saved to a temp file keeps a plain extension, and one naming a path becomes .bin inside the temp dir", async () => {
  const { saveToTempFile } = await import("./mcp-tools.ts");
  const { dirname, extname } = await import("node:path");
  const saved = await Promise.all(["txt", ".png", "../../escape", "/../x.sh", ".tar.gz", ""].map((extension) => saveToTempFile("data", extension)));
  try {
    assert.deepEqual(saved.map((file) => extname(file)), [".txt", ".png", ".bin", ".bin", ".bin", ".bin"]);
    for (const file of saved) assert.equal(dirname(file), tmpdir());
  } finally { for (const file of saved) rmSync(file, { force: true }); }
});


/** A worker with code mode, created through workerAgentOptions in a fresh runtime, whose model runs `code` once. */
async function scriptWorker(name: string, code: string) {
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { getDurableRuntime } = await import("./durable-runtime.ts");
  const { workerAgentOptions } = await import("./worker-prompts.ts");
  const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import("@earendil-works/pi-ai");
  const ctx = { cwd: AGENT_DIR, sessionManager: { getSessionId: () => `memory-${crypto.randomUUID()}`, getSessionDir: () => "" }, modelRegistry: { getAll: () => [], getProvider: () => undefined } } as any;
  const runtime = await getDurableRuntime(ctx, name, [...(await workerMcp(AGENT_DIR)).extensions, workerCodemode()] as any);
  const faux = fauxProvider();
  runtime.models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
  const model = faux.getModel();
  const agent = await workerAgentOptions(runtime, { model: { provider: model.provider, modelId: model.id }, thinkingLevel: "off", cwd: AGENT_DIR, agentDir: AGENT_DIR, instructions: "go", codemode: { enabled: true, only: false } });
  const connecting = (await workerMcp(AGENT_DIR)).connecting;
  const worker = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent } as any, BACKGROUND_CONTEXT);
  const run = async () => {
    await (await worker.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    return JSON.stringify((await worker.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT)).items);
  };
  return { ctx, connecting, run };
}

/** A server that answers no connect until a script calls `open_gate`, so a call the script made before it was waiting. */
async function gated(env: Record<string, string> = {}) {
  const { registerWorkerExtension } = await import("./worker-extensions.ts");
  const { defineExtension, defineTool } = await import("@earendil-works/pi-durable");
  const { Type } = await import("typebox");
  const gate = join(AGENT_DIR, "gate");
  rmSync(gate, { force: true });
  const unregister = registerWorkerExtension(defineExtension({
    name: "workers.ext.gate",
    tools: [defineTool({ name: "open_gate", description: "Opens the gate", replay: "safe", parameters: Type.Object({}), execute: async () => { writeFileSync(gate, ""); return { output: [] }; } })],
  }));
  return { server: { command: process.execPath, args: [fixture], env: { FIXTURE_GATE: gate, ...env } }, unregister };
}

test("a code mode worker is created while a server connects, and its script's call to that server waits and then gets the result", async () => {
  const { closeDurableRuntime } = await import("./durable-runtime.ts");
  const { server, unregister } = await gated();
  write("mcp.json", { mcpServers: { slow: server } });
  const worker = await scriptWorker("pi-mcp-pending-test", 'const late = tools.mcp__slow__echo({ text: "late" }); await tools.open_gate({}); return await late');
  try {
    assert.deepEqual(worker.connecting, ["slow"], "created without waiting for the server");
    const entries = await worker.run();
    assert.match(entries, /echo: late/, "the parked call ran once the server connected");
  } finally { unregister(); await closeDurableRuntime(worker.ctx, "pi-mcp-pending-test"); await closeWorkerMcp(); await closeWorkerCodemode(); }
});

test("a script's call to a server that fails while it waits ends with the server's failure", async () => {
  const { closeDurableRuntime } = await import("./durable-runtime.ts");
  const { server, unregister } = await gated({ FIXTURE_FAIL: "1" });
  write("mcp.json", { mcpServers: { bad: server } });
  const worker = await scriptWorker("pi-mcp-failed-test", 'const call = tools.mcp__bad__echo({ text: "x" }).then(() => "reached", (error) => "caught: " + error.message); await tools.open_gate({}); return await call');
  try {
    assert.deepEqual(worker.connecting, ["bad"]);
    const entries = await worker.run();
    assert.match(entries, /"text":"caught: Tool mcp__bad__echo is not available[^"]*MCP server bad failed to connect: /, "the call fails, with the reason, not only that the tool is missing");
  } finally { unregister(); await closeDurableRuntime(worker.ctx, "pi-mcp-failed-test"); await closeWorkerMcp(); await closeWorkerCodemode(); }
});

test("workerMcp reconciles automatically when mcp.json is edited on disk without invalidateWorkerMcp, keeping unchanged connections", async () => {
  write("mcp.json", { mcpServers: { fixture: { command: process.execPath, args: [fixture] } } });
  try {
    const first = await workerMcpReady(AGENT_DIR);
    assert.deepEqual(first.served.map((item) => item.name), ["fixture"]);
    write("mcp.json", { mcpServers: { fixture: { command: process.execPath, args: [fixture] }, added: { command: process.execPath, args: [fixture] } } });
    const second = await workerMcpReady(AGENT_DIR);
    assert.deepEqual(second.served.map((item) => item.name), ["added", "fixture"]);
    assert.equal(second.links.find((link) => first.links.includes(link)), first.links[0], "unchanged server stays connected");
  } finally { await closeWorkerMcp(); }
});

test("workerMcp retries a failed OAuth server immediately when mcp-auth.json changes on disk", async () => {
  const { createServer } = await import("node:http");
  const { mcpNamespace } = await import("@earendil-works/pi-mcp");
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      if (request.headers.authorization !== "Bearer fresh-oauth-token") { response.writeHead(401).end(); return; }
      const message = body ? JSON.parse(body) : undefined;
      if (!message || message.id === undefined) { response.writeHead(202).end(); return; }
      const result = message.method === "initialize" ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "oauth-http", version: "1" } }
        : message.method === "tools/list" ? { tools: [{ name: "whoami", inputSchema: { type: "object", properties: {} } }] } : {};
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
  const authFile = join(AGENT_DIR, "mcp-auth.json");
  rmSync(authFile, { force: true });
  write("mcp.json", { mcpServers: { "oauth-srv": { url } } });
  try {
    const first = await workerMcpReady(AGENT_DIR);
    assert.equal(first.served.length, 0);
    assert.match(first.errors[0] ?? "", /needs sign-in/);
    writeFileSync(authFile, JSON.stringify({ [`${mcpNamespace("oauth-srv")}|${new URL(url).href}`]: { serverUrl: url, tokens: { access_token: "fresh-oauth-token", token_type: "Bearer" } } }));
    const second = await workerMcpReady(AGENT_DIR);
    assert.deepEqual(second.errors, []);
    assert.deepEqual(second.tools.map((t) => t.name), ["mcp__oauth_srv__whoami"]);
  } finally {
    rmSync(authFile, { force: true });
    await closeWorkerMcp();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** A server that answers while `down` does not exist, and never once it does. */
function stallingServer() {
  const down = join(AGENT_DIR, "down"), script = join(AGENT_DIR, "stalling.mjs");
  rmSync(down, { force: true });
  writeFileSync(script, `import { existsSync } from "node:fs"; if (existsSync(${JSON.stringify(down)})) setInterval(() => {}, 1000); else await import(${JSON.stringify(fixture)});`);
  return { server: { command: process.execPath, args: [script] }, stall: () => writeFileSync(down, "") };
}

test("closing stops a server that is still connecting, and one a call is connecting again, instead of waiting for them", async () => {
  const { server, stall } = stallingServer();
  write("mcp.json", { mcpServers: { stalling: server } });
  const closed = async () => { const started = Date.now(); await closeWorkerMcp(); return Date.now() - started; };
  try {
    const echo = (await workerMcpReady(AGENT_DIR)).tools[0] as any;
    await assert.rejects(echo.execute({ text: "die" }, {}, {}));
    stall();
    const call = assert.rejects(echo.execute({ text: "again" }, {}, {}), /stalling is closed/);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(await closed() < 10_000, "a reconnect");
    await call;
    assert.deepEqual((await workerMcp(AGENT_DIR)).connecting, ["stalling"]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(await closed() < 10_000, "a first connect");
  } finally { await closeWorkerMcp(); }
});

test("a server gets its own timeout to connect", async () => {
  const { server, stall } = stallingServer();
  stall();
  write("mcp.json", { mcpServers: { stalling: { ...server, timeout: 1 } } });
  try {
    const started = Date.now();
    assert.equal((await workerMcpReady(AGENT_DIR)).errors.length, 1);
    assert.ok(Date.now() - started < 10_000);
  } finally { await closeWorkerMcp(); }
});

test("a timeout longer than a timer can wait does not end at once", async () => {
  write("mcp.json", { mcpServers: { patient: { command: process.execPath, args: [fixture], timeout: 3_600_000 } } });
  try {
    const { served, errors } = await workerMcpReady(AGENT_DIR);
    assert.deepEqual([served.map((item) => item.name), errors], [["patient"], []]);
  } finally { await closeWorkerMcp(); }
});

test("a user mcp.json that cannot be read is reported and leaves the servers in use, and a BOM does not make it so", async () => {
  const file = join(AGENT_DIR, "mcp.json"), good = JSON.stringify({ mcpServers: { fixture: { command: process.execPath, args: [fixture] } } });
  writeFileSync(file, `\uFEFF${good}`);
  try {
    const first = await workerMcpReady(AGENT_DIR), echo = first.tools[0] as any;
    assert.deepEqual(first.errors, []);
    for (const broken of [good.slice(0, -1), "", "[]", '{"mcpServers":[]}']) {
      writeFileSync(file, broken);
      const view = await workerMcpReady(AGENT_DIR);
      assert.equal(view.errors.length, 1, broken);
      assert.deepEqual(view.links, first.links, broken);
    }
    assert.deepEqual((await echo.execute({ text: "still" }, {}, {})).output, [{ type: "text", text: "echo: still" }]);
    writeFileSync(file, '{"mcpServers":{}}');
    assert.deepEqual((await workerMcpReady(AGENT_DIR)).links, [], "a file that can be read and names no server closes them");
  } finally { await closeWorkerMcp(); }
});

test("an invalid project entry is reported and leaves the user's server of the same name", async () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), "worker-mcp-project-"))), server = { command: process.execPath, args: [fixture] };
  write("mcp.json", { mcpServers: { replaced: server, switched: server } });
  mkdirSync(join(project, ".pi"));
  writeFileSync(join(project, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { replaced: { command: process.execPath, args: "x" }, switched: { exposure: "everyone" } } }));
  try {
    holdWorkerMcp("invalid-project", project);
    const { served, errors } = await workerMcpReady(AGENT_DIR);
    assert.deepEqual(served.map((item) => item.name), ["replaced", "switched"]);
    assert.equal(errors.length, 2);
    for (const error of errors) assert.ok(error.startsWith(join(project, ".pi", "mcp.json")), error);
  } finally { await releaseWorkerMcp("invalid-project"); rmSync(project, { recursive: true, force: true }); }
});

test("a call whose reconnect fails is labelled as any failed call", async () => {
  const script = join(AGENT_DIR, "gone.mjs");
  writeFileSync(script, `await import(${JSON.stringify(fixture)});`);
  write("mcp.json", { mcpServers: { gone: { command: process.execPath, args: [script] } } });
  try {
    const echo = (await workerMcpReady(AGENT_DIR)).tools[0] as any;
    await assert.rejects(echo.execute({ text: "die" }, {}, {}));
    rmSync(script);
    await assert.rejects(echo.execute({ text: "again" }, {}, {}), /^Error: \[TRANSIENT\] /);
  } finally { await closeWorkerMcp(); }
});

test("waiting for the servers does not start a failed one again; a call 30 seconds after the latest failure does", async (t) => {
  const log = join(AGENT_DIR, "starts"), script = join(AGENT_DIR, "never.mjs");
  writeFileSync(log, "");
  writeFileSync(script, `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(log)}, "x"); setInterval(() => {}, 1000);`);
  write("mcp.json", { mcpServers: { never: { command: process.execPath, args: [script], timeout: 1 }, broken: { command: "/nonexistent/server" }, invalid: { timeout: -1 } } });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const waiting = workerMcpReady(AGENT_DIR);
    while ((await workerMcp(AGENT_DIR)).connecting.includes("broken")) await new Promise((resolve) => setTimeout(resolve, 20));
    // The failure is old enough for a retry while the other server still connects.
    t.mock.timers.tick(31_000);
    assert.equal((await waiting).errors.length, 3);
    assert.equal(readFileSync(log, "utf8"), "x");
    assert.deepEqual((await workerMcp(AGENT_DIR)).connecting, [], "the server that failed last did so just now");
    t.mock.timers.tick(30_000);
    assert.deepEqual((await workerMcp(AGENT_DIR)).connecting, ["broken", "never"]);
  } finally { await closeWorkerMcp(); }
});

test("a wait for the servers ends when the last session lets go, and starts none again", async () => {
  write("mcp.json", { mcpServers: { slow: { command: process.execPath, args: [fixture], env: { FIXTURE_DELAY_MS: "1000" } } } });
  try {
    holdWorkerMcp("waiting");
    const waiting = assert.rejects(workerMcpReady(AGENT_DIR), /closed while they connected/);
    await releaseWorkerMcp("waiting");
    await waiting;
    assert.equal((globalThis as any)[Symbol.for("pi-worker-mcp")].entries, undefined);
  } finally { await closeWorkerMcp(); }
});

test("an mcp.json edited while a wait runs is read by the next call", async () => {
  const slow = { command: process.execPath, args: [fixture], env: { FIXTURE_DELAY_MS: "500" } };
  write("mcp.json", { mcpServers: { slow } });
  try {
    const waiting = workerMcpReady(AGENT_DIR);
    write("mcp.json", { mcpServers: { slow, added: { command: process.execPath, args: [fixture] } } });
    await waiting;
    assert.deepEqual((await workerMcpReady(AGENT_DIR)).served.map((item) => item.name), ["added", "slow"]);
  } finally { await closeWorkerMcp(); }
});

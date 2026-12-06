import assert from "node:assert/strict";
import test from "node:test";
import { GUARDS_KEY, guards, WORKER_MCP_KEY, WORKER_MCP_NAME } from "./guards-host.ts";
import { processState } from "./process-state.ts";

const slot = globalThis as Record<symbol, unknown>;
const withHost = (host: unknown, run: () => void) => {
  const before = slot[GUARDS_KEY];
  slot[GUARDS_KEY] = host;
  try { run(); } finally { if (before === undefined) delete slot[GUARDS_KEY]; else slot[GUARDS_KEY] = before; }
};

test("guards() is the published host of version 1, read on every call, and nothing otherwise", () => {
  assert.equal(guards(), undefined);
  const host = { version: 1 };
  withHost(host, () => assert.equal(guards(), host));
  withHost({ version: 2 }, () => assert.equal(guards(), undefined));
  assert.equal(guards(), undefined);
});

test("the keys are the ones pi-guards publishes and reads, and the worker MCP state is the one mcp-tools keeps", () => {
  assert.equal(GUARDS_KEY, Symbol.for("pi-guards.host"));
  assert.equal(WORKER_MCP_KEY, Symbol.for("pi-worker-mcp"));
  const state = processState(WORKER_MCP_NAME, () => ({}));
  assert.equal(slot[WORKER_MCP_KEY], state);
});

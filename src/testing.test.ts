import assert from "node:assert/strict";
import test from "node:test";
import { loadTwice } from "./testing.ts";
import { processState } from "./process-state.ts";

test("loadTwice gives two module instances; module variables split, processState does not", async () => {
  const [older, newer] = await loadTwice<typeof import("./process-state.ts")>(new URL("./process-state.ts", import.meta.url).href);
  assert.notEqual(older.processState, newer.processState);
  const key = `testing-test.${crypto.randomUUID()}`;
  assert.equal(older.processState(key, () => ({})), newer.processState(key, () => ({})));
  assert.equal(processState(key, () => ({ other: true })), older.processState(key, () => ({})));
});

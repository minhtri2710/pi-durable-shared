import assert from "node:assert/strict";
import test from "node:test";
import { Type } from "typebox";
import { parseJsonStringArguments } from "./tool-arguments.ts";

const prepare = parseJsonStringArguments(
  Type.Object({
    name: Type.String(),
    steps: Type.Array(Type.Object({ id: Type.String() })),
    options: Type.Optional(Type.Object({ deep: Type.Boolean() })),
  }),
);

test("parses a stringified array", () => {
  const result = prepare({ name: "n", steps: '[{"id":"one"}]' });
  assert.deepEqual(result, { name: "n", steps: [{ id: "one" }] });
});

test("parses a stringified object in an optional property", () => {
  const result = prepare({ name: "n", steps: [], options: '{"deep":true}' });
  assert.deepEqual(result.options, { deep: true });
});

test("leaves non-JSON and wrong-type JSON as strings", () => {
  assert.equal(prepare({ steps: "not json" }).steps, "not json");
  assert.equal(prepare({ steps: '{"id":"one"}' }).steps, '{"id":"one"}');
  assert.equal(prepare({ options: "[1]" }).options, "[1]");
  assert.equal(prepare({ options: "null" }).options, "null");
});

test("never parses string parameters", () => {
  assert.equal(prepare({ name: '["a"]' }).name, '["a"]');
});

test("returns non-object arguments unchanged", () => {
  assert.equal(prepare("x"), "x");
  assert.equal(prepare(null), null);
});

import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage, Message, Usage } from "@earendil-works/pi-ai";
import { thinkingBudgetForLevel as piThinkingBudgetForLevel } from "@earendil-works/pi-ai/api/simple-options";
import { MODEL_THINKING_LEVELS as PI_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
import * as pi from "@earendil-works/pi-ai/utils/estimate";
import { MODEL_THINKING_LEVELS } from "./levels.ts";
import { estimateContextTokens, estimateTextTokens, thinkingBudgetForLevel } from "./token-estimate.ts";

const usage = (counts: Partial<Usage>): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, ...counts });
const user = (content: Extract<Message, { role: "user" }>["content"], timestamp = 1): Message => ({ role: "user", content, timestamp });
const assistant = (fields: Partial<AssistantMessage>): Message => ({ role: "assistant", content: [{ type: "text", text: "a".repeat(70) }], api: "faux", provider: "faux", model: "m", usage: usage({}), stopReason: "stop", timestamp: 2, ...fields });
const text = (length: number) => ({ type: "text" as const, text: "x".repeat(length) });
const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
const tool = { name: "read", description: "reads a file ".repeat(5), parameters: {} } as never;
const removed = { name: "a_tool_with_a_long_name_that_stops_being_available" } as never;
const circular: Record<string, unknown> = {};
circular.self = circular;
const answered = assistant({ usage: usage({ totalTokens: 900 }) });

const contexts: Record<string, Message[]> = {
  "no message": [],
  "system text": [{ role: "system", content: "rules ".repeat(9), timestamp: 0 }],
  "system text blocks and sections": [{ role: "system", content: [text(30), text(41)], sections: { a: "<a>one</a>", b: "<b>two</b>", gone: null }, timestamp: 0 }],
  "system with toolsAdded": [{ role: "system", content: "rules", toolsAdded: [tool, tool], timestamp: 0 }],
  "system with toolsRemoved": [{ role: "system", content: "rules", toolsRemoved: [removed, removed], timestamp: 0 }],
  "system with empty tool lists": [{ role: "system", content: "", toolsAdded: [], toolsRemoved: [], timestamp: 0 }],
  "user text": [user("hello there, how are you")],
  "tool result with text and an image": [{ role: "toolResult", toolCallId: "1", toolName: "read", content: [text(50), image], isError: false, timestamp: 1 }],
  "assistant text, thinking and tool call": [assistant({ content: [text(20), { type: "thinking", thinking: "t".repeat(33) }, { type: "toolCall", id: "1", name: "read", arguments: { path: "a/b/c" } }] })],
  "tool call arguments that JSON cannot hold": [undefined, circular].map((args) => assistant({ content: [{ type: "toolCall", id: "1", name: "read", arguments: args as never }] })),
  "reported total with messages after it": [user("before"), answered, user("after ".repeat(20), 3)],
  "reported parts without a total": [user("before"), assistant({ usage: usage({ input: 100, output: 20, cacheRead: 3000, cacheWrite: 400 }) })],
  "two reported usages": [user("one"), answered, user("two", 3), assistant({ timestamp: 4, usage: usage({ totalTokens: 1200 }) })],
  "aborted message with usage": [user("one"), answered, user("two", 3), assistant({ timestamp: 4, stopReason: "aborted", usage: usage({ totalTokens: 5000 }) })],
  "error message with usage": [user("one"), answered, user("two", 3), assistant({ timestamp: 4, stopReason: "error", usage: usage({ totalTokens: 5000 }) })],
  "zero usage": [user("one"), answered, user("two", 3), assistant({ timestamp: 4 })],
  "answer older than the message before it": [user("a summary put in later", 9), answered, user("next", 10)],
  "answer as old as the message before it": [user("one", 2), answered],
};
// Seven lengths in a row reach every remainder of 3.5 characters per token, so one character more or less shows.
for (let n = 0; n < 7; n++) contexts[`an image and ${n} characters`] = [user([image, text(n)])];

for (const [name, messages] of Object.entries(contexts)) {
  test(`estimateContextTokens matches pi-ai: ${name}`, () => {
    const { tokens, lastUsageIndex } = pi.estimateContextTokens(messages);
    assert.deepEqual(estimateContextTokens(messages), { tokens, lastUsageIndex });
  });
}

test("estimateTextTokens matches pi-ai", () => {
  for (let n = 0; n < 100; n++) assert.equal(estimateTextTokens("x".repeat(n)), pi.estimateTextTokens("x".repeat(n)), `${n} characters`);
});

test("thinkingBudgetForLevel matches pi-ai with and without custom budgets", () => {
  for (const level of PI_LEVELS) {
    if (level === "off") continue;
    for (const custom of [undefined, {}, { minimal: 11, low: 22, medium: 33, high: 44 }, { [level]: 55 }, { high: 66 }]) {
      assert.equal(thinkingBudgetForLevel(level, custom), piThinkingBudgetForLevel(level, custom), `${level} ${JSON.stringify(custom)}`);
    }
  }
});

test("MODEL_THINKING_LEVELS are pi-ai's, in its order", () => {
  assert.deepEqual(MODEL_THINKING_LEVELS, [...PI_LEVELS]);
});

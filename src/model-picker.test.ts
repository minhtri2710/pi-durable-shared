import assert from "node:assert/strict";
import test from "node:test";
import { getSelectListTheme, initTheme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER } from "@earendil-works/pi-tui";
import { ModelPicker } from "./model-picker.ts";

const ENTER = "\r", ESC = "\u001b", DOWN = "\u001b[B";
const MODELS = ["anthropic/claude-opus", "openai/gpt-5", "google/gemini-pro"];

function open(current?: string) {
  initTheme();
  const picked: (string | undefined)[] = [];
  const picker = new ModelPicker(MODELS, getSelectListTheme(), (model) => picked.push(model), current);
  const type = (...keys: string[]) => { for (const key of keys) picker.handleInput(key); };
  return { picker, picked, type };
}

test("typing filters the list and Enter picks the highlighted model", () => {
  const { picker, picked, type } = open();
  type(..."gpt");
  const screen = picker.render(80).join("\n");
  assert.match(screen, /openai\/gpt-5/);
  assert.doesNotMatch(screen, /claude-opus|gemini-pro/);
  type(ENTER);
  assert.deepEqual(picked, ["openai/gpt-5"]);
});

test("without a current model the cursor starts on the first one, and list keys move it", () => {
  const { picked, type } = open();
  type(ENTER);
  const moved = open();
  moved.type(DOWN, ENTER);
  assert.deepEqual([picked, moved.picked], [["anthropic/claude-opus"], ["openai/gpt-5"]]);
});

test("the cursor starts on the current model", () => {
  const { picked, type } = open("google/gemini-pro");
  type(ENTER);
  assert.deepEqual(picked, ["google/gemini-pro"]);
});

test("Escape picks nothing", () => {
  const { picked, type } = open("openai/gpt-5");
  type(ESC);
  assert.deepEqual(picked, [undefined]);
});

test("focus reaches the search line, which marks the cursor only while focused, also after filtering", () => {
  const { picker, type } = open();
  assert.equal(picker.focused, false);
  assert.ok(!picker.render(80).join("\n").includes(CURSOR_MARKER));
  picker.focused = true;
  type(..."gp");
  assert.equal(picker.focused, true);
  assert.ok(picker.render(80)[0]!.includes(CURSOR_MARKER));
  picker.focused = false;
  assert.ok(!picker.render(80).join("\n").includes(CURSOR_MARKER));
});

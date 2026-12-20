import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { paneFrame } from "./pane-frame.ts";

const theme = { fg: (color: string, text: string) => `<${color}>${text}</>`, bg: (color: string, text: string) => `[${color}]${text}[/]` };
const plain = (line: string) => line.replace(/<[^>]*>|\[\/?[a-zA-Z]*\]/g, "");

test("every line is exactly the frame's width, long text and labels cut", () => {
  for (const width of [5, 12, 40]) {
    const frame = paneFrame(width, theme);
    const lines = [frame.top("A title far wider than any narrow pane"), frame.row("short"), frame.row("x".repeat(80), { selected: true }), frame.rule(), frame.rule("a rule label longer than the pane"), frame.bottom()];
    for (const line of lines) assert.equal(visibleWidth(plain(line)), width, `${width}: ${plain(line)}`);
  }
});

test("the frame is closed and rounded, the title is accented and a selected row has the selected background", () => {
  const frame = paneFrame(20, theme);
  assert.equal(plain(frame.top("Title")), "╭─ Title ──────────╮");
  assert.equal(plain(frame.rule("lines 1-3/9")), "├─ lines 1-3/9 ────┤");
  assert.equal(plain(frame.bottom()), "╰──────────────────╯");
  assert.match(frame.top("Title"), /<accent>Title<\/>/);
  assert.match(frame.row("pick", { selected: true }), /\[selectedBg\]pick +\[\/\]/);
  assert.doesNotMatch(frame.row("pick"), /selectedBg/);
});

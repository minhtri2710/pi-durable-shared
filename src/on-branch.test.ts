import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { onBranch } from "./on-branch.ts";

const say = (session: SessionManager, content: string) => session.appendMessage({ role: "user", content, timestamp: Date.now() });

test("a launch stays on its branch through growth and compaction, is off it before the launch point and back on it after", () => {
  const session = SessionManager.inMemory("/project");
  assert.equal(onBranch(session, session.getLeafId()), true, "launched before the first entry");
  const before = say(session, "first"), anchor = say(session, "launch");
  assert.equal(onBranch(session, anchor), true);
  const later = say(session, "later");
  assert.equal(onBranch(session, anchor), true, "the conversation grew");
  session.appendCompaction("summary", later, 100);
  assert.ok(!session.buildContextEntries().some((entry) => entry.id === anchor), "compacted out of the model's context");
  assert.equal(onBranch(session, anchor), true);
  const tip = session.getLeafId()!;

  session.branch(before);
  assert.equal(onBranch(session, anchor), false, "/tree to before the launch");
  say(session, "another way");
  assert.equal(onBranch(session, anchor), false);
  session.branchWithSummary(before, "what the other way did");
  assert.equal(onBranch(session, anchor), false, "a branch summary does not bring the launch back");
  session.resetLeaf();
  assert.equal(onBranch(session, anchor), false, "/tree to before the first entry");

  session.branch(tip);
  assert.equal(onBranch(session, anchor), true);
  session.branchWithSummary(anchor, "what came after");
  assert.equal(onBranch(session, anchor), true, "a summary on top of the launch point");
  assert.equal(onBranch(session, "unknown"), true, "an anchor of another session holds nothing back");
});

test("a reopened session is on the branch its last written entry is on", () => {
  const dir = mkdtempSync(join(tmpdir(), "on-branch-"));
  try {
    const session = SessionManager.create(dir, dir);
    const before = say(session, "first"), anchor = say(session, "launch");
    const reopen = () => SessionManager.open(session.getSessionFile()!, dir);
    assert.equal(onBranch(reopen(), anchor), true);
    session.branch(before);
    assert.equal(onBranch(reopen(), anchor), true, "a /tree with nothing written since is not saved");
    say(session, "another way");
    assert.equal(onBranch(reopen(), anchor), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

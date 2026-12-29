import assert from "node:assert/strict";
import test from "node:test";
import { run } from "./command.ts";

test("run decodes multi-byte UTF-8 characters split across stdout chunks without replacement characters", async () => {
  const script = [
    "const buf = Buffer.from([0xf0, 0x9f, 0x9a, 0x80, 0xf0, 0x9f, 0x9a, 0x80, 0x0a]);",
    "process.stdout.write(buf.subarray(0, 2));",
    "setTimeout(() => {",
    "  process.stdout.write(buf.subarray(2, 6));",
    "  setTimeout(() => process.stdout.write(buf.subarray(6)), 10);",
    "}, 10);",
  ].join("\n");
  const expected = "\u{1F680}\u{1F680}\n";
  const tailMode = await run(process.execPath, ["-e", script], { cwd: process.cwd(), timeoutMs: 5_000 });
  assert.equal(tailMode.code, 0, tailMode.output);
  assert.equal(tailMode.output, expected);
  const headMode = await run(process.execPath, ["-e", script], { cwd: process.cwd(), timeoutMs: 5_000, maxBytes: 1024 });
  assert.equal(headMode.code, 0, headMode.output);
  assert.equal(headMode.output, expected);
});

test("the kept end of the output starts between characters, not inside one", async () => {
  const script = 'const text = "\\u{1F600}".repeat(3000) + "x"; process.stdout.write(text); process.stderr.write(text);';
  const result = await run(process.execPath, ["-e", script], { cwd: process.cwd(), timeoutMs: 30_000, maxBytes: 20_000 });
  assert.doesNotMatch(result.stderr!, /\p{Surrogate}/u);
  assert.equal(result.stderr!.at(-1), "x");
  const both = await run(process.execPath, ["-e", script], { cwd: process.cwd(), timeoutMs: 30_000 });
  assert.doesNotMatch(both.output, /\p{Surrogate}/u);
});

test("run with maxBytes keeps stdout clean and captures a bounded stderr tail separately", async () => {
  const script = 'process.stdout.write("stdout-only\\n"); process.stderr.write("x".repeat(5000) + "ERR_TAIL"); process.exit(2);';
  const result = await run(process.execPath, ["-e", script], { cwd: process.cwd(), timeoutMs: 5_000, maxBytes: 1024 });
  assert.equal(result.code, 2, result.stderr);
  assert.equal(result.output, "stdout-only\n");
  assert.equal(result.stderr?.length, 4000);
  assert.match(result.stderr!, /ERR_TAIL$/);
});

test("a timeout ends the run although a process that left the group holds the output", async () => {
  const script = 'const child = require("node:child_process").spawn("sleep", ["15"], { detached: true, stdio: ["ignore", "inherit", "inherit"] }); child.unref(); console.log(child.pid);';
  const started = Date.now();
  const timed = await run(process.execPath, ["-e", script], { cwd: process.cwd(), timeoutMs: 1_000 });
  process.kill(Number(timed.output));
  assert.equal(timed.timedOut, true);
  assert.ok(Date.now() - started < 10_000);
});

test("a program ended by a signal resolves with 128 + that signal", async () => {
  assert.equal((await run("/bin/sh", ["-c", "kill -SEGV $$"], { cwd: process.cwd(), timeoutMs: 5_000 })).code, 139);
});

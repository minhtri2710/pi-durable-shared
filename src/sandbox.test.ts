import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runConfined } from "./sandbox.ts";

async function box() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sandbox-")));
  const work = join(root, "work"), scratch = join(root, "scratch");
  await mkdir(work); await mkdir(join(scratch, "home"), { recursive: true }); await mkdir(join(scratch, "tmp"));
  return { root, work, scratch, done: () => rm(root, { recursive: true, force: true }) };
}

test("a confined command works in its workspace but cannot write outside it or its .git, read home secrets or the environment, or connect unless allowed", async () => {
  const b = await box();
  const server = createServer((socket) => socket.end("hi")).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const connect = `node -e 'require("net").connect(${(server.address() as any).port}, "127.0.0.1").on("data", () => process.exit(0)).on("error", () => process.exit(7))'`;
  const key = join(b.root, "home", ".ssh", "id"), outside = join(b.root, "out.txt");
  await mkdir(join(b.root, "home", ".ssh"), { recursive: true });
  await writeFile(key, "PRIVATE");
  process.env.FAKE_TOKEN = "secret";
  try {
    const run = (command: string, network = false) => runConfined(command, { work: b.work, scratch: b.scratch, network }, { timeoutMs: 20_000 });
    execFileSync("git", ["init", "-q"], { cwd: b.work });
    assert.equal((await run("git status --short && node -e 'require(\"fs\").writeFileSync(\"a\", \"1\")' && echo x > $TMPDIR/t")).code, 0);
    for (const command of [`echo x > ${outside}`, `cat ${key}`, "git config core.fsmonitor x", connect]) assert.notEqual((await run(command)).code, 0, command);
    assert.equal((await run('test -z "$FAKE_TOKEN"')).code, 0);
    assert.equal((await run(connect, true)).code, 0, "network: true connects");
    assert.equal(existsSync(outside), false);
  } finally { server.close(); delete process.env.FAKE_TOKEN; await b.done(); }
});

test("where commands cannot be confined they are refused, never run unconfined", async () => {
  const b = await box();
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "linux" });
  try {
    await assert.rejects(runConfined("touch ran", { work: b.work, scratch: b.scratch, network: false }, { timeoutMs: 5000 }), /refused, not run unconfined/);
    assert.equal(existsSync(join(b.work, "ran")), false);
  } finally { Object.defineProperty(process, "platform", platform); await b.done(); }
});

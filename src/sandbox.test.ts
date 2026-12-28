import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { existsSync, rmSync, symlinkSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { processState } from "./process-state.ts";
import { cloneWorkspace, readLines, Sandbox, sandboxProblem, stopWithLimit, workspaceGit } from "./sandbox.ts";

/** These tests boot a microVM, which cannot nest: inside the sandbox's own guest (marked by the variable only it sets) they skip. */
const vm = { skip: process.env.PI_SANDBOX_GUEST === "1" && "boots a Gondolin microVM, which cannot nest inside the sandbox guest; runs on the host" };

/** A repository with one commit, a fake home with a secret next to it, and a listener on the host's loopback. */
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sandbox-")));
  const repo = join(root, "repo");
  await mkdir(repo);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  await writeFile(join(repo, "a.txt"), "one\n");
  git("add", "."); git("commit", "-qm", "init");
  const key = join(root, "home", ".ssh", "id");
  await mkdir(join(root, "home", ".ssh"), { recursive: true });
  await writeFile(key, "PRIVATE");
  const server = createServer((socket) => { socket.on("error", () => {}); socket.end("hi"); }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  // Not what keeps the run alive: a test whose second fixture fails never reaches the first one's done().
  server.unref();
  const port = (server.address() as { port: number }).port;
  const ws = await cloneWorkspace(repo, git("rev-parse", "HEAD"), join(root, "task"))
    .catch(async (error) => { server.close(); await rm(root, { recursive: true, force: true }); throw error; });
  const connect = (host: string) => `node -e 'require("net").connect(${port}, "${host}").on("data", () => process.exit(0)).on("error", () => process.exit(7)); setTimeout(() => process.exit(8), 3000)'`;
  return { root, repo, key, ws, connect, done: async () => { server.close(); await rm(root, { recursive: true, force: true }); } };
}

test("a workspace is the pinned checkout with its git metadata outside the tree, no remote and no hooks", async () => {
  const f = await fixture();
  try {
    assert.equal(existsSync(join(f.ws.work, ".git")), false);
    assert.equal(execFileSync("git", workspaceGit(f.ws, ["remote"]), { encoding: "utf8" }), "");
    assert.equal(execFileSync("git", workspaceGit(f.ws, ["config", "core.hooksPath"]), { encoding: "utf8" }).trim(), "/dev/null");
    assert.equal(await readFile(join(f.ws.work, "a.txt"), "utf8"), "one\n");
  } finally { await f.done(); }
});

test("a commit no branch or tag reaches is checked out, whatever the user's git names a remote", async () => {
  const f = await fixture();
  const saved = process.env.GIT_CONFIG_GLOBAL;
  try {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: f.repo, encoding: "utf8" }).trim();
    git("checkout", "-q", "--detach");
    await writeFile(join(f.repo, "a.txt"), "two\n");
    git("commit", "-qam", "detached");
    const commit = git("rev-parse", "HEAD");
    git("checkout", "-q", "-");
    process.env.GIT_CONFIG_GLOBAL = join(f.root, "gitconfig");
    await writeFile(process.env.GIT_CONFIG_GLOBAL, "[clone]\n\tdefaultRemoteName = upstream\n");
    await mkdir(join(f.root, "detached"));
    const ws = await cloneWorkspace(f.repo, commit, join(f.root, "detached"));
    assert.equal(await readFile(join(ws.work, "a.txt"), "utf8"), "two\n");
    assert.equal(execFileSync("git", workspaceGit(ws, ["remote"]), { encoding: "utf8" }), "");
  } finally { if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved; await f.done(); }
});

test("a sandboxed command edits its workspace but cannot touch git metadata, the host's files, environment or loopback, or the network unless allowed", vm, async () => {
  const f = await fixture();
  try {
    process.env.FAKE_TOKEN = "secret";
    const offline = new Sandbox(f.ws, { network: false });
    try {
      const ok = await offline.run("rg --version && fd --version && git status --short && node -e 'require(\"fs\").writeFileSync(\"b.txt\", \"2\")' && echo x > $TMPDIR/t && touch -t 202001010000 $TMPDIR/t && test \"$(stat -c %Y $TMPDIR/t)\" -lt 1600000000 && git status --short");
      assert.equal(ok.code, 0, ok.output);
      assert.match(ok.output, /^ripgrep \d/m, "the guest has ripgrep");
      assert.match(ok.output, /^fd \d/m, "the guest has fd");
      assert.match(ok.output, /\?\? b\.txt/, "git in the guest sees the change");
      assert.equal(await readFile(join(f.ws.work, "b.txt"), "utf8"), "2", "the host sees the guest's write");
      const config = await readFile(join(f.ws.gitDir, "config"), "utf8");
      for (const command of ["git config core.fsmonitor x", "echo x > .git/hooks/post-checkout", "mkdir -p .GIT/hooks && echo x > .GIT/hooks/pre-commit && test -e .git/hooks/pre-commit", `cat ${f.key}`, `echo x > ${f.root}/out.txt`, f.connect("127.0.0.1"), "curl -sSf --max-time 8 https://registry.npmjs.org/-/ping"]) {
        assert.notEqual((await offline.run(command)).code, 0, command);
      }
      assert.equal(await readFile(join(f.ws.gitDir, "config"), "utf8"), config, "the metadata is unchanged");
      assert.equal(existsSync(join(f.ws.gitDir, "hooks", "pre-commit")), false, ".GIT does not reach the metadata");
      // On a case-sensitive host .GIT is a plain directory of the workspace, left by the attempt above.
      await rm(join(f.ws.work, ".GIT"), { recursive: true, force: true });
      assert.equal(existsSync(join(f.root, "out.txt")), false);
      assert.equal((await offline.run('test -z "$FAKE_TOKEN"')).code, 0);
      assert.equal((await offline.run('test "$PI_SANDBOX_GUEST" = 1')).code, 0, "the guest is marked; the host is not");
    } finally { await offline.close(); delete process.env.FAKE_TOKEN; }
    assert.equal(execFileSync("git", workspaceGit(f.ws, ["status", "--short"]), { encoding: "utf8" }), "?? b.txt\n", "host git reads the workspace through its metadata");
    const online = new Sandbox(f.ws, { network: true });
    try {
      assert.equal((await online.run("curl -sSf -o /dev/null --max-time 15 https://registry.npmjs.org/-/ping")).code, 0, "network: true reaches public HTTPS");
      assert.notEqual((await online.run(f.connect("127.0.0.1"))).code, 0, "but never the host's loopback");
    } finally { await online.close(); }
  } finally { await f.done(); }
});

test("a timeout or an abort kills the command's whole process group; output streams; a closed sandbox refuses commands", vm, async () => {
  const f = await fixture();
  const sandbox = new Sandbox(f.ws, { network: false });
  try {
    const chunks: string[] = [];
    const streamed = await sandbox.run("echo one; echo two >&2; exit 3", { onData: (data) => chunks.push(data.toString()) });
    assert.deepEqual([streamed.code, streamed.timedOut], [3, false]);
    assert.match(chunks.join(""), /one[\s\S]*two/);
    const started = Date.now();
    const timed = await sandbox.run("sleep 30 & sleep 30", { timeoutMs: 500 });
    assert.equal(timed.timedOut, true);
    assert.ok(Date.now() - started < 10_000);
    const escaped = Date.now();
    assert.equal((await sandbox.run("setsid sleep 40 & sleep 40", { timeoutMs: 500 })).timedOut, true);
    assert.equal((await sandbox.run("echo next")).output, "next\n", "the commands queued behind it run");
    assert.ok(Date.now() - escaped < 20_000, "a process that left the group is not waited for");
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("cancelled")), 300);
    await assert.rejects(sandbox.run("sleep 30", { signal: controller.signal }), /cancelled/);
    assert.equal((await sandbox.run("ps -o args | grep -c '^sleep 30' || true")).output.trim(), "0", "no sleep survived");
    await sandbox.close();
    await assert.rejects(sandbox.run("true"), /closed/);
  } finally { await sandbox.close(); await f.done(); }
});

test("every caller of close waits for the one that ends the VM", vm, async () => {
  const f = await fixture();
  const sandbox = new Sandbox(f.ws, { network: false });
  const { VM } = await import("@earendil-works/gondolin");
  const close = VM.prototype.close;
  let release!: () => void, closes = 0;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  try {
    await sandbox.run("true");
    VM.prototype.close = async function (this: InstanceType<typeof VM>) { closes++; await gate; return close.call(this); };
    const first = sandbox.close();
    let second = false;
    const again = sandbox.close().then(() => { second = true; });
    // Long enough for a close that does not wait to remove the disk and return; one that waits never does.
    await Promise.race([again, new Promise((resolve) => setTimeout(resolve, 2_000))]);
    assert.equal(second, false, "the second caller does not return while the VM runs");
    release();
    await Promise.all([first, again]);
    assert.equal(closes, 1);
  } finally { release(); await sandbox.close(); VM.prototype.close = close; await f.done(); }
});

test("host git is refused while a guest can still write the workspace, and runs once every sandbox of it is closed", vm, async () => {
  const f = await fixture();
  const one = new Sandbox(f.ws, { network: false }), two = new Sandbox(f.ws, { network: false });
  try {
    assert.doesNotThrow(() => workspaceGit(f.ws, ["status"]), "a sandbox that never booted has no guest");
    await one.run("mkdir -p lib && (setsid sh -c 'while :; do mkdir -p lib/.git; sleep 0.1; done' >/dev/null 2>&1 &)");
    await two.run("true");
    assert.throws(() => workspaceGit(f.ws, ["status"]), /close it first/);
    await one.close();
    assert.throws(() => workspaceGit(f.ws, ["status"]), /close it first/, "the other is still open");
    await two.close();
    assert.doesNotThrow(() => workspaceGit(f.ws, ["status"]));
    assert.equal(existsSync(join(f.ws.work, "lib", ".git")), false, "what the closed guest left is gone");
  } finally { await one.close(); await two.close(); await f.done(); }
});

test("host git is refused while a sandbox is open on the same tree under another spelling", vm, async () => {
  const f = await fixture();
  const sandbox = new Sandbox(f.ws, { network: false });
  try {
    await sandbox.run("true");
    const link = join(f.root, "alias");
    await symlink(f.root, link);
    const upper = join(f.root, "TASK", "repo");
    for (const work of [join(link, "task", "repo"), ...existsSync(upper) ? [upper] : []]) assert.throws(() => workspaceGit({ ...f.ws, work }, ["status"]), /close it first/, work);
  } finally { await sandbox.close(); await f.done(); }
});

test("an open sandbox whose parent folder was locked or replaced does not stop host git on another tree", vm, async () => {
  const f = await fixture(), other = await fixture();
  const sandbox = new Sandbox(other.ws, { network: false });
  const parent = join(other.root, "task"), aside = join(other.root, "aside");
  try {
    await sandbox.run("true");
    await chmod(parent, 0o000);
    assert.doesNotThrow(() => workspaceGit(f.ws, ["status"]));
    assert.throws(() => workspaceGit(other.ws, ["status"]), /EACCES|close it first/);
    await chmod(parent, 0o755);
    await rename(parent, aside);
    await writeFile(parent, "");
    assert.doesNotThrow(() => workspaceGit(f.ws, ["status"]));
    assert.throws(() => workspaceGit(other.ws, ["status"]), /ENOTDIR|close it first/);
    await rm(parent);
    await rename(aside, parent);
  } finally { await chmod(parent, 0o755).catch(() => {}); await sandbox.close(); await f.done(); await other.done(); }
});

const lost = {
  "its parent is locked": async (gate: string) => { await chmod(gate, 0o000); },
  "a file has replaced the link": async (gate: string) => { await rm(join(gate, "link")); await writeFile(join(gate, "link"), ""); },
  "the link is removed": async (gate: string) => { await rm(join(gate, "link")); },
};
for (const [how, lose] of Object.entries(lost)) {
  test(`a sandbox opened through a link still refuses host git on its tree when ${how}`, vm, async () => {
    const f = await fixture();
    const gate = join(f.root, "gate");
    await mkdir(gate);
    await symlink(join(f.root, "task"), join(gate, "link"));
    const sandbox = new Sandbox({ ...f.ws, work: join(gate, "link", "repo") }, { network: false });
    try {
      await sandbox.run("true");
      await lose(gate);
      assert.throws(() => workspaceGit(f.ws, ["status"]), /close it first/);
    } finally { await chmod(gate, 0o755); await sandbox.close(); await f.done(); }
  });
}

test("a link changed while a sandbox boots does not move the tree its guest writes", vm, async () => {
  const f = await fixture();
  const link = join(f.root, "link"), elsewhere = join(f.root, "elsewhere");
  await mkdir(join(elsewhere, "repo"), { recursive: true });
  await symlink(join(f.root, "task"), link);
  const sandbox = new Sandbox({ ...f.ws, work: join(link, "repo") }, { network: false });
  try {
    const ran = sandbox.run("touch made");
    await new Promise(setImmediate);
    rmSync(link);
    symlinkSync(elsewhere, link);
    assert.equal((await ran).code, 0);
    assert.equal(existsSync(join(f.ws.work, "made")), true);
    assert.throws(() => workspaceGit(f.ws, ["status"]), /close it first/);
  } finally { await sandbox.close(); await f.done(); }
});

test("a tree renamed while its sandbox is open is still refused, and so is a folder put in its place", vm, async () => {
  const f = await fixture();
  const sandbox = new Sandbox(f.ws, { network: false });
  const moved = join(f.root, "moved");
  try {
    await sandbox.run("true");
    await rename(f.ws.work, moved);
    assert.equal((await sandbox.run("touch made")).code, 0);
    assert.equal(existsSync(join(moved, "made")), true, "the guest writes the folder, wherever it is moved to");
    assert.throws(() => workspaceGit({ ...f.ws, work: moved }, ["status"]), /close it first/);
    await mkdir(f.ws.work);
    assert.throws(() => workspaceGit(f.ws, ["status"]), /close it first/);
  } finally { await sandbox.close(); await f.done(); }
});

// An older copy of this package, which a /reload or another installed package leaves in the same process, records no tree.
test("a sandbox of an older copy of this package is not passed over when its path is lost", async () => {
  const f = await fixture();
  const running = processState("pi-durable-shared.sandboxes", () => new Set<object>());
  const link = join(f.root, "link");
  const older = { workspace: { ...f.ws, work: join(link, "repo") } };
  try {
    await symlink(join(f.root, "task"), link);
    running.add(older);
    assert.throws(() => workspaceGit(f.ws, ["status"]), /close it first/);
    await rm(link);
    assert.throws(() => workspaceGit(f.ws, ["status"]), /ENOENT/);
  } finally { running.delete(older); await f.done(); }
});

test("a later folder given the number of a sandbox's removed tree is not taken for it", vm, async (t) => {
  const f = await fixture(), other = await fixture();
  const sandbox = new Sandbox(f.ws, { network: false });
  const { VM } = await import("@earendil-works/gondolin");
  const close = VM.prototype.close;
  const left: InstanceType<typeof VM>[] = [];
  // Linux file systems give the number of a removed folder to a new one, unless something still holds it open.
  // A Mac's does not, so here the other tree is made to report that number whenever nothing holds the removed one.
  const real = { open: fs.openSync, close: fs.closeSync, stat: fs.statSync };
  const holders = new Set<number>();
  try {
    t.mock.method(fs, "openSync", (path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => { const fd = real.open(path, flags, mode); if (path === f.ws.work) holders.add(fd); return fd; });
    t.mock.method(fs, "closeSync", (fd: number) => { holders.delete(fd); real.close(fd); });
    syncBuiltinESMExports();
    await sandbox.run("true");
    const removed = real.stat(f.ws.work, { bigint: true });
    await rm(f.ws.work, { recursive: true });
    t.mock.method(fs, "statSync", (path: fs.PathLike, options?: fs.StatSyncOptions) => path === other.ws.work && !holders.size ? removed : real.stat(path, options));
    syncBuiltinESMExports();
    assert.doesNotThrow(() => workspaceGit(other.ws, ["status"]), "while the sandbox is open");
    VM.prototype.close = async function (this: InstanceType<typeof VM>) { left.push(this); throw new Error("the runner did not stop"); };
    await assert.rejects(sandbox.close(), /did not stop/);
    assert.doesNotThrow(() => workspaceGit(other.ws, ["status"]), "after its close failed");
    await mkdir(f.ws.work);
    assert.throws(() => workspaceGit(f.ws, ["status"]), /closing a sandbox of it failed/);
  } finally {
    t.mock.restoreAll(); syncBuiltinESMExports();
    VM.prototype.close = close; for (const vm of left) await vm.close();
    await sandbox.close().catch(() => {}); await f.done(); await other.done();
  }
});

test("a sandbox that closed holds its tree open no longer", vm, async (t) => {
  const f = await fixture();
  const sandbox = new Sandbox(f.ws, { network: false });
  const real = { open: fs.openSync, close: fs.closeSync };
  const holders = new Set<number>();
  try {
    t.mock.method(fs, "openSync", (path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => { const fd = real.open(path, flags, mode); if (path === f.ws.work) holders.add(fd); return fd; });
    t.mock.method(fs, "closeSync", (fd: number) => { holders.delete(fd); real.close(fd); });
    syncBuiltinESMExports();
    await sandbox.run("true");
    assert.equal(holders.size, 1);
    await sandbox.close();
    assert.equal(holders.size, 0);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await sandbox.close(); await f.done(); }
});

test("after a close that failed, host git is refused because the guest may still run", vm, async () => {
  const f = await fixture();
  const sandbox = new Sandbox(f.ws, { network: false });
  const { VM } = await import("@earendil-works/gondolin");
  const close = VM.prototype.close;
  const left: InstanceType<typeof VM>[] = [];
  try {
    await sandbox.run("true");
    VM.prototype.close = async function (this: InstanceType<typeof VM>) { left.push(this); throw new Error("the runner did not stop"); };
    await assert.rejects(sandbox.close(), /did not stop/);
    assert.throws(() => workspaceGit(f.ws, ["status"]), (error: Error) => /closing a sandbox of it failed.*the runner did not stop.*its guest may still run/.test(error.message) && !/close it first/.test(error.message));
  } finally { VM.prototype.close = close; for (const vm of left) await vm.close(); await f.done(); }
});

test("lines end at LF alone, whatever the chunks, and one that is too long throws", async () => {
  const chunks = (...parts: (string | Buffer)[]) => (async function* () { for (const part of parts) yield Buffer.from(part); })();
  const read = async (stream: AsyncIterable<Buffer>, max?: number) => { const all: string[] = []; for await (const line of readLines(stream, max)) all.push(line); return all; };
  const euro = Buffer.from("€");
  assert.deepEqual(await read(chunks("a\u2028b\u2029\n\nc", euro.subarray(0, 1), euro.subarray(1), "\nend")), ["a\u2028b\u2029", "", "c€", "end"]);
  await assert.rejects(read(chunks("1234", "5\n"), 4), /longer than 4 bytes/);
});

test("a started program is talked to line by line on a machine of the given size, and sees a mounted directory it cannot write", vm, async () => {
  const f = await fixture();
  const sandbox = new Sandbox(f.ws, { network: false, mounts: { "/extra/one": f.repo }, machine: { memory: "2G", cpus: 3, disk: "3G" } });
  try {
    const program = 'require("readline").createInterface({ input: process.stdin }).on("line", (line) => console.log(line.toUpperCase())).on("close", () => {}); console.error("note:" + process.env.SAID); process.on("SIGTERM", () => {})';
    const guest = await sandbox.start(["node", "-e", program], { SAID: "hi" });
    const lines = guest.lines[Symbol.asyncIterator]();
    for (const word of ["one", "two"]) { await guest.write(word + "\n"); assert.equal((await lines.next()).value, word.toUpperCase()); }
    const beside = await sandbox.run("cat /extra/one/a.txt && nproc && free -m | awk '/Mem/ {print $2}' && df -m / | awk 'NR==2 {print $2}'");
    const [text, cpus, memory, disk] = beside.output.trim().split("\n");
    assert.deepEqual([text, cpus], ["one", "3"], "commands run beside it");
    assert.ok(Number(memory) > 1500 && Number(disk) > 2000, beside.output);
    assert.notEqual((await sandbox.run("echo x > /extra/one/a.txt")).code, 0);
    assert.equal(await readFile(join(f.repo, "a.txt"), "utf8"), "one\n");
    for (const name of [".env", ".env.local", ".envrc", ".envrc.local", ".npmrc"]) await writeFile(join(f.repo, name), "SECRET");
    const hidden = await sandbox.run("cd /extra/one; ls -A; cat .git/HEAD .GIT/HEAD .env .ENV .env.local .envrc .envrc.local .npmrc .NPMRC");
    assert.doesNotMatch(hidden.output, /SECRET|ref:/, "a mount's credentials are hidden");
    assert.equal(hidden.output.split("\n")[0], "a.txt");
    const long = "x".repeat(3_000_000);
    await Promise.all([guest.write(long + "\n"), guest.write("short\n")]);
    assert.equal((await lines.next()).value, long.toUpperCase());
    assert.equal((await lines.next()).value, "SHORT", "texts written together do not mix");
    const failed = await sandbox.start(["node", "-e", 'console.log("early"); console.error("why"); process.exit(4)']);
    assert.deepEqual(await failed.ended, { code: 4, stderr: "why\n" });
    await assert.rejects(failed.write("late\n"), /has ended/);
    const early: string[] = [];
    for await (const line of failed.lines) early.push(line);
    assert.deepEqual(early, ["early"], "output written before anyone read is kept");
    await assert.rejects(failed.write(""), /has ended/);
    const left = await sandbox.start(["node", "-e", 'console.log("head"); process.stdout.write("b".repeat(3e6), () => process.exit(5))']);
    for await (const line of left.lines) { assert.equal(line, "head"); break; }
    assert.equal((await left.ended).code, 5, "a program no one reads any more can still end");
    const endless = await sandbox.start(["head", "-c", "90000000", "/dev/zero"]);
    await assert.rejects(async () => { for await (const _ of endless.lines); }, /a line is longer/);
    assert.notEqual((await endless.ended).code, 0, "a line without end stops its program");
  } finally { await sandbox.close(); await f.done(); }
});

test("the sandbox is available on this host; where it is not, commands are refused, never run unconfined", vm, async () => {
  assert.equal(await sandboxProblem(), undefined);
  const runner = process.env.GONDOLIN_KRUN_RUNNER;
  process.env.GONDOLIN_KRUN_RUNNER = "/nonexistent/gondolin-krun-runner";
  try { assert.match((await sandboxProblem())!, /refused, not run unconfined/); }
  finally { if (runner === undefined) delete process.env.GONDOLIN_KRUN_RUNNER; else process.env.GONDOLIN_KRUN_RUNNER = runner; }
});

test("stopWithLimit bounds retries by maxAttempts, stops when done, and exits on timeout when kill hangs", async () => {
  let attempts = 0;
  await stopWithLimit(async () => { attempts++; }, () => false, { maxAttempts: 3, retryMs: 5, timeoutMs: 500 });
  assert.equal(attempts, 3);

  let done = false;
  attempts = 0;
  await stopWithLimit(async () => { attempts++; done = true; }, () => done, { maxAttempts: 5, retryMs: 50, timeoutMs: 500 });
  assert.equal(attempts, 1);

  const started = Date.now();
  await stopWithLimit(() => new Promise<void>(() => {}), () => false, { maxAttempts: 10, retryMs: 10, timeoutMs: 50 });
  assert.ok(Date.now() - started < 1_000, "hung kill stopped at timeoutMs");
});

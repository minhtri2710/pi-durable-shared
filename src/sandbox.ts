import { type BigIntStats, chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { VM, VMOptions } from "@earendil-works/gondolin";
import { type Exec, git } from "./command.ts";
import { processState } from "./process-state.ts";

/** Loaded on first boot: Gondolin takes about 65 ms to load, and extensions import this module at startup for its helpers. */
const gondolin = () => import("@earendil-works/gondolin");

const IMAGE = "alpine-base:latest";
/** The Alpine packages added to the guest image; the cached disk is named after them, so changing the list builds a new one. */
const PACKAGES = ["git", "ripgrep", "fd"];
const TAIL = 4000;
const MAX_LINE_BYTES = 64 * 1024 * 1024;
const WRITE_BYTES = 256 * 1024;
/** Files of a mounted directory that may hold credentials: the guest does not see them. In any case, as a Mac's disk opens `.ENV` for `.env`. */
const PRIVATE = /(^|\/)(\.git|\.npmrc|\.env(rc)?(\.[^/]*)?)(\/|$)/iu;
const GUEST_WORK = "/workspace";
/**
 * In every guest command's environment and never on the host, so a test can tell it runs inside the sandbox, where no
 * microVM can boot within the microVM. Only the guest has it: on a host whose sandbox is broken every test still runs.
 */
const GUEST_MARKER = "PI_SANDBOX_GUEST";
/**
 * The guest's environment: none of the host's; HOME in the scratch mount; git trusts the host-owned mounts. TMPDIR and
 * npm's cache are on the guest's own tmpfs /tmp, where a rename over an existing file is atomic (see Sandbox). npm opens
 * at most 4 sockets and retries a fetch 5 times from 20 s on: with npm's default 15 sockets, writes to the mounts
 * stalled Gondolin 0.14.0's user-space network until fetches timed out ("Exit handler never called"; 3 of 6 installs
 * failed, none of 6 with these settings). Remove once installs pass without them; not tried on 0.15.0.
 */
const ENV = {
  HOME: "/scratch/home",
  TMPDIR: "/tmp",
  npm_config_cache: "/tmp/npm-cache",
  npm_config_maxsockets: "4",
  npm_config_fetch_retries: "5",
  npm_config_fetch_retry_mintimeout: "20000",
  npm_config_fetch_retry_maxtimeout: "120000",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "safe.directory",
  GIT_CONFIG_VALUE_0: "*",
  [GUEST_MARKER]: "1"
};

/**
 * A task's files on the host: `work` the checkout the agent edits, `gitDir` its repository metadata kept outside
 * `work` (so no path in `work`, not even a case or Unicode alias of .git, reaches it), `scratch` holding home/.
 */
export type Workspace = { work: string; gitDir: string; scratch: string };

/** The sandboxes booted and not yet closed: their guests can write their workspaces. */
const running = processState("pi-durable-shared.sandboxes", () => new Set<Sandbox>());

/** The folders in `dir`; a link to a folder is not one. */
const folders = (dir: string) => readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => join(dir, entry.name));

/** Gives the owner of `path`, which is no link, the permissions `bits` that the host needs: a guest can leave any mode. */
function allow(path: string, bits: number) {
  const { mode } = lstatSync(path);
  // A mode that cannot be changed is left: what then cannot be read or removed says so itself.
  if ((mode & bits) !== bits) try { chmodSync(path, (mode & 0o7777) | bits); } catch {}
}

/** Lets the folder `dir` and every folder under it be listed and removed from. */
function openFolders(dir: string) {
  allow(dir, 0o700);
  for (const folder of folders(dir)) openFolders(folder);
}

/**
 * Removes every `.git` in the tree under `dir`, following no link. Each is named as git itself opens it, so whatever
 * spelling the disk takes for that name goes too. A folder that cannot be listed is searched as well, as git can still
 * pass through it, so its owner permissions are restored and stay. With `readFiles`, so is each file's read permission.
 */
function removeRepositories(dir: string, readFiles: boolean) {
  allow(dir, 0o700);
  const repository = join(dir, ".git");
  if (lstatSync(repository, { throwIfNoEntry: false })?.isDirectory()) openFolders(repository);
  rmSync(repository, { recursive: true, force: true });
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) removeRepositories(join(dir, entry.name), readFiles);
    else if (readFiles && entry.isFile()) allow(join(dir, entry.name), 0o400);
  }
}

/** `path` as the disk spells it, through every link; what is not there yet keeps its name under what its parent is. */
function realOf(path: string): string {
  try { return realpathSync.native(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const full = resolve(path);
    return dirname(full) === full ? full : join(realOf(dirname(full)), basename(full));
  }
}

/** Which folder is at `path`, the same one after a rename; undefined when none is. */
function folderAt(path: string) {
  const found = statSync(path, { bigint: true, throwIfNoEntry: false });
  return found && folderId(found);
}

const folderId = ({ dev, ino }: BigIntStats) => `${dev}:${ino}`;

/**
 * Arguments that run host git on `ws` with its metadata named explicitly. Call it for each git command, right before
 * running it: git enters a repository nested in the edited tree (a submodule's path is enough) and runs what its
 * configuration says, so this first removes every `.git` there. It throws while a sandbox of `ws` is booted and not
 * closed, whose guest could make one again, and for a `gitDir` inside the tree, which the removal would destroy.
 */
export function workspaceGit(ws: Workspace, args: string[]) {
  const work = realOf(ws.work);
  const folder = folderAt(work);
  // By path, for another folder put where the tree was; by folder, as the guest goes on writing a tree that is moved.
  // An older copy of this package records neither: then its path must still resolve, or host git stops.
  const open = [...running].filter((sandbox) => (sandbox.tree ?? realpathSync.native(sandbox.workspace.work)) === work
    || (folder !== undefined && sandbox.folder === folder));
  const failed = open.find((sandbox) => sandbox.closeFailure !== undefined);
  if (failed) throw new Error(`host git cannot run on ${ws.work}: closing a sandbox of it failed (${failed.closeFailure}), so its guest may still run`);
  if (open.length) throw new Error(`host git cannot run on ${ws.work} while a sandbox of it is open: close it first`);
  const metadata = relative(work, realOf(ws.gitDir));
  if (metadata !== ".." && !metadata.startsWith(`..${sep}`)) throw new Error(`host git needs the git metadata of ${ws.work} outside it, not in ${ws.gitDir}`);
  if (!existsSync(work)) throw new Error(`host git cannot run on ${ws.work}: there is no folder there`);
  try { removeRepositories(work, args[0] === "add"); }
  catch (error) { throw new Error(`host git cannot run on ${ws.work}: a nested repository could not be removed, or a folder searched for one (${(error as Error).message})`, { cause: error }); }
  return [`--git-dir=${ws.gitDir}`, `--work-tree=${ws.work}`, ...args];
}

/** A fresh workspace in `dir`: `repo` checked out at `commit`, without remote, hooks or the metadata in the tree. */
export async function cloneWorkspace(repo: string, commit: string, dir: string, signal?: AbortSignal): Promise<Workspace> {
  const ws = { work: join(dir, "repo"), gitDir: join(dir, "repo.git"), scratch: join(dir, "scratch") };
  await mkdir(join(ws.scratch, "home"), { recursive: true });
  await git(dir, ["-c", "core.hooksPath=/dev/null", "clone", "--quiet", "--origin", "origin", "--no-local", "--no-checkout", `--separate-git-dir=${ws.gitDir}`, repo, ws.work], signal);
  await rm(join(ws.work, ".git"));
  await git(dir, workspaceGit(ws, ["config", "core.hooksPath", "/dev/null"]), signal);
  // A clone brings only what branches and tags reach. Protocol 2, git's default, serves any commit the repository has.
  await git(dir, workspaceGit(ws, ["cat-file", "-e", `${commit}^{commit}`]), signal)
    .catch(() => git(dir, ["-c", "protocol.version=2", ...workspaceGit(ws, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", commit])], signal));
  await git(dir, workspaceGit(ws, ["remote", "remove", "origin"]), signal);
  await git(dir, workspaceGit(ws, ["checkout", "--quiet", "--detach", commit]), signal);
  if ((await git(dir, workspaceGit(ws, ["rev-parse", "HEAD"]), signal)).trim() !== commit) throw new Error(`the clone is not at ${commit}`);
  return ws;
}

/** The guest image with PACKAGES added, built once per image build and package list into the user's cache from the image's own package mirror. */
const imageCache = processState("pi-durable-shared.sandbox-image", () => ({
  prepared: undefined as Promise<{ imagePath: string; disk: string }> | undefined,
}));
function guestImage() {
  if (!imageCache.prepared) {
    const pending = (async () => {
      const { createHttpHooks, ensureImageSelector, loadGuestAssets, VM } = await gondolin();
      const image = await ensureImageSelector(IMAGE);
      const dir = join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "pi-durable-shared", "gondolin");
      const disk = join(dir, `${image.buildId ?? "image"}-${PACKAGES.join("-")}.raw`);
      try { await access(disk); return { imagePath: image.assetDir, disk }; } catch {}
      await mkdir(dir, { recursive: true });
      const temp = await mkdtemp(join(dir, "prepare-"));
      try {
        const draft = join(temp, "root.raw");
        await copyFile(loadGuestAssets(image.assetDir).rootfsPath, draft, constants.COPYFILE_FICLONE);
        const vm = await VM.create({
          sandbox: { vmm: "krun", imagePath: image.assetDir, rootDiskPath: draft, rootDiskFormat: "raw" },
          httpHooks: createHttpHooks({ allowedHosts: ["dl-cdn.alpinelinux.org"] }).httpHooks,
          allowWebSockets: false,
          vfs: {},
          sessionLabel: "pi-durable-shared image"
        });
        try {
          const result = await vm.exec(["/bin/sh", "-c", `apk add --no-cache ${PACKAGES.join(" ")} && sync`]);
          if (result.exitCode !== 0) throw new Error(`adding ${PACKAGES.join(", ")} to the guest image failed: ${result.stderr.slice(-500)}`);
        } finally { await vm.close(); }
        await rename(draft, disk);
        return { imagePath: image.assetDir, disk };
      } finally { await rm(temp, { recursive: true, force: true }); }
    })();
    imageCache.prepared = pending;
    pending.catch(() => { if (imageCache.prepared === pending) imageCache.prepared = undefined; });
  }
  return imageCache.prepared;
}

/**
 * The lines of `stream`, ended by LF alone (readline also splits at U+2028, which JSON leaves as it is), read only as
 * fast as they are taken. A line of more than `maxBytes` throws, so one that never ends cannot fill the memory.
 */
export async function* readLines(stream: AsyncIterable<Buffer | string>, maxBytes = MAX_LINE_BYTES): AsyncGenerator<string> {
  // One buffer that doubles, not a list of the pieces: a line sent byte by byte would cost far more than its size.
  let held = Buffer.alloc(0), size = 0;
  const add = (part: Buffer) => {
    if (size + part.length > maxBytes) throw new Error(`a line is longer than ${maxBytes} bytes`);
    if (size + part.length > held.length) { const grown = Buffer.allocUnsafe(Math.max(4096, 2 * (size + part.length))); held.copy(grown, 0, 0, size); held = grown; }
    part.copy(held, size);
    size += part.length;
  };
  const take = () => { const line = held.toString("utf8", 0, size); size = 0; if (held.length > WRITE_BYTES) held = Buffer.alloc(0); return line; };
  for await (const data of stream) {
    const chunk = typeof data === "string" ? Buffer.from(data) : data;
    let from = 0;
    for (let at = chunk.indexOf(10); at >= 0; at = chunk.indexOf(10, from)) { add(chunk.subarray(from, at)); from = at + 1; yield take(); }
    if (from < chunk.length) add(chunk.subarray(from));
  }
  if (size) yield take();
}

/** `mounts` are more host directories the guest sees, by guest path, read-only and without their `.git`, `.npmrc`,
 * `.env` and `.envrc` files. `machine` replaces the guest's defaults: 1 GiB of memory, 2 CPUs and a root disk with
 * little free space. */
export type SandboxOptions = { network: boolean; mounts?: Record<string, string>; machine?: { memory?: string; cpus?: number; disk?: string } };
/** A program `Sandbox.start` runs: `write` feeds its stdin and fails once it has ended, `lines` is its stdout (see {@link readLines}), and `ended` its exit code with the end of its stderr. */
export type GuestProcess = { write: (text: string) => Promise<void>; lines: AsyncIterable<string>; ended: Promise<{ code: number; stderr: string }> };

export type RunOptions = { signal?: AbortSignal; timeoutMs?: number; shell?: string; onData?: (data: Buffer) => void };

export const STOP_MAX_ATTEMPTS = 50;
export const STOP_RETRY_MS = 100;
export const STOP_TIMEOUT_MS = 5_000;

/**
 * Repeats `kill` until `isDone()` returns true, bounded by `maxAttempts` and `timeoutMs`
 * so a stalled VM or hung kill command cannot hang cleanup indefinitely.
 */
export async function stopWithLimit(
  kill: () => PromiseLike<unknown>,
  isDone: () => boolean,
  options: { maxAttempts?: number; retryMs?: number; timeoutMs?: number } = {},
): Promise<void> {
  const maxAttempts = options.maxAttempts ?? STOP_MAX_ATTEMPTS;
  const retryMs = options.retryMs ?? STOP_RETRY_MS;
  const timeoutMs = options.timeoutMs ?? STOP_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<"timeout">((resolve) => {
    deadlineTimer = setTimeout(() => resolve("timeout"), timeoutMs);
    deadlineTimer.unref?.();
  });
  const callKill = () => {
    try { return Promise.resolve(kill()).catch(() => undefined); }
    catch { return Promise.resolve(undefined); }
  };
  try {
    for (let attempt = 0; attempt < maxAttempts && !isDone() && Date.now() < deadline; attempt++) {
      const outcome = await Promise.race([callKill().then(() => "ok" as const), expired]);
      if (outcome === "timeout" || isDone() || attempt + 1 >= maxAttempts) break;
      const waitMs = Math.min(retryMs, Math.max(0, deadline - Date.now()));
      if (waitMs <= 0) break;
      await new Promise<void>((resolve) => {
        const retry = setTimeout(resolve, waitMs);
        retry.unref?.();
      });
    }
  } finally {
    clearTimeout(deadlineTimer);
  }
}

/**
 * One Gondolin microVM for a task's commands, booted on first use from a copy-on-write copy of the guest image. It sees
 * only `work` (at /workspace, writable), `gitDir` (at /workspace/.git, read-only), `scratch` (at /scratch) and
 * `options.mounts` (read-only), none of the host's environment. Its network is Gondolin's user-space stack: with `network`, public HTTP(S) only (no internal
 * addresses, no WebSockets, no other protocols); without it, every request is refused. A process left running by one command lives on in the VM, so commands
 * that must stay offline need a sandbox of their own. Commands run one at a time; a timeout or abort kills the command's
 * process group, and stops waiting after STOP_TIMEOUT_MS for a process that left it. `close` ends the VM and every process in it: call it before host tools read `work`.
 *
 * Commands run as root in the guest: Gondolin 0.15.0's `exec` takes no uid. Root stays inside the VM (the host files it
 * reaches are the mounts above, written as the host user), but it ignores mode bits, so tests of permission refusals skip
 * at uid 0. The mounts are virtiofs with the host's owner and modes, so a guest user with the host user's uid can write
 * them: running commands as that user would let those skips go.
 *
 * Replacing a file by rename is not atomic on /workspace: during a rename over an existing file on Gondolin 0.15.0's
 * mounts, a concurrent reader can get ENOENT. Guest TMPDIR is tmpfs, where it is atomic. Remove this note once the mounts
 * rename atomically.
 */
export class Sandbox {
  #vm: Promise<VM> | undefined;
  #temp: string | undefined;
  #closing: Promise<void> | undefined;
  /** The folder the guest was given as `work`, from boot on: its real path, and which folder on the disk it was. */
  tree: string | undefined;
  folder: string | undefined;
  /** Open on that folder for as long as the sandbox is in `running`: a file system gives a later folder no number still held. */
  #held: number | undefined;
  /** Why `close` could not end the VM, once it has failed. */
  closeFailure: string | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  #ids = 0;
  readonly workspace: Workspace;
  readonly options: SandboxOptions;
  constructor(workspace: Workspace, options: SandboxOptions) { this.workspace = workspace; this.options = options; }

  #boot() {
    return this.#vm ??= (async () => {
      // Recorded once and mounted as recorded: what the path as written leads to can change while the sandbox is open.
      const tree = this.tree = realOf(this.workspace.work);
      // A folder that cannot be opened is compared without being held: host git is then refused too often, not too rarely.
      try { this.#held = openSync(tree, constants.O_RDONLY | constants.O_DIRECTORY); } catch {}
      this.folder = this.#held === undefined ? folderAt(tree) : folderId(fstatSync(this.#held, { bigint: true }));
      running.add(this);
      const { imagePath, disk } = await guestImage();
      const { createHttpHooks, ReadonlyProvider, RealFSProvider, ShadowProvider, VM } = await gondolin();
      this.#temp = await mkdtemp(join(tmpdir(), "pi-sandbox-"));
      const root = join(this.#temp, "root.raw");
      await copyFile(disk, root, constants.COPYFILE_FICLONE);
      const { memory, cpus, disk: size } = this.options.machine ?? {};
      const machine: VMOptions = { ...(memory ? { memory } : {}), ...(cpus ? { cpus } : {}), ...(size ? { rootfs: { size } } : {}) };
      const extra = Object.fromEntries(
        Object.entries(this.options.mounts ?? {}).map(([path, dir]) => [
          path,
          new ReadonlyProvider(
            new ShadowProvider(new RealFSProvider(dir), { shouldShadow: ({ path: file }) => PRIVATE.test(file), denySymlinkBypass: false }))
        ]));
      return await VM.create({
        ...machine,
        sandbox: { vmm: "krun", imagePath, rootDiskPath: root, rootDiskFormat: "raw", rootDiskDeleteOnClose: true },
        // Always the user-space network stack: krun without it lets guest sockets reach the host's loopback (TSI).
        httpHooks: createHttpHooks(this.options.network ? {} : { allowedHosts: [] }).httpHooks,
        allowWebSockets: false,
        dns: { mode: "synthetic" },
        vfs: { mounts: { ...extra, [GUEST_WORK]: new RealFSProvider(tree), [`${GUEST_WORK}/.git`]: new ReadonlyProvider(new RealFSProvider(this.workspace.gitDir)), "/scratch": new RealFSProvider(this.workspace.scratch) } },
        env: ENV,
        sessionLabel: "pi-durable-shared sandbox",
      });
    })();
  }

  /** Runs `shell -c command` (/bin/sh by default) in /workspace; resolves with the exit code and the end of the output. */
  run(command: string, options: RunOptions = {}): Promise<Exec> {
    const task = this.#queue.then(() => this.#run(command, options));
    this.#queue = task.catch(() => undefined);
    return task;
  }

  async #run(command: string, { signal, timeoutMs, shell = "/bin/sh", onData }: RunOptions): Promise<Exec> {
    signal?.throwIfAborted();
    const vm = await this.#boot();
    signal?.throwIfAborted();
    const pidFile = `/tmp/.pi-sandbox-${++this.#ids}`;
    // Monitor mode puts the command in a process group of its own, whose id the file holds for a kill.
    const proc = vm.exec(["/bin/bash", "-c", 'set -m; "$1" -c "$2" </dev/null & echo $! > "$0"; wait $!', pidFile, shell, command], { cwd: GUEST_WORK, stdout: "pipe", stderr: "pipe" });
    let output = "", timedOut = false, done = false, stopping: Promise<void> | undefined;
    let markStopped!: () => void;
    const stopped = new Promise<void>((resolve) => { markStopped = resolve; });
    const stop = () => stopping ??= stopWithLimit(
      () => vm.exec(["/bin/sh", "-c", 'p=$(cat "$0" 2>/dev/null) && kill -9 -- "-$p"', pidFile]),
      () => done,
    ).then(markStopped);
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => { timedOut = true; void stop(); }, timeoutMs);
    timer?.unref?.();
    const onAbort = () => void stop();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      // Read on after the run was given up, so what still writes is not held, but no longer reported.
      const pump = (async () => { for await (const chunk of proc.output()) { if (done) continue; onData?.(chunk.data); output = (output + chunk.text).slice(-TAIL); } })();
      const finished = Promise.all([proc, pump]).then(([result]) => result.exitCode);
      // A process that left the group holds the output open, and with it every command queued behind this one.
      const code = await Promise.race([finished, stopped.then(() => 128 + 9)]);
      done = true;
      signal?.throwIfAborted();
      return { code, output, timedOut };
    } finally {
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      await stopping;
    }
  }

  /** Starts `argv` in /workspace beside the commands of `run`, for a program the caller talks to line by line; it ends by itself or with `close`. */
  async start(argv: string[], env: Record<string, string> = {}): Promise<GuestProcess> {
    const proc = (await this.#boot()).exec(argv, { cwd: GUEST_WORK, env, stdin: true, stdout: "pipe", stderr: "pipe" });
    const decoder = new StringDecoder("utf8");
    let stderr = "", over = false, writes: Promise<unknown> = Promise.resolve();
    proc.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + decoder.write(chunk)).slice(-TAIL); });
    const ended = proc.result.finally(() => { over = true; }).then((result) => ({ code: result.exitCode, stderr }));
    ended.catch(() => undefined);
    // One write at a time: a long text goes in pieces, which another's must not come between.
    const write = (text: string) => {
      const written = writes.then(async () => {
        const data = Buffer.from(text), check = () => { if (over) throw new Error("the program has ended"); };
        check();
        for (let at = 0; at < data.length; at += WRITE_BYTES) {
          proc.write(data.subarray(at, at + WRITE_BYTES));
          await proc.drain();
          // Gondolin releases its writers just before it reports the end.
          await new Promise(setImmediate);
          check();
        }
      });
      writes = written.catch(() => undefined);
      return written;
    };
    const lines = async function* () {
      // The stream outlives the reading: destroyed, it would take no more output, and a program still writing would never end.
      try { yield* readLines(proc.stdout!.iterator({ destroyOnReturn: false })); }
      catch (error) { proc.kill("SIGKILL"); throw error; }
      finally { proc.stdout!.resume(); }
    };
    return { write, lines: lines(), ended };
  }

  /** Stops the VM and removes its disk; later commands are refused. Every caller waits for the same one close. */
  close() {
    return this.#closing ??= this.#close();
  }

  async #close() {
    const vm = this.#vm;
    this.#vm = Promise.reject(new Error("the sandbox is closed"));
    this.#vm.catch(() => undefined);
    try {
      await (await vm?.catch(() => undefined))?.close();
      // Not after a close that failed: the guest may still run.
      running.delete(this);
      if (this.#held !== undefined) closeSync(this.#held);
    }
    catch (error) {
      this.closeFailure = error instanceof Error ? error.message : String(error);
      throw error;
    }
    finally { if (this.#temp) await rm(this.#temp, { recursive: true, force: true }); }
  }
}

/**
 * Why commands cannot run sandboxed on this host, or undefined when they can: boots a throwaway VM from the guest image
 * (built first if needed) and runs git in it. Where it fails, commands are refused, never run unconfined.
 */
export async function sandboxProblem(): Promise<string | undefined> {
  const dir = await mkdtemp(join(tmpdir(), "pi-sandbox-check-"));
  const ws = { work: join(dir, "work"), gitDir: join(dir, "git"), scratch: join(dir, "scratch") };
  await Promise.all([mkdir(ws.work), mkdir(ws.gitDir), mkdir(ws.scratch)]);
  const sandbox = new Sandbox(ws, { network: false });
  try {
    const result = await sandbox.run("git --version", { timeoutMs: 60_000 });
    return result.code === 0 ? undefined : `the Gondolin guest cannot run git (exit ${result.code}): ${result.output.trim().slice(-300)}; commands are refused, not run unconfined`;
  } catch (error) {
    return `commands in an agent-edited workspace run only inside a Gondolin microVM, which cannot start here (${error instanceof Error ? error.message : String(error)}); they are refused, not run unconfined`;
  } finally {
    await sandbox.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
}

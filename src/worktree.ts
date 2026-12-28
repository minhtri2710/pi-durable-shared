import { lstat, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { run as runCommand } from "./command.ts";
import { processState } from "./process-state.ts";

const GIT_TIMEOUT_MS = 120_000;
const GIT_MAX_BYTES = 64 * 1024;

/** The last creation queued for each worktree path. Process-wide, so a copy loaded again by a /reload waits its turn too. */
const creating = processState("pi-durable-shared.worktrees", () => new Map<string, Promise<unknown>>());
async function inTurn(key: string, work: () => Promise<void>) {
  const next = (creating.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
  creating.set(key, next);
  try { await next; } finally { if (creating.get(key) === next) creating.delete(key); }
}

/** Refuses a link at `path`: a repository can commit one, and what is made through it lands wherever it points. */
async function refuseLink(path: string) {
  const found = await lstat(path).catch((error) => { if (error.code !== "ENOENT") throw error; });
  if (found?.isSymbolicLink()) throw new Error(`${path} is a symbolic link, and no worktree is made through one: remove it, or put a real folder in its place`);
}

/**
 * Makes and returns the directory of `host`'s worktrees, `<repo>/.pi/worktrees/<host>`, for the checkout at `top`. It is in the
 * main checkout also when `top` is a linked one, whose removal would take worktrees inside it along. A .gitignore keeps
 * them out of the repository's status. pi-guards judges a file in `.pi/worktrees/<host>/<name>/` as a project file, not as Pi's config.
 */
export async function worktreesDir(top: string, host: string, signal?: AbortSignal): Promise<string> {
  const found = await runCommand("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: top, signal, timeoutMs: GIT_TIMEOUT_MS, maxBytes: GIT_MAX_BYTES });
  if (found.code !== 0) throw new Error(`git rev-parse failed (${found.code})${found.stderr?.trim() ? `: ${found.stderr.trim()}` : ""}`);
  const common = found.output.trim();
  // A submodule's or a bare repository's git directory is in no checkout of its own.
  const dot = join(basename(common) === ".git" ? dirname(common) : top, ".pi"), root = join(dot, "worktrees"), base = join(root, host);
  for (const path of [dot, root, base]) await refuseLink(path);
  try {
    await mkdir(base, { recursive: true });
    await writeFile(join(root, ".gitignore"), "*\n", { flag: "wx" }).catch((error) => { if (error.code !== "EEXIST") throw error; });
  } catch (error) { throw new Error(`worktree needs write access in the repository, at ${base}: ${error instanceof Error ? error.message : String(error)}`); }
  return base;
}

/**
 * Gives a worker its own worktree and branch, from HEAD, inside the repository: `.pi/worktrees/<host>/<name>` on
 * branch `<host>/<name>`. `undo` removes only what this call made, and a call that fails or is aborted removes it itself.
 * `notRepository` is appended to the not-a-repository error.
 */
export async function createWorktree(cwd: string, host: string, name: string, notRepository = "", signal?: AbortSignal) {
  // One segment that is safe as a path and as a branch name, so neither leaves the worktrees directory or names another ref.
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes("..") || /[.]$|[.]lock$/.test(name)) throw new Error(`worktree name must be one path segment of letters, digits, ., _ or -: ${JSON.stringify(name)}`);
  const git = async (dir: string, ...args: string[]) => {
    // maxBytes keeps stdout separate (stderr never contaminates the path returned by rev-parse), while preserving stderr for errors.
    const result = await runCommand("git", args, { cwd: dir, signal, timeoutMs: GIT_TIMEOUT_MS, maxBytes: GIT_MAX_BYTES });
    if (result.timedOut) throw new Error(`git ${args[0]} timed out after ${GIT_TIMEOUT_MS / 1000}s`);
    if (result.code !== 0) {
      const detail = [result.stderr?.trim(), result.output.trim()].filter(Boolean).join("\n");
      throw new Error(`git ${args[0]} failed (${result.code})${detail ? `: ${detail}` : ""}`);
    }
    if (result.output.length > GIT_MAX_BYTES) throw new Error(`git ${args[0]} output exceeded ${GIT_MAX_BYTES} bytes`);
    return result.output.trim();
  };
  let top: string, here: string;
  try { here = await realpath(cwd); top = await git(here, "rev-parse", "--show-toplevel"); }
  catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`worktree needs a git repository${notRepository}: ${error instanceof Error ? error.message : String(error)}`);
  }
  await git(top, "rev-parse", "--verify", "-q", "HEAD").catch((error) => {
    if (signal?.aborted) throw error;
    throw new Error("worktree needs a git repository with at least one commit");
  });
  const base = await worktreesDir(top, host, signal), path = join(base, name), branch = `${host}/${name}`;
  const inside = relative(base, path);
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) throw new Error(`worktree path leaves ${base}: ${path}`);
  // undo always runs without the creation signal so cleanup works after an abort.
  const cleanup = async (...args: string[]) => {
    const result = await runCommand("git", args, { cwd: top, timeoutMs: GIT_TIMEOUT_MS, maxBytes: GIT_MAX_BYTES });
    if (result.code !== 0) throw new Error(`git ${args[0]} failed (${result.code})`);
  };
  await refuseLink(path);
  const inTree = join(path, relative(top, here));
  // One call at a time for a name: git takes an empty directory, so a second could check out into the one the first had
  // just claimed, and the first would then remove that checkout.
  await inTurn(path.toLowerCase(), async () => {
    // Whatever the case, as a Mac's disk takes `Swarm/a` for `swarm/a`.
    const hadBranch = await git(top, "for-each-ref", "--ignore-case", "--format=%(refname)", `refs/heads/${branch}`) !== "";
    // Making the directory claims it from other processes: only the call that made it cleans it up.
    const claimed = await mkdir(path).then(() => true, (error) => { if (error.code === "EEXIST") return false; throw error; });
    try {
      await git(top, "worktree", "add", "-b", branch, path, "HEAD");
      // An untracked directory is not in the checkout.
      await mkdir(inTree, { recursive: true });
    } catch (error) {
      if (claimed) {
        // Twice: git keeps a worktree it was still making locked.
        await cleanup("worktree", "remove", "--force", "--force", path).catch(() => {});
        await rm(path, { recursive: true, force: true }).catch(() => {});
        if (!hadBranch) await cleanup("branch", "-D", branch).catch(() => {});
      }
      throw error;
    }
  });
  return { cwd: inTree, path, branch, undo: async () => { await cleanup("worktree", "remove", "--force", path).catch(() => {}); await cleanup("branch", "-D", branch).catch(() => {}); } };
}

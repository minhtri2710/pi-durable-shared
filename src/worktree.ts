import { mkdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { run as runCommand } from "./command.ts";

const GIT_TIMEOUT_MS = 120_000;
const GIT_MAX_BYTES = 64 * 1024;

/**
 * Gives a worker its own worktree and branch, from HEAD, beside the repository: `<repo>.<host>-worktrees/<name>` on
 * branch `<host>/<name>`. `undo` removes only what this call made, and a call that fails or is aborted removes it itself. Not under .git or a hidden directory: pi-guards asks a
 * person for every edit there, which would park each worker edit. `notRepository` is appended to the not-a-repository error.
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
  const base = join(dirname(top), `${basename(top)}.${host}-worktrees`), path = join(base, name), branch = `${host}/${name}`;
  const inside = relative(base, path);
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) throw new Error(`worktree path leaves ${base}: ${path}`);
  try { await mkdir(dirname(path), { recursive: true }); } catch (error) { throw new Error(`worktree needs write access beside the repository, at ${dirname(path)}: ${error instanceof Error ? error.message : String(error)}`); }
  // undo always runs without the creation signal so cleanup works after an abort.
  const cleanup = async (...args: string[]) => {
    const result = await runCommand("git", args, { cwd: top, timeoutMs: GIT_TIMEOUT_MS, maxBytes: GIT_MAX_BYTES });
    if (result.code !== 0) throw new Error(`git ${args[0]} failed (${result.code})`);
  };
  // Whatever the case, as a Mac's disk takes `Swarm/a` for `swarm/a`.
  const hadBranch = await git(top, "for-each-ref", "--ignore-case", "--format=%(refname)", `refs/heads/${branch}`) !== "";
  // Making the directory claims it: of two calls with one name only one does, and only that one cleans up. git takes an empty one.
  const claimed = await mkdir(path).then(() => true, (error) => { if (error.code === "EEXIST") return false; throw error; });
  const inTree = join(path, relative(top, here));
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
  return { cwd: inTree, path, branch, undo: async () => { await cleanup("worktree", "remove", "--force", path).catch(() => {}); await cleanup("branch", "-D", branch).catch(() => {}); } };
}

import { execFile } from "node:child_process";
import { mkdir, realpath } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { promisify } from "node:util";

const git = promisify(execFile);

/**
 * Gives a worker its own worktree and branch, from HEAD, beside the repository: `<repo>.<host>-worktrees/<name>` on
 * branch `<host>/<name>`. `undo` removes only what this call made. Not under .git or a hidden directory: pi-guards asks a
 * person for every edit there, which would park each worker edit. `notRepository` is appended to the not-a-repository error.
 */
export async function createWorktree(cwd: string, host: string, name: string, notRepository = "") {
  const run = async (dir: string, ...args: string[]) => (await git("git", args, { cwd: dir })).stdout.trim();
  let top: string, here: string;
  try { here = await realpath(cwd); top = await run(here, "rev-parse", "--show-toplevel"); }
  catch (error) { throw new Error(`worktree needs a git repository${notRepository}: ${error instanceof Error ? error.message : String(error)}`); }
  await run(top, "rev-parse", "--verify", "-q", "HEAD").catch(() => { throw new Error("worktree needs a git repository with at least one commit"); });
  const path = join(dirname(top), `${basename(top)}.${host}-worktrees`, name), branch = `${host}/${name}`;
  try { await mkdir(dirname(path), { recursive: true }); } catch (error) { throw new Error(`worktree needs write access beside the repository, at ${dirname(path)}: ${error instanceof Error ? error.message : String(error)}`); }
  await run(top, "worktree", "add", "-b", branch, path, "HEAD");
  return { cwd: join(path, relative(top, here)), path, branch, undo: async () => { await run(top, "worktree", "remove", "--force", path).catch(() => {}); await run(top, "branch", "-D", branch).catch(() => {}); } };
}

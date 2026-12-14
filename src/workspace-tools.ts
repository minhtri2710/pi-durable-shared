import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import { type BashOperations, createBashToolDefinition, createEditToolDefinition, createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition, createReadToolDefinition, createWriteToolDefinition, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { confine } from "./sandbox.ts";

/**
 * The absolute path `path` names inside `root`, refused when it leaves it: through .., an absolute or home path, or a
 * symlink of any existing part; or when it is in the repository's .git, where a hook would run code later.
 */
export async function confined(root: string, path: string) {
  const base = await realpath(root);
  const plain = path.startsWith("@") ? path.slice(1) : path;
  if (plain.startsWith("~")) throw new Error(`${path} is outside the workspace`);
  const target = resolve(base, plain);
  let existing = target, rest = "";
  for (;;) {
    try { await lstat(existing); break; }
    catch { if (dirname(existing) === existing) break; rest = rest ? join(existing.slice(dirname(existing).length + 1), rest) : existing.slice(dirname(existing).length + 1); existing = dirname(existing); }
  }
  const real = join(await realpath(existing), rest);
  const inside = relative(base, real);
  if (inside.startsWith("..") || isAbsolute(inside)) throw new Error(`${path} is outside the workspace`);
  if (inside === ".git" || inside.startsWith(`.git${sep}`)) throw new Error(`${path} is in .git, which the agent may not touch`);
  return real;
}

const BUILDERS: Record<string, (cwd: string) => ToolDefinition<any, any>> = { read: createReadToolDefinition, grep: createGrepToolDefinition, find: createFindToolDefinition, ls: createLsToolDefinition, edit: createEditToolDefinition, write: createWriteToolDefinition };
/** The file tools {@link confinedTool} confines; it also takes `bash`. */
export const FILE_TOOLS = Object.keys(BUILDERS);

/**
 * Bash operations that run every command confined to the clone `root` and `scratch`, without network and without the
 * host environment (see sandbox.ts), in its own process group so a timeout or abort kills all of it.
 */
function confinedBash(root: string, scratch: string): BashOperations {
  return {
    exec: (command, _cwd, { onData, signal, timeout }) => new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error("aborted"));
      const spec = confine(command, { work: root, scratch, network: false }, "/bin/bash");
      const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      let timedOut = false;
      const kill = () => { try { process.kill(-child.pid!, "SIGKILL"); } catch {} };
      const timer = timeout ? setTimeout(() => { timedOut = true; kill(); }, timeout * 1000) : undefined;
      signal?.addEventListener("abort", kill, { once: true });
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", kill); };
      child.on("error", (error) => { done(); reject(error); });
      child.on("close", (code, killed) => {
        done();
        if (signal?.aborted) reject(new Error("aborted"));
        else if (timedOut) reject(new Error(`timeout:${timeout}`));
        else resolve({ exitCode: code ?? (killed ? 128 + (({ SIGKILL: 9, SIGTERM: 15 } as Record<string, number>)[killed] ?? 1) : 1) });
      });
    }),
  };
}

/**
 * Pi's own tool `name` for the clone `root`: a file tool with every path it is given confined to `root` first, or bash
 * with every command confined to `root` and `scratch`.
 */
export function confinedTool(name: string, root: string, scratch: string): ToolDefinition<any, any> {
  if (name === "bash") return createBashToolDefinition(root, { operations: confinedBash(root, scratch), exposeSessionEnvironment: false });
  const build = BUILDERS[name];
  if (!build) throw new Error(`no file tool ${name}`);
  const tool = build(root);
  return {
    ...tool,
    async execute(id, params: Record<string, unknown>, signal, onUpdate, ctx) {
      // Every file tool takes `path`; the search tools default to the workspace when it is missing.
      const checked = { ...params, path: await confined(root, typeof params.path === "string" ? params.path : ".") };
      return await tool.execute(id, checked, signal, onUpdate, ctx);
    },
  };
}

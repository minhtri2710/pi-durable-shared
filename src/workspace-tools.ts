import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type {
  BashOperations,
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  ToolDefinition
} from "@earendil-works/pi-coding-agent";
import type { Sandbox } from "./sandbox.ts";
import { readPaths, writtenPath } from "./tool-paths.ts";

/**
 * The real absolute path of the file a tool given `path` in `root` opens, refused when it is outside `root` (through ..,
 * an absolute or home path, or a symlink of any existing part) or in the repository's .git, where a hook would run code
 * later. `use` says how the tool finds it: `write` takes the path as written, which need not exist; `lookup` takes the
 * first of its {@link readPaths} that exists, and is refused when none does: Pi would try other spellings of the path
 * returned here, unchecked. An existing path it opens as given. A file:// URL that names no local path throws.
 */
export async function confined(root: string, path: string, use: "write" | "lookup" = "write") {
  const base = await realpath(root);
  const found = use === "lookup" ? await firstExisting(readPaths(path, base)) : undefined;
  const target = found ?? writtenPath(path, base);
  let existing = target, rest = "";
  for (;;) {
    try { await lstat(existing); break; }
    catch { if (dirname(existing) === existing) break; rest = rest ? join(existing.slice(dirname(existing).length + 1), rest) : existing.slice(dirname(existing).length + 1); existing = dirname(existing); }
  }
  const real = join(await realpath(existing), rest);
  const inside = relative(base, real);
  if (inside.startsWith("..") || isAbsolute(inside)) throw new Error(`${path} is outside the workspace`);
  if (inside === ".git" || inside.startsWith(`.git${sep}`)) throw new Error(`${path} is in .git, which the agent may not touch`);
  if (use === "lookup" && found === undefined) throw new Error(`${path} does not exist`);
  return real;
}

/** The first of `paths` that names an entry, a dangling link included; like Pi, only ENOENT moves on to the next. */
async function firstExisting(paths: string[]) {
  for (const path of paths) {
    try { await lstat(path); return path; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return undefined;
}

/** Pi's tool builders {@link confinedTool} uses, passed by the extension so this package never loads a copy of pi-coding-agent of its own. */
export type PiToolBuilders = {
  createBashToolDefinition: typeof createBashToolDefinition;
  createReadToolDefinition: typeof createReadToolDefinition;
  createGrepToolDefinition: typeof createGrepToolDefinition;
  createFindToolDefinition: typeof createFindToolDefinition;
  createLsToolDefinition: typeof createLsToolDefinition;
  createEditToolDefinition: typeof createEditToolDefinition;
  createWriteToolDefinition: typeof createWriteToolDefinition;
};
const BUILDERS = {
  read: "createReadToolDefinition",
  grep: "createGrepToolDefinition",
  find: "createFindToolDefinition",
  ls: "createLsToolDefinition",
  edit: "createEditToolDefinition",
  write: "createWriteToolDefinition"
} as const satisfies Record<string, keyof PiToolBuilders>;
/** The file tools {@link confinedTool} confines; it also takes `bash`. */
export const FILE_TOOLS: readonly string[] = Object.keys(BUILDERS);

const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;

function resolveTimeoutMs(timeout: number | undefined): number | undefined {
  if (timeout === undefined) return undefined;
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error("Invalid timeout: must be a finite number of seconds");
  const timeoutMs = timeout * 1000;
  if (timeoutMs > MAX_TIMEOUT_MS) throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
  return timeoutMs;
}

/** Bash operations that run every command in `sandbox` (see sandbox.ts), with its output streamed as it comes. */
function sandboxBash(sandbox: Sandbox): BashOperations {
  return {
    exec: async (command, _cwd, { onData, signal, timeout }) => {
      const timeoutMs = resolveTimeoutMs(timeout);
      try {
        const result = await sandbox.run(command, { shell: "/bin/bash", signal, timeoutMs, onData });
        if (result.timedOut) throw new Error(`timeout:${timeout}`);
        return { exitCode: result.code };
      } catch (error) {
        if (signal?.aborted) throw new Error("aborted");
        throw error;
      }
    },
  };
}

/**
 * Pi's own tool `name` for `sandbox`'s workspace, built with `builders`: a file tool with every path it is given confined to
 * the checkout first, or bash with every command run in the sandbox.
 */
export function confinedTool(builders: PiToolBuilders, name: string, sandbox: Sandbox): ToolDefinition<any, any> {
  const root = sandbox.workspace.work;
  if (name === "bash") return builders.createBashToolDefinition(root, { operations: sandboxBash(sandbox), exposeSessionEnvironment: false });
  const builder = Object.hasOwn(BUILDERS, name) ? BUILDERS[name as keyof typeof BUILDERS] : undefined;
  if (!builder) throw new Error(`no file tool ${name}`);
  const tool: ToolDefinition<any, any> = builders[builder](root);
  return {
    ...tool,
    async execute(id, params: Record<string, unknown>, signal, onUpdate, ctx) {
      // Every file tool takes `path`; the search tools default to the workspace when it is missing.
      const checked = { ...params, path: await confined(root, typeof params.path === "string" ? params.path : ".", name === "write" ? "write" : "lookup") };
      return await tool.execute(id, checked, signal, onUpdate, ctx);
    },
  };
}

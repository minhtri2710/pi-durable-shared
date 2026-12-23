import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// Mirrors Pi's loadContextFileFromDir (resource-loader.js) precedence.
const NAMES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
// A regular file only: O_NOFOLLOW refuses a symlink that would point a worker's instructions at any file; a device or huge file would block or fill memory.
const MAX_BYTES = 256 * 1024;
const read = (file: string) => {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const info = fstatSync(fd);
    if (!info.isFile()) return "";
    const target = Math.min(info.size > 0 ? info.size : MAX_BYTES, MAX_BYTES);
    const buffer = Buffer.allocUnsafe(target);
    let offset = 0;
    while (offset < target) {
      const n = readSync(fd, buffer, offset, target - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buffer.subarray(0, offset).toString("utf8").trim();
  } catch { return ""; }
  finally { if (fd !== undefined) closeSync(fd); }
};

function sliceTailSafe(text: string, max: number) {
  if (text.length <= max) return text;
  let start = text.length - max;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start++;
  return `...${text.slice(start)}`;
}

function sliceHeadSafe(text: string, max: number) {
  if (text.length <= max) return text;
  let end = max;
  const prev = text.charCodeAt(end - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) end--;
  return `${text.slice(0, end)}...`;
}

/**
 * The user's and the project's AGENTS.md (or CLAUDE.md) text for a worker's instructions: `agentDir`'s (Pi's `getAgentDir()`), then each
 * directory from the filesystem root down to `cwd`, nearest last, so the nearest wins when they disagree. Global rules
 * keep a dedicated share of `max` so a large repository file never crowds them out; empty when there is none.
 * In a worktree under `.pi/worktrees` the main checkout's file is left out when the worktree has its own copy, as Pi does.
 * The default `max` of 20000 characters holds a whole global AGENTS.md of about 10000 plus project files.
 */
export function projectRules(cwd: string, agentDir: string, max = 20000): string {
  agentDir = resolve(agentDir);
  const dirs: string[] = [];
  for (let dir = resolve(cwd); !dirs.includes(dir); dir = dirname(dir)) dirs.unshift(dir);
  const readDir = (dir: string) => {
    for (const name of NAMES) {
      const text = read(join(dir, name));
      if (text) return text;
    }
    return "";
  };
  const globalText = readDir(agentDir);
  const globalPart = globalText ? `# ${agentDir}\n${globalText}` : "";
  const [tree, main] = /^(.*)\/\.pi\/worktrees\/[^/]+\/[^/]+/.exec(resolve(cwd)) ?? [];
  const shadowed = tree && readDir(tree) ? main : undefined;
  const localParts = dirs
    .filter((dir) => dir !== agentDir && dir !== shadowed)
    .flatMap((dir) => { const text = readDir(dir); return text ? [`# ${dir}\n${text}`] : []; });
  const localText = localParts.join("\n\n");
  if (!globalPart && !localText) return "";
  if (!globalPart) return sliceTailSafe(localText, max);
  if (!localText) return sliceHeadSafe(globalPart, max);
  const combined = `${globalPart}\n\n${localText}`;
  if (combined.length <= max) return combined;
  if (max < 500) return sliceTailSafe(combined, max);
  const globalBudget = Math.min(globalPart.length, Math.max(Math.floor(max / 3), max - localText.length - 2));
  const keptGlobal = sliceHeadSafe(globalPart, globalBudget);
  const localBudget = Math.max(0, max - keptGlobal.length - 2);
  if (localBudget === 0) return keptGlobal;
  return `${keptGlobal}\n\n${sliceTailSafe(localText, localBudget)}`;
}

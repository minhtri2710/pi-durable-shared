import { Type } from "typebox";
import { withCancel, type Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { statSync } from "node:fs";
import { join } from "node:path";

const MAX_OUTPUT_BYTES = 50 * 1024;
const MAX_OUTPUT_LINES = 2000;
const SEARCH_TIMEOUT_MS = 30_000;

/**
 * Cuts `text` from the head on a line boundary within `maxBytes` UTF-8 bytes and `maxLines` lines (as Pi's
 * `truncateHead` does). When the first line alone exceeds `maxBytes`, takes its UTF-8-safe prefix (never splitting a
 * surrogate pair) so single-line matches such as minified files still return a useful preview.
 */
function truncateSearchOutput(text: string, maxBytes = MAX_OUTPUT_BYTES, maxLines = MAX_OUTPUT_LINES) {
  const totalBytes = Buffer.byteLength(text, "utf8");
  const rawLines = text.length === 0 ? [] : text.split("\n");
  if (text.endsWith("\n")) rawLines.pop();
  const totalLines = rawLines.length;
  if (totalLines <= maxLines && totalBytes <= maxBytes) return { content: text, truncated: false, firstLineExceedsLimit: false, outputLines: totalLines };
  if (totalLines > 0 && Buffer.byteLength(rawLines[0]!, "utf8") > maxBytes) {
    let bytes = 0, end = 0;
    for (const ch of rawLines[0]!) {
      const chBytes = Buffer.byteLength(ch, "utf8");
      if (bytes + chBytes > maxBytes) break;
      bytes += chBytes;
      end += ch.length;
    }
    return { content: rawLines[0]!.slice(0, end), truncated: true, firstLineExceedsLimit: true, outputLines: end > 0 ? 1 : 0 };
  }
  const kept: string[] = [];
  let bytes = 0;
  for (let i = 0; i < totalLines && i < maxLines; i++) {
    const line = rawLines[i]!;
    const lineBytes = Buffer.byteLength(line, "utf8") + (i > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) break;
    kept.push(line);
    bytes += lineBytes;
  }
  return { content: kept.join("\n"), truncated: true, firstLineExceedsLimit: false, outputLines: kept.length };
}

type Exec = NonNullable<ToolExecutionApi["env"]>["exec"];
/**
 * `env.exec` counts its `timeout` in seconds; a caller here thinks in milliseconds, so this is the one place that
 * converts (passing 30 000 ms as `timeout` would be 30 000 seconds, more than eight hours).
 */
export function execWithTimeout(env: { exec: Exec }, argv: string[], options: { timeoutMs: number; onOutput?: (text: string) => void }, context: Context) {
  const { timeoutMs, ...rest } = options;
  return env.exec(argv, { ...rest, timeout: timeoutMs / 1000 }, context);
}

/** The line appended to truncated search output, naming what was cut so the model can narrow its pattern or path. */
const truncationNotice = (cut: { firstLineExceedsLimit: boolean }) =>
  cut.firstLineExceedsLimit ? "(truncated: first line exceeded 50KB; narrow the pattern or path)" : "(truncated; narrow the pattern or path)";

const isRegularFile = (file: string) => {
  try { return statSync(file).isFile(); } catch { return false; }
};

/**
 * The binary as Pi's own grep and find tools find it: the copy Pi downloads into `<agentDir>/bin` when PATH has none,
 * else the PATH name, `fdfind` on Debian and Ubuntu. Not exported by Pi, so this mirrors its tools-manager.
 */
function binary(agentDir: string, names: readonly string[]) {
  const windows = process.platform === "win32", exe = windows ? ".exe" : "";
  const local = join(agentDir, "bin", names[0] + exe);
  if (isRegularFile(local)) return local;
  const pathEnv = process.env.PATH ?? process.env.Path ?? "";
  const onPath = (name: string) => pathEnv.split(windows ? ";" : ":").some((dir) => dir && isRegularFile(join(dir, name + exe)));
  return names.find(onPath) ?? names[0];
}

/**
 * Runs `argv` without a shell in the worker's directory. An exit code above `nothing` is an error: rg exits 1 when
 * nothing matched and 2 on an error, fd exits 0 either way and 1 on an error.
 */
async function search(argv: string[], nothing: number, api: ToolExecutionApi, context: Context) {
  if (!api.env) throw new Error("No execution environment");
  let output = "", outputBytes = 0, outputLines = 0;
  // Stopped once past the limit, so a broad search does not read the rest of the tree for output nobody keeps.
  const limited = withCancel(context);
  let full = false;
  try {
    const result = await execWithTimeout(api.env, argv, {
      timeoutMs: SEARCH_TIMEOUT_MS,
      onOutput: (text) => {
        if (full) return;
        output += text;
        outputBytes += Buffer.byteLength(text, "utf8");
        for (let idx = text.indexOf("\n"); idx !== -1; idx = text.indexOf("\n", idx + 1)) outputLines++;
        if (outputBytes > MAX_OUTPUT_BYTES || outputLines > MAX_OUTPUT_LINES) { full = true; limited.cancel(); }
      },
    }, limited.context);
    if (!result.ok && !full) throw result.error;
    if (result.ok && result.value.exitCode > nothing) {
      const cut = truncateSearchOutput(output);
      const body = (full || cut.truncated) ? `${cut.content}\n${truncationNotice(cut)}` : (output || `exit code ${result.value.exitCode}`);
      return { output: [{ type: "text" as const, text: body }], isError: true };
    }
  } finally { limited.cancel(); }
  const cut = truncateSearchOutput(output);
  const text = (full || cut.truncated) ? `${cut.content}\n${truncationNotice(cut)}` : output || "(no matches)";
  return { output: [{ type: "text" as const, text }] };
}

/** The name of the {@link searchTools} extension, for a harness that selects extensions by name. */
export const SEARCH_TOOLS_NAME = "teamwork.search";

/**
 * Read-only search tools a role may list beside `read`: `grep` runs ripgrep, `find` runs fd, each the copy in
 * `<agentDir>/bin` (Pi's `getAgentDir()`) when there is one.
 */
export const searchTools = (agentDir: string) => defineExtension({
  name: SEARCH_TOOLS_NAME,
  tools: [
    defineTool({
      name: "grep", description: "Search file contents with ripgrep (smart case, git-aware). Returns path:line:text.", replay: "safe",
      parameters: Type.Object({
        pattern: Type.String({ description: "Regex, or literal text with fixed: true" }),
        path: Type.Optional(Type.String()),
        glob: Type.Optional(Type.String({ description: "Include glob, e.g. *.ts" })),
        fixed: Type.Optional(Type.Boolean())
      }),
      execute: (args, api, context) =>
        search(
          [
            binary(agentDir, ["rg"]),
            "-n",
            "--with-filename",
            "--smart-case",
            ...(args.fixed ? ["-F"] : []),
            ...(args.glob ? ["-g", args.glob] : []),
            "-e",
            args.pattern,
            "--",
            args.path?.trim() || "."
          ],
          1,
          api,
          context),
    }),
    defineTool({
      name: "find", description: "Find files by name with fd (regex on the file name, git-aware).", replay: "safe",
      parameters: Type.Object({ pattern: Type.Optional(Type.String({ description: "Regex on the file name; omit to list all" })), path: Type.Optional(Type.String()) }),
      execute: (args, api, context) => search([binary(agentDir, ["fd", "fdfind"]), "--color", "never", "--", args.pattern || ".", args.path?.trim() || "."], 0, api, context),
    }),
  ],
});

import { spawn } from "node:child_process";
import { constants } from "node:os";
import { StringDecoder } from "node:string_decoder";

export type Exec = { code: number; output: string; stderr?: string; timedOut: boolean };
const TAIL = 4000;
/** The last TAIL characters of `text`, from between two characters, not inside one written as two code units. */
export const tail = (text: string) => text.length > TAIL ? text.slice(-TAIL).replace(/^[\uDC00-\uDFFF]/, "") : text;
/** How long after a kill the output may stay open: a process that left the group still holds it, and would hold the caller. */
const KILL_GRACE_MS = 1_000;

/**
 * Runs `command args` in `cwd` without a shell, as its own process group, which an abort or timeout kills; a process
 * that left the group is not reached, but no longer waited for. Resolves with the exit code (128 + signal when killed) and the last few KB of combined output, or with up to
 * `maxBytes` of stdout from its start when given (a caller that needs all of it, such as a patch, sees a longer one as over)
 * while still keeping the last few KB of stderr separately in `stderr`.
 */
export function run(command: string, args: string[], options: { cwd: string; signal?: AbortSignal; timeoutMs: number; env?: NodeJS.ProcessEnv; maxBytes?: number }): Promise<Exec> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) return reject(options.signal.reason ?? new Error("aborted"));
    const child = spawn(command, args, { cwd: options.cwd, env: options.env ?? process.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "", stderr = "", timedOut = false;
    const outDecoder = new StringDecoder("utf8");
    const errDecoder = new StringDecoder("utf8");
    const appendTail = (text: string) => { if (text) output = tail(output + text); };
    const appendErr = (text: string) => { if (text) stderr = tail(stderr + text); };
    const max = options.maxBytes;
    const appendHead = (text: string) => { if (text && output.length <= max!) output += text; };
    if (max === undefined) {
      child.stdout.on("data", (chunk: Buffer) => appendTail(outDecoder.write(chunk)));
      child.stderr.on("data", (chunk: Buffer) => { const text = errDecoder.write(chunk); appendTail(text); appendErr(text); });
    } else {
      child.stdout.on("data", (chunk: Buffer) => appendHead(outDecoder.write(chunk)));
      child.stderr.on("data", (chunk: Buffer) => appendErr(errDecoder.write(chunk)));
    }
    let grace: ReturnType<typeof setTimeout> | undefined;
    const kill = () => {
      try { process.kill(-child.pid!, "SIGKILL"); } catch {}
      // "close" waits for every holder of the pipes; without them it follows the exit.
      grace ??= setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, KILL_GRACE_MS);
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, options.timeoutMs);
    timer.unref?.();
    const onAbort = () => kill();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => { clearTimeout(timer); options.signal?.removeEventListener("abort", onAbort); reject(error); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      clearTimeout(grace);
      options.signal?.removeEventListener("abort", onAbort);
      if (options.signal?.aborted) return reject(options.signal.reason ?? new Error("aborted"));
      if (max === undefined) {
        appendTail(outDecoder.end());
        const tailErr = errDecoder.end();
        appendTail(tailErr);
        appendErr(tailErr);
      } else {
        appendHead(outDecoder.end());
        appendErr(errDecoder.end());
      }
      resolve({ code: code ?? (signal ? 128 + constants.signals[signal] : 1), output, stderr, timedOut });
    });
  });
}

export async function git(cwd: string, args: string[], signal?: AbortSignal) {
  const result = await run("git", args, { cwd, signal, timeoutMs: 120_000 });
  if (result.code !== 0) throw new Error(`git ${args[0]} failed (${result.code}): ${result.output.trim().slice(-500)}`);
  return result.output;
}

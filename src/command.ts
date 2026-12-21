import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

export type Exec = { code: number; output: string; timedOut: boolean };
const TAIL = 4000;

/**
 * Runs `command args` in `cwd` without a shell, as its own process group so an abort or timeout kills everything it
 * started. Resolves with the exit code (128 + signal when killed) and the last few KB of combined output, or with up to
 * `maxBytes` of stdout from its start when given (a caller that needs all of it, such as a patch, sees a longer one as over).
 */
export function run(command: string, args: string[], options: { cwd: string; signal?: AbortSignal; timeoutMs: number; env?: NodeJS.ProcessEnv; maxBytes?: number }): Promise<Exec> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) return reject(options.signal.reason ?? new Error("aborted"));
    const child = spawn(command, args, { cwd: options.cwd, env: options.env ?? process.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "", timedOut = false;
    const outDecoder = new StringDecoder("utf8");
    const errDecoder = new StringDecoder("utf8");
    const appendTail = (text: string) => { if (text) output = (output + text).slice(-TAIL); };
    const max = options.maxBytes;
    const appendHead = (text: string) => { if (text && output.length <= max!) output += text; };
    if (max === undefined) {
      child.stdout.on("data", (chunk: Buffer) => appendTail(outDecoder.write(chunk)));
      child.stderr.on("data", (chunk: Buffer) => appendTail(errDecoder.write(chunk)));
    } else {
      child.stdout.on("data", (chunk: Buffer) => appendHead(outDecoder.write(chunk)));
    }
    const kill = () => { try { process.kill(-child.pid!, "SIGKILL"); } catch {} };
    const timer = setTimeout(() => { timedOut = true; kill(); }, options.timeoutMs);
    timer.unref?.();
    const onAbort = () => kill();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => { clearTimeout(timer); options.signal?.removeEventListener("abort", onAbort); reject(error); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (options.signal?.aborted) return reject(options.signal.reason ?? new Error("aborted"));
      if (max === undefined) { appendTail(outDecoder.end()); appendTail(errDecoder.end()); }
      else appendHead(outDecoder.end());
      resolve({ code: code ?? (signal ? 128 + (({ SIGKILL: 9, SIGTERM: 15 } as Record<string, number>)[signal] ?? 1) : 1), output, timedOut });
    });
  });
}

export async function git(cwd: string, args: string[], signal?: AbortSignal) {
  const result = await run("git", args, { cwd, signal, timeoutMs: 120_000 });
  if (result.code !== 0) throw new Error(`git ${args[0]} failed (${result.code}): ${result.output.trim().slice(-500)}`);
  return result.output;
}

import { accessSync, constants, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { type Exec, run } from "./command.ts";

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** Why commands cannot be confined on this host, or undefined when they can. Only macOS Seatbelt confines; anything else refuses. */
export function confinementProblem() {
  if (process.platform !== "darwin") return `commands in an agent-edited workspace run only inside macOS sandbox-exec, which ${process.platform} does not have; they are refused, not run unconfined`;
  try { accessSync(SANDBOX_EXEC, constants.X_OK); } catch { return `${SANDBOX_EXEC} is missing, so commands cannot be confined; they are refused, not run unconfined`; }
  return undefined;
}

/** System locations a confined command may read; the user's home, other temp files and volumes stay unreadable. */
const READABLE = ["/usr", "/bin", "/sbin", "/System", "/Library", "/opt", "/nix", "/private/etc", "/private/var/db", "/private/var/select", "/dev"];
/**
 * Seatbelt profile: deny by default; read system locations, Node's install and the workspace; write only the workspace
 * (never its .git, whose config and hooks the harness's own git would run) and the per-run scratch directory; signal
 * only its own processes; no network, Apple Events, launchd or keychain.
 */
const PROFILE = `(version 1)
(deny default)
(allow process-exec process-fork)
(allow signal (target same-sandbox))
(allow process-info* (target same-sandbox))
(allow sysctl-read)
(allow file-read-metadata)
(allow file-read* (literal "/") (literal "/private") (literal "/private/var") ${READABLE.map((path) => `(subpath "${path}")`).join(" ")} (subpath (param "NODE")) (subpath (param "WORK")) (subpath (param "SCRATCH")))
(allow file-write* (subpath (param "WORK")) (subpath (param "SCRATCH")) (literal "/dev/null") (literal "/dev/zero") (regex #"^/dev/fd/") (regex #"^/dev/tty"))
(deny file-write* (subpath (param "GIT")))
(allow file-ioctl (regex #"^/dev/"))
(allow pseudo-tty)
(allow ipc-posix-sem ipc-posix-shm)
(allow user-preference-read)
(allow system-socket)
(allow network* (local unix-socket (subpath (param "SCRATCH"))) (remote unix-socket (subpath (param "SCRATCH"))))
(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.notification_center") (global-name "com.apple.system.logger") (global-name "com.apple.logd") (global-name "com.apple.diagnosticd") (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.cfprefsd.agent"))
`;
const NETWORK = `(allow network*)
(allow mach-lookup (global-name "com.apple.dnssd.service") (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent") (global-name "com.apple.SystemConfiguration.configd"))
`;
/** The only host variables a confined command sees; credentials in the environment never reach it. */
const KEEP = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "USER", "LOGNAME"];

/** `work` is the clone the command runs in; `scratch` a per-run directory with home/ and tmp/ for HOME and TMPDIR. */
export type Confinement = { work: string; scratch: string; network: boolean };

/** The sandbox-exec command, arguments and environment that confine `shell -c command` in `box.work`; throws where confinement is unavailable. */
export function confine(command: string, box: Confinement, shell = "/bin/sh") {
  const problem = confinementProblem();
  if (problem) throw new Error(problem);
  const work = realpathSync(box.work), scratch = realpathSync(box.scratch);
  const env: NodeJS.ProcessEnv = { HOME: `${scratch}/home`, TMPDIR: `${scratch}/tmp` };
  for (const key of KEEP) if (process.env[key] !== undefined) env[key] = process.env[key];
  const params = { NODE: dirname(dirname(realpathSync(process.execPath))), WORK: work, SCRATCH: scratch, GIT: `${work}/.git` };
  const args = [...Object.entries(params).flatMap(([key, value]) => ["-D", `${key}=${value}`]), "-p", PROFILE + (box.network ? NETWORK : ""), shell, "-c", command];
  return { command: SANDBOX_EXEC, args, cwd: work, env };
}

/** Runs `command` with /bin/sh confined to `box` (see {@link confine}). */
export async function runConfined(command: string, box: Confinement, options: { signal?: AbortSignal; timeoutMs: number }): Promise<Exec> {
  const spec = confine(command, box);
  return await run(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, ...options });
}

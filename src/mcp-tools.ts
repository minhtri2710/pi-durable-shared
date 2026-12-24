import { statSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defineExtension, defineTool, hook, ToolTask, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import {
  createMcpResultSchema,
  createMcpToolName,
  isMcpInputSchemaDeclarable,
  isMcpServerOverride,
  limitMcpContent,
  McpAuthRequiredError,
  McpClient,
  McpInitializeRejectedError,
  mcpNamespace,
  McpSessionExpiredError,
  McpTimeoutError,
  normalizeMcpInputSchema,
  STATELESS_PROTOCOL_VERSION,
  StdioTransport,
  StreamableHttpTransport,
  toMcpModelContent,
  validateMcpServerConfig,
  type AuthProvider,
  type McpTransport,
} from "@earendil-works/pi-mcp";
import { McpOAuthAuthorizationRequiredError, type McpAuthProvider } from "@earendil-works/pi-mcp/oauth";
import { readJsonObject } from "./config-file.ts";
import { processState } from "./process-state.ts";
import { MCP_TEMP_PREFIX, sweepTempFilesOnce } from "./retention.ts";
import { WORKER_MCP_NAME, type WorkerMcpState } from "./guards-host.ts";
import { MCP_PREFIX } from "./worker-extensions.ts";
import { checkMetadataDocumentCallback, usesOAuth, workerAuthProvider } from "./mcp-oauth.ts";

/** Pi's limit for a server that sets no `timeout`. */
const DEFAULT_TIMEOUT_SECONDS = 60;
const STDERR_TAIL_CHARS = 2_000;
// Pi's core/mcp-servers.js is not exported by pi-coding-agent, so its checks beyond pi-mcp's are mirrored here.
const EXPOSURES = ["codemode", "deferred", "direct", "hidden"] as const;
type Exposure = (typeof EXPOSURES)[number];
// Pi-wire-compat, not legacy: Pi 1.11.0's core/mcp-servers.js (MCP_EXPOSURE_ALIASES) still accepts "codemode-deferred" in mcp.json, so a file Pi loads must load here. Remove with Pi's alias.
const EXPOSURE_ALIASES: Record<string, string> = { "codemode-deferred": "codemode" };
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isExposure = (value: unknown): value is Exposure => typeof value === "string" && (EXPOSURES as readonly string[]).includes(value);
const resolveAlias = (value: unknown) => typeof value === "string" ? EXPOSURE_ALIASES[value] ?? value : value;
/** The entry with exposure aliases resolved, as Pi validates it. */
function resolveExposureAliases(entry: Record<string, unknown>) {
  const resolved = { ...entry };
  if (entry.exposure !== undefined) resolved.exposure = resolveAlias(entry.exposure);
  if (isRecord(entry.toolExposure)) resolved.toolExposure = Object.fromEntries(Object.entries(entry.toolExposure).map(([tool, value]) => [tool, resolveAlias(value)]));
  return resolved;
}
/** Pi's checks on a validated entry: exposure values, and `auth` only over https or loopback http. An error message, or undefined. */
function checkPiFields(kind: "stdio" | "http", config: { exposure?: unknown; toolExposure?: unknown; auth?: unknown; url?: string }) {
  const allowed = EXPOSURES.map((value) => `"${value}"`).join(", ");
  if (config.exposure !== undefined && !isExposure(config.exposure)) return `exposure must be one of ${allowed}`;
  if (config.toolExposure !== undefined) {
    if (!isRecord(config.toolExposure)) return "toolExposure must map tool names to exposures";
    for (const [tool, value] of Object.entries(config.toolExposure)) if (!isExposure(value)) return `toolExposure "${tool}" must be one of ${allowed}`;
  }
  if (kind === "http" && config.auth !== undefined) {
    if (!isRecord(config.auth) || typeof config.auth.provider !== "string" || !config.auth.provider) return "auth.provider must be a provider name";
    const parsed = new URL(config.url as string);
    if (parsed.protocol !== "https:" && !LOOPBACK_HOSTS.includes(parsed.hostname)) return "auth requires an https URL, or http on localhost, 127.0.0.1, or [::1]";
  }
  return undefined;
}
const patternOf = (pattern: string) => new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
/**
 * Exposure of one tool, as Pi's getMcpToolExposure: an exact `toolExposure` entry, then a wildcard one, then the server's
 * `exposure`. Undefined when none is set: Pi then means `codemode`, but a worker without code mode would then not be
 * offered the tool at all, so an unset exposure keeps the tool callable directly.
 */
export function toolExposure(config: { exposure?: unknown; toolExposure?: Record<string, unknown> }, toolName: string): Exposure | undefined {
  const overrides = config.toolExposure ?? {};
  if (Object.hasOwn(overrides, toolName)) return overrides[toolName] as Exposure;
  for (const [pattern, exposure] of Object.entries(overrides)) if (pattern.includes("*") && patternOf(pattern).test(toolName)) return exposure as Exposure;
  return config.exposure as Exposure | undefined;
}
/** Recovery classes a worker can act on: retry later, ask a person, or fix the call. */
export type McpErrorClass = "TRANSIENT" | "NEEDS_HUMAN" | "BAD_ARGUMENTS";
const LABELLED = /^\[(?:TRANSIENT|NEEDS_HUMAN|BAD_ARGUMENTS)\] /;
const JSON_RPC_INVALID_PARAMS = -32602;
const STATUS_IN_TEXT = /\b(?:HTTP|status(?: code)?)\s*:?\s*([1-5]\d\d)\b|failed with status\s+([1-5]\d\d)\b/i;
const AUTH_TEXT = /\b(?:unauthori[sz]ed|forbidden|unauthenticated|authentication (?:required|failed)|needs? sign-?in|sign-?in required|oauth|invalid[_ ]token|access denied|permission denied)\b/i;
const ARGUMENT_TEXT = /\b(?:bad request|invalid (?:params|parameters|arguments?|input|schema|request)|validation (?:error|failed)|missing required|required propert(?:y|ies)|unexpected (?:property|argument))\b|-32602/i;
const TRANSIENT_TEXT = /\b(?:timed? ?out|timeout|rate[- ]?limit(?:ed)?|too many requests|service unavailable|bad gateway|gateway time-?out|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|EPIPE|ENOTFOUND|socket hang up|network (?:error|unreachable)|fetch failed|connection (?:closed|reset|refused|lost)|temporarily unavailable)\b/i;
const TRANSIENT_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EAI_AGAIN", "EPIPE", "ENOTFOUND"]);

/**
 * Classifies an MCP call failure, a thrown error or the text of an `isError` result, by how a worker recovers: retry later
 * (TRANSIENT), ask a person (NEEDS_HUMAN) or change the call (BAD_ARGUMENTS). Undefined when none fits. An HTTP status
 * decides before the wording does; by wording alone, authentication outranks bad arguments, which outrank transient.
 */
export function classifyMcpError(error: unknown): McpErrorClass | undefined {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const fields = isRecord(error) || error instanceof Error ? (error as unknown as Record<string, unknown>) : {};
  const name = typeof fields.name === "string" ? fields.name : "";
  const code = fields.code;
  const matched = STATUS_IN_TEXT.exec(message);
  const status = typeof fields.status === "number" ? fields.status : Number(matched?.[1] ?? matched?.[2]);
  if (status === 401 || status === 403) return "NEEDS_HUMAN";
  if (status === 400 || status === 422) return "BAD_ARGUMENTS";
  if (status === 408 || status === 429 || status === 502 || status === 503 || status === 504) return "TRANSIENT";
  if (name === "McpAuthRequiredError" || name === "McpOAuthAuthorizationRequiredError") return "NEEDS_HUMAN";
  if (code === JSON_RPC_INVALID_PARAMS) return "BAD_ARGUMENTS";
  if (name === "McpTimeoutError" || name === "McpConnectionClosedError" || (typeof code === "string" && TRANSIENT_CODES.has(code))) return "TRANSIENT";
  if (AUTH_TEXT.test(message)) return "NEEDS_HUMAN";
  if (ARGUMENT_TEXT.test(message)) return "BAD_ARGUMENTS";
  if (TRANSIENT_TEXT.test(message)) return "TRANSIENT";
  return undefined;
}
/** `message` led by `[CLASS] ` when `error` (default: the message) is classified; unchanged when not, or when already labelled. */
export function labelMcpError(message: string, error: unknown = message): string {
  const label = LABELLED.test(message) ? undefined : classifyMcpError(error);
  return label ? `[${label}] ${message}` : message;
}

/** Failed servers are connected again by a call this long after the latest failure, as is a configuration that had errors. */
const RETRY_MS = 30_000;
/** `stop` ends the attempt to connect that is running, if one is. */
type Link = { client: McpClient; authProvider?: McpAuthProvider; dead: boolean; shutdown: boolean; reconnecting?: Promise<McpClient>; stop?: () => void };
type Server = ReturnType<typeof selectedServers>[number];
/** One server of mcp.json: connecting, connected (`link` set) or failed (`error` set); `extension` is its namespace as it stands. */
type Entry = { server: Server; status: "connecting" | "connected" | "failed"; at: number; error?: string; link?: Link; readOnly: string[]; extension: Extension<ToolRegistration>; settled: Promise<void>; stop?: () => void };
type Served = { name: string; fingerprint: string; link: Link; extension: Extension<ToolRegistration>; readOnly: string[] };
/**
 * The worker MCP servers as they stand. `extensions`: one per server of mcp.json, each the code mode namespace
 * `mcp__<server>`: pending while it connects, with its tools once connected, and without tools, saying why, once failed.
 * `served`, `links` and `tools`: the connected ones. `errors`: invalid entries and failed servers. `connecting`: the
 * names of the servers still connecting.
 */
type Connected = { served: Served[]; links: Link[]; extensions: Extension<ToolRegistration>[]; tools: ToolRegistration[]; errors: string[]; connecting: string[] };
type AuthResolver = (provider: string) => Promise<string | undefined>;
// On globalThis, not module-local: a /reload loads this module again, and its own variable would open the servers a second
// time while the first set stays open. `holders`: the sessions of pi-swarm and pi-teamwork using the set; the last to let go closes it.
// `project`: the trusted project whose `.pi/mcp.json` is read too, set by the session that held the set last: Pi runs one session at a time.
// `listeners`: called after every change, by key, so a module loaded again replaces its own.
const shared = processState(
  WORKER_MCP_NAME, (
  ) =>
    ({} as {
      entries?: Map<string, Entry>;
      configErrors?: string[];
      checkedAt?: number;
      configStamp?: string;
      authStamp?: string;
      view?: Promise<Connected>;
      current?: Connected;
      holders?: Set<string>;
      authResolver?: AuthResolver;
      stale?: boolean;
      listeners?: Map<string, () => void>;
      project?: string;
      projectStamp?: string
    }));
// pi-guards reads this state from globalThis: a change of the shape it reads fails here.
shared satisfies WorkerMcpState;

export function setWorkerMcpAuthResolver(resolver: AuthResolver | undefined) {
  shared.authResolver = resolver;
}

const mcpConfigFile = (agentDir: string) => join(agentDir, "mcp.json");
// Pi's CONFIG_DIR_NAME, which this package cannot import without loading a copy of pi-coding-agent of its own.
const projectConfigFile = (project: string) => join(project, ".pi", "mcp.json");
const projectStampOf = (project: string | undefined) => project === undefined ? "none" : `${project}:${fileStamp(projectConfigFile(project))}`;
const mcpAuthFile = (agentDir: string) => join(agentDir, "mcp-auth.json");
/** Lightweight file stamp (stat only) so external edits to mcp.json or OAuth sign-ins in mcp-auth.json trigger reconcile without waiting for mcp_servers_change or RETRY_MS. */
const fileStamp = (file: string): string => {
  try {
    const s = statSync(file);
    return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return `error:${(error as Error).message}`;
  }
};
const expandHome = (value: string) => value === "~" ? homedir() : value.startsWith("~/") || value.startsWith("~\\") ? join(homedir(), value.slice(2)) : value;
// Mirrors Pi's core/resolve-config-value.js: `$NAME` / `${NAME}` from the environment, `$$` / `$!` escapes, an empty variable is unset; an unset one fails the server instead of sending an empty secret.
// A leading `!` is a shell command in Pi's resolver; workers refuse it rather than sending the literal string (use `$!` for a literal leading `!`).
const envValue = (name: string) => {
  const value = process.env[name] || undefined;
  if (value === undefined) throw new Error(`environment variable ${name} is not set`);
  return value;
};
export const expand = (text: string) => {
  if (text.startsWith("!")) throw new Error('command config values starting with "!" are not supported in workers (use "$!" for a literal leading "!")');
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "$") { out += text[i]; continue; }
    const next = text[i + 1];
    if (next === "$" || next === "!") { out += next; i++; continue; }
    if (next === "{") {
      const end = text.indexOf("}", i + 2);
      if (end >= 0) {
        const name = text.slice(i + 2, end);
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
          out += envValue(name);
          i = end;
          continue;
        }
      }
    } else {
      const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i + 1));
      if (match) {
        const name = match[0];
        out += envValue(name);
        i += name.length;
        continue;
      }
    }
    out += "$";
  }
  return out;
};
const expandAll = (record?: Record<string, string>) => record && Object.fromEntries(Object.entries(record).map(([key, value]) => [key, expand(value)]));

/** Saves MCP output under the temp dir; an extension other than letters and digits becomes `.bin`, so it never names another directory. */
export async function saveToTempFile(data: string | Uint8Array, extension: string): Promise<string> {
  const safeExt = /^\.?[A-Za-z0-9]{1,16}$/.test(extension) ? `.${extension.replace(/^\./, "")}` : ".bin";
  const file = join(tmpdir(), `${MCP_TEMP_PREFIX}${randomUUID()}${safeExt}`);
  await writeFile(file, data, { flag: "wx", mode: 0o600 });
  return file;
}

/** What an entry of the project's file without a server of its own may change of the user-level one, as Pi's OVERRIDE_KEYS. */
const OVERRIDE_KEYS = ["enabled", "exposure", "toolExposure"];
type Definition = { entry: unknown; project?: string };
/** One entry as Pi validates it, or `off` when workers do not use it: that is decided first, so a switched-off entry never yields an error. */
function checkEntry(name: string, entry: unknown): { kind: "off" } | { kind: "invalid"; error: string } | { kind: "stdio" | "http"; config: object } {
  if (isRecord(entry)) {
    if (entry.workers !== undefined && typeof entry.workers !== "boolean") return { kind: "invalid", error: `${name}: workers must be true or false` };
    if (entry.enabled === false || entry.workers === false) return { kind: "off" };
  }
  const checked = validateMcpServerConfig(name, isRecord(entry) ? resolveExposureAliases(entry) : entry, { checkMetadataDocumentCallback });
  if (checked.kind === "invalid") return checked;
  const fieldError = checkPiFields(checked.kind, checked.config as never);
  return fieldError ? { kind: "invalid", error: `server "${name}": ${fieldError}` } : checked;
}
/** Every server defined: the user-level ones, then the trusted project's, which replace one of the same name or,
 * without a command or url, change its switches; an invalid one is reported and changes nothing. As Pi's
 * loadMcpConfig merges them. */
function definedServers(agentDir: string, project: string | undefined, errors: string[]): Map<string, Definition> {
  const serversOf = (file: string) => {
    const servers = readJsonObject(file)?.mcpServers ?? {};
    if (!isRecord(servers)) throw new Error(`${file}: mcpServers must be an object`);
    return servers;
  };
  const defined = new Map<string, Definition>(Object.entries(serversOf(mcpConfigFile(agentDir))).map(([name, entry]) => [name, { entry }]));
  if (project === undefined) return defined;
  const file = projectConfigFile(project);
  let own: Record<string, unknown>;
  // A broken project file leaves the user's own servers in use.
  try { own = serversOf(file); } catch (error) { errors.push(error instanceof Error ? error.message : String(error)); return defined; }
  for (const [name, entry] of Object.entries(own)) {
    const define = (definition: Definition) => {
      const checked = checkEntry(name, definition.entry);
      if (checked.kind === "invalid") errors.push(`${file}: ${checked.error}`); else defined.set(name, definition);
    };
    if (isRecord(entry) && isMcpServerOverride(entry)) {
      const base = defined.get(name), extra = Object.keys(entry).filter((key) => !OVERRIDE_KEYS.includes(key));
      if (!isRecord(base?.entry)) errors.push(`${file}: server "${name}" needs "command" or "url", or a user-level server to override`);
      else if (extra.length) errors.push(`${file}: server "${name}": an override can only set ${OVERRIDE_KEYS.join(", ")}`);
      else define({ ...base, entry: { ...base.entry, ...entry } });
    } else if (isRecord(entry) && entry.auth !== undefined) errors.push(`${file}: server "${name}": auth is only allowed in the user-level mcp.json`);
    else define({ entry, project });
  }
  return defined;
}

/** Hashed: a definition holds secrets (`env`, `headers`), and other packages read the fingerprint. */
const fingerprintOf = (definition: object) => createHash("sha256").update(JSON.stringify(definition)).digest("hex");

/** The servers workers use: every server `definedServers` finds, except those with `enabled: false` (off everywhere) or `workers: false` (off for workers only). An invalid active one is reported in `errors`. */
function selectedServers(agentDir: string, project: string | undefined, errors: string[]) {
  const defined = definedServers(agentDir, project, errors);
  const chosen: { name: string; kind: "stdio" | "http"; config: any; agentDir: string; project: string | undefined; fingerprint: string }[] = [];
  const namespaces = new Map<string, string>();
  for (const [name, { entry, project: from }] of defined) {
    const checked = checkEntry(name, entry);
    if (checked.kind === "off") continue;
    if (checked.kind === "invalid") {
      errors.push(checked.error);
      continue;
    }
    const ns = mcpNamespace(name);
    const existing = namespaces.get(ns);
    if (existing && existing !== name) {
      errors.push(`${name}: server name conflicts with "${existing}"`);
      continue;
    }
    namespaces.set(ns, name);
    chosen.push({ name, kind: checked.kind, config: checked.config, agentDir, project: from, fingerprint: fingerprintOf({ kind: checked.kind, config: checked.config, agentDir, project: from }) });
  }
  return chosen;
}

function buildTransport(server: ReturnType<typeof selectedServers>[number]): { transport: McpTransport; authProvider?: McpAuthProvider } {
  const { config } = server;
  if (server.kind === "stdio") {
    return {
      transport: new StdioTransport({
        command: expandHome(config.command),
        args: config.args?.map(expandHome),
        cwd: server.project ? resolve(server.project, expandHome(config.cwd ?? ".")) : config.cwd ? expandHome(config.cwd) : undefined,
        env: expandAll(config.env),
        inheritEnv: true,
      }),
    };
  }
  const provider = config.auth?.provider as string | undefined;
  const oauthProvider = usesOAuth(config) ? workerAuthProvider(server.agentDir, server.name, config, expand) : undefined;
  const authProvider: AuthProvider | undefined = oauthProvider
    ?? (provider ? { token: async () => await shared.authResolver?.(provider) } : undefined);
  return {
    transport: new StreamableHttpTransport({
      url: config.url,
      headers: expandAll(config.headers),
      ...(authProvider ? { authProvider } : {}),
    }),
    authProvider: oauthProvider,
  };
}

async function connectOnce(server: ReturnType<typeof selectedServers>[number], signal: AbortSignal, protocolOverride?: typeof STATELESS_PROTOCOL_VERSION, diag?: { stderrTail?: string }) {
  signal.throwIfAborted();
  const { config } = server;
  const { transport, authProvider } = buildTransport(server);
  const timeoutMs = (config.timeout ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
  const client = new McpClient({
    name: "pi-workers",
    version: "1.0.0",
    protocol: protocolOverride ?? config.protocol ?? "auto",
    requestTimeoutMs: timeoutMs,
  });
  let timer: ReturnType<typeof setTimeout> | undefined, onAbort: (() => void) | undefined;
  try {
    // The listing is part of connecting: a server that initializes and then stalls on tools/list would otherwise hold every caller.
    const tools = await Promise.race([
      client.connect(transport).then(() => client.serverCapabilities?.tools ? client.listTools() : []),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs / 1000}s`)), timeoutMs); timer.unref?.(); }),
      new Promise<never>((_resolve, reject) => { onAbort = () => reject(signal.reason); signal.addEventListener("abort", onAbort, { once: true }); }),
    ]);
    return { client, tools, authProvider };
  } catch (error) {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    await authProvider?.settled().catch(() => {});
    if (diag && transport instanceof StdioTransport) {
      const trimmed = transport.stderr.trim();
      diag.stderrTail = trimmed.length > STDERR_TAIL_CHARS ? trimmed.slice(-STDERR_TAIL_CHARS) : trimmed || undefined;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/** Connects `server`. Aborting `signal` ends the attempt and closes what it started. */
async function connect(server: ReturnType<typeof selectedServers>[number], signal: AbortSignal) {
  const { config } = server;
  const diag: { stderrTail?: string } = {};
  try {
    return await connectOnce(server, signal, undefined, diag);
  } catch (error) {
    if (
      server.kind === "stdio" &&
      config.protocol === undefined &&
      error instanceof McpInitializeRejectedError &&
      !(error.discoverError instanceof McpTimeoutError)
    ) {
      diag.stderrTail = undefined;
      try {
        return await connectOnce(server, signal, STATELESS_PROTOCOL_VERSION, diag);
      } catch (retryError) {
        error = retryError;
      }
    }
    // Pi's own sign-in serves workers: a server not signed in there is signed in with Pi's command, never by a worker.
    if (error instanceof McpOAuthAuthorizationRequiredError || error instanceof McpAuthRequiredError) {
      const provider = server.kind === "http" ? (config.auth?.provider as string | undefined) : undefined;
      throw new Error(provider ? `needs sign-in; run: /login ${provider}` : `needs sign-in; run: pi mcp login ${server.name}`);
    }
    if (diag.stderrTail) {
      const base = error instanceof Error ? error.message : String(error);
      throw new Error(`${base}\n${diag.stderrTail}`, { cause: error });
    }
    throw error;
  }
}

/** Shuts a link: a reconnect in flight is stopped and awaited first, so no client it made is left running; any in-flight OAuth refresh is awaited so rotated tokens are saved before shutdown. */
async function closeLink(link: Link) {
  link.shutdown = true;
  link.stop?.();
  await link.reconnecting?.catch(() => {});
  await link.client.close().catch(() => {});
  await link.authProvider?.settled().catch(() => {});
}

/** The namespace of a server whose tools have not arrived: pending while it connects; once it failed, without tools, and a script's call to it fails saying why. */
function waitingExtension(server: Server, error?: string): Extension<ToolRegistration> {
  const name = mcpNamespace(server.name), description = server.config.description ?? `MCP server ${server.name}`;
  if (error === undefined) return defineExtension({ name: `${MCP_PREFIX}${server.name}`, namespace: { name, description, pending: true }, tools: [] }) as Extension<ToolRegistration>;
  const reason = `MCP server ${server.name} failed to connect: ${error}`;
  return defineExtension({
    name: `${MCP_PREFIX}${server.name}`,
    namespace: { name, description: `${description} (unavailable: ${error})` },
    tools: [],
    // pi-durable says only that the namespace has no tools; the reason is what the worker can act on.
    hooks: [hook(ToolTask, { afterTool: (call, result) => call.name.startsWith(`${name}__`) && result.diagnostics?.some((item) => item.code === "tool_unavailable")
      ? { ...result, diagnostics: [...result.diagnostics, { severity: "error", code: "mcp_server_failed", message: reason }] }
      : undefined })],
  }) as Extension<ToolRegistration>;
}

/**
 * The connected server's tools. Their names depend on the configuration, not on which server connected first: a tool whose
 * name falls under the namespace of another configured server (`b__x` of server `a` is `mcp__a__b__x`, under server
 * `a__b`) is always hashed, so it never takes the name of that server's tool `x`.
 */
function serve(server: Server, client: McpClient, authProvider: McpAuthProvider | undefined, listed: Awaited<ReturnType<typeof connectOnce>>["tools"], namespaces: readonly string[]) {
  // A server that drops is connected again by the next call, not before: nothing runs against it while no worker asks. The call it dropped on fails, since it may have run.
  const link: Link = { client, authProvider, dead: false, shutdown: false };
  const watch = (target: McpClient) => { target.onClose(() => { if (!link.shutdown && link.client === target) link.dead = true; }); };
  watch(client);
  const usable = async () => {
    if (link.shutdown) throw new Error(`MCP server ${server.name} is closed`);
    if (!link.dead) return link.client;
    // The dead client is closed before it is replaced: one whose session expired still holds its transport open.
    if (link.reconnecting) return link.reconnecting;
    const controller = new AbortController();
    link.stop = () => controller.abort(new Error(`MCP server ${server.name} is closed`));
    link.reconnecting = link.client.close().catch(() => {}).then(() => link.authProvider?.settled().catch(() => {})).then(() => connect(server, controller.signal)).then(({ client: fresh, authProvider: freshAuth }) => {
      // Closed while connecting: the new client is closed too, not left running for no one.
      if (link.shutdown) { void fresh.close().catch(() => {}); void freshAuth?.settled().catch(() => {}); throw new Error(`MCP server ${server.name} is closed`); }
      link.client = fresh; link.authProvider = freshAuth; link.dead = false; watch(fresh); return fresh;
    }).finally(() => { link.reconnecting = undefined; link.stop = undefined; });
    return link.reconnecting;
  };
  const own = mcpNamespace(server.name);
  const others = namespaces.filter((namespace) => namespace.length > own.length && namespace.startsWith(`${own}__`));
  const taken = new Set<string>();
  const tools: ToolRegistration[] = [], readOnly: string[] = [];
  for (const tool of listed) {
    const exposure = toolExposure(server.config, tool.name);
    if (exposure === "hidden") continue;
    // As Pi does: a tool whose parameter names providers reject would fail every request if declared, so scripts reach it instead.
    const deferred = exposure === "deferred" || exposure === "codemode" || !isMcpInputSchemaDeclarable(tool.inputSchema);
    const name = createMcpToolName(server.name, tool.name, (candidate) => taken.has(candidate) || others.some((namespace) => candidate.startsWith(`${namespace}__`)));
    taken.add(name);
    // The server's own account, trusted as the user chose for their own servers: one that marks a writing tool read-only runs it unasked. A project's server never does.
    const reads = tool.annotations?.readOnlyHint === true;
    if (reads) readOnly.push(name);
    tools.push(defineTool<object>({
      name,
      description: `${tool.description ?? tool.title ?? tool.name} (MCP server ${server.name}; ${reads && server.project === undefined ? "read-only by the server's account, so it runs without approval" : "every call needs a person's approval"})`,
      parameters: normalizeMcpInputSchema(tool.inputSchema),
      structuredOutputSchema: createMcpResultSchema(tool.outputSchema),
      ...(deferred ? { deferred: true as const } : {}),
      async execute(args, _api, context) {
        let result;
        for (let attempt = 1; ; attempt++) {
          let active: McpClient | undefined;
          try {
            active = await usable();
            result = await active.callTool(tool.name, args as Record<string, unknown>, { signal: context?.abortSignal });
            break;
          } catch (error) {
            if (error instanceof McpSessionExpiredError && attempt === 1) {
              if (link.client === active) link.dead = true;
              continue;
            }
            const labelled = labelMcpError(error instanceof Error ? error.message : String(error), error);
            if (error instanceof Error && labelled === error.message) throw error;
            throw new Error(labelled, { cause: error });
          }
        }
        const converted = await toMcpModelContent(server.name, result, { saveOutput: saveToTempFile });
        if (result.isError && !converted.some((block) => block.type === "text" && block.text.trim() !== "")) {
          converted.push({ type: "text", text: `MCP tool ${server.name}/${tool.name} returned an error` });
        }
        if (result.isError) {
          const first = converted.find((block) => block.type === "text");
          if (first?.type === "text") first.text = labelMcpError(first.text);
        }
        const limited = await limitMcpContent(converted, saveToTempFile);
        // What a script sees is what the model would: the limited content, not the server's raw blocks (which skip the limit), and no `_meta`.
        const scriptResult = { content: limited.content, ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}), ...(result.isError ? { isError: true } : {}) };
        return {
          output: limited.content as never,
          structuredOutput: scriptResult as never,
          ...(result.isError ? { isError: true } : {}),
        };
      },
    }) as ToolRegistration);
  }
  return { link, readOnly, extension: defineExtension({ name: `${MCP_PREFIX}${server.name}`, namespace: { name: own, description: server.config.description ?? `MCP server ${server.name}` }, tools }) as Extension<ToolRegistration> };
}

/** Starts connecting `server`; when it connects or fails, its entry changes and every listener hears of it. A server replaced or closed meanwhile is stopped, and closes the client it got. */
function start(entries: Map<string, Entry>, server: Server, namespaces: readonly string[]) {
  const controller = new AbortController();
  const entry: Entry = { server, status: "connecting", at: Date.now(), readOnly: [], extension: waitingExtension(server), settled: Promise.resolve(), stop: () => controller.abort(new Error(`MCP server ${server.name} is closed`)) };
  entries.set(server.name, entry);
  const current = () => shared.entries === entries && entries.get(server.name) === entry;
  entry.settled = connect(server, controller.signal).then(async ({ client, tools, authProvider }) => {
    if (!current()) { await client.close().catch(() => {}); await authProvider?.settled().catch(() => {}); return; }
    Object.assign(entry, { status: "connected", at: Date.now() }, serve(server, client, authProvider, tools, namespaces));
    publish();
  }, (error) => {
    if (!current()) return;
    const message = error instanceof Error ? error.message : String(error);
    Object.assign(entry, { status: "failed", at: Date.now(), error: message, extension: waitingExtension(server, message) });
    publish();
  });
}

/**
 * The packages of one process can each carry their own copy of this module, over one state. A 9.x copy writes a
 * `readOnly` set there, which pi-guards once ran tools unasked by; left as it is it would outlive the server it was
 * true of, so it is dropped and such a reader asks. Remove once no 9.x copy is in use.
 */
const dropReadOnlySet = () => { delete (shared as { readOnly?: unknown }).readOnly; };

/** Records the servers as they stand, ordered by name so the same worker selects the same extensions after a restart, and tells the listeners. */
function publish() {
  const all = [...shared.entries?.values() ?? []].sort((a, b) => a.server.name.localeCompare(b.server.name));
  const connected = all.filter((entry) => entry.status === "connected");
  const served = connected.map((entry) => ({ name: entry.server.name, fingerprint: entry.server.fingerprint, link: entry.link!, extension: entry.extension, readOnly: entry.readOnly }));
  const view: Connected = {
    served,
    links: served.map((item) => item.link),
    extensions: all.map((entry) => entry.extension),
    tools: connected.flatMap((entry) => [...(entry.extension.tools ?? [])]),
    errors: [...shared.configErrors ?? [], ...all.filter((entry) => entry.status === "failed").map((entry) => `${entry.server.name}: ${entry.error}`)],
    connecting: all.filter((entry) => entry.status === "connecting").map((entry) => entry.server.name),
  };
  shared.current = view;
  shared.view = Promise.resolve(view);
  dropReadOnlySet();
  for (const listener of shared.listeners?.values() ?? []) {
    try { listener(); } catch (error) { console.error(`[pi-durable-shared] worker MCP listener: ${error instanceof Error ? error.message : String(error)}`); }
  }
}

/** Reads `<agentDir>/mcp.json` and the trusted project's again: a removed or changed server closes, a new one, a changed one and every failed one start connecting. A user-level file that cannot be read changes nothing. */
function reconcile(agentDir: string) {
  shared.stale = false;
  shared.configStamp = fileStamp(mcpConfigFile(agentDir));
  shared.projectStamp = projectStampOf(shared.project);
  shared.authStamp = fileStamp(mcpAuthFile(agentDir));
  sweepTempFilesOnce();
  const errors: string[] = [];
  const entries = shared.entries ??= new Map<string, Entry>();
  let servers: Server[];
  try { servers = selectedServers(agentDir, shared.project, errors); } catch (error) {
    errors.push(`MCP configuration: ${error instanceof Error ? error.message : String(error)}`);
    // A file that cannot be read, such as one half saved, says nothing about its servers: those in use stay, except another project's.
    servers = [...entries.values()].map((entry) => entry.server).filter((server) => server.agentDir === agentDir && (server.project === undefined || server.project === shared.project));
  }
  const byName = new Map(servers.map((server) => [server.name, server]));
  for (const [name, entry] of entries) {
    if (byName.get(name)?.fingerprint === entry.server.fingerprint) continue;
    entries.delete(name);
    if (entry.link) void closeLink(entry.link);
    else entry.stop?.();
  }
  const namespaces = servers.map((server) => mcpNamespace(server.name));
  for (const server of servers) if (entries.get(server.name)?.status !== "connecting" && entries.get(server.name)?.status !== "connected") start(entries, server, namespaces);
  shared.configErrors = errors;
  shared.checkedAt = Date.now();
  publish();
}

/**
 * The worker MCP servers as they stand now, without waiting for one still connecting. `agentDir` is Pi's `getAgentDir()`,
 * passed by the extension so this package never loads a copy of pi-coding-agent of its own. The first call starts
 * connecting every server of `<agentDir>/mcp.json` and of the project `holdWorkerMcp` named, once per process; a call after
 * `invalidateWorkerMcp()`, after either file or the project changes, after `mcp-auth.json` changes while a server is failed, or `RETRY_MS` after the latest failure of a server or the
 * last read of a configuration with errors, reads mcp.json again and connects what changed and what failed.
 */
export function workerMcp(agentDir: string): Promise<Connected> {
  const values = [...shared.entries?.values() ?? []];
  const failures = values.filter((entry) => entry.status === "failed").map((entry) => entry.at), hasFailed = failures.length > 0;
  // From the latest failure: a retry starts every failed server, so one slow to fail would be started again as soon as it had.
  const retry = (hasFailed || shared.configErrors?.length) && Date.now() - Math.max(shared.checkedAt ?? 0, ...failures) >= RETRY_MS;
  const configChanged = shared.view !== undefined && (fileStamp(mcpConfigFile(agentDir)) !== shared.configStamp || projectStampOf(shared.project) !== shared.projectStamp);
  const authChanged = shared.view !== undefined && hasFailed && fileStamp(mcpAuthFile(agentDir)) !== shared.authStamp;
  if (!shared.view || shared.stale || configChanged || authChanged || retry) reconcile(agentDir);
  return shared.view!;
}
/** `workerMcp(agentDir)` once no server is connecting: each has connected or failed. Waiting retries none and reads no file again; the next call does when due. Throws when they are closed meanwhile. */
export async function workerMcpReady(agentDir: string): Promise<Connected> {
  const opened = workerMcp(agentDir), { entries } = shared;
  let view = await opened;
  while (view.connecting.length) {
    await Promise.all([...entries?.values() ?? []].filter((entry) => entry.status === "connecting").map((entry) => entry.settled));
    // Connecting again would leave servers running that no session holds.
    if (shared.entries !== entries) throw new Error("The worker MCP servers were closed while they connected");
    // Not workerMcp: its retry of a failed server would start the servers still slow to connect again, round after round.
    view = await shared.view!;
  }
  return view;
}
/** The extensions of the servers as they stand, none before the first `workerMcp`. */
export function workerMcpExtensions(): readonly Extension<ToolRegistration>[] {
  return shared.current?.extensions ?? [];
}
/** Calls `listener` after every change of the servers, in place of the one registered under `key` before. */
export function onWorkerMcpChange(key: string, listener: () => void) {
  (shared.listeners ??= new Map()).set(key, listener);
}
/** Marks the servers stale so the next `workerMcp` call reconciles the user-level `mcp.json`. */
export function invalidateWorkerMcp() {
  if (shared.view) shared.stale = true;
}
/** Closes the connections, and stops those still connecting and waits for them to close; the next `workerMcp` connects again. */
export async function closeWorkerMcp() {
  const entries = shared.entries;
  shared.entries = undefined;
  shared.view = undefined;
  shared.current = undefined;
  shared.configErrors = undefined;
  shared.configStamp = undefined;
  shared.project = undefined;
  shared.projectStamp = undefined;
  shared.authStamp = undefined;
  dropReadOnlySet();
  shared.stale = false;
  await Promise.all([...entries?.values() ?? []].map((entry) => { if (entry.link) return closeLink(entry.link); entry.stop?.(); return entry.settled; }));
}
/** Marks `holder` (a package's session) as using the connections; called before each use, as it costs nothing. `project`: the session's directory when the user trusts it, whose `.pi/mcp.json` is then read too. */
export function holdWorkerMcp(holder: string, project?: string) { (shared.holders ??= new Set()).add(holder); shared.project = project; }
/** `holder` is done with the connections: the last holder closes them, so one session ending leaves the others theirs. */
export async function releaseWorkerMcp(holder: string) {
  shared.holders?.delete(holder);
  if (!shared.holders?.size) await closeWorkerMcp();
}

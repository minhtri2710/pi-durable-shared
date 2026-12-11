import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { defineExtension, defineTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  createMcpResultSchema,
  createMcpToolName,
  isMcpInputSchemaDeclarable,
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
import { McpOAuthAuthorizationRequiredError } from "@earendil-works/pi-mcp/oauth";
import { processState } from "./process-state.ts";
import { MCP_TEMP_PREFIX, sweepTempFilesOnce } from "./retention.ts";
import { WORKER_MCP_NAME } from "./guards-host.ts";
import { MCP_PREFIX } from "./worker-extensions.ts";
import { checkMetadataDocumentCallback, usesOAuth, workerAuthProvider } from "./mcp-oauth.ts";

const CONNECT_MS = 20_000;
// Pi's core/mcp-servers.js is not exported by pi-coding-agent, so its checks beyond pi-mcp's are mirrored here.
const EXPOSURES = ["codemode", "deferred", "direct", "hidden"] as const;
type Exposure = (typeof EXPOSURES)[number];
// Pi-wire-compat, not legacy: Pi 1.9.0's core/mcp-servers.js (MCP_EXPOSURE_ALIASES) still accepts "codemode-deferred" in mcp.json, so a file Pi loads must load here. Remove with Pi's alias.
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

/** A set with an unusable server is opened again by a call this long after it, keeping the servers that connected. */
const RETRY_MS = 30_000;
/** `extensions`: one per connected server, each a code mode namespace. `tools`: all their tools. */
type Link = { client: McpClient; dead: boolean; shutdown: boolean; reconnecting?: Promise<McpClient> };
type Served = { name: string; fingerprint: string; link: Link; extension: Extension<ToolRegistration>; readOnly: string[] };
type Connected = { served: Served[]; links: Link[]; extensions: Extension<ToolRegistration>[]; tools: ToolRegistration[]; errors: string[]; at: number };
type AuthResolver = (provider: string) => Promise<string | undefined>;
// On globalThis, not module-local: a /reload loads this module again, and its own variable would open the servers a second
// time while the first set stays open. `holders`: the sessions of pi-swarm and pi-teamwork using the set; the last to let go closes it.
// `readOnly`: the tools of the open set whose server marks them `readOnlyHint`; pi-guards runs those without asking.
const shared = processState(WORKER_MCP_NAME, () => ({} as { connecting?: Promise<Connected>; settled?: Connected; holders?: Set<string>; readOnly?: ReadonlySet<string>; authResolver?: AuthResolver; stale?: boolean }));

export function setWorkerMcpAuthResolver(resolver: AuthResolver | undefined) {
  shared.authResolver = resolver;
}

const readJson = (file: string): unknown => { try { return JSON.parse(readFileSync(file, "utf8")); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; } };
const expandHome = (value: string) => value === "~" ? homedir() : value.startsWith("~/") || value.startsWith("~\\") ? join(homedir(), value.slice(2)) : value;
// Mirrors Pi's core/resolve-config-value.js: `$NAME` / `${NAME}` from the environment, `$$` / `$!` escapes, an empty variable is unset; an unset one fails the server instead of sending an empty secret.
const envValue = (name: string) => {
  const value = process.env[name] || undefined;
  if (value === undefined) throw new Error(`environment variable ${name} is not set`);
  return value;
};
export const expand = (text: string) => {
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

/** The servers workers use: every server the user-level `<agent dir>/mcp.json` defines, except those with `enabled: false` (off everywhere) or `workers: false` (off for workers only). Those are skipped before validation, so a switched-off entry never yields an error. An invalid active one is reported in `errors`. */
function selectedServers(errors: string[]) {
  const defined = (readJson(join(getAgentDir(), "mcp.json")) as { mcpServers?: Record<string, unknown> } | undefined)?.mcpServers ?? {};
  const chosen: { name: string; kind: "stdio" | "http"; config: any; fingerprint: string }[] = [];
  const namespaces = new Map<string, string>();
  for (const name of Object.keys(defined)) {
    const entry = defined[name];
    if (entry && typeof entry === "object") {
      const { enabled, workers } = entry as { enabled?: unknown; workers?: unknown };
      if (workers !== undefined && typeof workers !== "boolean") {
        errors.push(`${name}: workers must be true or false`);
        continue;
      }
      if (enabled === false || workers === false) continue;
    }
    const checked = validateMcpServerConfig(name, isRecord(entry) ? resolveExposureAliases(entry) : entry, { checkMetadataDocumentCallback });
    if (checked.kind === "invalid") {
      errors.push(checked.error);
      continue;
    }
    const fieldError = checkPiFields(checked.kind, checked.config as never);
    if (fieldError) {
      errors.push(`server "${name}": ${fieldError}`);
      continue;
    }
    const ns = mcpNamespace(name);
    const existing = namespaces.get(ns);
    if (existing && existing !== name) {
      errors.push(`${name}: server name conflicts with "${existing}"`);
      continue;
    }
    namespaces.set(ns, name);
    chosen.push({ name, kind: checked.kind, config: checked.config, fingerprint: JSON.stringify({ kind: checked.kind, config: checked.config }) });
  }
  return chosen;
}

function buildTransport(server: ReturnType<typeof selectedServers>[number]): McpTransport {
  const { config } = server;
  if (server.kind === "stdio") {
    return new StdioTransport({
      command: expandHome(config.command),
      args: config.args?.map(expandHome),
      cwd: config.cwd ? expandHome(config.cwd) : undefined,
      env: expandAll(config.env),
      inheritEnv: true,
    });
  }
  const provider = config.auth?.provider as string | undefined;
  const authProvider: AuthProvider | undefined = usesOAuth(config)
    ? workerAuthProvider(server.name, config, expand)
    : provider
      ? { token: async () => await shared.authResolver?.(provider), settled: async () => {} }
      : undefined;
  return new StreamableHttpTransport({
    url: config.url,
    headers: expandAll(config.headers),
    ...(authProvider ? { authProvider } : {}),
  });
}

async function connectOnce(server: ReturnType<typeof selectedServers>[number], protocolOverride?: typeof STATELESS_PROTOCOL_VERSION) {
  const { config } = server;
  const transport = buildTransport(server);
  const client = new McpClient({
    name: "pi-workers",
    version: "1.0.0",
    protocol: protocolOverride ?? config.protocol ?? "auto",
    connectTimeoutMs: CONNECT_MS,
    ...(config.timeout ? { requestTimeoutMs: config.timeout * 1000 } : {}),
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // The listing is part of connecting: a server that initializes and then stalls on tools/list would otherwise hold every caller.
    const tools = await Promise.race([
      client.connect(transport).then(() => client.serverCapabilities?.tools ? client.listTools() : []),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${CONNECT_MS / 1000}s`)), CONNECT_MS); }),
    ]);
    return { client, tools };
  } catch (error) {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function connect(server: ReturnType<typeof selectedServers>[number]) {
  const { config } = server;
  try {
    return await connectOnce(server);
  } catch (error) {
    if (
      server.kind === "stdio" &&
      config.protocol === undefined &&
      error instanceof McpInitializeRejectedError &&
      !(error.discoverError instanceof McpTimeoutError)
    ) {
      try {
        return await connectOnce(server, STATELESS_PROTOCOL_VERSION);
      } catch (retryError) {
        error = retryError;
      }
    }
    // Pi's own sign-in serves workers: a server not signed in there is signed in with Pi's command, never by a worker.
    if (error instanceof McpOAuthAuthorizationRequiredError || error instanceof McpAuthRequiredError) {
      const provider = server.kind === "http" ? (config.auth?.provider as string | undefined) : undefined;
      throw new Error(provider ? `needs sign-in; run: /login ${provider}` : `needs sign-in; run: pi mcp login ${server.name}`);
    }
    throw error;
  }
}

/** Shuts a link: a reconnect in flight is awaited first, so it sees `shutdown` and closes the client it made instead of leaving it running. */
async function closeLink(link: Link) {
  link.shutdown = true;
  await link.reconnecting?.catch(() => {});
  await link.client.close().catch(() => {});
}

/** Connects the selected servers; those `previous` holds connected with unchanged config are kept, and removed or changed ones close. */
async function open(previous?: Connected): Promise<Connected> {
  const errors: string[] = [];
  let servers: ReturnType<typeof selectedServers> = [];
  try { servers = selectedServers(errors); } catch (error) { errors.push(`MCP configuration: ${error instanceof Error ? error.message : String(error)}`); }
  const byName = new Map(servers.map((server) => [server.name, server]));
  const kept = (previous?.served ?? []).filter((item) => byName.get(item.name)?.fingerprint === item.fingerprint);
  for (const item of previous?.served ?? []) if (!kept.includes(item)) void closeLink(item.link);
  // Connected in parallel, named one by one in name order after: the same servers give the same tool names after a restart.
  const fresh = await Promise.all(servers.filter((server) => !kept.some((item) => item.name === server.name)).map(async (server) => {
    try { return { server, ...(await connect(server)) }; } catch (error) { errors.push(`${server.name}: ${error instanceof Error ? error.message : String(error)}`); return undefined; }
  }));
  const taken = new Set(kept.flatMap((item) => (item.extension.tools ?? []).map((tool) => tool.name)));
  const served = [...kept];
  for (const { server, client, tools: listed } of fresh.filter((item) => item !== undefined).sort((a, b) => a.server.name.localeCompare(b.server.name))) {
    // A server that drops is connected again by the next call, not before: nothing runs against it while no worker asks. The call it dropped on fails, since it may have run.
    const link: Link = { client, dead: false, shutdown: false };
    const watch = (target: McpClient) => { target.onClose(() => { if (!link.shutdown && link.client === target) link.dead = true; }); };
    watch(client);
    const usable = async () => {
      if (link.shutdown) throw new Error(`MCP server ${server.name} is closed`);
      if (!link.dead) return link.client;
      // The dead client is closed before it is replaced: one whose session expired still holds its transport open.
      if (!link.reconnecting) void link.client.close().catch(() => {});
      link.reconnecting ??= connect(server).then(({ client: fresh }) => {
        // Closed while connecting: the new client is closed too, not left running for no one.
        if (link.shutdown) { void fresh.close().catch(() => {}); throw new Error(`MCP server ${server.name} is closed`); }
        link.client = fresh; link.dead = false; watch(fresh); return fresh;
      }).finally(() => { link.reconnecting = undefined; });
      return link.reconnecting;
    };
    const tools: ToolRegistration[] = [], readOnly: string[] = [];
    for (const tool of listed) {
      const exposure = toolExposure(server.config, tool.name);
      if (exposure === "hidden") continue;
      // As Pi does: a tool whose parameter names providers reject would fail every request if declared, so scripts reach it instead.
      const deferred = exposure === "deferred" || exposure === "codemode" || !isMcpInputSchemaDeclarable(tool.inputSchema);
      const name = createMcpToolName(server.name, tool.name, (candidate) => taken.has(candidate));
      taken.add(name);
      // The server's own account, trusted as the user chose: a server that marks a writing tool read-only runs it unasked.
      const reads = tool.annotations?.readOnlyHint === true;
      if (reads) readOnly.push(name);
      tools.push(defineTool<object>({
        name,
        description: `${tool.description ?? tool.title ?? tool.name} (MCP server ${server.name}; ${reads ? "read-only by the server's account, so it runs without approval" : "every call needs a person's approval"})`,
        parameters: normalizeMcpInputSchema(tool.inputSchema),
        structuredOutputSchema: createMcpResultSchema(tool.outputSchema),
        ...(deferred ? { deferred: true as const } : {}),
        async execute(args, _api, context) {
          let result;
          for (let attempt = 1; ; attempt++) {
            const active = await usable();
            try {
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
    served.push({ name: server.name, fingerprint: server.fingerprint, link, readOnly, extension: defineExtension({ name: `${MCP_PREFIX}${server.name}`, namespace: { name: server.name, description: server.config.description ?? `MCP server ${server.name}` }, tools }) as Extension<ToolRegistration> });
  }
  // Ordered by name, so the same worker selects the same extensions after a restart.
  served.sort((a, b) => a.name.localeCompare(b.name));
  const extensions = served.map((item) => item.extension);
  return { served, links: served.map((item) => item.link), errors, extensions, tools: extensions.flatMap((extension) => [...(extension.tools ?? [])]), at: Date.now() };
}

/**
 * The MCP tools workers may call, connected once per process; `errors` names servers of `mcp.json` that were unusable.
 * A set with errors is opened again once `RETRY_MS` have passed, so a server that was down, or a fixed configuration, is
 * picked up without a restart.
 */
export function workerMcp(): Promise<Connected> {
  const settled = shared.settled;
  if (shared.connecting && !(settled?.errors.length && Date.now() - settled.at >= RETRY_MS) && !shared.stale) return shared.connecting;
  // An open still in flight is waited for, so its connections are the ones reconciled, not left running beside a second set.
  const previous = settled ? Promise.resolve(settled) : shared.connecting?.catch(() => undefined) ?? Promise.resolve(undefined);
  shared.stale = false;
  shared.settled = undefined;
  sweepTempFilesOnce();
  const connecting = shared.connecting = previous.then((last) => open(last)).then(
    (value) => { if (shared.connecting === connecting) { shared.settled = value; shared.readOnly = new Set(value.served.flatMap((item) => item.readOnly)); } return value; },
    (error) => { if (shared.connecting === connecting) shared.connecting = undefined; throw error; },
  );
  return connecting;
}
/** Marks the cached MCP set stale so the next `workerMcp()` call reconciles the user-level `mcp.json`. */
export function invalidateWorkerMcp() {
  if (shared.connecting || shared.settled) shared.stale = true;
}
/** Closes the connections; the next `workerMcp()` connects again. */
export async function closeWorkerMcp() {
  const current = shared.connecting;
  shared.connecting = undefined; shared.settled = undefined; shared.readOnly = undefined; shared.stale = false;
  if (current) await Promise.all((await current.catch(() => undefined))?.links.map(closeLink) ?? []);
}
/** Marks `holder` (a package's session) as using the connections; called before each use, as it costs nothing. */
export function holdWorkerMcp(holder: string) { (shared.holders ??= new Set()).add(holder); }
/** `holder` is done with the connections: the last holder closes them, so one session ending leaves the others theirs. */
export async function releaseWorkerMcp(holder: string) {
  shared.holders?.delete(holder);
  if (!shared.holders?.size) await closeWorkerMcp();
}

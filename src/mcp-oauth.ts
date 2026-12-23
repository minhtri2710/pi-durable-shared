import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import { createMcpAuthProvider, McpRefreshLockBusyError, type McpAuthProvider, type McpOAuthServerStore, type McpOAuthSettings, type McpOAuthState } from "@earendil-works/pi-mcp/oauth";

// Loaded on first use: proper-lockfile installs signal-exit's process listeners when it loads, and each extension has its
// own copy of this package, so loading it with the module would add a set to every Pi start that never signs in.
const require = createRequire(import.meta.url);
const lockfile = (): typeof import("proper-lockfile") => require("proper-lockfile");

/**
 * Pi's OAuth sign-in for remote MCP servers, read and refreshed from a worker's own connection. Pi keeps it in
 * `<agent dir>/mcp-auth.json` keyed `<namespace>|<url>`, with a refresh lock per server beside it; this uses both the
 * same way, so a sign-in done with `pi mcp login` serves workers, and a token either side refreshes serves the other.
 * Pi does not export its store, so this mirrors it (as search-tools.ts mirrors Pi's tool-manager). A worker never opens
 * a browser: a server that is not signed in fails with `pi mcp login <name>` as the way out.
 */
const REFRESH_LOCK_STALE_MS = 20_000, REFRESH_LOCK_WAIT_MS = 25_000, REFRESH_LOCK_RETRY_MS = 100;
// As Pi's own store: a short synchronous wait for the file lock another process holds.
const FILE_LOCK_ATTEMPTS = 10, FILE_LOCK_DELAY_MS = 20;
const CLIENT_NAME = "pi";
// Pi's Client ID Metadata Documents list `/callback` on localhost and 127.0.0.1; a client signed in through one needs it to refresh.
const DOCUMENTS = {
  baseUrl: "https://pi.dev/oauth",
  listsRedirectUrl: (callbackUrl: string) => {
    if (!URL.canParse(callbackUrl)) return false;
    const url = new URL(callbackUrl);
    return (
      url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1") &&
      url.pathname === "/callback" &&
      !url.search &&
      !url.hash
    );
  }
};
export const checkMetadataDocumentCallback = (callbackUrl: string | undefined) =>
  callbackUrl === undefined || DOCUMENTS.listsRedirectUrl(callbackUrl)
    ? undefined
    : 'oauth.clientRegistration "cimd" requires oauth.callbackUrl on localhost or 127.0.0.1 with path /callback';

type States = Record<string, McpOAuthState>;
const parse = (text: string | undefined): States => { if (!text?.trim()) return {}; const value: unknown = JSON.parse(text); return typeof value === "object" && value !== null && !Array.isArray(value) ? value as States : {}; };

/** Reads `<agentDir>/mcp-auth.json` under its lock, applies `change` to the states and writes them back when it returns a result with `write`. */
export function withFile<T>(agentDir: string, change: (states: States) => { result: T; write?: boolean }): T {
  const file = join(agentDir, "mcp-auth.json");
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  // `wx`: created only when absent, so a racing writer's tokens are never replaced by an empty file.
  try { writeFileSync(file, "{}", { encoding: "utf-8", mode: 0o600, flag: "wx" }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const release = lockSync(file);
  try {
    const states = parse(readFileSync(file, "utf-8"));
    const { result, write } = change(states);
    if (write) {
      // Written beside and renamed over, so a crash mid-write leaves the old file, not a cut one.
      // Beside the real file, so a symlinked store keeps its link; wx, so a file or link planted at the temp name is never followed.
      const target = realpathSync(file), temp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      try { writeFileSync(temp, `${JSON.stringify(states, null, 2)}\n`, { encoding: "utf-8", mode: 0o600, flag: "wx" }); renameSync(temp, target); }
      catch (error) { rmSync(temp, { force: true }); throw error; }
    }
    return result;
  } finally { release(); }
}
function lockSync(file: string) {
  for (let attempt = 1; ; attempt++) {
    try { return lockfile().lockSync(file); } catch (error) {
      if ((error as { code?: string }).code !== "ELOCKED" || attempt === FILE_LOCK_ATTEMPTS) throw error;
      // Synchronous, as the store's callers are.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, FILE_LOCK_DELAY_MS);
    }
  }
}

/** One server's state, keyed as Pi keys it, with Pi's refresh lock file so Pi and workers never refresh one grant twice. */
function storeFor(agentDir: string, name: string, serverUrl: string): McpOAuthServerStore {
  const key = `${mcpNamespace(name)}|${String(new URL(serverUrl))}`;
  return {
    load: () => withFile(agentDir, (states) => ({ result: states[key] })),
    save: (state) => withFile(agentDir, (states) => { states[key] = state; return { result: undefined, write: true }; }),
    async withRefreshLock(fn) {
      const dir = agentDir;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
      const release = await lockfile().lock(join(dir, `mcp-auth-refresh-${hash}`), {
        realpath: false, stale: REFRESH_LOCK_STALE_MS,
        retries: { retries: REFRESH_LOCK_WAIT_MS / REFRESH_LOCK_RETRY_MS, factor: 1, minTimeout: REFRESH_LOCK_RETRY_MS, maxTimeout: REFRESH_LOCK_RETRY_MS },
        onCompromised: () => {},
      }).catch((error: unknown) => { throw (error as { code?: string })?.code === "ELOCKED" ? new McpRefreshLockBusyError() : error; });
      try { return await fn(); } finally { await release().catch(() => {}); }
    },
  };
}

/** The `oauth` entry of an `mcp.json` server as sign-in settings; `${NAME}` in the secret reads the environment. */
function settingsOf(oauth: Record<string, unknown> | undefined, env: (text: string) => string): McpOAuthSettings {
  if (!oauth) return {};
  const text = (value: unknown) => typeof value === "string" ? value : undefined;
  const secret = text(oauth.clientSecret), metadata = text(oauth.authServerMetadataUrl);
  return {
    clientId: text(oauth.clientId), clientSecret: secret === undefined ? undefined : env(secret),
    callbackPort: typeof oauth.callbackPort === "number" ? oauth.callbackPort : undefined, callbackUrl: text(oauth.callbackUrl),
    scope: text(oauth.scope), clientName: text(oauth.clientName),
    clientRegistration: oauth.clientRegistration === "dcr" || oauth.clientRegistration === "cimd" || oauth.clientRegistration === "auto" ? oauth.clientRegistration : undefined,
    ...(metadata ? { authServerMetadataUrl: new URL(metadata) } : {}),
  };
}

/** Whether Pi would sign this server in with OAuth: an HTTP server with no `Authorization` header of its own. */
export const usesOAuth = (config: { headers?: Record<string, string>; auth?: unknown }) => !config.auth && !Object.keys(config.headers ?? {}).some((header) => header.toLowerCase() === "authorization");

/** An auth provider reading Pi's stored sign-in for `name` in `agentDir`; its requests fail with an authorization error until `pi mcp login`. */
export function workerAuthProvider(agentDir: string, name: string, config: { url: string; oauth?: Record<string, unknown> }, env: (text: string) => string): McpAuthProvider {
  const { oauth } = config;
  return createMcpAuthProvider({
    serverUrl: config.url, store: storeFor(agentDir, name, config.url), settings: () => settingsOf(oauth, env), onChallenge: () => {},
    clientName: CLIENT_NAME, clientMetadataDocuments: DOCUMENTS,
  });
}

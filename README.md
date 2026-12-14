# pi-durable-shared

The durable runtime, MCP, search and code mode helpers that pi-orchestrator, pi-swarm, pi-teamwork and pi-schedule used to carry as byte-identical copies. One package, one copy.

## Modules

Install with `npm install @minhtri2710/pi-durable-shared`. Import each as `@minhtri2710/pi-durable-shared/<module>` (built to `dist/<module>.js` with `.d.ts`).

- `process-state`: `processState(key, init)`, the one way to keep state on `globalThis` so it outlives a `/reload` and is shared by every copy of this package in the process. The key is used as given (`pi-guards` reads `pi-worker-mcp`).
- `durable-runtime`, `session-store`, `session-lock`: the per-session durable harness, its SQLite store and its lock (a stale reclaim claim ages by `ctime`; a reclaimer removes a claim or lock only while it is still the file it saw). `flushDurableUsage(runtime, pi, kind, note?)` forwards worker usage to the session: each row is reported inside the commit that advances its watermark, a row `appendUsage` rejects keeps its watermark and is reported by the next flush, and flushes in parallel never report one delta twice.
- `worker-extensions`: the worker-extension registry. `registerWorkerExtension(extension)` offers an extension named `workers.ext.<name>` to every durable worker: swarm workers, teamwork tasks and the orchestrator executor. It returns the function that unregisters it. `workerExtensions()` lists the registered ones. The registry is process-wide, so it survives `/reload` and is shared by every copy of this package. Each `getDurableRuntime` installs the registered extensions (a re-registered one replaces the old object) and uninstalls one that was unregistered; only `workers.ext.*` and `workers.mcp.*` names are touched. A runtime open before a registration picks it up at its next `getDurableRuntime`. pi-background is the first user. `workerCodingTools()` gives `bash` a default timeout of 600 seconds; a call's own `timeout` wins.
- `mcp-tools`, `mcp-oauth`: MCP servers for workers: every server of the user-level `<agent dir>/mcp.json` except those with `enabled: false` (off everywhere) or `workers: false` (off for workers only), connected separately from Pi's own. A switched-off entry is skipped before validation, so it never yields an error. An invalid or failing active server is reported in `errors`, not thrown. Servers connect on their own: `workerMcp()` returns the servers as they stand without waiting (`connecting` names those still connecting), and `workerMcpReady()` waits until each has connected or failed. Each server is the code mode namespace `mcp__<server>` (extension `workers.mcp.<server>`): pending while it connects, so a script's call to one of its tools waits for it, a minute at most, as Pi 1.10.0's own session does; with its tools once connected; and once failed, without tools, its description and a script's failed call giving the reason. Every open durable runtime takes each change at once. A failed server, or a configuration with errors, is tried again by a call 30 s later; `invalidateWorkerMcp()` makes the next call read `mcp.json` again. A tool name that falls under another configured server's namespace (`b__x` of server `a`, beside server `a__b`) is always hashed, so names do not depend on which server connects first. `$NAME`, `${NAME}` and `$$` expand in `env` and `headers`. `exposure: "codemode-deferred"` is read as `codemode`, as Pi 1.10.0 does (Pi-wire-compat). A tool whose parameter names providers reject (`$vectorSearch`) is never declared to the model, only reached from code mode scripts, as Pi 1.10.0 does. The OAuth store keeps one entry per server under `<namespace>|<url>`, as Pi does; an entry under the bare URL is not read. A script sees the limited content, not the server's raw blocks or `_meta`. A failed call, thrown or an `isError` result, keeps its message and leads it with a recovery label: `[TRANSIENT]` (timeout, 408/429/502/503/504, ECONNRESET/ETIMEDOUT/ECONNREFUSED, dropped connection: retry later), `[NEEDS_HUMAN]` (401/403, sign-in or OAuth required: ask a person) or `[BAD_ARGUMENTS]` (400/422, invalid params or schema: fix the call). `classifyMcpError(error)` returns the class, or undefined; `labelMcpError(message, error?)` adds the label. `saveToTempFile(data, extension)` writes MCP output that is too large to inline to a new `pi-mcp-<uuid><extension>` file under the temp dir (mode 0600, created `wx`); an extension other than 1 to 16 letters and digits, with or without its dot, becomes `.bin`, so it never names another directory.
- `worker-codemode`: the code mode sandbox and tool. Scripts run at most `max(4, availableParallelism)` at a time (`PI_CODEMODE_MAX_WORKERS` overrides); one over the limit waits, and leaves the queue when its signal aborts. `configureWorkerCodemode({ inlineBudget })` sets the budget the sandbox is created with.
- `search-tools`: `grep` and `find` for workers. `execWithTimeout` takes milliseconds and passes seconds to `exec`.
- `retention`: removes `pi-mcp-*` temp files that are regular, owned by the current user, mode 0600 and older than 7 days; runs once per process.
- `worker-tools`: `selectWorkerTools(names)` turns tool names into registrations: the built-in coding and search tools, worker-extension tools and worker MCP tools, with `mcp__<server>__*` expanding to every connected tool of that server. A list of built-in names returns at once; one with any other name waits for servers still connecting. An unknown name, or a server that is not connected, throws and names what is available, with the reason each unavailable server failed. `WORKER_TOOLS_DESCRIPTION` is the schema description for a tools array. `offeredWorkerTool(name)` says whether a registered worker extension offers a tool, so a default tool list can add one (such as pi-config's `skill_search`) only where it exists.
- `worker-warming`: prompt-cache warming for durable worker conversations, as pi-coding-agent's CacheWarmer does for the main session. Every runtime's models wrap `streamSimple`: a worker request is re-sent with a one-token output cap at about 90% of the provider's cache lifetime, keyed by the conversation's provider sessionId, while pi-ai's `evaluateCacheWarming` says the refresh pays for itself. The mode is the session's `cacheWarming` setting (`off`, `streaming`, `idle`; default `idle`), read through the getter each host sets with `configureWorkerWarming(getMode)`; until one does, warming is off. The runtime's hook-only extension `pi.shared.warming` arms each generation request, settles the conversation to idle economics (at most 30 minutes) when a run ends or a response fails, and stops it at compaction, whose summary replaces the cached prefix. A conversation that does not select that extension is not warmed. `flushDurableUsage` reports warm usage as `cache_warm` rows, and closing a runtime cancels its warming.
- `project-rules`: the AGENTS.md / CLAUDE.md text for a worker's instructions.
- `tool-arguments`: `parseJsonStringArguments(schema)`, for a tool's `prepareArguments`: it parses arguments that arrive as a JSON string into the object the schema describes.
- `testing`: `loadTwice(specifier)`, which loads a module twice as a reload does.
- `guards-host`: pi-guards' host contract, declared once: `GuardsHost`, `ParkedCall`, `GUARDS_KEY`, and `guards()`, which reads it from `globalThis` on every call (undefined without pi-guards). `WORKER_MCP_KEY` is the key of the worker MCP state whose `readOnly` set pi-guards reads. pi-guards pins both in its own contract test.
- `worktree`: `createWorktree(cwd, host, name, notRepository?)`: a git worktree on branch `<host>/<name>` in `<repo>.<host>-worktrees/<name>`, with an `undo` that removes only what the call made.
- `model`: `parseModel(spec)` and `resolveModel(registry, spec)` for `provider/id`; `provider/` and `/id` are refused.
- `levels`: task difficulty levels from the `levels` key of `<agent dir>/pi-utils.json` (`{ easy|medium|hard: [{ model: "provider/id", thinking? }] }`, none by default). `parseLevels(raw, file)` validates and throws naming the file; `readLevels(file?)` returns `{}` for a missing or malformed file, so a bad config never stops delegation; `resolveLevel(registry, level, levels?)` is the level's first known, authenticated model, or undefined (the caller falls back to its default); `formatLevelsPrompt(levels)` is the prompt section listing the set levels, or undefined when none is set.
- `worker-prompts`: what every durable host puts in a worker's conversation: `JUDGMENT`, `NO_WEAKENING`, `projectRulesBlock(cwd)`, `codemodeSection(key)`, `textOf`, `entryText(entry, { full? })` (a transcript entry as text; a system entry is one `[system] sections: ...; tools: +a, -b` line, or with `full` its whole prompt and each added tool's description), `decodeCodemodeCalls`, `unusedExtensions`, and `workerAgentOptions(runtime, agent)`, which builds a new worker's `agent` in one place: it installs the MCP servers as they stand and the registered extensions, drops the servers its chosen tools do not name, adds code mode and takes the session's compaction. A worker with code mode or chosen tools does not wait for servers still connecting; one with neither, which reaches MCP tools only as declared tools, waits until each server connected or failed.
- `delegation-routing`: `DELEGATION_ROUTING`, the one guideline orchestrator_plan, teamwork_workflow, run_workflow and swarm all list for choosing among them, with the concrete signals for swarm; Pi shows identical guidelines once.
- `status`: `trackStatus(holder, ui, runtime, view)` and `stopStatus`, the status bar and checklist over a runtime's document, plus `plain`, `preview`, `sessionHolder` and `formatElapsed(ms)`, a duration for a status line (`45s`, `3m12s`, `1h05m`; a negative one is `0s`).
- `approval-pane`: `openApprovalPane(ctx, spec)`, the interactive overlay of workers or workflows with the approval flow (a shows the whole command and allows on y once its end was on screen, d denies, x then y stops). Needs `@earendil-works/pi-tui`, a peer dependency.
- `config-file`: `readJsonObject`, `writeJsonAtomic` and `updateJsonObject` for a JSON object file under the agent directory: a symlink keeps its link, the mode is kept (0600 for a new file), the temporary file is written `wx` and renamed over, and keys this version does not know stay.

`pi-lint-state` (a `bin`) fails when any non-test source file of the package has a module-level `let`/`var`, an empty `new Map/Set` or a raw `globalThis ??=` slot instead of `processState`. A constant built from a literal (`new Set([...])`) is read-only and passes. The consumers run it as `npm run lint:state`, first in `npm test`. It needs ripgrep.

## Develop against a local build

`@earendil-works/pi-durable` and `@earendil-works/chord` are peer dependencies, along with pi-ai, pi-coding-agent, pi-tui and typebox. The host supplies them, so the host and this package run one copy of each. Per-copy state, such as the signal tokens made by `defineSignal`, only works within a single copy.

Do not use `npm link`. It symlinks the consumer to this directory, so Node resolves `@earendil-works/pi-durable` from here as a second copy. A token from the host's `defineSignal` is then unknown to the harness opened here, and `harness.signal` throws `Signal ... was not built by defineSignal()`.

Install a real copy of the local build instead:

```sh
cd pi-durable-shared && npm install && npm run build
cd ../pi-swarm && npm install --no-save --install-links ../pi-durable-shared   # likewise every consumer
```

Run `npm run build` here and repeat the install in the consumer after each change. `--no-save` leaves the consumer's `package.json` alone, and a plain `npm install` in the consumer replaces the copy with the published version.

```sh
npm test            # node --test src/*.test.ts
npm run typecheck   # tsc -p .
```

## Publish to npm

Consumers depend on `"@minhtri2710/pi-durable-shared": "latest"`, so `npm update` picks the newest published version. The package ships a prebuilt `dist`, so installing it runs no scripts. `prepublishOnly` builds and tests before each publish.

```sh
npm login            # once, in your terminal
cd pi-durable-shared
npm publish          # publishConfig sets public access
```

To release a change, bump the version (`npm version patch`), run `npm publish`, push the commit and tag, then run `npm update @minhtri2710/pi-durable-shared` in the consumers.

## Two copies in one process

Two extensions can each install their own copy of this package. Everything that must be one per process (the runtimes, the MCP connections, the sandbox and its queue) is kept through `processState`, so the copies share it. Keep new process-wide state there too.

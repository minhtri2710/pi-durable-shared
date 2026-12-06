# pi-durable-shared

The durable runtime, MCP, search and code mode helpers that pi-orchestrator, pi-swarm, pi-teamwork and pi-schedule used to carry as byte-identical copies. One package, one copy.

## Modules

Install with `npm install @minhtri2710/pi-durable-shared`. Import each as `@minhtri2710/pi-durable-shared/<module>` (built to `dist/<module>.js` with `.d.ts`).

- `process-state`: `processState(key, init)`, the one way to keep state on `globalThis` so it outlives a `/reload` and is shared by every copy of this package in the process. The key is used as given (`pi-guards` reads `pi-worker-mcp`).
- `durable-runtime`, `session-store`, `session-lock`: the per-session durable harness, its SQLite store and its lock (a stale reclaim claim ages by `ctime`).
- `worker-extensions`: the worker-extension registry. `registerWorkerExtension(extension)` offers an extension named `workers.ext.<name>` to every durable worker: swarm workers, teamwork tasks and the orchestrator executor. It returns the function that unregisters it. `workerExtensions()` lists the registered ones. The registry is process-wide, so it survives `/reload` and is shared by every copy of this package. Each `getDurableRuntime` installs the registered extensions (a re-registered one replaces the old object) and uninstalls one that was unregistered; only `workers.ext.*` and `workers.mcp.*` names are touched. A runtime open before a registration picks it up at its next `getDurableRuntime`. pi-background is the first user. `workerCodingTools()` gives `bash` a default timeout of 600 seconds; a call's own `timeout` wins.
- `mcp-tools`, `mcp-oauth`: MCP servers for workers: every server of the user-level `<agent dir>/mcp.json` except those with `enabled: false` (off everywhere) or `workers: false` (off for workers only), connected separately from Pi's own. A switched-off entry is skipped before validation, so it never yields an error. An invalid or failing active server is reported in `errors`, not thrown. `$NAME`, `${NAME}` and `$$` expand in `env` and `headers`. A script sees the limited content, not the server's raw blocks or `_meta`. A failed call, thrown or an `isError` result, keeps its message and leads it with a recovery label: `[TRANSIENT]` (timeout, 408/429/502/503/504, ECONNRESET/ETIMEDOUT/ECONNREFUSED, dropped connection: retry later), `[NEEDS_HUMAN]` (401/403, sign-in or OAuth required: ask a person) or `[BAD_ARGUMENTS]` (400/422, invalid params or schema: fix the call). `classifyMcpError(error)` returns the class, or undefined; `labelMcpError(message, error?)` adds the label.
- `worker-codemode`: the code mode sandbox and tool. Scripts run at most `max(4, availableParallelism)` at a time (`PI_CODEMODE_MAX_WORKERS` overrides); one over the limit waits, and leaves the queue when its signal aborts. `configureWorkerCodemode({ inlineBudget })` sets the budget the sandbox is created with.
- `search-tools`: `grep` and `find` for workers. `execWithTimeout` takes milliseconds and passes seconds to `exec`.
- `retention`: removes `pi-mcp-*` temp files that are regular, owned by the current user, mode 0600 and older than 7 days; runs once per process.
- `worker-tools`: `selectWorkerTools(names)` turns tool names into registrations: the built-in coding and search tools, worker-extension tools and worker MCP tools, with `mcp__<server>__*` expanding to every connected tool of that server. An unknown name, or a server that is not connected, throws and names what is available. `WORKER_TOOLS_DESCRIPTION` is the schema description for a tools array.
- `project-rules`: the AGENTS.md / CLAUDE.md text for a worker's instructions.
- `tool-arguments`: `parseJsonStringArguments(schema)`, for a tool's `prepareArguments`: it parses arguments that arrive as a JSON string into the object the schema describes.
- `testing`: `loadTwice(specifier)`, which loads a module twice as a reload does.

`pi-lint-state` (a `bin`) fails when a file that defines tools or tasks has module-level `let`, `new Map/Set` or a raw `??=` slot instead of `processState`. The consumers run it as `npm run lint:state`, first in `npm test`. It needs ripgrep.

## Develop against a local build

`@earendil-works/pi-durable` and `@earendil-works/chord` are peer dependencies, along with pi-ai, pi-coding-agent, pi-tui and typebox. The host supplies them, so the host and this package run one copy of each. Per-copy state, such as the signal tokens made by `defineSignal`, only works within a single copy.

Do not use `npm link`. It symlinks the consumer to this directory, so Node resolves `@earendil-works/pi-durable` from here as a second copy. A token from the host's `defineSignal` is then unknown to the harness opened here, and `harness.signal` throws `Signal ... was not built by defineSignal()`.

Install a real copy of the local build instead:

```sh
cd pi-durable-shared && npm install && npm run build
cd ../pi-swarm && npm install --no-save --install-links ../pi-durable-shared   # likewise pi-teamwork, pi-orchestrator, pi-schedule
```

Run `npm run build` here and repeat the install in the consumer after each change. `--no-save` leaves the consumer's `package.json` alone, and a plain `npm install` in the consumer replaces the copy with the published version.

```sh
npm test            # node --test src/*.test.ts
npm run typecheck   # tsc -p .
```

## Publish to npm

Consumers depend on `"@minhtri2710/pi-durable-shared": "^2.5.0"`. The package ships a prebuilt `dist`, so installing it runs no scripts. `prepublishOnly` builds and tests before each publish.

```sh
npm login            # once, in your terminal
cd pi-durable-shared
npm publish          # publishConfig sets public access
```

To release a change, bump the version (`npm version patch`), run `npm publish`, push the commit and tag, then run `npm update @minhtri2710/pi-durable-shared` in the consumers.

## Two copies in one process

Two extensions can each install their own copy of this package. Everything that must be one per process (the runtimes, the MCP connections, the sandbox and its queue) is kept through `processState`, so the copies share it. Keep new process-wide state there too.

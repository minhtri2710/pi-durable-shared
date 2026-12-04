# pi-durable-shared

The durable runtime, MCP, search and code mode helpers that pi-orchestrator, pi-swarm, pi-teamwork and pi-schedule used to carry as byte-identical copies. One package, one copy.

## Modules

Install with `npm install @minhtri2710/pi-durable-shared`. Import each as `@minhtri2710/pi-durable-shared/<module>` (built to `dist/<module>.js` with `.d.ts`).

- `process-state`: `processState(key, init)`, the one way to keep state on `globalThis` so it outlives a `/reload` and is shared by every copy of this package in the process. The key is used as given (`pi-guards` reads `pi-worker-mcp`).
- `durable-runtime`, `session-store`, `session-lock`: the per-session durable harness, its SQLite store and its lock (a stale reclaim claim ages by `ctime`).
- `mcp-tools`, `mcp-oauth`: MCP servers for workers: every server of the user-level `<agent dir>/mcp.json` except those with `enabled: false` (off everywhere) or `workers: false` (off for workers only), connected separately from Pi's own. A switched-off entry is skipped before validation, so it never yields an error. An invalid or failing active server is reported in `errors`, not thrown. `$NAME`, `${NAME}` and `$$` expand in `env` and `headers`. A script sees the limited content, not the server's raw blocks or `_meta`.
- `worker-codemode`: the code mode sandbox and tool. Scripts run at most `max(4, availableParallelism)` at a time (`PI_CODEMODE_MAX_WORKERS` overrides); one over the limit waits, and leaves the queue when its signal aborts. `configureWorkerCodemode({ inlineBudget })` sets the budget the sandbox is created with.
- `search-tools`: `grep` and `find` for workers. `execWithTimeout` takes milliseconds and passes seconds to `exec`.
- `retention`: removes `pi-mcp-*` temp files that are regular, owned by the current user, mode 0600 and older than 7 days; runs once per process.
- `project-rules`: the AGENTS.md / CLAUDE.md text for a worker's instructions.
- `testing`: `loadTwice(specifier)`, which loads a module twice as a reload does.

`pi-lint-state` (a `bin`) fails when a file that defines tools or tasks has module-level `let`, `new Map/Set` or a raw `??=` slot instead of `processState`. The consumers run it as `npm run lint:state`, first in `npm test`. It needs ripgrep.

## Develop with npm link

```sh
cd pi-durable-shared && npm install && npm run build
cd ../pi-swarm && npm link ../pi-durable-shared   # likewise pi-teamwork, pi-orchestrator, pi-schedule
```

`npm link` makes `node_modules/@minhtri2710/pi-durable-shared` a symlink to this directory, so a consumer runs the built `dist`: run `npm run build` (or `npx tsc -p tsconfig.build.json --watch`) after each change here. A consumer's `npm install` removes the link; run `npm link ../pi-durable-shared` again.

```sh
npm test            # node --test src/*.test.ts
npm run typecheck   # tsc -p .
```

## Publish to npm

Consumers depend on `"@minhtri2710/pi-durable-shared": "^2.0.0"`. The package ships a prebuilt `dist`, so installing it runs no scripts. `prepublishOnly` builds and tests before each publish.

```sh
npm login            # once, in your terminal
cd pi-durable-shared
npm publish          # publishConfig sets public access
```

To release a change, bump the version (`npm version patch`), run `npm publish`, push the commit and tag, then run `npm update @minhtri2710/pi-durable-shared` in the consumers.

## Two copies in one process

Two extensions can each install their own copy of this package. Everything that must be one per process (the runtimes, the MCP connections, the sandbox and its queue) is kept through `processState`, so the copies share it. Keep new process-wide state there too.

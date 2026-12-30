# pi-durable-shared reference

For extension authors who want the details of a module. New here? Start with the [README](../README.md).

- [Words used here](#words-used-here)
- [Optional packages](#optional-packages)
- [Screens](#screens)
- [Files and state](#files-and-state)
- [Commands and git](#commands-and-git)
- [Containing an agent](#containing-an-agent)
- [Models and cost](#models-and-cost)
- [Workers](#workers)
- [MCP servers for workers](#mcp-servers-for-workers)
- [Smaller helpers](#smaller-helpers)
- [Testing](#testing)
- [Build it from source](#build-it-from-source)
- [Releases](#releases)

The types that ship with the package give every argument and result.

## Words used here

- **Worker**: an agent with its own conversation, started by an extension.
- **Runtime**: what runs an extension's workers in one Pi session and saves their work.
- **Host**: an extension that runs workers, such as pi-swarm.
- **Agent folder**: where Pi keeps its settings, `~/.pi/agent` by default. Get it with Pi's `getAgentDir()`; functions here take it as `agentDir`.
- **MCP server**: a program that offers extra tools to an agent.
- **Code mode**: a Pi tool that lets a model call other tools from a script.

Where this package needs something from Pi, such as a theme or a tool builder, your extension passes it in. Only `cooldowns`, and the modules that use it (`levels`, `durable-runtime`, `worker-host`, `worker-prompts` and `worker-tools`), load Pi, to find its agent folder.

## Optional packages

| Package | Needed by |
| --- | --- |
| `@earendil-works/pi-durable`, `@earendil-works/chord` | The modules under [Workers](#workers) and [MCP servers](#mcp-servers-for-workers), `status` and `search-tools` |
| `@earendil-works/pi-tui` | Everything under [Screens](#screens) |
| `@earendil-works/gondolin` | `sandbox` |

Pi supplies `pi-tui` to your extension. Install the others beside this package, in the exact versions its `package.json` lists under `peerDependencies`. There must be one copy of each: workers fail when two copies of `pi-durable` are loaded.

## Screens

**`pane-frame`**: `paneFrame(width, theme)` draws a rounded frame. Use `top(title)`, `row(text, { selected })`, `rule(label)` and `bottom()`; `inner` is the room for text. Every line is exactly `width` columns (from 5 up), and longer text is cut with `…`.

**`approval-pane`**: `openApprovalPane(ctx, spec)` lists workers, shows the selected one, and lets a person answer a command that waits.

![A pane with three workers; the selected one has a command waiting for an answer](images/approval.png)

| Key | Effect |
| --- | --- |
| `a`, then `y` | Show the whole command, then allow it. `y` works only once its end has been on screen |
| `d` | Deny the command |
| `x`, then `y` | Stop the selected row |

Without `decide` in the spec, waiting commands are shown but cannot be answered. The pane opens only in Pi's interactive screen.

**`model-picker`**: `ModelPicker` is a model list with a search line. `enter` picks and `escape` picks nothing.

**`status`**: `trackStatus` keeps a status line and a checklist above the editor in step with a runtime's document; `stopStatus` clears both. `preview` puts text on one line, `plain` removes control characters, and `formatElapsed` writes a duration as `45s`, `3m12s` or `1h05m`.

## Files and state

**`config-file`**

- `readJsonObject(file)` returns the object, or nothing when the file is missing. A broken file throws, so it is never overwritten.
- `updateJsonObject(file, change)` edits the object and keeps keys you do not know.
- `writeJsonAtomic(file, value)` and `writeFileAtomic(file, text, mode)` replace a file in one step. A reader sees the old or the new content. Links and file permissions are kept, and a new file is readable only by its owner unless you pass `mode`.

Two programs that update one file at the same moment do not wait for each other: the last write wins.

**`process-state`**: `processState(key, init)` returns the same object for the same key as long as Pi runs, also after `/reload` and from a second copy of this package. Use it in place of module variables.

**`reload-grace`**: `reloadGrace(register)` keeps something registered for up to 60 seconds after a reload, so the reloaded extension can take it over even when Pi installs packages first. If the extension was turned off, the registration goes after that time. `RELOAD_GRACE_MS` is the limit, for an extension that waits for its next instance itself.

## Commands and git

**`command`**: `run(command, args, { cwd, timeoutMs })` runs a program without a shell. A timeout or an abort kills it and its process group; a process that left the group is not killed and not waited for, but can no longer write its output. You get the exit code and the last 4,000 characters of output, or the beginning of standard output when you pass `maxBytes`. `git(cwd, args)` throws when git fails.

**`worktree`**: `createWorktree(cwd, host, name)` makes a second checkout inside the repository, at `.pi/worktrees/<host>/<name>` on branch `<host>/<name>`. The repository needs at least one commit, and no symbolic link on the way from it to the checkout. The result has an `undo` that removes the checkout and its branch; a call that fails or is aborted leaves neither. A name is for one worktree at a time: of calls that overlap on it in one process, only one succeeds.

## Containing an agent

**`sandbox`** runs commands in a small virtual machine.

1. `cloneWorkspace(repo, commit, dir)` makes a separate copy of a repository, with its git data outside the copied files.
2. `new Sandbox(workspace, { network })` starts the machine at the first command.
3. `run(command, { timeoutMs, signal })` returns the exit code and the end of the output. Commands run one at a time. A timeout kills the command's process group; a process that left the group is waited for at most 5 seconds more, and runs until `close()`.
4. `start(argv, env)` runs a program you talk to line by line, beside the commands.
5. `close()` ends the machine. Do this before other tools read the files.

- Commands see the copy at `/workspace`, its git data read-only, and a scratch folder. They see nothing else of your computer, including its environment variables, except the folders you name in `mounts` (read-only, without their `.git`, `.npmrc`, `.env` and `.envrc` files).
- `machine` sets `memory`, `cpus` and `disk` where the defaults are too small.
- With `network: true` they reach public web addresses only; with `false`, nothing.
- They run as root inside the machine, so tests that expect a permission error do not get one.
- Replacing a file by renaming is not atomic in `/workspace`: a program reading it at that moment can find it missing.
- The first use downloads and prepares a system image, kept in `~/.cache/pi-durable-shared`.

`sandboxProblem()` says why the machine cannot start, or nothing when it can. Commands are never run outside it instead.

**`workspace-tools`**: `confinedTool(builders, name, sandbox)` is Pi's own `read`, `grep`, `find`, `ls`, `edit` or `write`, limited to the copy, or `bash` inside the machine. A path that leaves the copy, directly or through a link, is refused, and so is a path in the copy's own `.git`. A `grep` or `find` over the whole copy still lists a `.git` folder if one is there; `cloneWorkspace` leaves none. The agent can make one deeper down, so run git on the host only with the arguments of `workspaceGit(workspace, args)`, asked for right before each command: it first removes every `.git` in the copy, and refuses while a machine of the copy is open or after closing one failed. So that no folder goes unsearched, it gives the owner read, write and search permission on every folder in the copy that lacks one of them, which stays, so git then sees the files in a folder that was unreadable. Before `git add` it also gives the owner read permission on every file that lacks it.

**`tool-paths`** answers which file a Pi tool will open, without touching the disk.

- `writtenPath(path, cwd)` is the path as written, which `write` creates or replaces.
- `readPaths(path, cwd)` lists the places the other file tools try, in order. They take the first that exists.

Only `~`, `~/` and `file://` are expanded; a leading `@` is an ordinary character. A `file://` address that names no local file throws. Treat that as a refusal.

## Models and cost

**`model`**: `parseModel("provider/id")` splits a name. `resolveModel(registry, name)` also checks that the model exists and that you are signed in.

**`levels`**: lists of models for easy, medium and hard work, kept in named presets that users set with [pi-utils](https://github.com/minhtri2710/pi-utils).

A preset holds one list per level, for example a `gpt` preset and a `claude` preset. The presets are in a fixed order and one of them is active. `parsePresets` checks them, and `presetLevels` turns them into one list per level: the active preset's models first, then those of the following presets, wrapping round. Each entry carries its distance from the active preset in `preset`.

Every pick tries a level's models in this order (`rankEntries`):

1. Models that are not cooling down, before models that are.
2. The nearer preset. So a model of another preset is borrowed only when every nearer one is unknown, without sign-in or cooling down. When the quota is back, new picks return to the active preset.
3. Models below their `max` number of conversations, then the least busy, then the configured order. A busy or full model never causes borrowing.

When every model is cooling down, the one whose cooldown ends first is picked, so a pick never fails for that reason.

- `readLevels()` returns the lists, empty without pi-utils.
- `resolveLevel(registry, level)` picks the first usable model of a level.
- `isTransientModelError` tells a temporary failure, such as a rate limit, from a lasting one, such as a wrong key.
- `fallbackModel` takes the error, cools the failed model down and picks the next model of the same level, across presets. With `anyLevel` it goes on to the other levels, harder ones first, when those have none left. `skip` refuses a model with a reason, and `onSkip` reports each model passed over.
- `reportModelFallback` and `onModelFallback` announce a switch and listen for one. `formatModelFallback` says how long the failed model is skipped.
- `formatLevelsPrompt` names each level's models of the nearest preset. It does not change with cooldowns.
- `MODEL_THINKING_LEVELS` lists the thinking levels, from `off` to `max`.

**`cooldowns`**: which models to leave alone for now.

- A cooldown ends at the reset time the error states (`resetTime`). When the error states none, or one that is past or more than 32 days ahead, it lasts 30 minutes. A later, shorter error does not shorten it. A Z.ai date without a time zone is read as China time (UTC+8).
- Cooldowns are kept in `model-cooldowns.json` in Pi's agent folder, as model names and end times only. Every Pi process reads it at each pick. When the file cannot be written, a process keeps its own cooldowns in memory, and a broken file is replaced.
- `modelCooldowns()` lists them and `clearModelCooldowns(model)` ends one, or all without a model, for example after you bought more quota.

**`budget`**: `budgetedStream(stream, remaining, onRefuse)` fits every model request into the money left. It limits the answer's length, and does not send a request that leaves room for fewer than 256 output tokens. Sizes are estimates with a 25% margin, at the model's list price. `outputCapProblem(runtime, model)` says why a model would not keep to that limit: its adapter leaves it out, or OpenAI's ChatGPT sign-in rejects it.

**`isolated-session`**: helpers for a Pi session your extension starts itself. `bridgeRuntime` lets it use the models and sign-ins of the current session, and `emptyLoader` starts it without extensions, skills or project files.

## Workers

These modules build on `pi-durable`, Pi's library for conversations that are saved as they run.

**`durable-runtime`**: `getDurableRuntime(ctx, namespace, extensions)` opens the session's runtime, or returns the open one. `closeDurableRuntime(ctx, namespace)` closes it.

- Work is saved in a database beside the session file, readable only by its owner. A session without a folder keeps it in memory.
- One Pi process at a time can open it. A second one gets an error.
- Timings and identifiers, never message text, are kept for seven days in a second file. `durableTraces` in `session-store` prints them.
- A worker's `bash` command stops after 10 minutes unless the call sets a `timeout`, in seconds. No command runs longer than 3600 seconds: a larger `timeout` is lowered to that, and the result says so. When a script's command times out, the error holds the end of the output (at most 8000 characters) and, if the output was saved to a file, its path.
- `flushDurableUsage` adds the workers' tokens and cost to the Pi session, without counting any twice.

**`worker-host`**: call `configureWorkerHost(pi)` when your extension loads, `holdWorkers` before opening a runtime, and `closeWorkerHost` when the session ends. Connections close when the last session using them lets go.

**`worker-prompts`**: `workerAgentOptions(runtime, agent)` builds a new worker's settings: model, instructions, tools, MCP servers and code mode. `entryText` turns a conversation entry into text, and `projectRulesBlock` gives the project's rules.

**`worker-tools`**: `selectWorkerTools(names, agentDir)` turns tool names into tools. `mcp__<server>__*` means every tool of that server. An unknown name throws and lists what is available.

**`worker-extensions`**: `registerWorkerExtension(extension)` offers extra tools to the workers of every host. Its name must start with `workers.ext.`. The function returned withdraws the offer.

**`worker-codemode`**: code mode for workers. The process has one sandbox. Each copy of `pi-durable` gets its own extension from `workerCodemode()`, so install the one your own package returns. At most four scripts run at once, or one per processor core if you have more; `PI_CODEMODE_MAX_WORKERS` changes that. Others wait.

**`worker-warming`**: re-sends a worker's last request shortly before the provider forgets it, when that is cheaper than sending it in full later. It follows Pi's `cacheWarming` setting.

**`guards-host`**: `guards()` returns [pi-guards](https://github.com/minhtri2710/pi-guards) when it is installed, so a host can show and answer commands that wait for approval.

**`durable-store`**: `readDurableStore(file, read)` reads a saved database without changing it.

**`pi-modules`**: `usePiModules()` lets a command of your package run outside Pi. Pi installs a package without Pi's own packages; after this call, one that is missing is taken from the installed Pi. Call it first, then load your other files with `await import()`.

## MCP servers for workers

**`mcp-tools`** connects workers to the servers in the agent folder's `mcp.json` and, in a project the user trusts, the project's `.pi/mcp.json`, separately from Pi's own connections.

- `"workers": false` keeps a server away from workers; `"enabled": false` turns it off everywhere. A project entry replaces the user's server of the same name; one without `command` or `url` only changes its `enabled`, `exposure` or `toolExposure`. An invalid project entry is reported and changes nothing. `holdWorkers` says which project is in use.
- A tool's description says it runs without approval when a server of the user's own `mcp.json` marks it `readOnlyHint`, and that every call needs a person's approval otherwise. The description is only text: this package gates no call. With [pi-guards](https://github.com/minhtri2710/pi-guards), a call runs without a question unless an `mcp__` rule denies it or asks about it.
- `WorkerMcpState` in `guards-host` is the shape of the servers in the shared state: each with its project, its tools, those marked read-only and a fingerprint of its definition. The fingerprint is a hash, so it shows no secret, and it changes with the definition.
- `workerMcp(agentDir)` returns the servers as they are now. `workerMcpReady(agentDir)` waits until each has connected or failed, and throws when they are closed meanwhile.
- An `mcp.json` in the agent folder that cannot be read, such as one half saved, is reported in `errors` and leaves the servers in use connected.
- One failing server does not stop the others. Its reason is in `errors`, and failed servers are tried again by a call at least 30 seconds after the latest failure.
- A server has its `timeout` in seconds, 60 by default as in Pi, to connect and to answer each call.
- A server that needs a sign-in uses the one made with `pi mcp login <name>`. Workers never open a browser.
- `$NAME` and `${NAME}` in `env` and `headers` are read from the environment. A missing one fails the server.

Copies of this package in one process share one set of connections. Different major versions in one process are not supported: update all packages together and restart Pi.

A failed call starts with a label when the cause is known:

| Label | What to do |
| --- | --- |
| `[TRANSIENT]` | Try again later |
| `[NEEDS_HUMAN]` | Ask a person to sign in or give access |
| `[BAD_ARGUMENTS]` | Correct the call |

Output too large for the conversation goes to a temporary file, removed after seven days.

## Smaller helpers

| Module | What it does |
| --- | --- |
| `on-branch` | `onBranch(sessionManager, anchor)` says whether the session is still on the branch a job was started on. `anchor` is `getLeafId()` at the start. A compaction does not change the answer; an anchor the session does not have counts as on the branch |
| `project-rules` | `projectRules(cwd, agentDir)` collects `AGENTS.md` or `CLAUDE.md` text, up to 20,000 characters |
| `search-tools` | `grep` and `find` for workers, using ripgrep and fd |
| `tool-arguments` | Accepts a list or object that a model sent as text |
| `semaphore` | Limits how many things run at once |
| `delegation-routing` | The shared advice that tells a model which kind of worker to use |
| `read-description` | The `read` tool's description, reworded for a provider that rejects the original |
| `retention` | Removes old temporary files of MCP servers |
| `session-store`, `session-lock`, `mcp-oauth`, `token-estimate` | Used by the modules above |

## Testing

**`testing`**: `loadTwice(url)` loads a module twice, as `/reload` does, so a test can check that state survives.

**`pi-lint-state`**: run `npx pi-lint-state` in your package. It fails when a source file keeps changing state in a module variable instead of `processState`. It needs [ripgrep](https://github.com/BurntSushi/ripgrep).

## Build it from source

```sh
git clone https://github.com/minhtri2710/pi-durable-shared
cd pi-durable-shared
npm ci
npm run build
```

Then, in your extension's folder, install a copy of it:

```sh
npm install --no-save --install-links /path/to/pi-durable-shared
```

Build and install again after each change. Do not use `npm link`: it can load a second copy of `pi-durable`, and workers then fail.

`npm run typecheck` checks the types and `npm test` runs the tests, which need ripgrep and start the virtual machine.

## Releases

A release is a `vX.Y.Z` tag on a commit of `main`, pushed by the repository owner, that matches the version in `package.json`. The publish workflow tests the package and puts it on npm.

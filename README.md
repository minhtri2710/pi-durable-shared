# pi-durable-shared

pi-durable-shared is a toolbox for people who write Pi extensions. It holds the parts that are slow to get right: framed panes, safe settings files, and agents that work in the background and survive a restart.

It adds nothing to Pi by itself. If you only want to use Pi, install an extension built on it, such as [pi-swarm](https://github.com/minhtri2710/pi-swarm) or [pi-teamwork](https://github.com/minhtri2710/pi-teamwork).

## What it saves you

- **Drawing panes.** Frames that fit any width, a searchable model list, and a pane where a person approves commands.
- **Losing data.** Settings files are replaced whole, so a crash never leaves half a file.
- **Losing state on `/reload`.** Pi loads your code again; your connections and counters stay.
- **Running agents.** A *worker* is an agent with its own conversation. Its work is saved with the Pi session and goes on when the session opens again.
- **Keeping agents contained.** Run their commands in a small virtual machine, and keep their file tools inside one folder.

## Install

You need Pi 1.11 or newer and Node 22.18 or newer. Make a folder for your extension and install the package there:

```sh
mkdir -p ~/.pi/agent/extensions/notes
cd ~/.pi/agent/extensions/notes
npm init -y
npm install @minhtri2710/pi-durable-shared
```

Use npm for this one: the GitHub repository holds only the source, which has to be [built first](docs/reference.md#build-it-from-source).

## A first extension

This adds a `/notes` command. Save it as `index.ts` in that folder:

```ts
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readJsonObject, updateJsonObject } from "@minhtri2710/pi-durable-shared/config-file";
import { paneFrame } from "@minhtri2710/pi-durable-shared/pane-frame";

export default function (pi: ExtensionAPI) {
  const file = join(getAgentDir(), "notes.json");
  const notes = () => (readJsonObject(file)?.notes ?? []) as string[];

  pi.registerCommand("notes", {
    description: "Show your notes, or add one: /notes buy milk",
    handler: async (text, ctx) => {
      if (text.trim()) {
        updateJsonObject(file, (data) => { data.notes = [...notes(), text.trim()]; });
        return ctx.ui.notify("Noted", "info");
      }
      await ctx.ui.custom<void>((_tui, theme, _keys, done) => ({
        render(width) {
          const frame = paneFrame(width, theme);
          return [frame.top("Notes"), ...notes().map((note) => frame.row(note)), frame.bottom()];
        },
        handleInput: () => done(),
        invalidate() {},
      }));
    },
  });
}
```

Start Pi, type `/notes Buy milk`, then `/notes`:

![A framed pane titled Notes in Pi, listing three notes](docs/images/notes.png)

Any key closes the pane. The notes are in `~/.pi/agent/notes.json`.

## What is inside

Import each module by name, as in the example.

| You want to | Modules |
| --- | --- |
| [Show something on screen](docs/reference.md#screens) | `pane-frame`, `approval-pane`, `model-picker`, `status` |
| [Save files and keep state](docs/reference.md#files-and-state) | `config-file`, `process-state`, `reload-grace` |
| [Run commands and use git](docs/reference.md#commands-and-git) | `command`, `worktree` |
| [Contain an agent](docs/reference.md#containing-an-agent) | `sandbox`, `workspace-tools`, `tool-paths` |
| [Choose models and limit cost](docs/reference.md#models-and-cost) | `model`, `levels`, `cooldowns`, `budget`, `isolated-session` |
| [Run workers](docs/reference.md#workers) | `durable-runtime`, `worker-host`, `worker-prompts`, `worker-tools` and others |
| [Test an extension](docs/reference.md#testing) | `testing`, and the `pi-lint-state` command |

## Good to know

- **Some modules need more packages.** Workers and the virtual machine use optional ones; the [reference](docs/reference.md#optional-packages) lists them.
- **The virtual machine needs the right computer**: a Mac with Apple silicon, or 64-bit Intel or AMD Linux with KVM, its built-in support for virtual machines.
- **Module contents can change between versions.** Pin the version you tested.

Every module is described in the [reference](docs/reference.md).

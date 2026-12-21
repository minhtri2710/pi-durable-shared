import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createBashToolDefinition, createEditToolDefinition, createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition, createReadToolDefinition, createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { confined, confinedTool, type PiToolBuilders } from "./workspace-tools.ts";

test("a path is confined to the workspace: no .., absolute, home, symlink out, or .git", async () => {
  const root = await mkdtemp(join(tmpdir(), "fx-confine-"));
  try {
    await mkdir(join(root, "ws", ".git"), { recursive: true });
    await writeFile(join(root, "outside.txt"), "x");
    await symlink(join(root, "outside.txt"), join(root, "ws", "link"));
    await symlink(root, join(root, "ws", "dirlink"));
    const ws = join(root, "ws");
    assert.match(await confined(ws, "a/new/file.txt"), /ws\/a\/new\/file\.txt$/, "a path that does not exist yet is fine");
    for (const path of ["../outside.txt", join(root, "outside.txt"), "~/x", "link", "dirlink/outside.txt", "dirlink/new.txt"]) await assert.rejects(confined(ws, path), /outside the workspace/, path);
    for (const path of [".git/hooks/pre-commit", ".git"]) await assert.rejects(confined(ws, path), /in \.git/, path);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("sandbox bash validates timeout (0 < t <= 2147483.647s) and forwards valid timeoutMs", async () => {
  const seen: (number | undefined)[] = [];
  const sandbox = {
    workspace: { work: tmpdir() },
    run: async (_command: string, opts: { timeoutMs?: number }) => { seen.push(opts.timeoutMs); return { code: 0, output: "", timedOut: false }; },
  } as any;
  const builders: PiToolBuilders = { createBashToolDefinition, createReadToolDefinition, createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition, createEditToolDefinition, createWriteToolDefinition };
  const bash = confinedTool(builders, "bash", sandbox);
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(bash.execute("id", { command: "true", timeout: bad }, undefined, undefined, undefined as never), /Invalid timeout: must be a finite number of seconds/, String(bad));
  }
  await assert.rejects(bash.execute("id", { command: "true", timeout: 2_147_484 }, undefined, undefined, undefined as never), /Invalid timeout: maximum is 2147483.647 seconds/);
  await bash.execute("id", { command: "true" }, undefined, undefined, undefined as never);
  await bash.execute("id", { command: "true", timeout: 2_147_483.647 }, undefined, undefined, undefined as never);
  assert.deepEqual(seen, [undefined, 2_147_483_647]);
});

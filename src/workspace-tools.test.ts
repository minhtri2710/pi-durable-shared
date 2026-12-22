import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createBashToolDefinition, createEditToolDefinition, createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition, createReadToolDefinition, createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { confined, confinedTool, type PiToolBuilders } from "./workspace-tools.ts";

const builders: PiToolBuilders = { createBashToolDefinition, createReadToolDefinition, createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition, createEditToolDefinition, createWriteToolDefinition };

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

test("Pi's file tools open only the file that was checked, whichever spelling finds it", async () => {
  const root = await mkdtemp(join(tmpdir(), "fx-spelling-"));
  try {
    // The workspace's own name has another spelling, which Pi would try for an absolute path that does not exist.
    const ws = join(root, "w\u00a0s"), twin = join(root, "w s");
    for (const dir of [join(ws, ".git"), join(ws, "types"), join(ws, "@types"), twin]) await mkdir(dir, { recursive: true });
    for (const [file, text] of [[join(root, "outside.txt"), "outside"], [join(twin, "only-twin"), "outside"], [join(ws, ".git", "config"), "outside"], [join(ws, "types", "x"), "plain"], [join(ws, "@types", "x"), "at"], [join(ws, "in side"), "inside"]] as const) await writeFile(file, text);
    await symlink(join(root, "outside.txt"), join(ws, "a link"));
    await symlink(join(ws, ".git"), join(ws, "g it"));
    const run = async (name: string, params: Record<string, unknown>) => {
      const result = await confinedTool(builders, name, { workspace: { work: ws } } as any).execute("id", params, undefined, undefined, { cwd: ws } as never);
      return result.content.map((part) => part.type === "text" ? part.text : "").join("");
    };
    const lookups = [["read", {}], ["edit", { edits: [{ oldText: "outside", newText: "changed" }] }], ["grep", { pattern: "." }], ["find", { pattern: "*" }], ["ls", {}]] as const;
    for (const [name, params] of lookups) {
      await assert.rejects(run(name, { ...params, path: "a\u00a0link" }), /outside the workspace/, name);
      await assert.rejects(run(name, { ...params, path: "g\u00a0it" }), /in \.git/, name);
      await assert.rejects(run(name, { ...params, path: "only-twin" }), /does not exist/, name);
    }
    assert.equal(await readFile(join(root, "outside.txt"), "utf8"), "outside");
    assert.equal(await readFile(join(twin, "only-twin"), "utf8"), "outside");

    assert.equal(await run("read", { path: "@types/x" }), "at");
    assert.equal(await run("read", { path: "in\u00a0side" }), "inside");
    assert.equal(await run("read", { path: pathToFileURL(join(ws, "in side")).href }), "inside");
    for (const path of ["~/x", "file:///etc/hosts"]) for (const name of ["read", "write"]) await assert.rejects(run(name, { path, content: "" }), /outside the workspace/, path);
    await assert.rejects(run("write", { path: "file://%ZZ", content: "" }));

    await run("write", { path: "@types/x", content: "new" });
    await run("write", { path: "a\u00a0link", content: "new" });
    assert.equal(await readFile(join(ws, "@types", "x"), "utf8"), "new");
    assert.equal(await readFile(join(ws, "types", "x"), "utf8"), "plain");
    assert.ok((await readdir(ws)).includes("a\u00a0link"), "write creates the name as written");
    assert.equal(await readFile(join(root, "outside.txt"), "utf8"), "outside");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("sandbox bash validates timeout (0 < t <= 2147483.647s) and forwards valid timeoutMs", async () => {
  const seen: (number | undefined)[] = [];
  const sandbox = {
    workspace: { work: tmpdir() },
    run: async (_command: string, opts: { timeoutMs?: number }) => { seen.push(opts.timeoutMs); return { code: 0, output: "", timedOut: false }; },
  } as any;
  const bash = confinedTool(builders, "bash", sandbox);
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(bash.execute("id", { command: "true", timeout: bad }, undefined, undefined, undefined as never), /Invalid timeout: must be a finite number of seconds/, String(bad));
  }
  await assert.rejects(bash.execute("id", { command: "true", timeout: 2_147_484 }, undefined, undefined, undefined as never), /Invalid timeout: maximum is 2147483.647 seconds/);
  await bash.execute("id", { command: "true" }, undefined, undefined, undefined as never);
  await bash.execute("id", { command: "true", timeout: 2_147_483.647 }, undefined, undefined, undefined as never);
  assert.deepEqual(seen, [undefined, 2_147_483_647]);
});

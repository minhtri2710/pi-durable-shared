import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { confined } from "./workspace-tools.ts";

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

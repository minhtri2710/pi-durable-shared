import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MCP_TEMP_PREFIX, sweepTempFiles, TEMP_MAX_AGE_MS } from "./retention.ts";

const DAY = 24 * 60 * 60 * 1000;

test("the sweep removes only this user's old private pi-mcp files, never a link, a looser file or anything else", async () => {
  const dir = await mkdtemp(join(tmpdir(), "retention-"));
  const now = Date.now();
  const make = async (name: string, mode: number, ageMs: number) => {
    const file = join(dir, name);
    await writeFile(file, "x", { mode });
    await chmod(file, mode);
    await utimes(file, new Date(now - ageMs), new Date(now - ageMs));
    return name;
  };
  try {
    const old = await make(`${MCP_TEMP_PREFIX}old.txt`, 0o600, 8 * DAY);
    await make(`${MCP_TEMP_PREFIX}fresh.txt`, 0o600, 6 * DAY);
    await make(`${MCP_TEMP_PREFIX}shared.txt`, 0o644, 30 * DAY);
    await make("notes.txt", 0o600, 30 * DAY);
    await symlink(join(dir, "notes.txt"), join(dir, `${MCP_TEMP_PREFIX}link`));
    const removed = await sweepTempFiles({ dir, now });
    assert.deepEqual(removed, [join(dir, old)]);
    assert.deepEqual((await readdir(dir)).sort(), ["notes.txt", `${MCP_TEMP_PREFIX}fresh.txt`, `${MCP_TEMP_PREFIX}link`, `${MCP_TEMP_PREFIX}shared.txt`]);
    assert.equal(TEMP_MAX_AGE_MS, 7 * DAY);
    assert.deepEqual(await sweepTempFiles({ dir: join(dir, "missing") }), [], "a missing directory has nothing to sweep");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

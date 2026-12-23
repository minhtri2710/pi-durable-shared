import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { execWithTimeout, searchTools } from "./search-tools.ts";

test("a timeout in milliseconds reaches exec as seconds, with the other options kept", async () => {
  const seen: unknown[] = [];
  const onOutput = () => {};
  const env = { exec: async (argv: unknown, options: unknown) => { seen.push([argv, options]); return { ok: true, value: { exitCode: 0 } }; } };
  await execWithTimeout(env as never, ["rg", "x"], { timeoutMs: 30_000, onOutput }, {} as never);
  assert.deepEqual(seen, [[["rg", "x"], { onOutput, timeout: 30 }]]);
});

test("search truncates on a complete line boundary with a notice instead of cutting mid-line", async () => {
  const grep = searchTools("/tmp").tools!.find((tool) => tool.name === "grep")! as any;
  const line = "file.ts:1:" + "a".repeat(90) + "\n"; // 101 bytes per line
  const api = {
    env: {
      exec: async (_argv: unknown, options: { onOutput?: (text: string) => void }) => {
        for (let i = 0; i < 600; i++) options.onOutput?.(line);
        return { ok: true, value: { exitCode: 0 } };
      },
    },
  };
  const result = await grep.execute({ pattern: "a" }, api, BACKGROUND_CONTEXT);
  const text: string = result.output[0].text;
  const lines = text.split("\n");
  assert.equal(lines.at(-1), "(truncated; narrow the pattern or path)");
  const bodyLines = lines.slice(0, -1);
  assert.ok(bodyLines.length > 0);
  for (const row of bodyLines) assert.equal(row, line.slice(0, -1), "every kept line is complete");
  assert.ok(Buffer.byteLength(bodyLines.join("\n"), "utf8") <= 50 * 1024);
});

test("a failing search names its truncation as a successful one does", async () => {
  const grep = searchTools("/tmp").tools!.find((tool) => tool.name === "grep")! as any;
  const line = "file.ts:1:" + "a".repeat(90) + "\n"; // 101 bytes per line
  const api = {
    env: {
      exec: async (_argv: unknown, options: { onOutput?: (text: string) => void }) => {
        for (let i = 0; i < 600; i++) options.onOutput?.(line);
        return { ok: true, value: { exitCode: 2 } }; // rg exits 2 on an error, above the "nothing matched" 1
      },
    },
  };
  const result = await grep.execute({ pattern: "a" }, api, BACKGROUND_CONTEXT);
  assert.equal(result.isError, true);
  assert.equal((result.output[0].text as string).split("\n").at(-1), "(truncated; narrow the pattern or path)");
});

test("search truncates an oversized single line without splitting a surrogate pair", async () => {
  const grep = searchTools("/tmp").tools!.find((tool) => tool.name === "grep")! as any;
  // 4-byte UTF-8 astral character (surrogate pair in UTF-16): 13000 * 4 = 52000 bytes > 50KB
  const huge = "x" + "\u{1F600}".repeat(13_000);
  const api = {
    env: {
      exec: async (_argv: unknown, options: { onOutput?: (text: string) => void }) => {
        options.onOutput?.(huge);
        return { ok: true, value: { exitCode: 0 } };
      },
    },
  };
  const result = await grep.execute({ pattern: "x" }, api, BACKGROUND_CONTEXT);
  const text: string = result.output[0].text;
  const [body, notice] = text.split("\n");
  assert.match(notice!, /truncated: first line exceeded 50KB/);
  assert.ok(Buffer.byteLength(body!, "utf8") <= 50 * 1024);
  assert.equal(Buffer.from(body!, "utf8").toString("utf8"), body!, "no lone surrogate left behind");
});

test("grep names the file of a match also when it searches one file", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "search-tools-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "a.txt"), "hello\n");
  const grep = searchTools(cwd).tools!.find((tool) => tool.name === "grep")! as any;
  const result = await grep.execute({ pattern: "hello", path: "a.txt" }, { env: new NodeExecutionEnv({ cwd }) }, BACKGROUND_CONTEXT);
  assert.equal(result.output[0].text, "a.txt:1:hello\n");
});

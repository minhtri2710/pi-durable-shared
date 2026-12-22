import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readPaths, writtenPath } from "./tool-paths.ts";

// Not exported by pi-coding-agent, so imported by file.
const pi = await import(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/path-utils.js", import.meta.url).href) as {
  resolveToCwd(path: string, cwd: string): string;
  readCandidates(path: string, cwd: string): { absolutePath: string }[];
};
// A folder whose own name has other spellings: only the given path may be varied.
const cwd = "/w s/caf\u00e9's\u00a01 PM.d";

test("writtenPath expands only ~, ~/ and file://", () => {
  for (const [path, expected] of [
    ["@types/x", join(cwd, "@types/x")],
    ["@/etc/hosts", join(cwd, "@/etc/hosts")],
    ["@~/.zshrc", join(cwd, "@~/.zshrc")],
    ["a\u00a0b", join(cwd, "a\u00a0b")],
    ["~", homedir()],
    ["~/x", join(homedir(), "x")],
    ["~/x/", join(homedir(), "x")],
    ["~x", join(cwd, "~x")],
    ["file:///etc/a%20b", "/etc/a b"],
    ["FILE:///etc/hosts", join(cwd, "FILE:/etc/hosts")],
    ["../x", "/w s/x"],
  ] as const) assert.equal(writtenPath(path, cwd), expected, path);
});

test("readPaths tries what Pi's readCandidates tries, in its order", () => {
  assert.deepEqual(readPaths("@a\u00a0b", "/w"), ["/w/@a\u00a0b", "/w/@a b"]);
  for (const path of [
    "", ".", "@types/x", "@/etc/hosts", "@~/.zshrc", "@a\u00a0link", "a\u00a0link", "a\u3000b\u2009c", "~", "~/x\u00a0y", "~/", "~/x/", "~/x//y", "~/../x", "~/x\u00a0y/", "~/z\u00a0a/", "x\u00a0y/", "~\u00a0/x", "/abs/a\u202fb", "../x\u00a0y",
    "Screenshot 1.02.03 PM.png", "Screenshot\u00a01.02.03\u202fPM.png", "Capture d'\u00e9cran.png", "Capture\u00a0d'\u00e9cran 1 am.png",
    "file:///etc/hosts", "file://localhost/a%C2%A0b/caf%C3%A9", "file:///a%C2%A0b/it's%201 PM.png", "file:///a%25%3F%23%5C%C2%A0b", "file:///C:/a%C2%A0b", "FILE:///a\u00a0b",
  ]) {
    assert.equal(writtenPath(path, cwd), pi.resolveToCwd(path, cwd), path);
    assert.deepEqual(readPaths(path, cwd), pi.readCandidates(path, cwd).map((candidate) => candidate.absolutePath), path);
  }
});

test("a file:// URL that names no local path throws, as in Pi", () => {
  for (const path of ["file://%ZZ", "file:///%ZZ", "file://evil.com/etc/passwd", "file:///a%2Fb"]) {
    for (const place of [writtenPath, readPaths, pi.resolveToCwd, pi.readCandidates]) assert.throws(() => place(path, cwd), path);
  }
});

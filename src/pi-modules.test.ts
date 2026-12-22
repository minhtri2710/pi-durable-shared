import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { piPackageIn } from "./pi-modules.ts";

test("piPackageIn finds the current release of Pi's installer and the npm package a command links to, and nothing where pi is something else", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-modules-")));
  const file = (path: string, text: string) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), text); };
  const PI = "node_modules/@earendil-works/pi-coding-agent";
  try {
    file("agent/bin/pi", "#!/bin/sh\n");
    file("agent/install/current-version", "2.0.0\n");
    for (const version of ["1.0.0", "2.0.0"]) file(`agent/install/releases/${version}/${PI}/package.json`, "{}");
    assert.equal(piPackageIn(join(root, "agent/bin")), join(root, "agent/install/releases/2.0.0", PI));
    file(`npm/lib/${PI}/package.json`, JSON.stringify({ name: "@earendil-works/pi-coding-agent" }));
    file(`npm/lib/${PI}/dist/cli.js`, "");
    mkdirSync(join(root, "npm/bin"));
    symlinkSync(join(root, "npm/lib", PI, "dist/cli.js"), join(root, "npm/bin/pi"));
    assert.equal(piPackageIn(join(root, "npm/bin")), join(root, "npm/lib", PI));
    file("other/bin/pi", "");
    file("other/package.json", JSON.stringify({ name: "raspberry" }));
    assert.equal(piPackageIn(join(root, "other/bin")), undefined);
    assert.equal(piPackageIn(join(root, "none")), undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

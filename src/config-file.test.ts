import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readJsonObject, updateJsonObject, writeFileAtomic, writeJsonAtomic } from "./config-file.ts";

const dir = mkdtempSync(join(tmpdir(), "config-file-"));
process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
const fresh = () => mkdtempSync(join(dir, "case-"));

test("a missing file reads as undefined, a BOM is skipped, and anything but a JSON object throws naming the file", () => {
  const where = fresh(), file = join(where, "c.json");
  assert.equal(readJsonObject(file), undefined);
  writeFileSync(file, "\uFEFF{\"a\":1}");
  assert.deepEqual(readJsonObject(file), { a: 1 });
  writeFileSync(file, "{nope");
  assert.throws(() => readJsonObject(file), new RegExp(`${file} is not valid JSON`));
  writeFileSync(file, "[]");
  assert.throws(() => readJsonObject(file), new RegExp(`${file} must be a JSON object`));
});

test("a new file is private, its folders are made, and no temporary file is left", () => {
  const file = join(fresh(), "deep", "c.json");
  writeJsonAtomic(file, { a: 1 });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { a: 1 });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(file, "..")), ["c.json"]);
});

test("writeFileAtomic writes the text as given, a new file with the mode it is given less the umask", () => {
  const file = join(fresh(), "plan.md");
  writeFileAtomic(file, "# plan\n", 0o666);
  assert.equal(readFileSync(file, "utf8"), "# plan\n");
  assert.equal(statSync(file).mode & 0o777, 0o666 & ~process.umask());
});

test("a rewrite keeps the file's mode, and updateJsonObject keeps the keys this version does not know", () => {
  const file = join(fresh(), "c.json");
  writeFileSync(file, JSON.stringify({ known: 1, unknown: { x: true } }), { mode: 0o640 });
  chmodSync(file, 0o666);
  updateJsonObject(file, (raw) => { raw.known = 2; });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { known: 2, unknown: { x: true } });
  assert.equal(statSync(file).mode & 0o777, 0o666, "also the bits the umask cuts from a new file");
});

test("a symlinked file keeps its link and its target changes", () => {
  const where = fresh(), real = join(where, "real.json"), link = join(where, "link.json");
  writeFileSync(real, "{}");
  symlinkSync(real, link);
  writeJsonAtomic(link, { a: 1 });
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.deepEqual(JSON.parse(readFileSync(real, "utf8")), { a: 1 });
  assert.deepEqual(readdirSync(where).sort(), ["link.json", "real.json"]);
});

test("a link whose target is missing keeps its link, and the target is created", () => {
  const where = fresh(), link = join(where, "link.json");
  symlinkSync(join("dotfiles", "real.json"), link);
  writeJsonAtomic(link, { a: 1 });
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.deepEqual(JSON.parse(readFileSync(join(where, "dotfiles", "real.json"), "utf8")), { a: 1 });
});

test("an unreadable file is never overwritten by updateJsonObject, and a failed write leaves no temporary file", () => {
  const where = fresh(), file = join(where, "c.json");
  writeFileSync(file, "{broken");
  assert.throws(() => updateJsonObject(file, (raw) => { raw.a = 1; }), /not valid JSON/);
  assert.equal(readFileSync(file, "utf8"), "{broken");
  // The target is a non-empty directory, so the rename over it fails.
  const blocked = join(where, "blocked.json");
  mkdirSync(join(blocked, "x"), { recursive: true });
  assert.throws(() => writeJsonAtomic(blocked, { a: 1 }));
  assert.deepEqual(readdirSync(where).filter((name) => name.endsWith(".tmp")), []);
});

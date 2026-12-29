import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { readDurableStore } from "./durable-store.ts";

test("readDurableStore rebuilds live documents from their last base and deltas, and lists entries in order", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "durable-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "store.sqlite"), empty = join(dir, "empty.sqlite");
  new DatabaseSync(empty).close();
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE documents (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, retired_at INTEGER);
    CREATE TABLE document_revisions (document_id INTEGER NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL);
    CREATE TABLE entries (id INTEGER PRIMARY KEY, record TEXT NOT NULL);
    INSERT INTO documents VALUES (1, 'k', NULL), (2, 'k', 5), (3, 'k', NULL), (4, 'other', NULL);
    INSERT INTO document_revisions VALUES
      (1, 1, 'base', 1, '{"n":0}'), (1, 2, 'base', 1, '{"n":1,"list":[1]}'), (1, 3, 'delta', 1, '[["s",["n"],2],["s",["__proto__","polluted"],true],["p",["list"],1,0,[2]]]'),
      (2, 1, 'base', 1, '{"retired":true}'),
      (3, 1, 'base', 1, '{"n":3}'), (3, 2, 'delta', 2, '[["s",["n"],4]]'),
      (4, 1, 'base', 1, '{"other":true}');
    INSERT INTO entries VALUES (2, 'b'), (1, 'a');
  `);
  db.close();
  const read = readDurableStore(file, (store) => ({ docs: store.documents("k"), entries: [...store.entries()!] }));
  assert.deepEqual(read, { docs: [{ n: 2, list: [1, 2] }], entries: ["a", "b"] }, "a retired document and one crossing a version without a base are skipped");
  assert.equal(({} as any).polluted, undefined);
  assert.deepEqual(readDurableStore(empty, (store) => [store.documents("k"), store.entries()]), [[], undefined]);
});

test("an array op out of the array's range is skipped, and the rest of the document is kept", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "durable-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "store.sqlite");
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE documents (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, retired_at INTEGER);
    CREATE TABLE document_revisions (document_id INTEGER NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL);
    INSERT INTO documents VALUES (1, 'k', NULL);
    INSERT INTO document_revisions VALUES (1, 1, 'base', 1, '{"list":[1,2]}'),
      (1, 2, 'delta', 1, '[["s",["list",100000],9],["s",["list","length"],-1],["m",["list"],[0,7]],["s",["list",2],3],["m",["list"],[2,1,0]]]');
  `);
  db.close();
  assert.deepEqual(readDurableStore(file, (store) => store.documents("k")), [{ list: [3, 2, 1] }]);
});

test("readDurableStore throws a clear error when the store is used after it returns", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "durable-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "store.sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, record TEXT NOT NULL); INSERT INTO entries VALUES (1, 'a');");
  db.close();
  const store = readDurableStore(file, (s) => s);
  assert.throws(() => store.documents("k"), /store is closed/);
  assert.throws(() => store.entries(), /store is closed/);
  const lazy = readDurableStore(file, (s) => s.entries()!);
  assert.throws(() => [...lazy], /store is closed/);
});

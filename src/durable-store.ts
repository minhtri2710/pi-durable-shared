import { DatabaseSync } from "node:sqlite";

/** What a reader sees of a pi-durable SQLite store, opened read-only. */
export type DurableStore = {
  /** The current value of every live document of `kind` that is an object; one whose revisions cannot be read is skipped. */
  documents(kind: string): Record<string, unknown>[];
  /** Every conversation entry's JSON record in order, or undefined when the store has no entries table. */
  entries(): Iterable<string> | undefined;
};

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const isContainer = (value: unknown): value is Record<string, unknown> | unknown[] => value !== null && typeof value === "object";
const safeSeg = (seg: unknown): seg is string | number => (typeof seg === "string" && !RESERVED_KEYS.has(seg)) || (typeof seg === "number" && Number.isInteger(seg) && seg >= 0);

function defineProp(target: Record<string, unknown> | unknown[], key: string | number, value: unknown) {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/**
 * Applies chord delta ops to a freshly parsed document, skipping any op that is malformed or reaches the prototype chain:
 * the file is data. chord's own `apply` throws on such an op, which would drop the whole document.
 */
function applyDelta(root: unknown, ops: unknown): unknown {
  if (!Array.isArray(ops)) return root;
  let current = root;
  for (const op of ops) {
    if (!Array.isArray(op) || !op.length) continue;
    const verb = op[0];
    if (verb === "r") { current = op[1]; continue; }
    const path = op[1];
    if (!Array.isArray(path) || !path.every(safeSeg)) continue;
    if (verb === "p" || verb === "m") {
      let target: unknown = current;
      for (const seg of path) target = isContainer(target) && Object.hasOwn(target, seg) ? (target as any)[seg] : undefined;
      if (!Array.isArray(target)) continue;
      if (verb === "p" && Number.isInteger(op[2]) && Number.isInteger(op[3]) && Array.isArray(op[4])) {
        target.splice(op[2], op[3], ...op[4]);
      } else if (verb === "m" && Array.isArray(op[2]) && op[2].length === target.length && op[2].every((from) => Number.isInteger(from) && from in target)) {
        const copy = [...target];
        for (let i = 0; i < op[2].length; i++) target[i] = copy[op[2][i]];
      }
      continue;
    }
    if (!path.length) continue;
    let parent: unknown = current;
    for (let i = 0; i < path.length - 1; i++) {
      const seg = path[i]!;
      parent = isContainer(parent) && Object.hasOwn(parent, seg) ? (parent as any)[seg] : undefined;
    }
    if (!isContainer(parent)) continue;
    const key = path[path.length - 1]!;
    if (verb === "s") {
      // In an array only an element or the next one: a far index would make a list of billions of holes.
      if (!Array.isArray(parent) || (typeof key === "number" && key <= parent.length)) defineProp(parent, key, op[2]);
    } else if (verb === "d") {
      if (Array.isArray(parent) && typeof key === "number") parent.splice(key, 1);
      else if (!Array.isArray(parent) && typeof key === "string") Reflect.deleteProperty(parent, key);
    } else if (verb === "a" && typeof op[2] === "string" && Object.hasOwn(parent, key) && typeof (parent as any)[key] === "string") {
      defineProp(parent, key, `${(parent as any)[key]}${op[2]}`);
    } else if (verb === "t" && Number.isInteger(op[2]) && op[2] >= 0 && Object.hasOwn(parent, key) && typeof (parent as any)[key] === "string") {
      defineProp(parent, key, (parent as any)[key].slice(op[2]));
    }
  }
  return current;
}

/**
 * Opens the pi-durable store at `file` read-only (untrusted schema off, queries only, a 1s busy wait), runs `read` on
 * it and closes it. `read` is synchronous: what it returns must not keep iterating the store.
 */
export function readDurableStore<T>(file: string, read: (store: DurableStore) => T): T {
  const db = new DatabaseSync(file, { readOnly: true });
  let closed = false;
  const assertOpen = () => { if (closed) throw new Error("durable store is closed: read it inside the readDurableStore callback"); };
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=1000;");
    const hasTable = (name: string) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name) !== undefined;
    return read({
      documents(kind) {
        assertOpen();
        if (!hasTable("documents") || !hasTable("document_revisions")) return [];
        const rows = db.prepare("SELECT id FROM documents WHERE kind = ? AND retired_at IS NULL ORDER BY id").all(kind) as { id: number }[];
        const out: Record<string, unknown>[] = [];
        for (const { id } of rows) {
          try {
            const base = db.prepare("SELECT seq, version, content FROM document_revisions WHERE document_id = ? AND kind = 'base' ORDER BY seq DESC LIMIT 1").get(id) as { seq: number; version: number; content: string } | undefined;
            if (!base) continue;
            let value: unknown = JSON.parse(base.content);
            const deltas = db.prepare("SELECT version, content FROM document_revisions WHERE document_id = ? AND kind = 'delta' AND seq > ? ORDER BY seq").all(id, base.seq) as { version: number; content: string }[];
            let valid = true;
            for (const delta of deltas) {
              if (delta.version !== base.version) { valid = false; break; }
              value = applyDelta(value, JSON.parse(delta.content));
            }
            if (valid && value && typeof value === "object" && !Array.isArray(value)) out.push(value as Record<string, unknown>);
          } catch { /* an unreadable revision skips its document */ }
        }
        return out;
      },
      entries() {
        assertOpen();
        if (!hasTable("entries")) return undefined;
        return (function* () {
          assertOpen();
          for (const row of db.prepare("SELECT record FROM entries ORDER BY id").iterate()) {
            yield String(row.record);
            assertOpen();
          }
        })();
      },
    });
  } finally {
    closed = true;
    db.close();
  }
}

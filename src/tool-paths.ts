import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Mirrors Pi 1.11.0's core/tools/path-utils.js, which pi-coding-agent does not export; tool-paths.test.ts compares the two.

/**
 * The absolute path `path` names in the absolute folder `cwd`, exactly as written: what `write` creates or replaces. Only `~`,
 * `~/` and a lowercase `file://` are expanded; a leading `@` is an ordinary character. Symlinks are not followed and the
 * filesystem is not touched.
 *
 * Throws on a `file://` URL that names no local path (malformed, or with a foreign host), as Pi's tools do. pi-durable's
 * open it as an ordinary path instead, so a guard must take the throw as a refusal, never as a path that is fine.
 */
export function writtenPath(path: string, cwd: string): string {
  if (path === "~") return resolve(homedir());
  if (path.startsWith("~/")) return resolve(join(homedir(), path.slice(2)));
  return resolve(cwd, path.startsWith("file://") ? fileURLToPath(path) : path);
}

/**
 * The absolute places a tool that needs an existing entry (`read`, `edit`, `grep`, `find`, `ls`) tries for `path`, in Pi's
 * order and without repeats; it takes the first that exists. The first is {@link writtenPath}, which also says what throws.
 */
export function readPaths(path: string, cwd: string): string[] {
  const written = writtenPath(path, cwd);
  const others = path.startsWith("file://") ? urlForms(path) : forms(path);
  return [...new Set([written, ...others.map((spelling) => writtenPath(spelling, cwd))])];
}

/** The spellings of a valid file URL: its decoded path varied name by name, so an encoded character stays part of its name. */
function urlForms(href: string): string[] {
  const url = new URL(href);
  const names = url.pathname.split("/").map((name) => forms(decodeURIComponent(name)));
  return names[0]!.map((_, form) => {
    const varied = new URL(url);
    varied.pathname = names.map((name) => encodeURIComponent(name[form]!).replace(/%3A/gi, ":")).join("/");
    return varied.href;
  });
}

/** `path`'s variants, then those of `path` with its Unicode spaces as plain ones: always as many, in the same order. */
function forms(path: string): string[] {
  return [...variants(path), ...variants(path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " "))];
}

/** `path` and the spellings macOS gives names: U+202F before AM/PM, decomposed accents, a curly apostrophe. */
function variants(path: string): string[] {
  const decomposed = path.normalize("NFD");
  return [path, path.replace(/ (AM|PM)\./gi, "\u202F$1."), decomposed, path.replace(/'/g, "\u2019"), decomposed.replace(/'/g, "\u2019")];
}

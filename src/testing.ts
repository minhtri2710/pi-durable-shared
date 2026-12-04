/**
 * Loads the module at `specifier` twice, as a /reload does: two instances with their own module-level variables, the
 * older first. A state that must survive the reload has to live on globalThis (see `processState`), and a test that
 * drives the older instance's tools through the newer one's state fails when it does not.
 * `specifier` is resolved from this file: pass an absolute URL, `new URL("./index.ts", import.meta.url).href`.
 */
export async function loadTwice<T = Record<string, any>>(specifier: string | URL): Promise<[older: T, newer: T]> {
  const base = String(specifier), tag = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const older = await import(`${base}?older-${tag}`), newer = await import(`${base}?newer-${tag}`);
  return [older, newer];
}

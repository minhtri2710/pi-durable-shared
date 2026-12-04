/**
 * The state `key` names, kept on globalThis under `Symbol.for(key)`: made by `init` the first time any copy of this
 * module asks, then the same object for every later ask. A /reload loads the extension's modules again, and a Pi process
 * can carry two extensions that each installed their own copy of this package; module-level variables would split the
 * state in two (two sets of MCP connections, two sandboxes), so every state that must outlive a module instance goes
 * through here. The key is used as given, because some are read by other packages (pi-guards reads "pi-worker-mcp").
 */
export function processState<T>(key: string, init: () => T): T {
  const symbol = Symbol.for(key), store = globalThis as Record<symbol, unknown>;
  if (!(symbol in store)) store[symbol] = init();
  return store[symbol] as T;
}

import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { processLock, processLockState } from "@earendil-works/chord/workers/child";

/** How long an acquire waits for a lock another process took between the state read and the take. */
const TAKE_WAIT_MS = 500;

/** The process lock of the store at `storePath`; chord hashes the name, so any path fits. Pass a real path. */
export const sessionLockName = (storePath: string) => `pi-durable-shared.session:${storePath}`;

/**
 * Holds the store at `storePath` for this process: a kernel lock that ends with its holder, so a dead process leaves
 * nothing to reclaim. Fails at once, never waits, when another holder has it, this process included. The release frees
 * only this acquisition's lock.
 */
export async function acquireSessionLock(storePath: string): Promise<() => Promise<void>> {
  const name = sessionLockName(storePath);
  const busy = () => new Error(`Durable runtime already open for this Pi session in another process (${storePath})`);
  if (await processLockState(name, BACKGROUND_CONTEXT) === "held") throw busy();
  // Free when read, but another opener may take it first: then this take waits, and the abort ends that wait.
  const signal = AbortSignal.timeout(TAKE_WAIT_MS);
  try {
    const lock = await processLock(name, withAbortSignal(signal, BACKGROUND_CONTEXT));
    return () => lock.release();
  } catch (error) {
    if (signal.aborted && error === signal.reason) throw busy();
    throw error;
  }
}

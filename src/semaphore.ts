/** A counting semaphore whose waiters queue in order and leave the queue when their signal aborts. */
export type Semaphore = { acquire(signal?: AbortSignal): Promise<() => void> };

export function createSemaphore(limit: () => number): Semaphore & { readonly active: number; readonly waiting: number } {
  const state = { active: 0 };
  const queue: { grant: () => void }[] = [];
  const pump = () => { while (queue.length && state.active < limit()) { state.active++; queue.shift()!.grant(); } };
  const releaser = () => { let released = false; return () => { if (released) return; released = true; state.active--; pump(); }; };
  return {
    get active() { return state.active; },
    get waiting() { return queue.length; },
    acquire(signal) {
      if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
      return new Promise((resolve, reject) => {
        const entry = { grant: () => { signal?.removeEventListener("abort", onAbort); resolve(releaser()); } };
        const onAbort = () => { const at = queue.indexOf(entry); if (at >= 0) queue.splice(at, 1); reject(signal!.reason ?? new Error("aborted")); };
        signal?.addEventListener("abort", onAbort, { once: true });
        queue.push(entry);
        pump();
      });
    },
  };
}

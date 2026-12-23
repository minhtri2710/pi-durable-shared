/**
 * How long after a reload what an instance registered stays: a next instance takes it over sooner; none does when the reload disabled the extension.
 * Long, since Pi installs missing packages between the shutdown and the next start, and an instance cannot tell that from being disabled.
 */
export const RELOAD_GRACE_MS = 60_000;

/**
 * Keeps what `register` registers (it returns the unregister) across a reload. `offer` registers it unless this instance
 * already has, and stops a pending withdrawal; `shutdown` withdraws it at once, or after RELOAD_GRACE_MS on a reload, which
 * leaves a next instance's registration in place and removes it when the reload disabled the extension.
 */
export function reloadGrace(register: () => () => void) {
  let unregister: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const withdraw = () => { clearTimeout(timer); timer = undefined; unregister?.(); unregister = undefined; };
  return {
    offer() { clearTimeout(timer); timer = undefined; unregister ??= register(); },
    shutdown(reason: string) {
      if (reason !== "reload") return withdraw();
      clearTimeout(timer);
      timer = setTimeout(withdraw, RELOAD_GRACE_MS);
      timer.unref?.();
    },
  };
}

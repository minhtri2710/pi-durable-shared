import type { SessionManager } from "@earendil-works/pi-coding-agent";

/**
 * Whether the session is still on the branch `anchor` was taken from, where `anchor` is `sessionManager.getLeafId()`
 * at the time a background job was launched: its result belongs in that conversation only. A compaction leaves the
 * answer as it is, as `getBranch()` keeps the entries the model no longer sees. True too when there is nothing to hold
 * it for: a launch before the first entry, or an anchor this session does not have.
 */
export function onBranch(sessionManager: Pick<SessionManager, "getEntry" | "getBranch">, anchor: string | null): boolean {
  return anchor === null || sessionManager.getEntry(anchor) === undefined || sessionManager.getBranch().some((entry) => entry.id === anchor);
}

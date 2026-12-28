import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonObject, SessionDocToken } from "@earendil-works/pi-durable";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, truncateToWidth } from "@earendil-works/pi-tui";
import type { DurableRuntime } from "./durable-runtime.ts";

/** `text` with every control character a space, one line at a time: worker and board text is data, not terminal input. */
export const plain = (text: string) => text.split("\n").map(replaceControlCharacters).join("\n");

/** `text` on one line of at most `max` characters, control characters removed. */
export const preview = (text: string, max = 160) => { const flat = replaceControlCharacters(text.replace(/\s+/g, " ").trim()); return flat.length > max ? `${flat.slice(0, max - 3).replace(/[\uD800-\uDBFF]$/, "")}...` : flat; };

/** A duration for a status line: `45s`, `3m12s`, `1h05m`; a negative one is `0s`. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  if (h) return `${h}h${String(m).padStart(2, "0")}m`;
  return m ? `${m}m${String(s).padStart(2, "0")}s` : `${s}s`;
}

/** This session's claim on the process-wide worker MCP connections and code mode sandbox: `<package>:<session id>`. */
export const sessionHolder = (pkg: string, ctx: ExtensionContext) => `${pkg}:${ctx.sessionManager.getSessionId()}`;

/** One running watcher of a runtime's status document. */
export type Tracked = { runtime: DurableRuntime; stopped: boolean; stop: () => void };
/** Whatever keeps a host's tracker: a runtime ref, or a session's UI state. */
export type StatusHolder = { tracked?: Tracked };
export type StatusKeys = { status: string; widget: string };
export type StatusView<T extends JsonObject> = StatusKeys & {
  /** The host's document; its commits redraw the status. */
  doc: SessionDocToken<T>;
  /** The status-bar text (undefined clears it) and the lines of the checklist above the editor. */
  render(value: T): { status?: string; lines: readonly string[] };
  /** Also redraw on another source's changes, such as parked calls; returns the unsubscribe. */
  onChange?(redraw: () => void): () => void;
};

/**
 * Shows a runtime's status in the status bar and as a checklist above the editor, redrawn on every commit of the
 * document. One watcher per runtime: asking again for the same runtime changes nothing, another runtime replaces it.
 * `mode` defaults to `"tui"`; outside TUI (such as RPC, which drops widget component factories) the widget is passed as
 * plain `string[]` lines.
 */
export async function trackStatus<T extends JsonObject>(holder: StatusHolder, ui: ExtensionContext["ui"], runtime: DurableRuntime, view: StatusView<T>, mode: ExtensionContext["mode"] = "tui") {
  if (holder.tracked?.runtime === runtime) return;
  stopStatus(holder, view, ui);
  // Claimed before the await, so concurrent opens of one runtime start one watcher.
  const own: Tracked = { runtime, stopped: false, stop: () => { own.stopped = true; } };
  holder.tracked = own;
  // A fresh session has no record yet, and watchDoc() gives none for an unwritten document: create it first.
  const watch = await runtime.harness.commit(async (tx) => { await tx.doc(view.doc); }, BACKGROUND_CONTEXT).then(() => runtime.harness.watchDoc(view.doc, BACKGROUND_CONTEXT)).catch(() => undefined);
  if (!watch || own.stopped) {
    void watch?.stop();
    // Released, so a later open can try again instead of finding this attempt's claim.
    if (holder.tracked === own) holder.tracked = undefined;
    return;
  }
  const render = () => {
    // A change queued before the stop lands after it; the cleared status stays cleared.
    if (own.stopped) return;
    const { status, lines } = view.render(watch.value as T);
    const shown = lines.map((line) => replaceControlCharacters(line));
    ui.setStatus(view.status, status);
    // One screen row per line in TUI (a wrapped line pushes the checklist off a narrow screen); non-TUI modes such as RPC drop factories and take string[].
    const widget = !shown.length ? undefined : mode === "tui"
      ? () => ({ render: (width: number) => shown.map((line) => truncateToWidth(line, width, "…")), invalidate() {} })
      : shown;
    ui.setWidget(view.widget, widget as never, { placement: "aboveEditor" });
  };
  const unsubscribe = view.onChange?.(render) ?? (() => {});
  own.stop = () => { own.stopped = true; unsubscribe(); void watch.stop(); };
  void watch.closed.then(() => { if (holder.tracked === own) stopStatus(holder, view, ui); });
  watch.start(async (call) => { if (call.kind === "value") render(); });
  render();
}

/** Stops the holder's watcher and clears its status and checklist (when there is a UI to clear). */
export function stopStatus(holder: StatusHolder | undefined, keys: StatusKeys, ui?: ExtensionContext["ui"]) {
  holder?.tracked?.stop();
  if (holder) holder.tracked = undefined;
  ui?.setStatus(keys.status, undefined);
  ui?.setWidget(keys.widget, undefined);
}

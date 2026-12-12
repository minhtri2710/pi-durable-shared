import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type KeybindingsManager, matchesKey, replaceControlCharacters, SelectList, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/** One selectable row of the pane: a worker or a workflow. `label` is its list line, mark included; the pane removes its control characters. */
export type PaneRow = { id: string; active: boolean; label: string; parked: readonly { taskId: number; command: string }[] };
type Theme = { fg(color: string, text: string): string };
/** Rows the overlay keeps free above and below it. */
const OVERLAY_MARGIN = 1;

/** What a host's `key` hook can do to the pane. */
export type PaneControl = {
  /** Keep the newest rows in view (`followTail` panes). */
  follow(): void;
  /** Scroll back to the first row. */
  top(): void;
  /** Load the selected row's detail again, when `detail.wanted()`. */
  reloadDetail(): void;
};

export type PaneSpec<V, R extends PaneRow> = {
  /** Prefixes a parked call's id, as in `swarm:12`. */
  host: string;
  /** What a row is called in the key hint: "worker". */
  noun: string;
  listRows: number;
  /** Rows stay at the end of the body until the user scrolls up. */
  followTail?: boolean;
  nonInteractive: string;
  emptyNotice: string;
  load(): Promise<V>;
  rows(view: V): R[];
  /** Calls `listener` when the view or a parked call changes; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
  /** Absent without pi-guards: the pane then only shows parked calls. */
  decide?(taskId: number, allow: boolean): Promise<string>;
  /** The selected row's detail (a transcript, a report). It reads transcripts and git, so the pane asks for one row at a time. */
  detail: { name: string; intervalMs: number; wanted(): boolean; load(id: string): Promise<string[]>; /** Whether the row's detail still changes, so the timer reloads it; `row.active` when absent. */ refresh?(row: R): boolean };
  /** x, then y: stops a worker or cancels a workflow. */
  stop: { label: string; confirm(row: R): string; acting(row: R): string; run(id: string): Promise<void> };
  title(view: V, rows: readonly R[], waiting: number): string;
  rule(current: R | undefined): string;
  /** The lines of the body for the selected row, themed; `detail` is undefined while it loads. The host removes control characters from text it did not write, since a theme adds its own escapes here. */
  body(input: { view: V; current: R | undefined; detail: string[] | undefined; width: number; theme: Theme }): string[];
  /** Hints for the host's own keys, listed after the scroll keys. */
  hints?(): string[];
  /** The host's own keys; true when it took the key. */
  key?(data: string, current: R | undefined, pane: PaneControl): boolean;
};

/** The user's configured keys for `id`, as a hint, from the keybindings Pi injects into the pane. */
const keys = (keybindings: KeybindingsManager, id: Parameters<KeybindingsManager["getKeys"]>[0]) => keybindings.getKeys(id).join("/");

/**
 * An overlay listing rows (workers, workflows) with a body for the selected one. d denies the row's oldest parked call; a
 * shows its whole command and allows it on y, once the command's end has been on screen; x then y stops the row.
 * The host supplies what differs (`PaneSpec`); the rest is here once: the frame, the list, one load at a time, the
 * approval flow and the keys.
 */
export async function openApprovalPane<V, R extends PaneRow>(ctx: ExtensionContext, spec: PaneSpec<V, R>) {
  if (ctx.mode !== "tui") {
    ctx.ui.notify(spec.nonInteractive, "error");
    return;
  }
  let view: V = await spec.load();
  let rows = spec.rows(view);
  if (!rows.length) {
    ctx.ui.notify(spec.emptyNotice, "info");
    return;
  }
  await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
    let selectedId = rows[0]!.id, scroll = 0, tail = spec.followTail ?? false, note = "", closed = false;
    let body: string[] = [], bodyOf: string | undefined, loading = false, again = false, confirming: string | undefined;
    // The parked call whose whole command is shown for a y/n, its own scroll, and whether its last line has been on screen.
    let approving: number | undefined, seenEnd = false, commandScroll = 0;
    const endApproval = () => { approving = undefined; seenEnd = false; commandScroll = 0; };
    const selected = () => rows.find((row) => row.id === selectedId);
    const listTheme = {
      selectedPrefix: (text: string) => theme.fg("accent", text),
      selectedText: (text: string) => theme.fg("accent", text),
      description: (text: string) => theme.fg("muted", text),
      scrollInfo: (text: string) => theme.fg("dim", text),
      noMatch: (text: string) => theme.fg("dim", text),
    };
    let list = new SelectList([], spec.listRows, listTheme);
    // SelectList takes its items once, so it is rebuilt when rows change. A selection that left the list moves to the first row.
    const rebuild = () => {
      if (!selected()) { selectedId = rows[0]?.id ?? ""; scroll = 0; tail = spec.followTail ?? false; }
      list = new SelectList(rows.map((row) => ({ value: row.id, label: replaceControlCharacters(row.label) })), spec.listRows, listTheme);
      list.setSelectedIndex(rows.findIndex((row) => row.id === selectedId));
      list.onSelectionChange = (item) => { selectedId = item.value; scroll = 0; tail = spec.followTail ?? false; loadDetail(); };
    };
    // One load at a time; one asked for meanwhile runs after it. A result is kept only for the row still selected.
    const loadDetail = () => {
      if (!spec.detail.wanted() || !selected()) return;
      if (loading) { again = true; return; }
      const id = selectedId;
      loading = true;
      void spec.detail.load(id).then((lines) => {
        if (closed || id !== selectedId) return;
        body = lines.flatMap((line) => line.split("\n"));
        bodyOf = id;
        tui.requestRender();
      }).catch((error) => {
        if (closed || id !== selectedId) return;
        body = [`Could not load the ${spec.detail.name}: ${error instanceof Error ? error.message : String(error)}`];
        bodyOf = id;
        tui.requestRender();
      }).finally(() => {
        loading = false;
        const rerun = again || id !== selectedId;
        again = false;
        if (!closed && rerun) loadDetail();
      });
    };
    // One load at a time, like the detail: a slow older load cannot land after a newer one.
    let reloading = false, reloadAgain = false;
    const reload = () => {
      if (closed) return;
      if (reloading) { reloadAgain = true; return; }
      reloading = true;
      void spec.load().then((next) => {
        if (closed) return;
        // An emptied list shows so, instead of keeping rows that are gone.
        view = next;
        rows = spec.rows(view);
        rebuild();
        if (confirming && !selected()?.active) confirming = undefined;
        if (approving !== undefined && selected()?.parked[0]?.taskId !== approving) endApproval();
        loadDetail();
        tui.requestRender();
      }).catch((error) => {
        if (closed) return;
        note = `Reload failed: ${error instanceof Error ? error.message : String(error)}`;
        tui.requestRender();
      }).finally(() => {
        reloading = false;
        if (reloadAgain && !closed) { reloadAgain = false; reload(); }
      });
    };
    const unsubscribe = spec.subscribe(reload);
    // A transcript changes without a commit, so the detail also refreshes on this timer.
    const timer = setInterval(() => {
      const row = selected();
      if (!closed && spec.detail.wanted() && row && (spec.detail.refresh?.(row) ?? row.active) && approving === undefined) loadDetail();
    }, spec.detail.intervalMs);
    rebuild();
    loadDetail();
    // The rows the body is shown in, as the last render had them: a page is that many rows, no more.
    let viewport = 1, tooSmall = false;
    const act = (label: string, run: () => Promise<string | void>) => {
      note = `${label}...`;
      void run().then((result) => { note = result ? `${label}: ${result}` : label; }, (error) => { note = `${label} failed: ${error instanceof Error ? error.message : String(error)}`; }).finally(() => { if (closed) return; reload(); tui.requestRender(); });
    };
    const control: PaneControl = { follow: () => { tail = spec.followTail ?? false; }, top: () => { scroll = 0; }, reloadDetail: loadDetail };
    return {
      render(width: number): string[] {
        const current = selected();
        const waiting = rows.reduce((count, row) => count + row.parked.length, 0);
        // A closed frame, so the transcript behind the overlay never shows at its sides.
        const inner = Math.max(1, width - 4);
        const border = (text: string) => theme.fg("borderAccent", text);
        const row = (text: string) => `${border("│")} ${truncateToWidth(text, inner, "…", true)} ${border("│")}`;
        const rule = (label = "") => border(`├${label ? `─ ${label} ` : ""}${"─".repeat(Math.max(0, inner + 2 - (label ? visibleWidth(label) + 3 : 0)))}┤`);
        const title = truncateToWidth(spec.title(view, rows, waiting), Math.max(1, inner - 1), "…");
        const top = [`${border("╭─ ")}${theme.fg("accent", title)}${border(` ${"─".repeat(Math.max(0, inner - visibleWidth(title) - 1))}╮`)}`];
        // An empty SelectList says "No matching commands", so an emptied list leaves it out.
        if (rows.length) top.push(...list.render(inner).map(row));
        top.push(rule(spec.rule(current)));
        // The command a and d answer is always on screen, on one line, so a long command cannot push the keys off the pane.
        const next = current?.parked[0];
        const asking = next !== undefined && next.taskId === approving;
        const bottom = [rule()];
        if (note) bottom.push(row(theme.fg("dim", replaceControlCharacters(note))));
        if (next && spec.decide) bottom.push(row(theme.fg("warning", `${spec.host}:${next.taskId} waits: ${replaceControlCharacters(next.command.replace(/\s+/g, " "))}`)));
        // Wrapped, not cut: a narrow pane must still show every key it accepts.
        const hint = asking ? theme.fg("warning", `Allow ${spec.host}:${next.taskId}? The whole command is above: ${keys(keybindings, "tui.select.pageDown")} to its end, then y allows · any other key goes back`) : confirming && confirming === current?.id
          ? theme.fg("warning", spec.stop.confirm(current))
          : theme.fg("dim", [`${keys(keybindings, "tui.select.up")}/${keys(keybindings, "tui.select.down")} ${spec.noun}`, `${keys(keybindings, "tui.select.pageUp")}/${keys(keybindings, "tui.select.pageDown")} scroll`, ...spec.hints?.() ?? [], next && spec.decide ? "a/d allow/deny" : "", current?.active ? `x ${spec.stop.label}` : "", `${keys(keybindings, "tui.select.cancel")} close`].filter(Boolean).join(" · "));
        bottom.push(...wrapTextWithAnsi(hint, inner).map(row));
        bottom.push(border(`╰${"─".repeat(inner + 2)}╯`));
        // Overlays render their component directly, outside the layout pass that clips a ScrollView, so the body is
        // windowed here, in the rows the pane's maxHeight leaves after the list and the keys.
        // As the overlay is laid out: 90% of the terminal, less its margin above and below. A short terminal may leave the body no row.
        const height = Math.min(Math.floor(tui.terminal.rows * 0.9), tui.terminal.rows - 2 * OVERLAY_MARGIN);
        // Wrapped, never cut: what y allows is every line of the command.
        const shown = asking ? next.command.split("\n").flatMap((line) => wrapTextWithAnsi(replaceControlCharacters(line), inner))
          : spec.body({ view, current, detail: current && current.id === bodyOf ? body : undefined, width: inner, theme });
        const room = Math.max(0, Math.min(shown.length, height - top.length - bottom.length));
        viewport = room;
        tooSmall = asking && room === 0 && shown.length > 0;
        if (asking) {
          commandScroll = Math.max(0, Math.min(commandScroll, shown.length - room));
          // Nothing of the command is on screen when no row fits, so nothing has been read.
          seenEnd ||= !tooSmall && commandScroll + room >= shown.length;
        } else {
          // The newest rows stay in view until the user scrolls up, and again once they scroll back to the end.
          scroll = tail ? Math.max(0, shown.length - room) : Math.max(0, Math.min(scroll, shown.length - room));
          if (spec.followTail && scroll >= shown.length - room) tail = true;
        }
        const from = asking ? commandScroll : scroll;
        const middle = Array.from({ length: room }, (_, index) => row(shown[from + index] ?? ""));
        return [...top, ...middle, ...bottom];
      },
      handleInput(data: string): void {
        const current = selected();
        const page = Math.max(1, approving !== undefined ? viewport : Math.floor(tui.terminal.rows / 2));
        if (approving !== undefined) {
          const taskId = approving, live = current?.parked[0]?.taskId === taskId && !!spec.decide, yes = matchesKey(data, "y") && live;
          if (keybindings.matches(data, "tui.select.pageUp")) commandScroll = Math.max(0, commandScroll - page);
          else if (keybindings.matches(data, "tui.select.pageDown")) commandScroll += page;
          else if (yes && tooSmall) note = "Terminal too small to show the command; enlarge it before allowing.";
          else if (yes && !seenEnd) note = "Read the command to its end before allowing it.";
          else {
            endApproval();
            if (yes) act(`Allowed ${spec.host}:${taskId}`, () => spec.decide!(taskId, true));
          }
          tui.requestRender();
          return;
        }
        if (confirming) {
          const id = confirming;
          confirming = undefined;
          if (matchesKey(data, "y") && id === current?.id && current.active) act(spec.stop.acting(current), () => spec.stop.run(id));
          tui.requestRender();
          return;
        }
        if (keybindings.matches(data, "tui.select.cancel")) { done(); return; }
        if (keybindings.matches(data, "tui.select.up") || keybindings.matches(data, "tui.select.down")) list.handleInput(data);
        else if (keybindings.matches(data, "tui.select.pageUp")) { tail = false; scroll = Math.max(0, scroll - page); }
        else if (keybindings.matches(data, "tui.select.pageDown")) scroll += page;
        else if (spec.key?.(data, current, control)) { /* taken by the host */ }
        else if ((matchesKey(data, "a") || matchesKey(data, "d")) && current?.parked.length && spec.decide) {
          const taskId = current.parked[0]!.taskId;
          if (matchesKey(data, "a")) { approving = taskId; seenEnd = false; commandScroll = 0; }
          else act(`Denied ${spec.host}:${taskId}`, () => spec.decide!(taskId, false));
        } else if (matchesKey(data, "x") && current?.active) confirming = current.id;
        else return;
        tui.requestRender();
      },
      invalidate() { list.invalidate(); },
      dispose() { closed = true; clearInterval(timer); unsubscribe(); },
    };
  }, { overlay: true, overlayOptions: { anchor: "top-right", width: "60%", minWidth: 60, maxHeight: "90%", margin: OVERLAY_MARGIN } });
}

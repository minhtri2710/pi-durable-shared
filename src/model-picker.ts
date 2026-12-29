import { fuzzyFilter, getKeybindings, Input, SelectList, type Component, type Focusable, type KeybindingsManager, type SelectListTheme, truncateToWidth } from "@earendil-works/pi-tui";

const LIST_KEYS = ["tui.select.up", "tui.select.down", "tui.select.confirm", "tui.select.cancel", "tui.select.pageUp", "tui.select.pageDown"] as const;

/**
 * A model list with a fuzzy search line; the cursor starts on `current` when it is listed. Enter picks, Escape picks nothing.
 * `theme` is Pi's `getSelectListTheme()`, passed by the extension so this package never loads a copy of pi-coding-agent of its own.
 * `keybindings` is Pi's injected `KeybindingsManager` when available, falling back to pi-tui's `getKeybindings()`.
 * Focus goes to the search line, which then marks the hardware cursor for IME candidate windows.
 */
export class ModelPicker implements Component, Focusable {
  private search = new Input();
  private list!: SelectList;
  private models: string[];
  private theme: SelectListTheme;
  private done: (picked?: string) => void;
  private current: string | undefined;
  private keybindings: KeybindingsManager | undefined;
  get focused() { return this.search.focused; }
  set focused(value: boolean) { this.search.focused = value; }
  constructor(models: string[], theme: SelectListTheme, done: (picked?: string) => void, current?: string, keybindings?: KeybindingsManager) {
    this.models = models; this.theme = theme; this.done = done; this.current = current; this.keybindings = keybindings; this.filter();
  }
  private filter() {
    const items = fuzzyFilter(this.models, this.search.getValue(), (key) => key).map((key) => ({ value: key, label: key }));
    this.list = new SelectList(items, Math.min(Math.max(items.length, 1), 12), this.theme);
    this.list.setSelectedIndex(Math.max(0, items.findIndex((item) => item.value === this.current)));
    this.list.onSelect = (item) => this.done(item.value);
    this.list.onCancel = () => this.done();
  }
  handleInput(data: string) {
    const kb = this.keybindings ?? getKeybindings();
    if (LIST_KEYS.some((key) => kb.matches(data, key))) { this.list.handleInput(data); return; }
    const before = this.search.getValue();
    this.search.handleInput(data);
    if (this.search.getValue() !== before) this.filter();
  }
  // SelectList does not cut its "no match" line, and Pi ends on a line wider than the terminal.
  render(width: number) { return [...this.search.render(width), "", ...this.list.render(width).map((line) => truncateToWidth(line, width))]; }
  invalidate() { this.list.invalidate(); }
}

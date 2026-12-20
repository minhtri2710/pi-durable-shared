import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

type Theme = { fg(color: string, text: string): string; bg(color: string, text: string): string };

/**
 * A closed, rounded frame for an overlay `width` columns wide, so the transcript behind it never shows at its sides.
 * Every line it returns is exactly `width` columns (from 5 up): `inner` is the room for a row's text.
 */
export function paneFrame(width: number, theme: Theme) {
  const inner = Math.max(1, width - 4);
  const border = (text: string) => theme.fg("borderAccent", text);
  const label = (text: string) => inner > 1 ? truncateToWidth(text, inner - 1, "…") : "";
  return {
    inner,
    border,
    top(title: string) {
      const shown = label(title);
      return `${border("╭─ ")}${theme.fg("accent", shown)}${border(` ${"─".repeat(Math.max(0, inner - visibleWidth(shown) - 1))}╮`)}`;
    },
    row(text: string, options: { selected?: boolean } = {}) {
      const cell = truncateToWidth(text, inner, "…", true);
      return `${border("│")} ${options.selected ? theme.bg("selectedBg", cell) : cell} ${border("│")}`;
    },
    rule(text = "") {
      const shown = text ? label(text) : "";
      return border(`├${shown ? `─ ${shown} ` : ""}${"─".repeat(Math.max(0, inner + 2 - (shown ? visibleWidth(shown) + 3 : 0)))}┤`);
    },
    bottom: () => border(`╰${"─".repeat(inner + 2)}╯`),
  };
}

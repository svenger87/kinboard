/**
 * Names for the preset colour swatches on the calendar and people settings
 * (ICS, CalDAV, people): a swatch is a round button with no text, so a
 * screen reader needs the colour's name. Keys of the `colorNames` catalogue
 * namespace; a colour that is not one of the presets is "custom".
 */
const NAMES: Record<string, PresetColorName> = {
  "#3b82f6": "blue",
  "#ec4899": "pink",
  "#a855f7": "purple",
  "#22c55e": "green",
  "#f97316": "orange",
  "#06b6d4": "cyan",
  "#eab308": "yellow",
  "#ef4444": "red",
  "#64748b": "slate",
};

export type PresetColorName =
  | "blue" | "pink" | "purple" | "green" | "orange" | "cyan" | "yellow" | "red" | "slate" | "custom";

export function presetColorName(hex: string): PresetColorName {
  return NAMES[hex.toLowerCase()] ?? "custom";
}

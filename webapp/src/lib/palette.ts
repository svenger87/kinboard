/**
 * The family's palette (Settings → Design → Neutral tone): which one applies,
 * and the class each puts on <html> (globals.css).
 *
 * Tiedenwerk, the brand's own palette, is the default: a family that has no
 * palette stored gets it. A family that stored one keeps it. Families on
 * Sand were moved to Tiedenwerk once by migrations/096_tiedenwerk_palette.sql
 * (the old Design page saved Sand on any change); one who picks Sand again
 * keeps it. Sand is the CSS base (no class), not "whatever is unset".
 *
 * Plain module, no "use client", so the server layout can read the default
 * and the init script as values.
 */
export type Palette = "salbei" | "sand" | "warmgrey" | "graphite" | "tiedenwerk";

export const DEFAULT_PALETTE: Palette = "tiedenwerk";

// Sand is the base (no class); the others are override classes in globals.css.
export const PALETTE_CLASSES: Record<Palette, string | null> = {
  sand: null,
  salbei: "palette-salbei",
  warmgrey: "palette-warmgrey",
  graphite: "palette-graphite",
  tiedenwerk: "palette-tiedenwerk",
};

/**
 * Every class PALETTE_CLASSES can apply, so switching palettes removes the old
 * one. Spelled out, not derived: palette-graphite.spec.ts reads this file to
 * check each applied class is here, and tailwind.config.ts scans it so the
 * light rules are not compiled away.
 */
export const ALL_PALETTE_CLASSES = ["palette-salbei", "palette-warmgrey", "palette-graphite", "palette-tiedenwerk"];

/** The palette a stored theme setting asks for; the default when it names none (or one that no longer exists). */
export function paletteOf(stored: unknown): Palette {
  return typeof stored === "string" && Object.prototype.hasOwnProperty.call(PALETTE_CLASSES, stored)
    ? (stored as Palette)
    : DEFAULT_PALETTE;
}

/** The class the server renders on <html> before any setting is known. */
export const DEFAULT_PALETTE_CLASS = PALETTE_CLASSES[DEFAULT_PALETTE] ?? "";

/**
 * This device's last applied palette, so a family on another palette does
 * not see the default flash in on every load. The family setting stays the
 * truth; useThemeSettings rewrites this whenever it applies one.
 */
export const PALETTE_STORAGE_KEY = "tiedenwerk.palette";

/** A value as a JavaScript literal inside an inline <script>: JSON, with `<` escaped so no value can close the tag. */
const scriptLiteral = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");

export const PALETTE_INIT_SCRIPT = `(function(){try{var p=localStorage.getItem(${scriptLiteral(
  PALETTE_STORAGE_KEY,
)}),m=${scriptLiteral(PALETTE_CLASSES)};if(!p||!Object.prototype.hasOwnProperty.call(m,p))return;var h=document.documentElement;${scriptLiteral(
  ALL_PALETTE_CLASSES,
)}.forEach(function(c){h.classList.remove(c)});if(m[p])h.classList.add(m[p])}catch(e){}})();`;

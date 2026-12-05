import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mainManifest, shoppingManifest } from "../src/lib/pwa-manifest";
import { runInNewContext } from "node:vm";
import {
  ALL_PALETTE_CLASSES,
  DEFAULT_PALETTE,
  DEFAULT_PALETTE_CLASS,
  PALETTE_INIT_SCRIPT,
  PALETTE_STORAGE_KEY,
  paletteOf,
} from "../src/lib/palette";

/**
 * Tiedenwerk is the default palette. Only the default changed: a family that
 * stored a palette keeps it, Sand included, and saving another Design setting
 * must not store one for a family that never picked. No stack.
 */
const read = (file: string) => readFileSync(join(process.cwd(), file), "utf8");

test("no stored palette gets Tiedenwerk; a stored one, Sand included, is kept", () => {
  expect(DEFAULT_PALETTE).toBe("tiedenwerk");
  expect(DEFAULT_PALETTE_CLASS).toBe("palette-tiedenwerk");
  for (const unset of [undefined, null, "", "lavender", 3]) expect(paletteOf(unset), String(unset)).toBe("tiedenwerk");
  for (const kept of ["sand", "salbei", "warmgrey", "graphite", "tiedenwerk"]) expect(paletteOf(kept)).toBe(kept);
});

test("the hook and the picker resolve the palette the same way, and keep 'no choice' unstored", () => {
  const hook = read("src/hooks/use-theme-settings.ts");
  const page = read("src/app/settings/theme/page.tsx");
  for (const [name, src] of [["hook", hook], ["page", page]] as const) {
    expect(src, name).toContain("paletteOf(settings?.palette)");
    // A default object with a palette in it is what a family with no row
    // reads back (fetchSetting returns the default), so it must not name one.
    expect(src, name).not.toMatch(/palette:\s*"sand"/);
    expect(src, name).not.toMatch(/\?\?\s*"sand"/);
  }
  expect(page).toContain("...(settings?.palette ? { palette: settings.palette } : {})");
});

test("the server renders the default's class, and a device's last palette replaces it before paint", () => {
  const layout = read("src/app/layout.tsx");
  expect(layout).toContain("className={`${monthTheme} ${DEFAULT_PALETTE_CLASS}`}");
  expect(layout).toContain("__html: PALETTE_INIT_SCRIPT");

  const run = (stored: string | null) => {
    const classes = new Set(["theme-november", "palette-tiedenwerk"]);
    const documentElement = { classList: { add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c) } };
    runInNewContext(PALETTE_INIT_SCRIPT, {
      document: { documentElement },
      localStorage: { getItem: (k: string) => (k === PALETTE_STORAGE_KEY ? stored : null) },
    });
    return [...classes].filter((c) => c.startsWith("palette-")).sort();
  };
  expect(run(null)).toEqual(["palette-tiedenwerk"]);
  expect(run("sand")).toEqual([]);
  expect(run("salbei")).toEqual(["palette-salbei"]);
  expect(run("bogus")).toEqual(["palette-tiedenwerk"]);
  expect(ALL_PALETTE_CLASSES).toContain("palette-tiedenwerk");
});

test("the PWA's colours are the brand's", () => {
  const manifest = mainManifest((k) => k, "en-US");
  expect([manifest.theme_color, manifest.background_color]).toEqual(["#1F4D46", "#182521"]);
  expect(shoppingManifest((k) => k, "en-US").theme_color).toBe("#1F4D46");
  const layout = read("src/app/layout.tsx");
  expect(layout).toContain('{ media: "(prefers-color-scheme: light)", color: "#F7F5EF" }');
  expect(layout).toContain('{ media: "(prefers-color-scheme: dark)", color: "#182521" }');
});

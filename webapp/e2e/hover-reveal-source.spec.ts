import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * A control that waits for a hover must only wait on a device that hovers.
 *
 * The household's wall panel is a 1080 px wide touch screen in portrait, and
 * a tablet is touch at any width: nothing on them hovers. Controls written
 * as `sm:opacity-0 sm:group-hover:opacity-100` were therefore invisible on
 * both, because the breakpoint stood in for "has a mouse" and a wide touch
 * screen passes it: the edit and delete buttons on birthdays, pin and delete
 * on notes and the Home notes card, the shopping quantity stepper, a meal's
 * options, a Google sorting rule's delete.
 *
 * `can-hover:` (tailwind.config.ts) is `@media (hover: hover) and (pointer:
 * fine)`. Every hide that a hover undoes, and the hover that undoes it, must
 * carry it; on a touch screen the control is then simply there.
 * pinned-note-card.tsx goes further and has no hover at all
 * (note-plugin.spec.ts).
 */

const SRC = join(__dirname, "..", "src");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(tsx|ts)$/.test(entry)) out.push(full);
  }
  return out;
}

const HIDE = /^(?:[^\s:]+:)*opacity-0$/;
const REVEAL = /^(?:[^\s:]+:)*(?:group-hover|peer-hover|hover)(?:\/[\w-]+)?:opacity-\d+$/;

/** Class strings that hide something until a hover, where the hide or the reveal is not behind `can-hover:`. */
function hoverOnlyOffenders(source: string): string[] {
  const out: string[] = [];
  // Every string literal; class lists live in them, whether in className or cn().
  for (const m of source.matchAll(/"([^"\n]*)"|'([^'\n]*)'|`([^`]*)`/g)) {
    const text = m[1] ?? m[2] ?? m[3] ?? "";
    const tokens = text.split(/\s+/);
    const hides = tokens.filter((tok) => HIDE.test(tok));
    const reveals = tokens.filter((tok) => REVEAL.test(tok));
    if (hides.length === 0 || reveals.length === 0) continue;
    const bare = [...hides, ...reveals].filter((tok) => !tok.split(":").slice(0, -1).includes("can-hover"));
    if (bare.length === 0) continue;
    const line = source.slice(0, m.index).split("\n").length;
    out.push(`${line}: ${bare.join(" ")}`);
  }
  return out;
}

test("the rule catches the shapes that hid controls on a touch screen", () => {
  for (const bad of [
    `className="opacity-60 sm:opacity-0 sm:group-hover:opacity-100"`,
    `className="flex md:opacity-0 md:group-hover:opacity-100"`,
    `cn("opacity-0 group-hover:opacity-100", x)`,
    `"opacity-0 group-hover/row:opacity-100"`,
    `"opacity-0 hover:opacity-100"`,
    // half moved: the reveal hovers, but the hide still applies on touch
    `"sm:opacity-0 can-hover:group-hover:opacity-100"`,
  ]) {
    expect(hoverOnlyOffenders(bad), bad).toHaveLength(1);
  }
  for (const good of [
    `className="opacity-60 can-hover:opacity-0 can-hover:group-hover:opacity-100 can-hover:group-focus-within:opacity-100"`,
    `"opacity-70 hover:opacity-100"`,
    `"data-[state=closed]:opacity-0 transition-opacity"`,
  ]) {
    expect(hoverOnlyOffenders(good), good).toEqual([]);
  }
});

test("nothing in src hides a control until a hover on a device that cannot hover", () => {
  const files = sourceFiles(SRC);
  // If this ever finds nothing, the walk is broken, not the codebase.
  expect(files.length).toBeGreaterThan(500);
  const found: string[] = [];
  for (const file of files) {
    for (const hit of hoverOnlyOffenders(readFileSync(file, "utf8"))) {
      found.push(`${file.slice(SRC.length + 1)}:${hit}`);
    }
  }
  expect(found).toEqual([]);
});

test("the variant is the hover-capable media query", () => {
  const config = readFileSync(join(__dirname, "..", "tailwind.config.ts"), "utf8");
  expect(config).toContain('addVariant("can-hover", "@media (hover: hover) and (pointer: fine)")');
});

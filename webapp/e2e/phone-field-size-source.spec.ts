import { test, expect } from "@playwright/test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Text fields stay at 16 px or more on phones, so iOS Safari does not zoom
 * the page when one gets focus (and leave it zoomed afterwards).
 *
 * globals.css raises fields sized with `text-sm`/`text-xs` (and fields that
 * only inherit their size) to 1rem on touch-sized screens. What it cannot
 * reach is a field with its own arbitrary size, `text-[13px]`, or a plugin's
 * own stylesheet. The browser check (phone-top-and-fields.spec.ts) catches
 * those on the pages it opens; this catches them in the source, including in
 * dialogs and states no test opens.
 */

const SRC = "src";
const CSS = readFileSync("src/app/globals.css", "utf8");

function files(dir: string, ext: RegExp, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) files(path, ext, out);
    else if (ext.test(name)) out.push(path);
  }
  return out;
}

/** Arbitrary Tailwind font sizes below 16 px: `text-[13px]`, `text-[0.8rem]`. */
export function smallArbitrarySizes(classes: string): string[] {
  const found: string[] = [];
  for (const m of classes.matchAll(/(?<=^|[\s:])text-\[(\d*\.?\d+)(px|rem|em)\]/g)) {
    const px = m[2] === "px" ? Number(m[1]) : Number(m[1]) * 16;
    if (px < 16) found.push(m[0]);
  }
  return found;
}

/** Opening tags of text-entry controls in a TSX file, as text. */
export function fieldTags(source: string): string[] {
  const tags: string[] = [];
  for (const m of source.matchAll(/<(input|textarea|select|Input|Textarea|CommandPrimitive\.Input)\b/g)) {
    // Up to the tag's end: the first `>` not inside a `{…}` expression.
    let depth = 0;
    let i = m.index! + m[0].length;
    for (; i < source.length; i++) {
      const c = source[i];
      if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (c === ">" && depth === 0) break;
    }
    const tag = source.slice(m.index!, i + 1);
    const type = /\btype="([a-z-]+)"/.exec(tag)?.[1];
    if (type && /^(checkbox|radio|range|color|file|hidden|button|submit|reset|image)$/.test(type)) continue;
    tags.push(tag);
  }
  return tags;
}

test("the helpers see what they should", () => {
  expect(smallArbitrarySizes("h-9 text-[13px] md:text-[15px] text-[16px] text-[0.75rem] text-[1rem]")).toEqual([
    "text-[13px]", "text-[15px]", "text-[0.75rem]",
  ]);
  expect(fieldTags(`<Input className="text-sm" onChange={(e) => a > b} /><input type="checkbox" />`)).toHaveLength(1);
});

test("globals.css floors text fields at 16 px on touch-sized screens", () => {
  const at = CSS.indexOf("Text fields at 16 px");
  expect(at, "the phone field-size rule is gone from globals.css").toBeGreaterThan(-1);
  const block = CSS.slice(at, at + 3000);
  expect(block).toMatch(/@media \(max-width: 767px\), \(pointer: coarse\) and \(max-width: 1023px\)/);
  expect(block).toMatch(/font-size:\s*max\(1rem,\s*1em\)/);
  for (const size of ["text-3xs", "text-2xs", "text-xs", "text-sm"]) expect(block).toContain(`.${size}`);
  expect(CSS).not.toMatch(/maximum-scale|user-scalable/);
});

test("no text field in the source sets its own size below 16 px", () => {
  const offenders: string[] = [];
  for (const file of files(SRC, /\.tsx$/)) {
    for (const tag of fieldTags(readFileSync(file, "utf8"))) {
      const small = smallArbitrarySizes(tag);
      if (small.length) offenders.push(`${file}: ${small.join(" ")} in ${tag.slice(0, 80)}…`);
    }
  }
  expect(offenders).toEqual([]);
});

test("plugin stylesheets raise their selects and inputs to 16 px on phones", () => {
  const offenders: string[] = [];
  for (const file of files(join(SRC, "plugins"), /\.css$/)) {
    const css = readFileSync(file, "utf8");
    // A rule that sizes a select or an input below 16 px ...
    const small = [...css.matchAll(/([^{}]*\b(?:select|input)\b[^{}]*)\{[^}]*font-size:\s*(\d+(?:\.\d+)?)px/g)]
      .filter((m) => Number(m[2]) < 16);
    if (!small.length) continue;
    // ... needs the phone override the shared fields get.
    if (!/@media \(max-width: 767px\), \(pointer: coarse\) and \(max-width: 1023px\)\s*\{[^}]*\b(?:select|input)\b[^}]*\{\s*font-size:\s*16px/.test(css)) {
      offenders.push(file);
    }
  }
  expect(offenders).toEqual([]);
});

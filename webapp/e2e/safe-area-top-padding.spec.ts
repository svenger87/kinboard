import { test, expect } from "@playwright/test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * The top safe area is added in one place: PageShell's `.page-shell`.
 *
 * Before, every page solved it on its own. `.safe-area-inset` set
 * `padding-top: env(safe-area-inset-top)` on every element but <main>, which
 * in a browser tab is 0 — so it replaced the wrapper's p-4 with nothing and
 * eight pages put their header on the top edge of a phone. Pages without the
 * class got no inset at all, and installed to the home screen their header sat
 * under the clock; settings added it at its layout on top of a 64px pt-16.
 * Measured at 390px the header started at 0, 16-22, 30-38 or 64-78px.
 *
 * The rendered result is checked in phone-top-and-fields.spec.ts with the
 * inset forced to 59px; this keeps the source from drifting back.
 */

const css = readFileSync("src/app/globals.css", "utf8");
const shell = readFileSync("src/components/page-shell.tsx", "utf8");

function tsx(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) tsx(path, out);
    else if (name.endsWith(".tsx")) out.push(path);
  }
  return out;
}

function block(selector: string): string {
  const at = css.indexOf(`${selector} {`);
  expect(at, `${selector} is missing from globals.css`).toBeGreaterThan(-1);
  return css.slice(at, css.indexOf("\n  }", at));
}

test("PageShell adds the top safe area, through a variable tests can set", () => {
  expect(shell).toContain('className="page-shell"');
  expect(css).toMatch(/--safe-top:\s*env\(safe-area-inset-top,\s*0px\)/);
  expect(css).toMatch(/\.page-shell\s*\{\s*padding-top:\s*var\(--safe-top\)/);
  // ...and the full-height page roots give it back, so a page that fits does
  // not scroll by the inset.
  expect(css).toMatch(/\.min-h-page\s*\{[^}]*-\s*var\(--safe-top\)/);
});

test(".safe-area-inset no longer adds or replaces the top on phones", () => {
  const rule = block(".safe-area-inset").replace(/\/\*[\s\S]*?\*\//g, "");
  const phone = rule.replace(/@media \(min-width: 768px\)\s*\{[\s\S]*?\n {4}\}/, "");
  expect(phone, "padding-top on phones belongs to the page, plus PageShell's inset").not.toMatch(/padding-top\s*:/);
  expect(rule).toMatch(/padding-left:\s*max\(1rem,\s*env\(safe-area-inset-left,\s*0\)\)/);
  expect(rule).toMatch(/padding-right:\s*max\(1rem,\s*env\(safe-area-inset-right,\s*0\)\)/);
});

test("in-flow page content does not add the top inset a second time", () => {
  const offenders: string[] = [];
  for (const file of tsx("src")) {
    const source = readFileSync(file, "utf8");
    // Fixed overlays (screensaver, photo viewer) and fixed bars
    // (.safe-area-top) sit outside PageShell and add it themselves.
    if (/env\(safe-area-inset-top/.test(source)) offenders.push(`${file}: env(safe-area-inset-top) — use var(--safe-top)`);
    if (/settings-safe-area-top|\bpt-16 md:p-8\b/.test(source)) offenders.push(`${file}: an old per-page top`);
  }
  expect(offenders).toEqual([]);
});

test("the sticky settings header sticks below the same inset", () => {
  expect(readFileSync("src/components/page-header.tsx", "utf8")).toContain("sticky top-[var(--safe-top)]");
});

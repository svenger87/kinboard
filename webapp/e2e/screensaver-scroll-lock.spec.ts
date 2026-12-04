import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";

/**
 * The screensaver is a fixed overlay, but the document behind it stays
 * scrollable. The body scrollbar is only suppressed for devices flagged
 * as kiosks (globals.css gates that rule on `html[data-kiosk]`), so on
 * any other device the page's scrollbar painted over the photos at the
 * right edge of the saver, and the page could scroll underneath it.
 *
 * The fix is a pair: providers.tsx marks the document with
 * `data-screensaver` while the saver is shown (the same attribute the
 * nav-hiding rule and the home-creature/weather gates read), and
 * globals.css scroll-locks the document under that attribute. These
 * tests pin both halves so neither can quietly disappear.
 */

const css = readFileSync("src/app/globals.css", "utf8");
const providers = readFileSync("src/app/providers.tsx", "utf8");

test("providers mark the document while the screensaver is shown", () => {
  expect(providers).toContain('document.documentElement.setAttribute("data-screensaver", "true")');
  expect(providers).toContain('document.documentElement.removeAttribute("data-screensaver")');
});

test("the document is scroll-locked while the screensaver is up", () => {
  expect(css).toMatch(
    /html\[data-screensaver\],\s*html\[data-screensaver\] body \{\s*overflow: hidden !important;\s*\}/
  );
});

test("the scroll lock is scoped to the screensaver, not global", () => {
  // The only overflow lock in the stylesheet hangs off data-screensaver;
  // a bare `html { overflow: hidden }` would break every page's scroll.
  expect(css).not.toMatch(/(^|\n)html \{\s*overflow: hidden/);
  expect(css).not.toMatch(/(^|\n)body \{\s*overflow: hidden/);
});

import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { scrollBehavior } from "../src/lib/motion";

/**
 * A scroll the app starts itself (the nav following the current page, the
 * time-zone list opening, a settings link landing on its section, the
 * jigsaw's win message) glides only when the device animates fully. With
 * Settings → Animations on "Reduced" or "Off" it jumps. A literal
 * `behavior: "smooth"` glides regardless, which is what the nav, the
 * time-zone picker and the jigsaw did; every site asks `scrollBehavior()`
 * (lib/motion.ts) instead.
 */

const SRC = join(__dirname, "..", "src");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full);
  }
  return out;
}

test("no scroll started from code glides past the Animations setting", () => {
  const files = sourceFiles(SRC);
  expect(files.length).toBeGreaterThan(500);
  const found: string[] = [];
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (/behavior\s*:\s*["'`]smooth["'`]/.test(line) || /scrollBehavior\s*[:=]\s*["'`]smooth/.test(line)) {
        found.push(`${relative(SRC, file)}:${i + 1}`);
      }
    });
  }
  expect(found).toEqual([]);
});

test("scrollBehavior glides only at full motion", () => {
  const g = globalThis as Record<string, unknown>;
  const saved = { window: g.window, document: g.document };
  try {
    for (const [level, expected] of [["full", "smooth"], ["reduced", "auto"], ["off", "auto"]] as const) {
      g.window = {};
      g.document = { documentElement: { dataset: { motion: level } } };
      expect(scrollBehavior(), level).toBe(expected);
    }
  } finally {
    g.window = saved.window;
    g.document = saved.document;
  }
});

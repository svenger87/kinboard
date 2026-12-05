import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { formatNumber } from "../src/i18n/format-number";

/**
 * A number on the screen is written the board's way (src/i18n/format-number.ts,
 * with the Intl tag from useIntlLocale()). `toFixed` always writes a dot and
 * never groups: a German energy card read "1.5 kW" beside "9,08 kWh", the
 * pocket-money interest "2.5 %", a sensor "21.5 °C".
 *
 * The `toFixed` calls left in src are below, each file with how many and why
 * none of them is read by a person. The count may only go down: a new one
 * either goes through formatNumber or gets a line here saying why not.
 */

const SRC = join(__dirname, "..", "src");

/** Whole folders whose `toFixed` writes SVG geometry and CSS values, not text. */
const GEOMETRY_DIRS = ["lib/festivals/", "lib/pocket-money/creatures/"];

const ALLOWED: Record<string, { count: number; why: string }> = {
  "components/creatures-on-home.tsx": { count: 13, why: "CSS transforms and opacities of the creatures" },
  "components/settings/city-location-picker.tsx": { count: 2, why: "coordinates for an input field, read back with parseFloat" },
  "components/home-assistant/entity-actions.tsx": { count: 2, why: "rounding a value sent to Home Assistant, not shown" },
  "components/home-assistant/energy-chart.tsx": { count: 1, why: "measures the widest tick's length to size the axis" },
  "lib/schedule/runner.ts": { count: 1, why: "a duration in the server log" },
  "i18n/format-number.ts": { count: 1, why: "the fallback when Intl refuses the locale" },
};

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full);
  }
  return out;
}

test("formatNumber writes the board's decimal mark and grouping", () => {
  expect(formatNumber(1.5, "de-DE", 1)).toBe("1,5");
  expect(formatNumber(1.5, "en-US", 1)).toBe("1.5");
  expect(formatNumber(1234.5, "de-DE", 1)).toBe("1.234,5");
  expect(formatNumber(0.25, "fr-FR", 0, 2)).toBe("0,25");
  expect(formatNumber(3, "de-DE", 0, 2)).toBe("3");
  // like toFixed: exactly the places asked for
  expect(formatNumber(2, "en-US", 2)).toBe("2.00");
});

test("no number reaches the screen through toFixed", () => {
  const files = sourceFiles(SRC);
  expect(files.length).toBeGreaterThan(500);
  const counts: Record<string, number> = {};
  for (const file of files) {
    const rel = relative(SRC, file);
    if (GEOMETRY_DIRS.some((d) => rel.startsWith(d))) continue;
    // Calls, not mentions in a comment.
    const code = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    const n = (code.match(/\.toFixed\(/g) ?? []).length;
    if (n > 0) counts[rel] = n;
  }
  const over = Object.entries(counts)
    .filter(([f, n]) => n > (ALLOWED[f]?.count ?? 0))
    .map(([f, n]) => `${f}: ${n} toFixed, ${ALLOWED[f]?.count ?? 0} allowed`);
  expect(over).toEqual([]);
  // An entry whose file has fewer now should come down with it.
  const stale = Object.entries(ALLOWED)
    .filter(([f, a]) => (counts[f] ?? 0) < a.count)
    .map(([f, a]) => `${f}: ${counts[f] ?? 0} left, ${a.count} listed`);
  expect(stale).toEqual([]);
});

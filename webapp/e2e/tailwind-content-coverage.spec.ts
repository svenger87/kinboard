import { expect, test } from "@playwright/test";
import fs from "fs";
import path from "path";
import loadConfig from "tailwindcss/loadConfig";

/**
 * Tailwind only generates a utility whose name it finds in a file `content`
 * lists. A class written in a file outside that list does nothing — no error,
 * no warning — unless the same class happens to be used in a scanned file too.
 * src/plugins was missing for months: the energy and vehicle screens carried
 * 18 utilities that were never compiled, among them the charge-limit marker's
 * width (`w-0.5`, so the marker was invisible), the chart placeholders' height
 * (`h-[280px]`) and the padding that keeps a price clear of its unit (`pr-16`).
 *
 * This derives the folders from the tree instead of trusting a list: every
 * source file under src/ that writes class names must be matched by `content`,
 * or be named below with the reason it is left out.
 */
const webapp = path.resolve(__dirname, "..");

/** Paths `content` deliberately excludes (its `!` patterns), each with why. */
const NOT_SCANNED: Record<string, string> = {
  "src/plugins/games/words/data/**":
    "word lists for the Words game, thousands of plain words and no markup; " +
    "scanning them compiled `sepia` into the stylesheet because it is a word",
};

/** A file that writes class names: a JSX className with a literal, or cn("…"). */
const CLASS_WRITE = /\bclassName\s*=\s*["'{`]|\bcn\(\s*["'`]/;

/**
 * Tested on the code only: comments are dropped first. A usage example in a
 * doc comment (lib/pressable.ts shows `<div {...pressable(…)} className="…">`)
 * writes no class, and Tailwind would find nothing in it to build.
 */
function writesClasses(source: string): boolean {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  return CLASS_WRITE.test(code);
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(jsx?|tsx?|mdx)$/.test(entry.name) ? [full] : [];
  });
}

const norm = (glob: string) => glob.replace(/^!/, "").replace(/^\.\//, "");

function contentGlobs() {
  const config = loadConfig(path.join(webapp, "tailwind.config.ts"));
  const content = config.content as unknown as (string | { raw: string })[];
  const globs = content.filter((g): g is string => typeof g === "string");
  return {
    include: globs.filter((g) => !g.startsWith("!")).map(norm),
    exclude: globs.filter((g) => g.startsWith("!")).map(norm),
  };
}

test("every source folder that writes class names is scanned by Tailwind", () => {
  const { include, exclude } = contentGlobs();
  const writers = sourceFiles(path.join(webapp, "src"))
    .map((file) => path.relative(webapp, file).split(path.sep).join("/"))
    .filter((rel) => writesClasses(fs.readFileSync(path.join(webapp, rel), "utf8")));
  // The scan itself must find something, or the regex has gone blind.
  expect(writers.length).toBeGreaterThan(300);
  expect(writers.filter((rel) => rel.startsWith("src/plugins/")).length).toBeGreaterThan(10);

  const covered = (rel: string) =>
    include.some((g) => path.matchesGlob(rel, g)) && !exclude.some((g) => path.matchesGlob(rel, g));
  const missing = writers.filter((rel) => !covered(rel)).map((rel) => path.posix.dirname(rel));
  expect([...new Set(missing)].sort(), "folders with class names that tailwind.config.ts `content` does not scan").toEqual([]);
});

test("every path content leaves out is listed with a reason, and writes no classes", () => {
  const { exclude } = contentGlobs();
  expect(exclude.sort()).toEqual(Object.keys(NOT_SCANNED).sort());
  for (const glob of exclude) {
    const files = sourceFiles(path.join(webapp, "src"))
      .map((file) => path.relative(webapp, file).split(path.sep).join("/"))
      .filter((rel) => path.matchesGlob(rel, glob));
    expect(files.length, `${glob} matches nothing any more`).toBeGreaterThan(0);
    const writers = files.filter((rel) => writesClasses(fs.readFileSync(path.join(webapp, rel), "utf8")));
    expect(writers, `${glob} is left out of content but writes class names`).toEqual([]);
  }
});

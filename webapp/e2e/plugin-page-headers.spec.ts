import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The games hub, every game and the videos page wear the app's own page
 * header (components/page-header.tsx), like the other pages: the same
 * title size and font, the same icon tile, the same back button where
 * there is one. They used to build their own (a smaller, bold title; an
 * outlined "Back to games" button), so the two plugin pages looked like
 * another app inside this one. e2e/phone-top-and-fields.spec.ts measures
 * their top inset in a browser; this keeps them on the shared header.
 */

const SRC = join(__dirname, "..", "src");
const SURFACES = [
  "app/games/page.tsx",
  "plugins/games/shell.tsx",
  "app/videos/page.tsx",
];

for (const rel of SURFACES) {
  test(`${rel} uses the shared page header`, () => {
    const source = readFileSync(join(SRC, rel), "utf8");
    expect(source).toContain('import { PageHeader } from "@/components/page-header";');
    expect(source).toMatch(/<PageHeader\b/);
    // Its own heading would be a second, differently styled title.
    expect(source).not.toMatch(/<h1\b/);
  });
}

test("every game page goes through the shell, and the shell goes back to the hub", () => {
  const shell = readFileSync(join(SRC, "plugins/games/shell.tsx"), "utf8");
  expect(shell).toMatch(/<PageHeader[\s\S]*?backHref="\/games"[\s\S]*?backLabel=\{t\("backToGames"\)\}/);
  for (const id of ["jigsaw", "minesweeper", "sudoku", "words", "trivia", "solitaire"]) {
    const page = readFileSync(join(SRC, "app/games", id, "page.tsx"), "utf8");
    expect(page, id).toContain(`<GameShell gameId="${id}">`);
    expect(page, id).not.toMatch(/<h1\b|<main\b/);
  }
});

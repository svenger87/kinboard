import { test, expect } from "@playwright/test";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

/**
 * The Games plugin, as data: six games that ship with the app and run
 * on the device. A regression here (an iframe creeping in, a game
 * dropped from the catalog, a route without a page) would not fail
 * any render test, because every page would still draw *something*.
 *
 * Like plugin-registry-i18n.spec.ts, the bundles and sources are
 * checked as data rather than through the app.
 */

const WEBAPP = join(__dirname, "..");
const SRC = join(WEBAPP, "src");
const MESSAGES = join(WEBAPP, "messages");
const LOCALES = ["en", "de", "fr", "zh"] as const;

const EXPECTED_GAMES = ["jigsaw", "minesweeper", "sudoku", "words", "trivia", "solitaire"] as const;

function read(path: string): string {
  return readFileSync(path, "utf8");
}

function lookup(bundle: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((node, part) => {
    if (node && typeof node === "object") return (node as Record<string, unknown>)[part];
    return undefined;
  }, bundle);
}

test.describe("games plugin", () => {
  test("the catalog lists exactly the six games, in hub order", () => {
    const catalog = read(join(SRC, "plugins", "games", "catalog.ts"));
    const ids = [...catalog.matchAll(/\{\s*id:\s*"(\w+)",\s*href:\s*"\/games\/(\w+)"\s*\}/g)].map(
      (m) => ({ id: m[1], slug: m[2] }),
    );
    expect(ids.map((g) => g.id)).toEqual([...EXPECTED_GAMES]);
    for (const g of ids) expect(g.slug).toBe(g.id);
  });

  test("every game has a route, a component and a stylesheet in the plugin", () => {
    for (const id of EXPECTED_GAMES) {
      expect(existsSync(join(SRC, "app", "games", id, "page.tsx")), `route /games/${id}`).toBe(true);
      const dir = join(SRC, "plugins", "games", id);
      const files = ["Game.tsx", ".css"];
      expect(
        existsSync(join(dir, `${id[0].toUpperCase()}${id.slice(1)}${files[0]}`)),
        `component for ${id}`,
      ).toBe(true);
      expect(existsSync(join(dir, `${id}${files[1]}`)), `stylesheet for ${id}`).toBe(true);
    }
    expect(existsSync(join(SRC, "app", "games", "page.tsx")), "hub route /games").toBe(true);
  });

  test("the games run inside the app: nothing framed, nothing fetched from outside", () => {
    const surfaces = [
      join(SRC, "app", "games", "page.tsx"),
      join(SRC, "app", "settings", "games", "page.tsx"),
      join(SRC, "plugins", "games", "index.ts"),
      join(SRC, "plugins", "games", "catalog.ts"),
      join(SRC, "plugins", "games", "shell.tsx"),
      ...EXPECTED_GAMES.map((id) => join(SRC, "app", "games", id, "page.tsx")),
    ];
    for (const file of surfaces) {
      const source = read(file);
      expect(source, `${file} must not frame`).not.toContain("<iframe");
      expect(source, `${file} must not fetch from outside`).not.toMatch(/fetch\(\s*["'`]https?:/);
    }
  });

  test("the plugin keeps its identity, so family settings carry over", () => {
    const manifest = read(join(SRC, "plugins", "games", "index.ts"));
    expect(manifest).toContain('id: "games"');
    expect(manifest).toContain('href: "/games"');
    expect(manifest).toContain('i18nNamespace: "games"');
    const registry = read(join(SRC, "plugins", "registry.ts"));
    expect(registry).toContain("gamesPlugin");
    const constants = read(join(SRC, "lib", "constants.ts"));
    expect(constants).toContain('href: "/games"');
  });

  test("every game is named and described in every language", () => {
    const missing: string[] = [];
    for (const locale of LOCALES) {
      const bundle = JSON.parse(read(join(MESSAGES, `${locale}.json`)));
      for (const path of ["games.title", "games.intro", "games.backToGames", "games.play"]) {
        const value = lookup(bundle, path);
        if (typeof value !== "string" || value.trim() === "") missing.push(`${locale}: ${path}`);
      }
      for (const id of EXPECTED_GAMES) {
        for (const field of ["name", "tagline"]) {
          const value = lookup(bundle, `games.${id}.${field}`);
          if (typeof value !== "string" || value.trim() === "") {
            missing.push(`${locale}: games.${id}.${field}`);
          }
        }
      }
      expect(
        typeof lookup(bundle, "settings.games.libraryHeading"),
        `${locale}: settings.games.libraryHeading present`,
      ).toBe("string");
    }
    expect(missing, `Games copy missing:\n  ${missing.join("\n  ")}`).toEqual([]);
  });

  test("the jigsaw opens on bundled samples; the board's photos are dealt in on request", () => {
    const game = read(join(SRC, "plugins", "games", "jigsaw", "JigsawGame.tsx"));
    // The picker defaults to the bundled public-domain set: playable on
    // load, on any board, with no fetch involved.
    expect(game).toContain("SAMPLE_PHOTOS");
    expect(game).toContain("/games/jigsaw/samples/sample-");
    // The board's own photos come from the same source the screensaver
    // and the Photos page read, handed over whole once it settles.
    expect(game).toContain("usePhotoSource");
    expect(game).toContain("setAlbumPhotos");
    // A draw shuffles the full list and takes eight — never a slice of
    // the most recent — and only rebuilds the album strip.
    expect(game).toContain("ALBUM_DRAW = 8");
    expect(game).toContain("pool.slice(0, ALBUM_DRAW)");
    expect(game).toContain("drawAlbumSample");
    expect(game).not.toContain("photos.slice");
    // No baked-in photos ship any more: a family's album belongs to
    // that family's board, not to the app.
    expect(game).not.toContain("/games/jigsaw/photos/");
    expect(existsSync(join(WEBAPP, "public", "games", "jigsaw", "photos"))).toBe(false);
    const hub = read(join(SRC, "app", "games", "page.tsx"));
    expect(hub).not.toContain("/games/jigsaw/photos/");
    expect(hub).toContain("/games/jigsaw/samples/");
    // The fallback set ships with the plugin, provenance included.
    const samplesDir = join(WEBAPP, "public", "games", "jigsaw", "samples");
    for (const n of [1, 2, 3, 4, 5]) {
      expect(existsSync(join(samplesDir, `sample-${n}.jpg`)), `sample-${n}.jpg bundled`).toBe(true);
    }
    expect(existsSync(join(samplesDir, "NOTICE.md")), "sample provenance ships").toBe(true);
    // The picker says whose photos these are, in every language.
    for (const locale of LOCALES) {
      const bundle = JSON.parse(read(join(MESSAGES, `${locale}.json`)));
      for (const path of ["games.jigsaw.yourPhotos", "games.jigsaw.samplePhotos", "games.jigsaw.newPhotos"]) {
        const value = lookup(bundle, path);
        expect(typeof value, `${locale}: ${path}`).toBe("string");
        expect((value as string).trim()).not.toBe("");
      }
    }
  });

  test("solitaire is a full shelf member: strings, a logic module, no outside calls", () => {
    const dir = join(SRC, "plugins", "games", "solitaire");
    const component = read(join(dir, "SolitaireGame.tsx"));
    const logic = read(join(dir, "logic.ts"));
    // The rules live in their own module, played directly by
    // solitaire-logic.spec.ts; the component only draws them.
    expect(component).toContain('from "./logic"');
    expect(component).toContain("kb-game-solitaire");
    expect(logic).toContain("export function newGame");
    expect(logic).toContain("export function applyMove");
    // Nothing in the game reaches outside the app.
    for (const source of [component, logic, read(join(dir, "solitaire.css"))]) {
      expect(source).not.toMatch(/https?:\/\//);
      expect(source).not.toContain("<iframe");
    }
    // Every label the game shows exists in every language.
    const fields = [
      "name", "tagline", "newGame", "undo", "draw1", "draw3",
      "time", "moves", "best", "won", "how",
    ];
    for (const locale of LOCALES) {
      const bundle = JSON.parse(read(join(MESSAGES, `${locale}.json`)));
      for (const field of fields) {
        const value = lookup(bundle, `games.solitaire.${field}`);
        expect(typeof value, `${locale}: games.solitaire.${field}`).toBe("string");
        expect((value as string).trim()).not.toBe("");
      }
    }
  });
});

test("no game writes markup from strings", () => {
  // Pieces, cards and boards are built element by element; a photo's
  // address or any other value is only ever an attribute or text, never
  // parsed as HTML. Clearing a container with innerHTML = "" is fine.
  const dir = join(SRC, "plugins", "games");
  for (const id of EXPECTED_GAMES) {
    const name = `${id[0].toUpperCase()}${id.slice(1)}Game.tsx`;
    const source = read(join(dir, id, name));
    const writes = [...source.matchAll(/\.(innerHTML|outerHTML)\s*=\s*([^;]+);/g)].filter((m) => m[2].trim() !== '""');
    expect(writes.map((m) => m[0]), `${name} writes markup`).toEqual([]);
    expect(source, `${name} inserts markup`).not.toContain("insertAdjacentHTML");
    expect(source, `${name} uses dangerouslySetInnerHTML`).not.toContain("dangerouslySetInnerHTML");
  }
});

test("every label a game shows comes from the messages, in every language", () => {
  // Each game reads its strings through t("key") (opts.t in the imperative
  // parts); every key it asks for must exist in all four bundles.
  const missing: string[] = [];
  for (const id of EXPECTED_GAMES) {
    const name = `${id[0].toUpperCase()}${id.slice(1)}Game.tsx`;
    const source = read(join(SRC, "plugins", "games", id, name));
    expect(source, `${name} uses its own namespace`).toContain(`useTranslations("games.${id}")`);
    const keys = [...new Set([...source.matchAll(/\bt\("(\w+)"/g)].map((m) => m[1]))];
    expect(keys.length, `${name} translates its labels`).toBeGreaterThan(3);
    for (const locale of LOCALES) {
      const bundle = JSON.parse(read(join(MESSAGES, `${locale}.json`)));
      for (const key of keys) {
        const value = lookup(bundle, `games.${id}.${key}`);
        if (typeof value !== "string" || value.trim() === "") missing.push(`${locale}: games.${id}.${key}`);
      }
    }
    // No "How to play" prose left in the markup.
    expect(source, `${name} hard-codes its help text`).not.toMatch(/<b>How to play:<\/b>/);
  }
  expect(missing, `missing:\n  ${missing.join("\n  ")}`).toEqual([]);
});

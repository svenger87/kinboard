import { test, expect } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  NOTE_BRUSH_SIZES,
  NOTE_COLORS,
  NOTE_PAPER_COLOR,
  NOTE_VIEW_HEIGHT,
  NOTE_VIEW_WIDTH,
  noteExportFilename,
  noteHasContent,
  parseFamilyNote,
  type FamilyNote,
} from "../src/lib/note";

/**
 * The handwritten note, as data and as wiring.
 *
 * The note is strokes in a settings row, rendered by one function
 * (drawNoteStrokes in lib/note.ts) on every surface that shows it —
 * the editor, the home card, the screensaver slide and the PNG
 * export. A regression in that arrangement (a second renderer, a
 * stroke the parser drops, the plugin registered but not in the nav)
 * would not fail a render test, because every surface would still
 * draw *something*. So the bank of behaviour is pinned here: the
 * parse/serialize round-trip, the validation that keeps a damaged
 * value from breaking a surface, and the source-level wiring.
 */

const WEBAPP = join(__dirname, "..");
const SRC = join(WEBAPP, "src");
const MESSAGES = join(WEBAPP, "messages");
const LOCALES = ["en", "de", "fr", "zh"] as const;

function read(path: string): string {
  return readFileSync(path, "utf8");
}

function lookup(bundle: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((node, part) => {
    if (node && typeof node === "object") return (node as Record<string, unknown>)[part];
    return undefined;
  }, bundle);
}

const SAMPLE: FamilyNote = {
  strokes: [
    { color: NOTE_COLORS[0], size: NOTE_BRUSH_SIZES[1], points: [{ x: 10, y: 20 }, { x: 30.5, y: 40 }] },
    { color: NOTE_COLORS[3], size: NOTE_BRUSH_SIZES[0], points: [{ x: 100, y: 100 }] },
    // An eraser stroke: paper-coloured paint, a citizen like any other.
    { color: NOTE_PAPER_COLOR, size: NOTE_BRUSH_SIZES[2], points: [{ x: 50, y: 60 }, { x: 55, y: 65 }] },
  ],
  pinned: true,
  updatedAt: "2026-12-02T17:15:00.000Z",
};

test.describe("the note's storage shape", () => {
  test("a saved note survives a JSON round-trip unchanged", () => {
    const roundTripped = parseFamilyNote(JSON.parse(JSON.stringify(SAMPLE)));
    expect(roundTripped).toEqual(SAMPLE);
  });

  test("nothing saved, or a value that is not a note, reads as no note", () => {
    expect(parseFamilyNote(null)).toBeNull();
    expect(parseFamilyNote(undefined)).toBeNull();
    expect(parseFamilyNote("a note")).toBeNull();
    expect(parseFamilyNote({ pinned: true })).toBeNull();
    expect(parseFamilyNote({ strokes: "ink" })).toBeNull();
  });

  test("damaged strokes are dropped and points are clamped to the paper", () => {
    const parsed = parseFamilyNote({
      strokes: [
        { color: "#000000", size: 14, points: [{ x: 1, y: 1 }] }, // not a palette colour
        { color: NOTE_COLORS[1], size: 99, points: [{ x: 1, y: 1 }] }, // not a brush size
        { color: NOTE_COLORS[1], size: NOTE_BRUSH_SIZES[0], points: [] }, // no points
        {
          color: NOTE_COLORS[1],
          size: NOTE_BRUSH_SIZES[0],
          points: [
            { x: 99999, y: -5 },
            { x: Number.NaN, y: 10 },
            { x: 12, y: 12 },
          ],
        },
      ],
      pinned: "yes",
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.strokes).toHaveLength(1);
    expect(parsed!.strokes[0].points).toEqual([
      { x: NOTE_VIEW_WIDTH, y: 0 },
      { x: 12, y: 12 },
    ]);
    // Only a literal true pins; anything else is an unpinned note.
    expect(parsed!.pinned).toBe(false);
  });

  test("content is ink, not the pin", () => {
    expect(noteHasContent(null)).toBe(false);
    expect(noteHasContent({ strokes: [], pinned: true })).toBe(false);
    expect(noteHasContent(SAMPLE)).toBe(true);
  });

  test("the palette and the paper are what the surfaces assume", () => {
    expect(NOTE_VIEW_WIDTH).toBe(1920);
    expect(NOTE_VIEW_HEIGHT).toBe(1200);
    for (const color of [...NOTE_COLORS, NOTE_PAPER_COLOR]) {
      expect(color).toMatch(/^#[0-9A-F]{6}$/);
    }
    expect([...NOTE_BRUSH_SIZES]).toEqual([...NOTE_BRUSH_SIZES].sort((a, b) => a - b));
  });

  test("the export filename carries the local date and time", () => {
    expect(noteExportFilename(new Date(2026, 11, 2, 17, 5))).toBe("note-20261202-1705.png");
    expect(noteExportFilename(new Date(2027, 0, 3, 9, 45))).toBe("note-20270103-0945.png");
  });
});

test.describe("the note plugin's wiring", () => {
  test("the plugin keeps its identity and ships switched off", () => {
    const manifest = read(join(SRC, "plugins", "note", "index.ts"));
    expect(manifest).toContain('id: "note"');
    expect(manifest).toContain("defaultEnabled: false");
    expect(manifest).toContain('href: "/note"');
    expect(manifest).toContain('i18nNamespace: "note"');
    const registry = read(join(SRC, "plugins", "registry.ts"));
    expect(registry).toContain("notePlugin");
    const constants = read(join(SRC, "lib", "constants.ts"));
    expect(constants).toContain('{ href: "/note", icon: PenLine, labelKey: "note" }');
    const keys = read(join(SRC, "lib", "settings-keys.ts"));
    expect(keys).toContain('familyNote: "family_note"');
  });

  test("both routes exist", () => {
    expect(existsSync(join(SRC, "app", "note", "page.tsx")), "route /note").toBe(true);
    expect(existsSync(join(SRC, "app", "settings", "note", "page.tsx")), "route /settings/note").toBe(true);
  });

  test("one renderer: editor, views and the PNG export all paint through drawNoteStrokes", () => {
    const lib = read(join(SRC, "lib", "note.ts"));
    expect(lib).toContain("export function drawNoteStrokes");
    // The export renders through the same function, not a second painter.
    expect(lib).toContain("export function notePngBlob");
    expect(lib).toMatch(/renderNoteCanvas[\s\S]*drawNoteStrokes\(ctx, strokes, width, height\)/);
    const canvas = read(join(SRC, "components", "note-canvas.tsx"));
    expect(canvas).toContain("drawNoteStrokes");
    const notePage = read(join(SRC, "app", "note", "page.tsx"));
    expect(notePage).toContain("notePngBlob");
    expect(notePage).toContain("noteExportFilename");
    // Nothing frames or fetches: the note is drawn on the device.
    for (const file of [notePage, canvas]) {
      expect(file).not.toContain("<iframe");
      expect(file).not.toMatch(/fetch\(\s*["'`]https?:/);
    }
  });

  test("the pin reaches the home page and the screensaver", () => {
    const home = read(join(SRC, "app", "page.tsx"));
    expect(home).toContain("PinnedNoteCard");
    const card = read(join(SRC, "components", "pinned-note-card.tsx"));
    expect(card).toContain('useIsPluginEnabled("note", false)');
    expect(card).toContain("note.pinned");
    expect(card).toContain("SETTINGS_KEYS.familyNote");
    const saver = read(join(SRC, "components", "screensaver.tsx"));
    expect(saver).toContain("SETTINGS_KEYS.familyNote");
    expect(saver).toContain("NoteView");
    expect(saver).toContain("NOTE_SLIDE_EVERY");
  });

  test("every string the note shows exists in all four languages", () => {
    const paths = [
      "nav.note",
      ...[
        "title", "intro", "penColour", "brushSize", "eraser", "undo", "clear",
        "save", "saving", "saved", "saveFailed", "unsaved", "pin", "unpin",
        "exportPng", "empty", "cardTitle",
      ].map((k) => `note.${k}`),
      "settings.note.title",
      "settings.note.description",
      "settings.note.intro",
      "settings.note.openNote",
      "settings.itemNoteLabel",
      "settings.itemNoteDescription",
      "settingsSearch.keywords.note",
      "settings.plugins.label.note",
      "settings.plugins.description.note",
    ];
    for (const locale of LOCALES) {
      const bundle = JSON.parse(read(join(MESSAGES, `${locale}.json`)));
      for (const path of paths) {
        const value = lookup(bundle, path);
        expect(typeof value, `${locale}: ${path}`).toBe("string");
        expect((value as string).trim().length, `${locale}: ${path}`).toBeGreaterThan(0);
      }
    }
  });
});

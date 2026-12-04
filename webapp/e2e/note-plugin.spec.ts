import { test, expect } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_NOTE_PAPER_ID,
  NOTE_BRUSH_SIZES,
  NOTE_COLORS,
  NOTE_CROP_MIN_HEIGHT,
  NOTE_CROP_MIN_WIDTH,
  NOTE_CROP_PADDING,
  NOTE_PAPER_COLOR,
  NOTE_SLIDE_EVERY,
  NOTE_PAPERS,
  NOTE_STYLES,
  NOTE_VIEW_HEIGHT,
  NOTE_VIEW_WIDTH,
  isNoteTurn,
  noteContentBox,
  noteExportFilename,
  noteHasContent,
  notePaperColor,
  noteStyle,
  noteViewFitStyle,
  parseFamilyNote,
  type FamilyNote,
  type NoteStroke,
} from "../src/lib/note";

/**
 * Handwritten notes, as data and as wiring.
 *
 * A drawn note is strokes on a notes-table record, rendered by one
 * function (drawNoteStrokes in lib/note.ts) on every surface that
 * shows it — the editor, the list, the home card, the screensaver (in
 * the trivia block's place) and the PNG export. A regression in that
 * arrangement (a second renderer, a stroke the parser drops, the
 * plugin registered but not in the nav) would not fail a render test,
 * because every surface would still draw *something*. So the bank of
 * behaviour is pinned here: the parse/serialize round-trip, the
 * validation that keeps a damaged value from breaking a surface, and
 * the source-level wiring. (parseFamilyNote still reads the
 * pre-unification settings note — the dress lives in that row, and
 * migration 108 reads the old note out of it.)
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
  style: "plain",
  paper: "pink",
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

test.describe("the note's dress", () => {
  test("a note saved before the dress existed reads as the defaults", () => {
    const parsed = parseFamilyNote({ strokes: SAMPLE.strokes, pinned: true });
    expect(parsed).not.toBeNull();
    // Nothing stored, nothing invented: the fields stay absent and the
    // readers stand the defaults in — sticky, on the classic yellow.
    expect(parsed!.style).toBeUndefined();
    expect(parsed!.paper).toBeUndefined();
    expect(noteStyle(parsed)).toBe("sticky");
    expect(noteStyle(null)).toBe("sticky");
    expect(notePaperColor(parsed)).toBe(
      NOTE_PAPERS.find((p) => p.id === DEFAULT_NOTE_PAPER_ID)!.color,
    );
    expect(notePaperColor(null)).toBe(notePaperColor(parsed));
  });

  test("a picked style and paper survive the round-trip", () => {
    const parsed = parseFamilyNote(JSON.parse(JSON.stringify(SAMPLE)));
    expect(parsed!.style).toBe("plain");
    expect(parsed!.paper).toBe("pink");
    expect(noteStyle(parsed)).toBe("plain");
    expect(notePaperColor(parsed)).toBe(NOTE_PAPERS.find((p) => p.id === "pink")!.color);
  });

  test("a style or paper outside the lists is rejected to the defaults", () => {
    const parsed = parseFamilyNote({
      strokes: SAMPLE.strokes,
      pinned: false,
      style: "neon",
      paper: "lava",
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.style).toBeUndefined();
    expect(parsed!.paper).toBeUndefined();
    expect(noteStyle(parsed)).toBe("sticky");
    expect(notePaperColor(parsed)).toBe(
      NOTE_PAPERS.find((p) => p.id === DEFAULT_NOTE_PAPER_ID)!.color,
    );
    // A non-string dress is no dress either.
    const numeric = parseFamilyNote({ strokes: SAMPLE.strokes, pinned: false, style: 3, paper: 7 });
    expect(numeric!.style).toBeUndefined();
    expect(numeric!.paper).toBeUndefined();
  });

  test("the papers on offer are a sane palette", () => {
    expect([...NOTE_STYLES]).toEqual(["sticky", "plain"]);
    const ids = NOTE_PAPERS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain(DEFAULT_NOTE_PAPER_ID);
    for (const paper of NOTE_PAPERS) {
      expect(paper.color).toMatch(/^#[0-9A-F]{6}$/);
    }
    // The original cream is one of the papers — plain paper on cream
    // is the note exactly as it looked before the dress existed.
    expect(NOTE_PAPERS.find((p) => p.id === "cream")!.color).toBe(NOTE_PAPER_COLOR);
  });
});

test.describe("the note's content crop", () => {
  const stroke = (size: number, points: { x: number; y: number }[]): NoteStroke => ({
    color: NOTE_COLORS[0],
    size,
    points,
  });

  test("an empty note has no crop box", () => {
    expect(noteContentBox([])).toBeNull();
    expect(noteContentBox([stroke(NOTE_BRUSH_SIZES[0], [])])).toBeNull();
  });

  test("a lone dot gets the padding and the minimum size, centred on the dot", () => {
    // Ink is the point plus its brush radius (7 each way for the medium
    // brush); padding grows that to 110x110, and the minimum size then
    // grows it symmetrically to 640x400 around the same centre.
    const box = noteContentBox([stroke(NOTE_BRUSH_SIZES[1], [{ x: 500, y: 500 }])]);
    expect(box).toEqual({ x: 180, y: 300, width: NOTE_CROP_MIN_WIDTH, height: NOTE_CROP_MIN_HEIGHT });
  });

  test("the brush radius widens the box, not just the centre line", () => {
    const thin = noteContentBox([stroke(6, [{ x: 300, y: 600 }, { x: 1300, y: 600 }])]);
    const thick = noteContentBox([stroke(30, [{ x: 300, y: 600 }, { x: 1300, y: 600 }])]);
    expect(thin).not.toBeNull();
    expect(thick).not.toBeNull();
    // 12 more units of radius on each end: 24 wider, starting 12 earlier.
    expect(thick!.width).toBe(thin!.width + 24);
    expect(thick!.x).toBe(thin!.x - 12);
    // The padding is in both: the thin box spans the points plus radius plus pad.
    expect(thin!.width).toBe(1000 + 6 + 2 * NOTE_CROP_PADDING);
  });

  test("the box is clamped to the sheet at the corners", () => {
    const box = noteContentBox([stroke(30, [{ x: 4, y: 4 }])]);
    expect(box).not.toBeNull();
    expect(box!.x).toBe(0);
    expect(box!.y).toBe(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(NOTE_VIEW_WIDTH);
    expect(box!.y + box!.height).toBeLessThanOrEqual(NOTE_VIEW_HEIGHT);
  });

  test("a note that fills the sheet crops to the whole sheet", () => {
    const box = noteContentBox([stroke(6, [{ x: 0, y: 0 }, { x: 1920, y: 1200 }])]);
    expect(box).toEqual({ x: 0, y: 0, width: NOTE_VIEW_WIDTH, height: NOTE_VIEW_HEIGHT });
  });
});

test.describe("the note's size on the wall", () => {
  // The compact Home's card is as wide as the screen; a drawing scaled to
  // that width with no height cap stood 1097px tall at 1920x1080 and
  // pushed every widget below the fold. The fitted view derives its width
  // from the cap instead, so it can never stand taller than the cap.
  test("a wide crop is as wide as the cap allows, never wider than its box", () => {
    expect(noteViewFitStyle({ width: 1600, height: 800 }, "18rem")).toEqual({
      width: "calc(18rem * 2)",
      maxWidth: "100%",
      height: "auto",
    });
  });

  test("a tall crop gets a narrow view, so its height stays at the cap", () => {
    const style = noteViewFitStyle({ width: 640, height: 1200 }, "min(23rem, 36vh)");
    expect(style.width).toBe("calc(min(23rem, 36vh) * 0.533)");
    expect(style.maxWidth).toBe("100%");
  });

  test("a degenerate crop cannot divide by zero", () => {
    expect(noteViewFitStyle({ width: 640, height: 0 }, "10rem").width).toBe("calc(10rem * 640)");
  });
});

test.describe("the note's turn in the screensaver", () => {
  // The turn used to be counted on photo changes, and the rotation
  // never changes a photo with one photo or none: the note never came.
  // It is counted on rotation-paced slots now, which pass with or
  // without photos.
  test("one slot in every NOTE_SLIDE_EVERY is the note's, the last of each round", () => {
    const turns = Array.from({ length: 3 * NOTE_SLIDE_EVERY }, (_, i) => i).filter(isNoteTurn);
    expect(turns).toEqual([NOTE_SLIDE_EVERY - 1, 2 * NOTE_SLIDE_EVERY - 1, 3 * NOTE_SLIDE_EVERY - 1]);
  });

  test("the screensaver opens on what it always showed", () => {
    expect(isNoteTurn(0)).toBe(false);
    expect(isNoteTurn(-1)).toBe(false);
  });

  test("the slots run on a timer of their own, not on photo changes", () => {
    const saver = read(join(SRC, "components", "screensaver.tsx"));
    const start = saver.indexOf("const [noteSlot, setNoteSlot]");
    expect(start).toBeGreaterThan(-1);
    const block = saver.slice(start, saver.indexOf("const noteTurn", start));
    expect(block).toContain("setInterval");
    expect(block).toContain("photoRotationInterval");
    expect(block).not.toContain("currentPhotoIndex");
    expect(saver).toContain("isNoteTurn(noteSlot)");
  });

  test("the note is measured like the trivia, so the news stops above the clock", () => {
    const saver = read(join(SRC, "components", "screensaver.tsx"));
    expect(saver).toMatch(/<div ref=\{triviaBlockRef\}[^>]*data-testid="screensaver-note"/);
    // The news measurement re-runs when the note takes or gives back
    // the turn, so it observes the block that is really there.
    expect(saver).toMatch(/selectedNews, showTrivia, noteTurn\]\);/);
  });
});

test.describe("the notes plugin's wiring", () => {
  test("the plugin is the unified Notes plugin and ships switched on", () => {
    const manifest = read(join(SRC, "plugins", "notes", "index.ts"));
    expect(manifest).toContain('id: "notes"');
    // Notes are the board's own page, not an extra: no opt-in default.
    expect(manifest).not.toContain("defaultEnabled: false");
    expect(manifest).toContain('href: "/notes"');
    expect(manifest).toContain('href: "/settings/notes"');
    expect(manifest).toContain('i18nNamespace: "notes"');
    const registry = read(join(SRC, "plugins", "registry.ts"));
    expect(registry).toContain("notesPlugin");
    expect(registry).not.toContain("notePlugin");
    // One navigation entry: the unified Notes. The old /note entry is gone.
    const constants = read(join(SRC, "lib", "constants.ts"));
    expect(constants).toContain('{ href: "/notes", icon: StickyNote, labelKey: "notes" },');
    expect(constants).not.toContain('href: "/note"');
    // The dress still lives in the family's settings row.
    const keys = read(join(SRC, "lib", "settings-keys.ts"));
    expect(keys).toContain('familyNote: "family_note"');
  });

  test("the unified routes exist, and the old addresses redirect to them", () => {
    expect(existsSync(join(SRC, "app", "notes", "page.tsx")), "route /notes").toBe(true);
    expect(existsSync(join(SRC, "app", "settings", "notes", "page.tsx")), "route /settings/notes").toBe(true);
    const notePage = read(join(SRC, "app", "note", "page.tsx"));
    expect(notePage).toContain('redirect("/notes")');
    const noteSettings = read(join(SRC, "app", "settings", "note", "page.tsx"));
    expect(noteSettings).toContain('redirect("/settings/notes")');
  });

  test("one renderer: editor, views and the PNG export all paint through drawNoteStrokes", () => {
    const lib = read(join(SRC, "lib", "note.ts"));
    expect(lib).toContain("export function drawNoteStrokes");
    // The export renders through the same function, on the family's paper.
    expect(lib).toContain("export function notePngBlob");
    expect(lib).toMatch(/renderNoteCanvas[\s\S]*drawNoteStrokes\(ctx, strokes, w, h, box, paperColor\)/);
    const canvas = read(join(SRC, "components", "note-canvas.tsx"));
    expect(canvas).toContain("drawNoteStrokes");
    // The drawing tools live in the editor component the Notes page mounts.
    const editor = read(join(SRC, "components", "note-editor.tsx"));
    expect(editor).toContain("notePngBlob");
    expect(editor).toContain("noteExportFilename");
    const notesPage = read(join(SRC, "app", "notes", "page.tsx"));
    expect(notesPage).toContain("NoteEditor");
    // Nothing frames or fetches: the note is drawn on the device.
    for (const file of [editor, canvas]) {
      expect(file).not.toContain("<iframe");
      expect(file).not.toMatch(/fetch\(\s*["'`]https?:/);
    }
  });

  test("the pin reaches the home page and the screensaver", () => {
    const home = read(join(SRC, "app", "page.tsx"));
    expect(home).toContain("PinnedNoteCard");
    expect(home).toContain("pinnedWallNote");
    const card = read(join(SRC, "components", "pinned-note-card.tsx"));
    expect(card).toContain('useIsPluginEnabled("notes", true)');
    // The wall pick comes from the notes table now, not the settings row.
    expect(card).toContain("pinnedWallNote");
    expect(card).toContain('href="/notes"');
    // On the classic Home the note stands in the header, to the left of
    // the clock: the page hands it to the clock block as a prop and the
    // block positions it out of the flow. The compact Home keeps the
    // card placement under its clock block.
    expect(home).toContain('<PinnedNoteCard placement="header"');
    expect(home).toContain('<PinnedNoteCard placement="card"');
    const clockBlock = read(join(SRC, "components", "widgets", "home-clock-block.tsx"));
    expect(clockBlock).toContain("note?: ReactNode");
    // Beside the clock on a landscape panel; under it, in the flow, in
    // portrait, where the room beside the clock is narrower than a note.
    expect(clockBlock).toContain("landscape:lg:absolute landscape:lg:inset-y-0 landscape:lg:left-0");
    expect(clockBlock).toContain("landscape:lg:w-[min(38%,46rem)]");
    // While a note is pinned beside it the clock column steps right by a
    // fixed shift — the slot is as wide as the space the centred clock
    // leaves, so without the step the card's edge lands on the clock's
    // first digit. Portrait and unpinned days shift nothing.
    expect(clockBlock).toContain('NOTE_CLOCK_SHIFT = "landscape:lg:[translate:110px_0]"');
    expect(clockBlock).not.toContain("x: clockShift");
    expect(card).toContain('placement: "header" | "card"');
    // The card sizes to its content under a height cap; it never
    // stretches to its slot.
    expect(card).toContain("NOTE_MAX_HEIGHT[placement]");
    expect(card).not.toContain("h-full");
    const saver = read(join(SRC, "components", "screensaver.tsx"));
    expect(saver).toContain("pinnedWallNote");
    expect(saver).toContain("NoteView");
    expect(saver).toContain("isNoteTurn");
    // In the screensaver the note stands in the trivia block's place —
    // it never replaces a photo or covers the screen.
    expect(saver).toContain('data-testid="screensaver-note"');
    expect(saver).not.toContain("note-out-");
    expect(saver).not.toContain("note-in-");
  });

  test("the dress reaches every surface, and Home carries the dismiss", () => {
    const card = read(join(SRC, "components", "pinned-note-card.tsx"));
    // The card dresses the note: the sticky tilt, and the family's
    // paper under the ink.
    expect(card).toContain("noteStyle");
    expect(card).toContain("notePaperColor");
    expect(card).toContain("-rotate-1");
    expect(card).toContain("paperColor={paper}");
    // The ✕ is a sibling of the link, not a passenger inside it: it
    // unpins through the same notes-table write the Notes page's unpin
    // makes, and it never navigates.
    expect(card).toContain('data-testid="pinned-note-dismiss"');
    expect(card).toContain('aria-label={t("dismiss")}');
    expect(card).toContain("useUpdateNote");
    expect(card).toContain("pinned: false");
    expect(card.indexOf("</Link>")).toBeLessThan(card.indexOf('data-testid="pinned-note-dismiss"'));
    // The editor writes on the same paper the displays show, and the
    // PNG export is printed on it too.
    const editor = read(join(SRC, "components", "note-editor.tsx"));
    expect(editor).toContain("notePngBlob(strokes, paperColor)");
    const notesPage = read(join(SRC, "app", "notes", "page.tsx"));
    expect(notesPage).toContain("notePaperColor");
    expect(notesPage).toContain("paperColor={paperColor}");
    // The dress is picked in Settings → Notes, from the lib's lists,
    // merged onto the stored settings value fetched fresh.
    const settings = read(join(SRC, "app", "settings", "notes", "page.tsx"));
    expect(settings).toContain("NOTE_STYLES");
    expect(settings).toContain("NOTE_PAPERS");
    expect(settings).toContain("fetchSetting");
    // Its two sections are real settings-search sections: anchored on
    // the page and registered, so search can land on them.
    expect(settings).toContain('data-setting="style"');
    expect(settings).toContain('data-setting="paper"');
    const searchRegistry = read(join(SRC, "lib", "settings-search", "registry.ts"));
    expect(searchRegistry).toContain("sectionsOf(note");
    expect(searchRegistry).toContain('visibility: { plugin: "notes" }');
    // The screensaver dresses the note too — and stays a passive
    // display: the dismiss lives on Home only.
    const saver = read(join(SRC, "components", "screensaver.tsx"));
    expect(saver).toContain("notePaperColor");
    expect(saver).toContain("noteStyle");
    expect(saver).not.toContain("pinned-note-dismiss");
    expect(saver).not.toContain('t("dismiss")');
    // Home hands the clock block the card only while a note is really
    // pinned, so taking the note down centres the clock again.
    const home = read(join(SRC, "app", "page.tsx"));
    expect(home).toContain("hasPinnedNote");
    expect(home).toContain("!hasPinnedNote ? undefined");
  });

  test("the wall card's dismiss stands in the open, and the drawn card shares the screensaver's crop", () => {
    const card = read(join(SRC, "components", "pinned-note-card.tsx"));
    // A wall panel is touch: nothing on it hovers, so the ✕ cannot
    // wait for a hover to appear. It stands in the open on both
    // dresses — a white disc over the card's top-right corner, the
    // full 44 px a finger needs — one per dress the card can wear.
    expect(card).not.toContain("group-hover");
    expect(card).not.toContain("opacity-0");
    expect(card).toContain("bg-white/90");
    expect(card).toContain("-top-2 -right-2");
    expect(card).toContain("size-11");
    expect(card.split('data-testid="pinned-note-dismiss"')).toHaveLength(3);
    // Its tap is the unpin write for the picked note — the same
    // mutation the list's and the editor's unpin make.
    expect(card).toContain("onClick={dismiss}");
    expect(card).toContain("updateNote.mutate({ id: pick.id, pinned: false })");
    // The drawn card paints through the one fitted view, capped as
    // the screensaver's is: both surfaces draw the ink crop
    // (noteContentBox) at the crop's own shape (noteViewFitStyle),
    // so the note wears the same crop beside the clock as in its
    // screensaver turn.
    expect(card).toContain("maxHeight={NOTE_MAX_HEIGHT[placement]}");
    const saver = read(join(SRC, "components", "screensaver.tsx"));
    expect(saver).toContain('maxHeight="min(16rem, 28vh)"');
    const canvas = read(join(SRC, "components", "note-canvas.tsx"));
    expect(canvas).toContain("noteContentBox(strokes)");
    expect(canvas).toContain("noteViewFitStyle(box, maxHeight)");
    // And the screensaver stays passive: the dismiss lives on Home.
    expect(saver).not.toContain("pinned-note-dismiss");
  });

  test("every string the notes show exists in all four languages", () => {
    const paths = [
      "nav.notes",
      ...[
        "title", "intro", "penColour", "brushSize", "eraser", "undo", "clear",
        "save", "saving", "saved", "saveFailed", "unsaved", "pin", "unpin",
        "exportPng", "empty", "cardTitle", "dismiss",
      ].map((k) => `note.${k}`),
      "notes.modeLabel",
      "notes.modeWrite",
      "notes.modeDraw",
      "notesWidget.drawnNote",
      "settings.notes.title",
      "settings.notes.description",
      "settings.notes.intro",
      "settings.notes.openNotes",
      "settings.notes.styleTitle",
      "settings.notes.styleSticky",
      "settings.notes.stylePlain",
      "settings.notes.paperTitle",
      "settings.notes.paper.yellow",
      "settings.notes.paper.pink",
      "settings.notes.paper.mint",
      "settings.notes.paper.sky",
      "settings.notes.paper.cream",
      "settings.itemNoteLabel",
      "settings.itemNoteDescription",
      "settingsSearch.keywords.notes",
      "settingsSearch.keywords.notes_style",
      "settingsSearch.keywords.notes_paper",
      "settings.plugins.label.notes",
      "settings.plugins.description.notes",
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

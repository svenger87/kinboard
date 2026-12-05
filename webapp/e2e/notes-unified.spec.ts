import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_NOTE_POINTS,
  NOTE_BRUSH_SIZES,
  NOTE_COLORS,
  drawnStrokesOf,
  isDrawnNote,
  noteRecordHasContent,
  parseNoteStrokes,
  pinnedWallNote,
  saveAndSetDrawnNotePinned,
  saveDrawnNote,
  type DrawnNoteWrites,
  type NoteRecordLike,
} from "../src/lib/note";

/**
 * The unified Notes: typed and drawn notes in one list, one pin, and
 * the wall pick both wall surfaces share.
 *
 * A drawn note's strokes live on its record now (migration 108), so
 * the validation that used to guard the settings row guards the
 * record instead — parseNoteStrokes is that one validation, and these
 * tests pin it at the record boundary: a damaged strokes value in the
 * database can never break a surface, at worst it shows less ink.
 *
 * The wall pick is the unification's one real decision: many notes may
 * be pinned, the wall shows one. pinnedWallNote is shared by Home and
 * the screensaver precisely so the two can never disagree, and its
 * rule — most recently updated pinned note with something to show —
 * is pinned here too.
 */

const SRC = join(__dirname, "..", "src");

function read(path: string): string {
  return readFileSync(path, "utf8");
}

const INK = [{ color: NOTE_COLORS[0], size: NOTE_BRUSH_SIZES[1], points: [{ x: 10, y: 20 }, { x: 30, y: 40 }] }];

const typed = (over: Partial<NoteRecordLike> = {}): NoteRecordLike => ({
  kind: "typed",
  content: "Water the plants",
  strokes: null,
  pinned: false,
  created_at: "2026-12-01T09:00:00.000Z",
  updated_at: "2026-12-01T09:00:00.000Z",
  ...over,
});

const drawn = (over: Partial<NoteRecordLike> = {}): NoteRecordLike => ({
  kind: "drawn",
  content: "",
  strokes: INK,
  pinned: false,
  created_at: "2026-12-01T09:00:00.000Z",
  updated_at: "2026-12-01T09:00:00.000Z",
  ...over,
});

test.describe("stroke validation on note records", () => {
  test("a record's strokes parse through the same validation as the settings note's", () => {
    expect(parseNoteStrokes(INK)).toEqual(INK);
    // Not a list at all: no strokes, never a throw.
    expect(parseNoteStrokes(null)).toEqual([]);
    expect(parseNoteStrokes(undefined)).toEqual([]);
    expect(parseNoteStrokes("ink")).toEqual([]);
    expect(parseNoteStrokes({ 0: INK[0] })).toEqual([]);
  });

  test("damaged strokes are dropped and points are clamped to the paper", () => {
    const parsed = parseNoteStrokes([
      { color: "#000000", size: 14, points: [{ x: 1, y: 1 }] }, // not a palette colour
      { color: NOTE_COLORS[1], size: 99, points: [{ x: 1, y: 1 }] }, // not a brush size
      { color: NOTE_COLORS[1], size: NOTE_BRUSH_SIZES[0], points: [] }, // no points
      {
        color: NOTE_COLORS[1],
        size: NOTE_BRUSH_SIZES[0],
        points: [{ x: 99999, y: -5 }, { x: 12, y: 12 }],
      },
    ]);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].points).toEqual([{ x: 1920, y: 0 }, { x: 12, y: 12 }]);
  });

  test("the caps hold on records too: stroke count and total points", () => {
    const many = Array.from({ length: 450 }, () => INK[0]);
    expect(parseNoteStrokes(many)).toHaveLength(400);
    const heavy = {
      color: NOTE_COLORS[0],
      size: NOTE_BRUSH_SIZES[0],
      points: Array.from({ length: MAX_NOTE_POINTS + 5000 }, (_, i) => ({ x: i % 1900, y: 10 })),
    };
    // One stroke alone is capped per-stroke well below the total, so
    // feed strokes until the total cap is what stops the list.
    const strokes = Array.from({ length: 30 }, () => ({
      color: NOTE_COLORS[0],
      size: NOTE_BRUSH_SIZES[0],
      points: Array.from({ length: 4000 }, (_, i) => ({ x: i % 1900, y: 10 })),
    }));
    const total = parseNoteStrokes(strokes).reduce((n, s) => n + s.points.length, 0);
    expect(total).toBeLessThanOrEqual(MAX_NOTE_POINTS);
    expect(heavy.points.length).toBeGreaterThan(0);
  });

  test("a record knows its kind, its ink and whether it has anything to show", () => {
    expect(isDrawnNote(drawn())).toBe(true);
    expect(isDrawnNote(typed())).toBe(false);
    expect(isDrawnNote({})).toBe(false);
    expect(drawnStrokesOf(drawn())).toEqual(INK);
    // A typed record never yields strokes, even if a stray value sits there.
    expect(drawnStrokesOf(typed({ strokes: INK }))).toEqual([]);
    expect(noteRecordHasContent(drawn())).toBe(true);
    expect(noteRecordHasContent(drawn({ strokes: [] }))).toBe(false);
    expect(noteRecordHasContent(drawn({ strokes: "damaged" }))).toBe(false);
    expect(noteRecordHasContent(typed())).toBe(true);
    expect(noteRecordHasContent(typed({ content: "   " }))).toBe(false);
  });
});

test.describe("the wall pick", () => {
  test("nothing pinned, nothing shown", () => {
    expect(pinnedWallNote(null)).toBeNull();
    expect(pinnedWallNote(undefined)).toBeNull();
    expect(pinnedWallNote([])).toBeNull();
    expect(pinnedWallNote([typed(), drawn()])).toBeNull();
  });

  test("a pinned note of either kind reaches the wall", () => {
    expect(pinnedWallNote([typed({ pinned: true })])?.content).toBe("Water the plants");
    expect(pinnedWallNote([drawn({ pinned: true })])?.kind).toBe("drawn");
  });

  test("the most recently updated pinned note wins, across kinds", () => {
    const older = typed({ pinned: true, updated_at: "2026-12-01T09:00:00.000Z" });
    const newer = drawn({ pinned: true, updated_at: "2026-12-02T09:00:00.000Z" });
    expect(pinnedWallNote([older, newer])).toBe(newer);
    expect(pinnedWallNote([newer, older])).toBe(newer);
    // An unpinned newer note never displaces a pinned older one.
    expect(pinnedWallNote([older, drawn({ updated_at: "2026-12-03T09:00:00.000Z" })])).toBe(older);
  });

  test("a pinned note with nothing to show is skipped", () => {
    const empty = drawn({ pinned: true, strokes: [], updated_at: "2026-12-03T09:00:00.000Z" });
    const blank = typed({ pinned: true, content: " ", updated_at: "2026-12-03T09:00:00.000Z" });
    const real = typed({ pinned: true, updated_at: "2026-12-01T09:00:00.000Z" });
    expect(pinnedWallNote([empty, blank, real])).toBe(real);
    expect(pinnedWallNote([empty, blank])).toBeNull();
  });
});

test.describe("the editor's pin", () => {
  // A recording fake for the notes-table writes: every call lands in
  // `calls`, in order, and each write can be made to fail.
  const fakeWrites = (
    fail: Partial<Record<"create" | "replaceStrokes" | "setPinned", boolean>> = {},
  ) => {
    const calls: string[] = [];
    const writes: DrawnNoteWrites = {
      create: async (strokes) => {
        calls.push(`create:${strokes.length}`);
        return fail.create ? null : "new-note-id";
      },
      replaceStrokes: async (id, strokes) => {
        calls.push(`replace:${id}:${strokes.length}`);
        return !fail.replaceStrokes;
      },
      setPinned: async (id, pinned) => {
        calls.push(`pin:${id}:${pinned}`);
        return !fail.setPinned;
      },
    };
    return { calls, writes };
  };

  test("pinning from the editor saves the drawing first, then sets the pin", async () => {
    const { calls, writes } = fakeWrites();
    const result = await saveAndSetDrawnNotePinned(writes, "note-1", INK, true);
    expect(result).toEqual({ ok: true, id: "note-1", strokes: INK });
    expect(calls).toEqual(["replace:note-1:1", "pin:note-1:true"]);
  });

  test("unpinning from the editor saves the drawing first, then lets go", async () => {
    const { calls, writes } = fakeWrites();
    const result = await saveAndSetDrawnNotePinned(writes, "note-1", INK, false);
    expect(result).toEqual({ ok: true, id: "note-1", strokes: INK });
    expect(calls).toEqual(["replace:note-1:1", "pin:note-1:false"]);
  });

  test("pinning a note drawn in this session creates it, then pins the new record", async () => {
    const { calls, writes } = fakeWrites();
    const result = await saveAndSetDrawnNotePinned(writes, null, INK, true);
    expect(result).toEqual({ ok: true, id: "new-note-id", strokes: INK });
    expect(calls).toEqual(["create:1", "pin:new-note-id:true"]);
  });

  test("a failed save never touches the pin", async () => {
    const existing = fakeWrites({ replaceStrokes: true });
    expect(await saveAndSetDrawnNotePinned(existing.writes, "note-1", INK, true)).toEqual({
      ok: false,
      stage: "save",
    });
    expect(existing.calls).toEqual(["replace:note-1:1"]);
    const fresh = fakeWrites({ create: true });
    expect(await saveAndSetDrawnNotePinned(fresh.writes, null, INK, true)).toEqual({
      ok: false,
      stage: "save",
    });
    expect(fresh.calls).toEqual(["create:1"]);
  });

  test("a failed pin write is its own stage: the strokes are saved, the pin unmoved", async () => {
    const { calls, writes } = fakeWrites({ setPinned: true });
    expect(await saveAndSetDrawnNotePinned(writes, "note-1", INK, true)).toEqual({
      ok: false,
      stage: "pin",
    });
    expect(calls).toEqual(["replace:note-1:1", "pin:note-1:true"]);
  });

  test("an empty sheet saves nothing, whichever button asks", async () => {
    const { calls, writes } = fakeWrites();
    expect(await saveDrawnNote(writes, "note-1", [])).toEqual({ ok: false, stage: "save" });
    expect(await saveAndSetDrawnNotePinned(writes, null, [], true)).toEqual({
      ok: false,
      stage: "save",
    });
    expect(calls).toEqual([]);
  });

  test("the note the editor just pinned is the wall's pick", () => {
    // The record as it stands once the editor's pin lands: drawn,
    // pinned, and — its save having just stamped it — the freshest
    // thing on the board.
    const justPinned = drawn({ pinned: true, updated_at: "2026-12-03T09:00:00.000Z" });
    const olderPinned = typed({ pinned: true, updated_at: "2026-12-01T09:00:00.000Z" });
    expect(pinnedWallNote([olderPinned, justPinned])).toBe(justPinned);
  });

  test("the editor carries the pin, wired to the save-then-pin sequence", () => {
    const editor = read(join(SRC, "components", "note-editor.tsx"));
    expect(editor).toContain('pinned ? t("unpin") : t("pin")');
    expect(editor).toContain("onTogglePin(strokes)");
    const page = read(join(SRC, "app", "notes", "page.tsx"));
    expect(page).toContain("saveAndSetDrawnNotePinned");
    expect(page).toContain("pinned={drawSession.pinned}");
    expect(page).toContain("onTogglePin={handleDrawTogglePin}");
    // The toggle writes the pin through the same update the list's
    // pin uses — one pin, one mechanism.
    expect(page).toContain("updateNote.mutateAsync({ id, pinned })");
  });
});

test.describe("the unified wiring", () => {
  test("the Notes page offers write and draw, and drawn notes live in the same list", () => {
    const page = read(join(SRC, "app", "notes", "page.tsx"));
    // The mode switch on the add card.
    expect(page).toContain('t("modeWrite")');
    expect(page).toContain('t("modeDraw")');
    expect(page).toContain('aria-label={t("modeLabel")}');
    // Drawing mounts the one editor; saving creates a drawn record.
    expect(page).toContain("NoteEditor");
    expect(page).toContain('kind: "drawn"');
    // The editor's strokes are re-validated before they are written:
    // the page saves through the lib's save, which parses them first.
    expect(page).toContain("saveDrawnNote");
    const lib = read(join(SRC, "lib", "note.ts"));
    expect(lib).toMatch(/saveDrawnNote[\s\S]*parseNoteStrokes/);
    // Drawn rows render their ink in the list, on the family's paper.
    expect(page).toContain("NoteView");
    expect(page).toContain("drawnStrokesOf");
    expect(page).toContain("isDrawnNote");
    // The pin is the notes table's own, for both kinds.
    expect(page).toContain("pinned: !note.pinned");
  });

  test("the note hooks carry kind and strokes", () => {
    const hooks = read(join(SRC, "hooks", "use-supabase-queries.ts"));
    expect(hooks).toContain('kind: input.kind ?? "typed"');
    expect(hooks).toContain("strokes: asJson(input.strokes ?? null)");
    expect(hooks).toContain("updates.strokes = asJson(strokes)");
  });

  test("both home widgets show a drawn note's ink instead of its empty text", () => {
    for (const file of [
      join(SRC, "components", "widgets", "notes-widget.tsx"),
      join(SRC, "components", "layouts", "home-widgets", "notes.tsx"),
    ]) {
      const widget = read(file);
      expect(widget).toContain("isDrawnNote");
      expect(widget).toContain("NoteView");
      expect(widget).toContain("drawnStrokesOf");
    }
  });

  test("the schema carries the two columns in the migration, fresh installs and the types", () => {
    const migration = read(join(SRC, "..", "docker", "migrations", "108_notes_drawn.sql"));
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'typed'");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS strokes JSONB");
    const init = read(join(SRC, "..", "docker", "init.sql"));
    expect(init).toContain("kind TEXT NOT NULL DEFAULT 'typed'");
    expect(init).toContain("strokes JSONB");
    const types = read(join(SRC, "types", "database.generated.ts"));
    expect(types).toContain("kind: string");
    expect(types).toContain("strokes: Json | null");
  });
});

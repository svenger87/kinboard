/**
 * Handwritten notes: a note drawn with a finger or a stylus, kept as
 * strokes — the list of polylines the hand actually made, each with its
 * colour and brush size — rather than as a picture of them.
 *
 * Strokes are the source of truth because they stay editable (reopening
 * the note draws the same strokes back onto the canvas, ready to be
 * added to), they are resolution-independent (the home card, the
 * screensaver slide and the PNG export all render the same strokes at
 * their own size), and they are small: a page of handwriting is a few
 * kilobytes of points, where a raster of it is a megabyte.
 *
 * A drawn note is a row of the family's notes (the `notes` table, kind
 * 'drawn', its strokes in the row's `strokes` column), next to the typed
 * notes it shares the Notes page, the pin and the wall displays with —
 * so a family can keep as many drawn notes as typed ones. Before the
 * unification the plugin kept its one note in the family's settings
 * under `family_note` (SETTINGS_KEYS.familyNote); migration 108 turned
 * that note into a drawn record, and the settings row now carries only
 * how the family's drawn notes are dressed — their style (sticky note
 * or plain paper) and paper colour, both picked in Settings → Notes.
 * The dress is not part of the drawing: the strokes stay what they are,
 * and every surface dresses them the same way. Coordinates are in a
 * fixed 1920×1200 space (the wall panel's own shape), so a note looks
 * the same on every screen that renders it.
 *
 * The eraser is not a mode of the data: an eraser stroke is a stroke in
 * the paper colour, painted over what is already there. Renderers
 * paint such a stroke in whatever paper is in use on that surface, so
 * erasing works on every paper the family can pick, and every surface
 * shows exactly what the editor showed.
 */

export interface NotePoint {
  x: number;
  y: number;
}

export interface NoteStroke {
  /** A #RRGGBB hex colour: one of NOTE_COLORS, or the paper colour for an eraser stroke. */
  color: string;
  /** Brush width in view-box units: one of NOTE_BRUSH_SIZES. */
  size: number;
  points: NotePoint[];
}

export interface FamilyNote {
  strokes: NoteStroke[];
  /** Pinned notes also show on the home page and in the screensaver rotation. */
  pinned: boolean;
  /** How drawn notes are dressed where they show; absent reads as the default style. */
  style?: NoteStyle;
  /** The paper's id from NOTE_PAPERS; absent reads as the default paper. */
  paper?: NotePaperId;
  /** ISO timestamp of the last save, for display/diagnostics; renderers ignore it. */
  updatedAt?: string;
}

/** The note's own coordinate space: the wall panel's 1920×1200 shape. */
export const NOTE_VIEW_WIDTH = 1920;
export const NOTE_VIEW_HEIGHT = 1200;

/** The paper the note is written on by default: a warm off-white, not a screen white. */
export const NOTE_PAPER_COLOR = "#FFFDF4";

/**
 * How the note is dressed on the surfaces that show it: a sticky note
 * stuck to the board (coloured paper, a slight tilt, a soft shadow),
 * or a plain sheet of paper standing in a card. The family picks in
 * Settings → Note; a note saved before the choice existed — or with a
 * value outside this list — reads as the default.
 */
export type NoteStyle = "sticky" | "plain";
export const NOTE_STYLES: readonly NoteStyle[] = ["sticky", "plain"];
export const DEFAULT_NOTE_STYLE: NoteStyle = "sticky";

/** A paper the note can be dressed in, chosen in Settings → Note by id. */
export type NotePaperId = "yellow" | "pink" | "mint" | "sky" | "cream";
export interface NotePaper {
  id: NotePaperId;
  color: string;
}

/**
 * The papers on offer: the sticky-note classics, plus the note's
 * original cream. The default is the classic sticky yellow, so a
 * family that never opens Settings → Note gets the sticky look.
 */
export const NOTE_PAPERS: readonly NotePaper[] = [
  { id: "yellow", color: "#FFEB7A" },
  { id: "pink", color: "#FFC7D6" },
  { id: "mint", color: "#BEEBC8" },
  { id: "sky", color: "#BDE0F5" },
  { id: "cream", color: NOTE_PAPER_COLOR },
];
export const DEFAULT_NOTE_PAPER_ID: NotePaperId = "yellow";

/** The pen colours on the Note page's palette. */
export const NOTE_COLORS: readonly string[] = [
  "#1F2937", // ink grey-black
  "#DC2626", // red
  "#EA580C", // orange
  "#CA8A04", // yellow ochre
  "#16A34A", // green
  "#0284C7", // blue
  "#7C3AED", // violet
  "#DB2777", // pink
];

/** Brush widths in view-box units: fine, medium, marker. */
export const NOTE_BRUSH_SIZES: readonly number[] = [6, 14, 30];

/** Bounds that keep a hand-edited or corrupt value from becoming a payload. */
export const MAX_NOTE_STROKES = 400;
export const MAX_NOTE_POINTS_PER_STROKE = 4000;
export const MAX_NOTE_POINTS = 40000;

const COLOR_SET = new Set<string>([...NOTE_COLORS, NOTE_PAPER_COLOR]);
const SIZE_SET = new Set<number>(NOTE_BRUSH_SIZES);
const STYLE_SET = new Set<string>(NOTE_STYLES);
const PAPER_COLORS = new Map<string, string>(NOTE_PAPERS.map((p) => [p.id, p.color]));

function clampPoint(raw: unknown): NotePoint | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { x, y } = raw as { x?: unknown; y?: unknown };
  if (typeof x !== "number" || typeof y !== "number") return null;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return {
    x: Math.min(NOTE_VIEW_WIDTH, Math.max(0, x)),
    y: Math.min(NOTE_VIEW_HEIGHT, Math.max(0, y)),
  };
}

function parseStroke(raw: unknown): NoteStroke | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { color, size, points } = raw as { color?: unknown; size?: unknown; points?: unknown };
  if (typeof color !== "string" || !COLOR_SET.has(color)) return null;
  if (typeof size !== "number" || !SIZE_SET.has(size)) return null;
  if (!Array.isArray(points) || points.length === 0) return null;
  const out: NotePoint[] = [];
  for (const p of points.slice(0, MAX_NOTE_POINTS_PER_STROKE)) {
    const point = clampPoint(p);
    if (point) out.push(point);
  }
  if (out.length === 0) return null;
  return { color, size, points: out };
}

/**
 * A raw stroke list as validated strokes — the one validation every
 * store of strokes goes through: the old settings note (below) and a
 * drawn note record's `strokes` column alike. Strokes that are not
 * strokes are dropped and points are clamped to the paper, so a damaged
 * value can never break a surface that renders it — at worst it shows
 * less ink. A value that is not a list at all reads as no strokes.
 */
export function parseNoteStrokes(raw: unknown): NoteStroke[] {
  if (!Array.isArray(raw)) return [];
  const out: NoteStroke[] = [];
  let total = 0;
  for (const item of raw.slice(0, MAX_NOTE_STROKES)) {
    const stroke = parseStroke(item);
    if (!stroke) continue;
    total += stroke.points.length;
    if (total > MAX_NOTE_POINTS) break;
    out.push(stroke);
  }
  return out;
}

/**
 * How the family's drawn notes are dressed — the fields of the
 * `family_note` settings row that outlived the unification. The dress
 * is a property of the family, not of any one note, so it stayed in
 * settings when the strokes moved onto the note records.
 */
export interface NoteDress {
  /** How drawn notes are dressed where they show; absent reads as the default style. */
  style?: NoteStyle;
  /** The paper's id from NOTE_PAPERS; absent reads as the default paper. */
  paper?: NotePaperId;
}

/**
 * The dress out of a saved settings value, validated like the strokes
 * are: a style or paper outside the lists is dropped, never honoured,
 * and the readers below stand the defaults in for absent fields. The
 * dress is read on its own — a settings row that carries only the
 * dress (the only kind the unified app writes) parses fine, where
 * parseFamilyNote, which expects a whole pre-unification note, reads
 * the same row as no note.
 */
export function parseNoteDress(saved: unknown): NoteDress {
  if (typeof saved !== "object" || saved === null) return {};
  const { style, paper } = saved as { style?: unknown; paper?: unknown };
  return {
    ...(typeof style === "string" && STYLE_SET.has(style) ? { style: style as NoteStyle } : {}),
    ...(typeof paper === "string" && PAPER_COLORS.has(paper) ? { paper: paper as NotePaperId } : {}),
  };
}

/**
 * The saved settings value as a note, or null when there is no usable
 * note. Anything that is not a note at all (nothing saved yet, a
 * hand-edited value) reads as null; inside a note, the strokes go
 * through parseNoteStrokes like every other store of them.
 *
 * Since the unification this row carries the family's dress (style and
 * paper) and, for an install that has not run migration 108 yet, the
 * pre-unification note itself; the strokes and pin here are read only
 * by the migration and by older images, never by the unified surfaces.
 */
export function parseFamilyNote(saved: unknown): FamilyNote | null {
  if (typeof saved !== "object" || saved === null) return null;
  const { strokes, pinned, updatedAt } = saved as {
    strokes?: unknown;
    pinned?: unknown;
    updatedAt?: unknown;
  };
  if (!Array.isArray(strokes)) return null;
  const out = parseNoteStrokes(strokes);
  return {
    strokes: out,
    pinned: pinned === true,
    // The dress is validated like the strokes are: a style or paper
    // outside the lists is dropped, never honoured, and the readers
    // below stand the defaults in for the absent fields.
    ...parseNoteDress(saved),
    ...(typeof updatedAt === "string" ? { updatedAt } : {}),
  };
}

/** The note's style, the default standing in for an absent one. */
export function noteStyle(note: NoteDress | null): NoteStyle {
  return note?.style ?? DEFAULT_NOTE_STYLE;
}

/** The note's paper colour, the default paper standing in for an absent one. */
export function notePaperColor(note: NoteDress | null): string {
  return (note?.paper && PAPER_COLORS.get(note.paper)) || PAPER_COLORS.get(DEFAULT_NOTE_PAPER_ID)!;
}

/** Whether the note has any ink worth showing anywhere. */
export function noteHasContent(note: FamilyNote | null): note is FamilyNote {
  return !!note && note.strokes.length > 0;
}

/** The two kinds of note a family's notes list holds (migration 108). */
export type NoteKind = "typed" | "drawn";

/**
 * The shape of a notes-table row as the wall surfaces read it — kept
 * structural so this lib does not depend on the generated DB types.
 * `strokes` is the row's raw JSONB, validated on the way out by
 * parseNoteStrokes, never trusted as stored.
 */
export interface NoteRecordLike {
  kind?: string | null;
  content?: string | null;
  strokes?: unknown;
  pinned?: boolean | null;
  created_at?: string | null;
  updated_at?: string | null;
}

/** A record is a drawn note when its kind says so — its text is empty by construction. */
export function isDrawnNote(note: NoteRecordLike): boolean {
  return note.kind === "drawn";
}

/** A drawn note record's strokes, validated; a typed record has none. */
export function drawnStrokesOf(note: NoteRecordLike): NoteStroke[] {
  return isDrawnNote(note) ? parseNoteStrokes(note.strokes) : [];
}

/** Whether a record has anything to show: ink for a drawn note, words for a typed one. */
export function noteRecordHasContent(note: NoteRecordLike): boolean {
  return isDrawnNote(note)
    ? drawnStrokesOf(note).length > 0
    : (note.content ?? "").trim().length > 0;
}

/**
 * The note the wall shows: beside the clock on Home and in the
 * screensaver's turn, there is room for one note, while the pin itself
 * belongs to as many notes as the family pins. The pick is the most
 * recently updated pinned note that has anything to show — pinning a
 * note is what puts it on the wall, and pinning another moves the wall
 * to that one. Every pinned note still stands pinned in the list and
 * the widgets; only the two wall spots take this single pick. Both
 * wall surfaces share this helper so they can never disagree.
 */
export function pinnedWallNote<T extends NoteRecordLike>(notes: readonly T[] | null | undefined): T | null {
  if (!notes) return null;
  const stamp = (n: NoteRecordLike) => n.updated_at ?? n.created_at ?? "";
  return (
    notes
      .filter((n) => n.pinned === true && noteRecordHasContent(n))
      .sort((a, b) => stamp(b).localeCompare(stamp(a)))[0] ?? null
  );
}

/**
 * The writes a drawn note's save needs from the notes table, named so
 * the save sequence can be exercised without a database: the Notes
 * page hands in its mutations, the tests hand in a recording fake.
 * Each resolves rather than throws, so the sequence decides in one
 * place what a failure means.
 */
export interface DrawnNoteWrites {
  /** Create a drawn record holding these strokes; resolves its id, or null when the write failed. */
  create: (strokes: NoteStroke[]) => Promise<string | null>;
  /** Replace the strokes of the record with this id; resolves false when the write failed. */
  replaceStrokes: (id: string, strokes: NoteStroke[]) => Promise<boolean>;
  /** Set the record's pin; resolves false when the write failed. */
  setPinned: (id: string, pinned: boolean) => Promise<boolean>;
}

/**
 * How a drawn note's save ended. A failure names its stage: "save"
 * when the strokes themselves were not written (the pin is never
 * touched then), "pin" when the strokes are saved but the pin did
 * not move — the two read differently to the person tapping.
 */
export type DrawnNoteSaveResult =
  | { ok: true; id: string; strokes: NoteStroke[] }
  | { ok: false; stage: "save" | "pin" };

/**
 * Save a drawn note's strokes — the editor's one save, shared by its
 * Save button and its pin button so the two can never write
 * differently. The strokes go through parseNoteStrokes like every
 * store of them; an empty sheet saves nothing and fails, since a
 * drawn note with no ink is nothing (clearing a note away is the
 * list's delete, not an empty save). With no id the save creates the
 * record; with one it replaces that record's strokes.
 */
export async function saveDrawnNote(
  writes: DrawnNoteWrites,
  noteId: string | null,
  strokes: readonly NoteStroke[],
): Promise<DrawnNoteSaveResult> {
  const clean = parseNoteStrokes(JSON.parse(JSON.stringify(strokes)));
  if (clean.length === 0) return { ok: false, stage: "save" };
  if (noteId) {
    if (!(await writes.replaceStrokes(noteId, clean))) return { ok: false, stage: "save" };
    return { ok: true, id: noteId, strokes: clean };
  }
  const id = await writes.create(clean);
  if (!id) return { ok: false, stage: "save" };
  return { ok: true, id, strokes: clean };
}

/**
 * The editor's pin button: save first, pin second, in both
 * directions. The pin must never point at strokes that were not
 * written, and letting go of a note must never throw its drawing
 * away — so the strokes land before the pin moves, and a failed save
 * leaves the pin exactly where it was.
 */
export async function saveAndSetDrawnNotePinned(
  writes: DrawnNoteWrites,
  noteId: string | null,
  strokes: readonly NoteStroke[],
  pinned: boolean,
): Promise<DrawnNoteSaveResult> {
  const saved = await saveDrawnNote(writes, noteId, strokes);
  if (!saved.ok) return saved;
  if (!(await writes.setPinned(saved.id, pinned))) return { ok: false, stage: "pin" };
  return saved;
}

/** A rectangle of the note's 1920×1200 space, in view-box units. */
export interface NoteBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The whole sheet, for surfaces that draw the note uncropped. */
export const FULL_NOTE_BOX: NoteBox = { x: 0, y: 0, width: NOTE_VIEW_WIDTH, height: NOTE_VIEW_HEIGHT };

/** Breathing room the crop keeps around the ink, in view-box units. */
export const NOTE_CROP_PADDING = 48;

/**
 * The smallest crop the displays will use, in view-box units: without a
 * floor, a single dot would be scaled up to fill its whole slot.
 */
export const NOTE_CROP_MIN_WIDTH = 640;
export const NOTE_CROP_MIN_HEIGHT = 400;

/**
 * The part of the sheet the note actually occupies: the strokes' points
 * expanded by their brush radius (a stroke is as wide as its brush, not
 * as thin as its centre line), plus padding, grown symmetrically to at
 * least the minimum size and clamped to the sheet. Null when there are
 * no points at all — an empty note has no crop and shows nowhere. The
 * displays and the PNG export draw this box, not the whole sheet, so a
 * note written in one corner is not mostly empty paper.
 */
export function noteContentBox(strokes: readonly NoteStroke[]): NoteBox | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const stroke of strokes) {
    const r = stroke.size / 2;
    for (const p of stroke.points) {
      if (p.x - r < minX) minX = p.x - r;
      if (p.x + r > maxX) maxX = p.x + r;
      if (p.y - r < minY) minY = p.y - r;
      if (p.y + r > maxY) maxY = p.y + r;
    }
  }
  if (!Number.isFinite(minX)) return null;
  minX = Math.max(0, minX - NOTE_CROP_PADDING);
  minY = Math.max(0, minY - NOTE_CROP_PADDING);
  maxX = Math.min(NOTE_VIEW_WIDTH, maxX + NOTE_CROP_PADDING);
  maxY = Math.min(NOTE_VIEW_HEIGHT, maxY + NOTE_CROP_PADDING);
  const width = Math.min(NOTE_VIEW_WIDTH, Math.max(maxX - minX, NOTE_CROP_MIN_WIDTH));
  const height = Math.min(NOTE_VIEW_HEIGHT, Math.max(maxY - minY, NOTE_CROP_MIN_HEIGHT));
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const x = Math.min(Math.max(cx - width / 2, 0), NOTE_VIEW_WIDTH - width);
  const y = Math.min(Math.max(cy - height / 2, 0), NOTE_VIEW_HEIGHT - height);
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

/**
 * One stroke as a smoothed path: consecutive points are joined through
 * their midpoints with quadratic curves, so a fast finger's polygon
 * reads as handwriting rather than as connected straight lines. A
 * lone point is a dot. A stroke in the paper colour is the eraser: it
 * is painted in the paper in use, so it erases on every paper.
 */
function traceStroke(
  ctx: CanvasRenderingContext2D,
  stroke: NoteStroke,
  scale: number,
  paperColor: string,
): void {
  const pts = stroke.points;
  const ink = stroke.color === NOTE_PAPER_COLOR ? paperColor : stroke.color;
  ctx.strokeStyle = ink;
  ctx.fillStyle = ink;
  ctx.lineWidth = stroke.size * scale;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (pts.length === 1) {
    ctx.beginPath();
    ctx.arc(pts[0].x * scale, pts[0].y * scale, (stroke.size * scale) / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  ctx.beginPath();
  ctx.moveTo(pts[0].x * scale, pts[0].y * scale);
  for (let i = 1; i < pts.length - 1; i++) {
    const midX = ((pts[i].x + pts[i + 1].x) / 2) * scale;
    const midY = ((pts[i].y + pts[i + 1].y) / 2) * scale;
    ctx.quadraticCurveTo(pts[i].x * scale, pts[i].y * scale, midX, midY);
  }
  const last = pts[pts.length - 1];
  ctx.lineTo(last.x * scale, last.y * scale);
  ctx.stroke();
}

/**
 * The size of a read-only note view fitted into a box no taller than
 * maxHeight (a CSS length): the width follows from the crop's shape,
 * capped at the container's width, and the height follows the width.
 * Deriving the width — rather than stretching the view to the full
 * width and capping the height — keeps a wide surface (the compact
 * Home's full-width card) from scaling a drawing to a metre tall, and
 * lets a card that sizes to its content shrink with the drawing.
 */
export function noteViewFitStyle(
  box: Pick<NoteBox, "width" | "height">,
  maxHeight: string,
): { width: string; maxWidth: string; height: string } {
  const ratio = Math.round((box.width / Math.max(1, box.height)) * 1000) / 1000;
  return { width: `calc(${maxHeight} * ${ratio})`, maxWidth: "100%", height: "auto" };
}

/**
 * How many rotation slots the screensaver's pinned note waits between
 * its turns: it stands in the trivia's place for one slot in every
 * NOTE_SLIDE_EVERY.
 */
export const NOTE_SLIDE_EVERY = 5;

/**
 * Whether the screensaver's slot number `slot` (counted from 0 when the
 * screensaver opens, one per photo-rotation interval) is the pinned
 * note's turn. The slots are counted on a clock of their own, not on
 * photo changes, so the note gets its turn with one photo or none —
 * the photo rotation stops when there is nothing to rotate. The turn is
 * the last slot of each round, so the screensaver opens on what it
 * always showed and the note comes in the fifth interval.
 */
export function isNoteTurn(slot: number): boolean {
  return slot >= 0 && slot % NOTE_SLIDE_EVERY === NOTE_SLIDE_EVERY - 1;
}

/**
 * The one renderer every surface uses — the editor's canvas, the
 * read-only views (home card, screensaver) and the PNG export all
 * paint through here, so the note looks the same everywhere by
 * construction. Paints the paper over the whole target, then the
 * strokes scaled into it from the given box of the note's 1920×1200
 * space — the whole sheet when no box is given (the editor), or the
 * content crop from noteContentBox (every display and the export).
 * The paper is the one the family picked (notePaperColor); the
 * editor writes on the same paper the displays show. The target is
 * expected to share the box's shape; callers letterbox with CSS
 * (object-fit / aspect ratio) where their box does not.
 */
export function drawNoteStrokes(
  ctx: CanvasRenderingContext2D,
  strokes: readonly NoteStroke[],
  width: number,
  height: number,
  box?: NoteBox,
  paperColor: string = NOTE_PAPER_COLOR,
): void {
  const src = box ?? FULL_NOTE_BOX;
  const scale = width / src.width;
  ctx.fillStyle = paperColor;
  ctx.fillRect(0, 0, width, height);
  ctx.save();
  ctx.translate(-src.x * scale, -src.y * scale);
  for (const stroke of strokes) traceStroke(ctx, stroke, scale, paperColor);
  ctx.restore();
}

/**
 * A detached canvas holding the note. By default it is the content
 * crop (noteContentBox) at its natural size; an explicit width/height
 * renders that same crop at that size, on the given paper.
 */
export function renderNoteCanvas(
  strokes: readonly NoteStroke[],
  width: number = 0,
  height: number = 0,
  paperColor: string = NOTE_PAPER_COLOR,
): HTMLCanvasElement {
  const box = noteContentBox(strokes) ?? FULL_NOTE_BOX;
  const w = width > 0 ? width : box.width;
  const h = height > 0 ? height : box.height;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (ctx) drawNoteStrokes(ctx, strokes, w, h, box, paperColor);
  return canvas;
}

/**
 * The note as a PNG file's bytes — the content crop at its natural
 * size, not the whole mostly-empty sheet: the export the Note page's
 * "Save as PNG" button downloads, on the family's paper. Renders
 * through the same drawNoteStrokes as every on-screen surface.
 */
export function notePngBlob(
  strokes: readonly NoteStroke[],
  paperColor: string = NOTE_PAPER_COLOR,
): Promise<Blob | null> {
  const canvas = renderNoteCanvas(strokes, 0, 0, paperColor);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
}

/** `note-20261202-1715.png` — the export's filename, from the local clock. */
export function noteExportFilename(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `note-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}.png`
  );
}

/**
 * The family's handwritten note (the Note plugin): one note per family,
 * drawn with a finger or a stylus on the board's Note page and kept as
 * strokes — the list of polylines the hand actually made, each with its
 * colour and brush size — rather than as a picture of them.
 *
 * Strokes are the source of truth because they stay editable (reopening
 * the page draws the same strokes back onto the canvas, ready to be
 * added to), they are resolution-independent (the home card, the
 * screensaver slide and the PNG export all render the same strokes at
 * their own size), and they are small: a page of handwriting is a few
 * kilobytes of points, where a raster of it is a megabyte.
 *
 * The note lives in the family's settings under `family_note`
 * (SETTINGS_KEYS.familyNote), the same family-scoped store the Videos
 * plugin keeps its service list in — no table of its own. Coordinates
 * are in a fixed 1920×1200 space (the wall panel's own shape), so a
 * note looks the same on every screen that renders it.
 *
 * The eraser is not a mode of the data: an eraser stroke is a stroke in
 * the paper colour, painted over what is already there. Every renderer
 * therefore shows exactly what the editor showed, with no special case.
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
  /** ISO timestamp of the last save, for display/diagnostics; renderers ignore it. */
  updatedAt?: string;
}

/** The note's own coordinate space: the wall panel's 1920×1200 shape. */
export const NOTE_VIEW_WIDTH = 1920;
export const NOTE_VIEW_HEIGHT = 1200;

/** The paper the note is written on: a warm off-white, not a screen white. */
export const NOTE_PAPER_COLOR = "#FFFDF4";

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
 * The saved value as a note, or null when there is no usable note.
 * Anything that is not a note at all (nothing saved yet, a hand-edited
 * value) reads as null; inside a note, strokes that are not strokes are
 * dropped and points are clamped to the paper, so a damaged value can
 * never break a surface that renders it — at worst it shows less ink.
 */
export function parseFamilyNote(saved: unknown): FamilyNote | null {
  if (typeof saved !== "object" || saved === null) return null;
  const { strokes, pinned, updatedAt } = saved as {
    strokes?: unknown;
    pinned?: unknown;
    updatedAt?: unknown;
  };
  if (!Array.isArray(strokes)) return null;
  const out: NoteStroke[] = [];
  let total = 0;
  for (const raw of strokes.slice(0, MAX_NOTE_STROKES)) {
    const stroke = parseStroke(raw);
    if (!stroke) continue;
    total += stroke.points.length;
    if (total > MAX_NOTE_POINTS) break;
    out.push(stroke);
  }
  return {
    strokes: out,
    pinned: pinned === true,
    ...(typeof updatedAt === "string" ? { updatedAt } : {}),
  };
}

/** Whether the note has any ink worth showing anywhere. */
export function noteHasContent(note: FamilyNote | null): note is FamilyNote {
  return !!note && note.strokes.length > 0;
}

/**
 * One stroke as a smoothed path: consecutive points are joined through
 * their midpoints with quadratic curves, so a fast finger's polygon
 * reads as handwriting rather than as connected straight lines. A
 * lone point is a dot.
 */
function traceStroke(ctx: CanvasRenderingContext2D, stroke: NoteStroke, scale: number): void {
  const pts = stroke.points;
  ctx.strokeStyle = stroke.color;
  ctx.fillStyle = stroke.color;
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
 * The one renderer every surface uses — the editor's canvas, the
 * read-only views (home card, screensaver) and the PNG export all
 * paint through here, so the note looks the same everywhere by
 * construction. Paints the paper over the whole target, then the
 * strokes scaled from the note's 1920×1200 space into it. The target
 * is expected to share the note's 8:5 shape; callers letterbox with
 * CSS (object-fit / aspect ratio) where their box does not.
 */
export function drawNoteStrokes(
  ctx: CanvasRenderingContext2D,
  strokes: readonly NoteStroke[],
  width: number,
  height: number,
): void {
  const scale = width / NOTE_VIEW_WIDTH;
  ctx.fillStyle = NOTE_PAPER_COLOR;
  ctx.fillRect(0, 0, width, height);
  for (const stroke of strokes) traceStroke(ctx, stroke, scale);
}

/** A detached canvas holding the note at the given pixel size. */
export function renderNoteCanvas(
  strokes: readonly NoteStroke[],
  width: number = NOTE_VIEW_WIDTH,
  height: number = NOTE_VIEW_HEIGHT,
): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (ctx) drawNoteStrokes(ctx, strokes, width, height);
  return canvas;
}

/**
 * The note as a PNG file's bytes, at the note's natural 1920×1200 —
 * the export the Note page's "Save as PNG" button downloads. Renders
 * through the same drawNoteStrokes as every on-screen surface.
 */
export function notePngBlob(strokes: readonly NoteStroke[]): Promise<Blob | null> {
  const canvas = renderNoteCanvas(strokes, NOTE_VIEW_WIDTH, NOTE_VIEW_HEIGHT);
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

"use client";

import { useEffect, useMemo, useRef } from "react";
import {
  NOTE_PAPER_COLOR,
  noteViewFitStyle,
  NOTE_VIEW_HEIGHT,
  NOTE_VIEW_WIDTH,
  drawNoteStrokes,
  noteContentBox,
  type NoteStroke,
} from "@/lib/note";

/**
 * The note's drawing surface and its read-only face, in one file: both
 * are the same canvas painted by lib/note.ts's drawNoteStrokes — the
 * editor at whatever size its box gives it (scaled by the device pixel
 * ratio, so a stroke is as sharp on a retina tablet as on the wall
 * panel) and the viewer cropped to the note's ink at its natural size.
 *
 * The editor is controlled: the page owns the strokes (it saves them
 * and exports them), the canvas owns the tools' effect and the stroke
 * in progress, and every finished stroke is handed up through
 * onStrokesChange. Undo history lives here too — it is a property of
 * the editing session, not of the saved note.
 */

export interface NoteCanvasProps {
  strokes: NoteStroke[];
  onStrokesChange: (strokes: NoteStroke[]) => void;
  color: string;
  brushSize: number;
  erasing: boolean;
  /** The family's paper, so the editor writes on the paper the displays show. */
  paperColor?: string;
  /** A counter the page bumps when it asks for an undo. */
  undoSignal: number;
  /** A counter the page bumps when it asks for a clear. */
  clearSignal: number;
}

/** Points closer together than this (view-box units) are one point: a
 *  resting finger should not mint a thousand identical points. */
const MIN_POINT_DISTANCE = 2.5;
const MAX_UNDO_STEPS = 60;

function paintCanvas(
  canvas: HTMLCanvasElement | null,
  strokes: readonly NoteStroke[],
  inProgress: NoteStroke | null,
  paperColor: string = NOTE_PAPER_COLOR,
): void {
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  drawNoteStrokes(
    ctx,
    inProgress ? [...strokes, inProgress] : strokes,
    canvas.width,
    canvas.height,
    undefined,
    paperColor,
  );
}

export function NoteCanvas({
  strokes,
  onStrokesChange,
  color,
  brushSize,
  erasing,
  paperColor = NOTE_PAPER_COLOR,
  undoSignal,
  clearSignal,
}: NoteCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawingRef = useRef<NoteStroke | null>(null);
  const historyRef = useRef<NoteStroke[][]>([]);
  const lastUndoSignal = useRef(undoSignal);
  const lastClearSignal = useRef(clearSignal);
  // The latest committed strokes, for the pointer handlers and the
  // signal effects: they run outside the render that produced the
  // array they must act on.
  const strokesRef = useRef(strokes);
  strokesRef.current = strokes;
  const paperRef = useRef(paperColor);
  paperRef.current = paperColor;

  // Size the backing store to the box the layout gave the canvas,
  // times the pixel ratio, and repaint at that size.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const w = Math.max(1, Math.round(rect.width * dpr));
      const h = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      paintCanvas(canvas, strokesRef.current, drawingRef.current, paperRef.current);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  // Repaint when the committed strokes change (a load, an undo, a
  // clear, a finished stroke) or the paper under them is changed.
  useEffect(() => {
    paintCanvas(canvasRef.current, strokes, drawingRef.current, paperColor);
  }, [strokes, paperColor]);

  // Undo and clear arrive as signals from the page's toolbar, so the
  // history can live with the drawing session it belongs to.
  useEffect(() => {
    if (undoSignal === lastUndoSignal.current) return;
    lastUndoSignal.current = undoSignal;
    const previous = historyRef.current.pop();
    if (previous) onStrokesChange(previous);
  }, [undoSignal, onStrokesChange]);

  useEffect(() => {
    if (clearSignal === lastClearSignal.current) return;
    lastClearSignal.current = clearSignal;
    if (strokesRef.current.length === 0) return;
    historyRef.current.push(strokesRef.current);
    if (historyRef.current.length > MAX_UNDO_STEPS) historyRef.current.shift();
    onStrokesChange([]);
  }, [clearSignal, onStrokesChange]);

  const toNotePoint = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const clamp = (v: number, max: number) => Math.min(max, Math.max(0, v));
    return {
      x: Math.round(clamp(((event.clientX - rect.left) / rect.width) * NOTE_VIEW_WIDTH, NOTE_VIEW_WIDTH) * 10) / 10,
      y: Math.round(clamp(((event.clientY - rect.top) / rect.height) * NOTE_VIEW_HEIGHT, NOTE_VIEW_HEIGHT) * 10) / 10,
    };
  };

  const onPointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0 && event.pointerType === "mouse") return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drawingRef.current = {
      color: erasing ? NOTE_PAPER_COLOR : color,
      size: brushSize,
      points: [toNotePoint(event)],
    };
    paintCanvas(canvasRef.current, strokesRef.current, drawingRef.current, paperRef.current);
  };

  const onPointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const stroke = drawingRef.current;
    if (!stroke) return;
    const point = toNotePoint(event);
    const last = stroke.points[stroke.points.length - 1];
    if (last && Math.hypot(point.x - last.x, point.y - last.y) < MIN_POINT_DISTANCE) return;
    stroke.points.push(point);
    paintCanvas(canvasRef.current, strokesRef.current, drawingRef.current, paperRef.current);
  };

  const endStroke = () => {
    const stroke = drawingRef.current;
    if (!stroke) return;
    drawingRef.current = null;
    historyRef.current.push(strokesRef.current);
    if (historyRef.current.length > MAX_UNDO_STEPS) historyRef.current.shift();
    onStrokesChange([...strokesRef.current, stroke]);
  };

  return (
    <canvas
      ref={canvasRef}
      className="block aspect-[8/5] w-full touch-none rounded-lg"
      style={{ cursor: "crosshair" }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endStroke}
      onPointerCancel={endStroke}
    />
  );
}

/**
 * The note as the home card and the screensaver show it: the saved
 * strokes on their paper, cropped to the ink (noteContentBox) so a
 * note written in one corner is not mostly empty sheet, at the crop's
 * own resolution; CSS scales it into whatever box it is given, and
 * the canvas's intrinsic shape is the crop's. An empty note renders
 * nothing at all.
 *
 * With maxHeight the view is fitted, contain-style, into its box: as
 * wide as its container allows, but never taller than maxHeight — the
 * width is derived from the crop's shape, so a wide box cannot blow a
 * drawing up past the height its surface has room for, and a card
 * that sizes to its content shrinks with it.
 */
export function NoteView({
  strokes,
  className,
  paperColor = NOTE_PAPER_COLOR,
  maxHeight,
}: {
  strokes: readonly NoteStroke[];
  className?: string;
  /** The family's paper, so a view shows the note as it was written. */
  paperColor?: string;
  /** A CSS length the view's height never exceeds (it keeps its shape). */
  maxHeight?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const box = useMemo(() => noteContentBox(strokes), [strokes]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !box) return;
    const ctx = canvas.getContext("2d");
    if (ctx) drawNoteStrokes(ctx, strokes, canvas.width, canvas.height, box, paperColor);
  }, [strokes, box, paperColor]);

  if (!box) return null;

  return (
    <canvas
      ref={canvasRef}
      width={box.width}
      height={box.height}
      className={className}
      style={maxHeight ? noteViewFitStyle(box, maxHeight) : undefined}
      aria-hidden="true"
    />
  );
}

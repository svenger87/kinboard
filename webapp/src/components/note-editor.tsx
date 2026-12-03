"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import {
  Download,
  Eraser,
  Save,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  NOTE_BRUSH_SIZES,
  NOTE_COLORS,
  noteExportFilename,
  notePngBlob,
  type NoteStroke,
} from "@/lib/note";
import { NoteCanvas } from "@/components/note-canvas";

/**
 * The drawing half of a note: one big sheet of paper and MS Paint's
 * worth of tools — colours, three brush sizes, an eraser, undo, clear,
 * save — over a NoteCanvas. The Notes page owns the note itself (it
 * creates the record, or writes the strokes back to it); the editor
 * owns the drawing session and hands the finished strokes up through
 * onSave, which resolves true when the note was saved.
 *
 * A drawn note with no ink is nothing, so Save stays off while the
 * sheet is empty — clearing a note away is the list's delete, not an
 * empty save. The paper is the family's (Settings → Notes): what you
 * draw on is what gets pinned, and the PNG export is printed on it too.
 */
export interface NoteEditorProps {
  initialStrokes: NoteStroke[];
  /** The family's paper colour, so the editor writes on the paper the displays show. */
  paperColor: string;
  onSave: (strokes: NoteStroke[]) => Promise<boolean>;
  onCancel: () => void;
}

export function NoteEditor({ initialStrokes, paperColor, onSave, onCancel }: NoteEditorProps) {
  const t = useTranslations("note");
  const tCommon = useTranslations("common");
  const [strokes, setStrokes] = useState<NoteStroke[]>(initialStrokes);
  const [color, setColor] = useState<string>(NOTE_COLORS[0]);
  const [brushSize, setBrushSize] = useState<number>(NOTE_BRUSH_SIZES[1]);
  const [erasing, setErasing] = useState(false);
  const [undoSignal, setUndoSignal] = useState(0);
  const [clearSignal, setClearSignal] = useState(0);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "failed">("idle");

  const dirty = JSON.stringify(strokes) !== JSON.stringify(initialStrokes);

  const save = async () => {
    setSaveState("saving");
    const ok = await onSave(strokes);
    setSaveState(ok ? "saved" : "failed");
  };

  const exportPng = async () => {
    if (strokes.length === 0) return;
    const blob = await notePngBlob(strokes, paperColor);
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = noteExportFilename();
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <span className="ml-auto text-sm text-muted-foreground" role="status">
          {saveState === "saving"
            ? t("saving")
            : saveState === "failed"
              ? t("saveFailed")
              : dirty
                ? t("unsaved")
                : saveState === "saved"
                  ? t("saved")
                  : ""}
        </span>
      </div>

      {/* The tools: one wrap-friendly row of touch-sized controls. */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1.5" role="group" aria-label={t("penColour")}>
          {NOTE_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              aria-label={t("penColour")}
              aria-pressed={!erasing && color === c}
              onClick={() => {
                setColor(c);
                setErasing(false);
              }}
              className={`size-11 rounded-full border-2 transition-transform ${
                !erasing && color === c
                  ? "scale-110 border-foreground"
                  : "border-black/20"
              }`}
              style={{ backgroundColor: c }}
            />
          ))}
        </div>

        <div className="mx-1 h-8 w-px bg-border" aria-hidden="true" />

        <div className="flex items-center gap-1.5" role="group" aria-label={t("brushSize")}>
          {NOTE_BRUSH_SIZES.map((size) => (
            <button
              key={size}
              type="button"
              aria-label={t("brushSize")}
              aria-pressed={brushSize === size}
              onClick={() => setBrushSize(size)}
              className={`flex size-11 items-center justify-center rounded-lg border transition-colors ${
                brushSize === size
                  ? "border-foreground bg-accent"
                  : "border-border hover:bg-accent/50"
              }`}
            >
              <span
                className="rounded-full bg-foreground"
                style={{ width: Math.max(4, size / 2), height: Math.max(4, size / 2) }}
                aria-hidden="true"
              />
            </button>
          ))}
        </div>

        <div className="mx-1 h-8 w-px bg-border" aria-hidden="true" />

        <Button
          type="button"
          variant={erasing ? "default" : "outline"}
          className="h-11 gap-2"
          aria-pressed={erasing}
          onClick={() => setErasing((v) => !v)}
        >
          <Eraser className="size-5" aria-hidden="true" />
          {t("eraser")}
        </Button>
        <Button
          type="button"
          variant="outline"
          className="h-11 gap-2"
          onClick={() => setUndoSignal((n) => n + 1)}
        >
          <Undo2 className="size-5" aria-hidden="true" />
          {t("undo")}
        </Button>
        <Button
          type="button"
          variant="outline"
          className="h-11 gap-2"
          onClick={() => setClearSignal((n) => n + 1)}
        >
          <Trash2 className="size-5" aria-hidden="true" />
          {t("clear")}
        </Button>

        <div className="ml-auto flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            className="h-11 gap-2"
            onClick={exportPng}
            disabled={strokes.length === 0}
          >
            <Download className="size-5" aria-hidden="true" />
            {t("exportPng")}
          </Button>
          <Button
            type="button"
            variant="ghost"
            className="h-11 gap-2"
            onClick={onCancel}
          >
            <X className="size-5" aria-hidden="true" />
            {tCommon("cancel")}
          </Button>
          <Button
            type="button"
            className="h-11 gap-2"
            onClick={save}
            disabled={strokes.length === 0 || saveState === "saving"}
          >
            <Save className="size-5" aria-hidden="true" />
            {t("save")}
          </Button>
        </div>
      </div>

      {/* The paper. */}
      <div className="rounded-xl border border-border bg-card p-2 elev-sm">
        <NoteCanvas
          strokes={strokes}
          onStrokesChange={(next) => {
            setStrokes(next);
            setSaveState("idle");
          }}
          color={color}
          brushSize={brushSize}
          erasing={erasing}
          paperColor={paperColor}
          undoSignal={undoSignal}
          clearSignal={clearSignal}
        />
      </div>

      {strokes.length === 0 && (
        <p className="text-sm text-muted-foreground">{t("empty")}</p>
      )}
    </div>
  );
}

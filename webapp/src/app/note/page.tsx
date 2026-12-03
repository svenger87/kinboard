"use client";

import { useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import {
  Download,
  Eraser,
  PenLine,
  Pin,
  PinOff,
  Save,
  Trash2,
  Undo2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { useSetting, useUpdateSetting } from "@/hooks/use-supabase-queries";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import {
  NOTE_BRUSH_SIZES,
  NOTE_COLORS,
  noteExportFilename,
  notePaperColor,
  notePngBlob,
  parseFamilyNote,
  type FamilyNote,
  type NoteStroke,
} from "@/lib/note";
import { NoteCanvas } from "@/components/note-canvas";

/**
 * The Note plugin's surface: one big sheet of paper and MS Paint's
 * worth of tools — colours, three brush sizes, an eraser, undo, clear,
 * save. The note is the family's, kept as strokes in its settings
 * (lib/note.ts); reopening the page draws the saved strokes back so
 * the note can be added to. Pinning is saved the moment it is tapped,
 * with whatever ink is on the page; the pin is what puts the note on
 * the home page and into the screensaver's rotation.
 */
export default function NotePage() {
  const t = useTranslations("note");
  const { data: saved, isPending } = useSetting<unknown>(SETTINGS_KEYS.familyNote, null);
  const updateSetting = useUpdateSetting<FamilyNote | null>();

  // null until the saved note has been read: the paper is not shown
  // empty for a moment and then filled.
  const [strokes, setStrokes] = useState<NoteStroke[] | null>(null);
  const [pinned, setPinned] = useState(false);
  const [color, setColor] = useState<string>(NOTE_COLORS[0]);
  const [brushSize, setBrushSize] = useState<number>(NOTE_BRUSH_SIZES[1]);
  const [erasing, setErasing] = useState(false);
  const [undoSignal, setUndoSignal] = useState(0);
  const [clearSignal, setClearSignal] = useState(0);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "failed">("idle");

  useEffect(() => {
    if (strokes !== null || isPending) return;
    const note = parseFamilyNote(saved);
    setStrokes(note?.strokes ?? []);
    setPinned(note?.pinned ?? false);
  }, [saved, isPending, strokes]);

  const savedNote = useMemo(() => parseFamilyNote(saved), [saved]);
  // The paper the family picked in Settings → Note: the editor writes
  // on the same paper the home page, the screensaver and the PNG
  // export show — what you draw on is what gets pinned.
  const paperColor = notePaperColor(savedNote);
  const dirty =
    strokes !== null &&
    (pinned !== (savedNote?.pinned ?? false) ||
      JSON.stringify(strokes) !== JSON.stringify(savedNote?.strokes ?? []));

  const save = (nextStrokes: NoteStroke[], nextPinned: boolean) => {
    setSaveState("saving");
    const value: FamilyNote | null =
      nextStrokes.length > 0
        ? {
            strokes: nextStrokes,
            pinned: nextPinned,
            // The dress belongs to Settings → Note; a save from here
            // carries it over untouched.
            ...(savedNote?.style ? { style: savedNote.style } : {}),
            ...(savedNote?.paper ? { paper: savedNote.paper } : {}),
            updatedAt: new Date().toISOString(),
          }
        : null;
    updateSetting.mutate(
      { key: SETTINGS_KEYS.familyNote, value },
      {
        onSuccess: () => setSaveState("saved"),
        onError: () => setSaveState("failed"),
      },
    );
  };

  const togglePin = () => {
    if (strokes === null) return;
    const next = !pinned;
    setPinned(next);
    save(strokes, next);
  };

  const exportPng = async () => {
    if (!strokes || strokes.length === 0) return;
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
    <main id="main-content" className="min-h-page p-4 pt-16 md:p-8 md:pt-20 relative safe-area-inset">
      <div className="relative z-10 mx-auto max-w-6xl space-y-4">
        <div className="flex items-center gap-3">
          <PenLine className="size-6 text-muted-foreground" aria-hidden="true" />
          <h1 className="text-xl font-semibold">{t("title")}</h1>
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

        <p className="text-sm text-muted-foreground">{t("intro")}</p>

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
              disabled={!strokes || strokes.length === 0}
            >
              <Download className="size-5" aria-hidden="true" />
              {t("exportPng")}
            </Button>
            <Button
              type="button"
              variant="outline"
              className="h-11 gap-2"
              onClick={togglePin}
              aria-pressed={pinned}
              disabled={strokes === null}
            >
              {pinned ? (
                <PinOff className="size-5" aria-hidden="true" />
              ) : (
                <Pin className="size-5" aria-hidden="true" />
              )}
              {pinned ? t("unpin") : t("pin")}
            </Button>
            <Button
              type="button"
              className="h-11 gap-2"
              onClick={() => strokes !== null && save(strokes, pinned)}
              disabled={strokes === null || saveState === "saving"}
            >
              <Save className="size-5" aria-hidden="true" />
              {t("save")}
            </Button>
          </div>
        </div>

        {/* The paper. */}
        <div className="rounded-xl border border-border bg-card p-2 elev-sm">
          {strokes === null ? (
            <div className="aspect-[8/5] w-full rounded-lg" style={{ backgroundColor: paperColor }} />
          ) : (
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
          )}
        </div>

        {strokes !== null && strokes.length === 0 && (
          <p className="text-sm text-muted-foreground">{t("empty")}</p>
        )}
      </div>
    </main>
  );
}

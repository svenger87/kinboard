"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { Pin, X } from "lucide-react";
import { useNotes, useUpdateNote } from "@/hooks";
import { useSetting } from "@/hooks/use-supabase-queries";
import { useIsPluginEnabled } from "@/hooks/use-enabled-plugins";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import {
  drawnStrokesOf,
  isDrawnNote,
  notePaperColor,
  noteStyle,
  parseNoteDress,
  pinnedWallNote,
} from "@/lib/note";
import { NoteView } from "@/components/note-canvas";

/**
 * The pinned note where Home shows it: a note the family pinned on the
 * Notes page, standing in the family's dress — a sticky note (its
 * paper, a slight tilt) or a plain sheet (a bordered card like every
 * other widget) — under Settings → Notes. A drawn note shows its
 * strokes, cropped to the ink; a typed note shows its words on the
 * same paper.
 *
 * The pin belongs to as many notes as the family pins; the wall has
 * room for one, and pinnedWallNote makes the pick (the most recently
 * updated pinned note) — the screensaver takes the same pick, so the
 * two never show different notes. The ✕ in the corner unpins that
 * note, the same write the Notes page's unpin makes; it is a sibling
 * of the card's link rather than nested inside it, because a button
 * inside a link is not a button. The card itself opens the Notes page.
 *
 * Two placements, one card: beside the clock in the Classic header
 * (placement="header" — the header slot sizes it) and a normal grid
 * card for the Compact layout, which has no room beside its clock.
 * Renders nothing when the Notes plugin is off, nothing is pinned, or
 * the pinned notes are all empty.
 */
export function PinnedNoteCard({ placement }: { placement: "header" | "card" }) {
  const t = useTranslations("note");
  const { data: notes } = useNotes();
  const updateNote = useUpdateNote();
  const notesEnabled = useIsPluginEnabled("notes", true);
  const { data: savedDress } = useSetting<unknown>(SETTINGS_KEYS.familyNote, null);

  const pick = notesEnabled ? pinnedWallNote(notes) : null;
  if (!pick) return null;

  const dress = parseNoteDress(savedDress);
  const style = noteStyle(dress);
  const paper = notePaperColor(dress);
  const sticky = style === "sticky";
  const drawn = isDrawnNote(pick);
  const strokes = drawnStrokesOf(pick);

  const dismiss = () => updateNote.mutate({ id: pick.id, pinned: false });

  const content = drawn ? (
    <NoteView
      strokes={strokes}
      paperColor={paper}
      className={
        placement === "header"
          ? "block h-auto max-h-[23rem] w-full object-contain"
          : "block h-auto w-full"
      }
    />
  ) : (
    <p
      className={`whitespace-pre-line leading-snug ${
        placement === "header" ? "text-2xl" : "text-lg"
      } font-medium line-clamp-[10] ${sticky ? "text-stone-800" : "text-foreground"}`}
    >
      {pick.content}
    </p>
  );

  if (!sticky) {
    return (
      <div className="group relative h-full">
        <Link
          href="/notes"
          className="block h-full rounded-xl border border-border bg-card p-4 elev-sm transition-shadow hover:elev-md"
        >
          <span className="mb-2 flex items-center gap-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">
            <Pin className="size-3.5" aria-hidden="true" />
            {t("cardTitle")}
          </span>
          {content}
        </Link>
        <button
          type="button"
          data-testid="pinned-note-dismiss"
          aria-label={t("dismiss")}
          title={t("dismiss")}
          onClick={dismiss}
          className="absolute top-2 right-2 flex size-11 items-center justify-center rounded-full text-muted-foreground opacity-70 transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 sm:opacity-0 sm:group-hover:opacity-100"
        >
          <X className="size-5" aria-hidden="true" />
        </button>
      </div>
    );
  }

  return (
    <div className="group relative h-full -rotate-1">
      <Link
        href="/notes"
        className="block h-full rounded-md p-4 elev-lg transition-shadow hover:elev-xl"
        style={{ backgroundColor: paper }}
      >
        {content}
      </Link>
      <button
        type="button"
        data-testid="pinned-note-dismiss"
        aria-label={t("dismiss")}
        title={t("dismiss")}
        onClick={dismiss}
        className="absolute top-1 right-1 flex size-11 items-center justify-center rounded-full text-stone-700/80 opacity-70 transition-opacity hover:bg-black/5 hover:text-stone-900 focus-visible:opacity-100 sm:opacity-0 sm:group-hover:opacity-100"
      >
        <X className="size-5" aria-hidden="true" />
      </button>
    </div>
  );
}

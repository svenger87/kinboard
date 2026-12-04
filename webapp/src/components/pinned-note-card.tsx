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
 * two never show different notes. The ✕ unpins that note, the same
 * write the Notes page's unpin makes; it is a sibling of the card's
 * link rather than nested inside it, because a button inside a link
 * is not a button, and it stands in the open — a white disc over
 * the card's corner — because a wall panel is touch: nothing on it
 * hovers, so a control that waits for a hover never appears. The
 * card itself opens the Notes page.
 *
 * Two placements, one card: in the Classic header (placement="header"
 * — beside the clock on a landscape panel, under it in portrait; the
 * header slot bounds it) and under the clock block for the Compact
 * layout, which has no room beside its clock. Either way the card sizes
 * to its content — the drawing's ink crop, fitted under a height cap
 * (NOTE_MAX_HEIGHT), or the clamped words — rather than stretching to
 * its slot, so it never pushes the widgets down or leaves a sheet of
 * empty paper under the ink.
 * Renders nothing when the Notes plugin is off, nothing is pinned, or
 * the pinned notes are all empty.
 */
/**
 * How tall a drawn note may stand: the header has the clock's height
 * beside it; the compact card sits in the flow above the widgets, so it
 * gets less, and less again on a short screen.
 */
const NOTE_MAX_HEIGHT = {
  header: "min(23rem, 36vh)",
  card: "min(18rem, 22vh)",
} as const;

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
      maxHeight={NOTE_MAX_HEIGHT[placement]}
      className="mx-auto block"
    />
  ) : (
    <p
      className={`whitespace-pre-line leading-snug ${
        placement === "header" ? "text-2xl line-clamp-[10]" : "max-w-3xl text-lg line-clamp-[6]"
      } font-medium ${sticky ? "text-stone-800" : "text-foreground"}`}
    >
      {pick.content}
    </p>
  );

  // The card sizes to its content, bounded by its slot. In the header
  // the slot is click-through, so the card takes the taps back; in the
  // compact layout it is centred over the grid with a gap below.
  const frame =
    placement === "header"
      ? "pointer-events-auto max-w-full"
      : "mx-auto mb-6 w-fit max-w-full";

  if (!sticky) {
    return (
      <div className={`relative ${frame}`}>
        <Link
          href="/notes"
          className="block rounded-xl border border-border bg-card p-4 elev-sm transition-shadow hover:elev-md"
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
          className="pointer-events-auto absolute -top-2 -right-2 z-10 flex size-11 items-center justify-center rounded-full bg-white/90 text-stone-800 elev-sm transition-colors hover:bg-white"
        >
          <X className="size-5" aria-hidden="true" />
        </button>
      </div>
    );
  }

  return (
    <div className={`relative -rotate-1 ${frame}`}>
      <Link
        href="/notes"
        className="block rounded-md p-4 elev-lg transition-shadow hover:elev-xl"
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
        className="pointer-events-auto absolute -top-2 -right-2 z-10 flex size-11 items-center justify-center rounded-full bg-white/90 text-stone-800 elev-sm transition-colors hover:bg-white"
      >
        <X className="size-5" aria-hidden="true" />
      </button>
    </div>
  );
}

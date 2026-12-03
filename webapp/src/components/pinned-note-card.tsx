"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { Pin } from "lucide-react";
import { useSetting } from "@/hooks/use-supabase-queries";
import { useIsPluginEnabled } from "@/hooks/use-enabled-plugins";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import { noteHasContent, parseFamilyNote } from "@/lib/note";
import { NoteView } from "@/components/note-canvas";

/**
 * The family's pinned note, drawn from its strokes, a tap opening the
 * Note page where it can be added to. Renders nothing at all unless
 * the Note plugin is on for the family and the note is pinned and has
 * ink — a quiet day costs no space, in either placement.
 *
 * Two placements, one note. On the classic Home it stands in the
 * header, in the empty space to the left of the clock
 * (`placement="header"`; the clock block positions it there, out of
 * the flow, and steps its own column to the right while a note is
 * pinned, so the card and the clock keep a clear gap). The compact
 * Home has no such space, so there it keeps a card of its own under
 * the clock block (`placement="card"`).
 *
 * Either way the note is deliberately small — a sticky note on the
 * wall, not a second screen: at most 40rem wide, with the note cropped
 * to its ink inside it, so card and ink together cover about a sixth
 * of the home page. In the header the canvas is also height-capped,
 * letterboxed rather than squashed, so a tall note stays inside the
 * header instead of spilling over the widget grid.
 */
export function PinnedNoteCard({ placement = "card" }: { placement?: "header" | "card" }) {
  const t = useTranslations("note");
  const pluginEnabled = useIsPluginEnabled("note", false);
  const { data: saved } = useSetting<unknown>(SETTINGS_KEYS.familyNote, null);
  const note = parseFamilyNote(saved);

  if (!pluginEnabled || !noteHasContent(note) || !note.pinned) return null;

  const link = (
    <Link
      href="/note"
      className="pointer-events-auto block w-[min(100%,40rem)] overflow-hidden rounded-xl border border-border bg-card elev-sm transition-colors hover:bg-accent/30"
      aria-label={t("cardTitle")}
    >
      <div className="flex items-center gap-2 px-4 pt-3 text-sm font-medium text-muted-foreground">
        <Pin className="size-4" aria-hidden="true" />
        {t("cardTitle")}
      </div>
      <div className="p-3">
        <NoteView
          strokes={note.strokes}
          className={
            placement === "header"
              ? "block h-auto max-h-[23rem] w-full rounded-lg object-contain"
              : "block h-auto w-full rounded-lg"
          }
        />
      </div>
    </Link>
  );

  if (placement === "header") return link;

  return (
    <div className="relative z-[1] mx-auto mt-4 w-full max-w-[2200px]">
      {link}
    </div>
  );
}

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
 * The family's pinned note, as a card on the home page: the note
 * itself, drawn from its strokes, and a tap opens the Note page where
 * it can be added to. Renders nothing at all unless the Note plugin
 * is on for the family and the note is pinned and has ink — a quiet
 * day costs no space, like the attention card above the grid.
 */
export function PinnedNoteCard() {
  const t = useTranslations("note");
  const pluginEnabled = useIsPluginEnabled("note", false);
  const { data: saved } = useSetting<unknown>(SETTINGS_KEYS.familyNote, null);
  const note = parseFamilyNote(saved);

  if (!pluginEnabled || !noteHasContent(note) || !note.pinned) return null;

  return (
    <div className="relative z-[1] mx-auto mt-4 w-full max-w-[2200px]">
      <Link
        href="/note"
        className="block overflow-hidden rounded-xl border border-border bg-card elev-sm transition-colors hover:bg-accent/30"
        aria-label={t("cardTitle")}
      >
        <div className="flex items-center gap-2 px-4 pt-3 text-sm font-medium text-muted-foreground">
          <Pin className="size-4" aria-hidden="true" />
          {t("cardTitle")}
        </div>
        <div className="p-3">
          <NoteView strokes={note.strokes} className="block aspect-[8/5] h-auto w-full rounded-lg" />
        </div>
      </Link>
    </div>
  );
}

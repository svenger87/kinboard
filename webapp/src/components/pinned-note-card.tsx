"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { Pin, X } from "lucide-react";
import { useSetting, useUpdateSetting } from "@/hooks/use-supabase-queries";
import { useIsPluginEnabled } from "@/hooks/use-enabled-plugins";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import {
  noteHasContent,
  notePaperColor,
  noteStyle,
  parseFamilyNote,
  type FamilyNote,
} from "@/lib/note";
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
 *
 * The dress is the family's choice (Settings → Note): by default the
 * note is a sticky note — its paper in the picked colour, a slight
 * tilt, a soft shadow — or, if they prefer, a plain sheet standing in
 * the card it has always stood in. The strokes and the crop are the
 * same either way; only the chrome around the render changes.
 *
 * The ✕ in the corner takes the note down without opening the Note
 * page: it makes the same write the page's Unpin makes — the strokes
 * and the dress stay, only the pin comes out — and the header goes
 * back to its unpinned shape, clock at its centre.
 */
export function PinnedNoteCard({ placement = "card" }: { placement?: "header" | "card" }) {
  const t = useTranslations("note");
  const pluginEnabled = useIsPluginEnabled("note", false);
  const { data: saved } = useSetting<unknown>(SETTINGS_KEYS.familyNote, null);
  const updateSetting = useUpdateSetting<FamilyNote | null>();
  const note = parseFamilyNote(saved);

  if (!pluginEnabled || !noteHasContent(note) || !note.pinned) return null;

  const sticky = noteStyle(note) === "sticky";
  const paperColor = notePaperColor(note);

  const dismiss = () => {
    updateSetting.mutate({
      key: SETTINGS_KEYS.familyNote,
      value: { ...note, pinned: false, updatedAt: new Date().toISOString() },
    });
  };

  const body = (
    <div className={`relative w-[min(100%,40rem)] ${sticky ? "-rotate-1" : ""}`}>
      <Link
        href="/note"
        className={
          sticky
            ? "pointer-events-auto block overflow-hidden rounded-md elev-md"
            : "pointer-events-auto block overflow-hidden rounded-xl border border-border bg-card elev-sm transition-colors hover:bg-accent/30"
        }
        style={sticky ? { backgroundColor: paperColor } : undefined}
        aria-label={t("cardTitle")}
      >
        <div
          className={`flex items-center gap-2 px-4 pt-3 text-sm font-medium ${
            sticky ? "text-stone-700" : "text-muted-foreground"
          }`}
        >
          <Pin className="size-4" aria-hidden="true" />
          {t("cardTitle")}
        </div>
        <div className="p-3">
          <NoteView
            strokes={note.strokes}
            paperColor={paperColor}
            className={
              placement === "header"
                ? `block h-auto max-h-[23rem] w-full object-contain ${sticky ? "rounded-sm" : "rounded-lg"}`
                : `block h-auto w-full ${sticky ? "rounded-sm" : "rounded-lg"}`
            }
          />
        </div>
      </Link>
      <button
        type="button"
        onClick={dismiss}
        disabled={updateSetting.isPending}
        aria-label={t("dismiss")}
        data-testid="pinned-note-dismiss"
        className="pointer-events-auto absolute -top-2 -right-2 z-10 flex size-11 items-center justify-center rounded-full bg-white/90 text-stone-800 elev-sm transition-colors hover:bg-white"
      >
        <X className="size-5" aria-hidden="true" />
      </button>
    </div>
  );

  if (placement === "header") return body;

  return (
    <div className="relative z-[1] mx-auto mt-4 w-full max-w-[2200px]">
      {body}
    </div>
  );
}

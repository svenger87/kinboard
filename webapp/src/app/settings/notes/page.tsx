"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { ChevronRight, StickyNote } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { Card } from "@/components/ui/card";
import { fetchSetting, useSetting, useUpdateSetting } from "@/hooks/use-supabase-queries";
import { useFamilyStore } from "@/stores/family-store";
import { createClient } from "@/lib/db/client";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import {
  DEFAULT_NOTE_PAPER_ID,
  NOTE_PAPERS,
  NOTE_STYLES,
  notePaperColor,
  noteStyle,
  parseNoteDress,
  type NotePaperId,
  type NoteStyle,
} from "@/lib/note";

/**
 * Settings → Notes: how the family's drawn notes are dressed — a
 * sticky note or a plain sheet, and the paper they are written on —
 * plus a pointer at the notes themselves, which live on the Notes
 * page. The dress is a family choice, not a property of one note, so
 * it stayed in the family's settings (the family_note row) when the
 * notes unified; every surface — the editor included — reads the same
 * choice. A pick is saved the moment it is made, merged onto the
 * stored value fetched fresh, so nothing else the row carries is ever
 * overwritten from a stale snapshot.
 */
export default function NotesSettingsPage() {
  const t = useTranslations("settings.notes");
  const { family } = useFamilyStore();
  const { data: saved } = useSetting<unknown>(SETTINGS_KEYS.familyNote, null);
  const updateSetting = useUpdateSetting<Record<string, unknown>>();

  // null until the saved dress has been read: the pickers are not shown
  // with the defaults for a moment and then corrected.
  const [style, setStyle] = useState<NoteStyle | null>(null);
  const [paper, setPaper] = useState<NotePaperId | null>(null);

  useEffect(() => {
    if (saved === undefined || style !== null) return;
    const dress = parseNoteDress(saved);
    setStyle(noteStyle(dress));
    setPaper(
      NOTE_PAPERS.some((p) => p.id === dress.paper)
        ? (dress.paper as NotePaperId)
        : DEFAULT_NOTE_PAPER_ID,
    );
  }, [saved, style]);

  const choose = async (nextStyle: NoteStyle, nextPaper: NotePaperId) => {
    setStyle(nextStyle);
    setPaper(nextPaper);
    if (!family?.id) return;
    const supabase = createClient();
    const stored = await fetchSetting<Record<string, unknown> | null>(
      supabase,
      family.id,
      SETTINGS_KEYS.familyNote,
      null,
    );
    updateSetting.mutate({
      key: SETTINGS_KEYS.familyNote,
      value: { ...(stored ?? {}), style: nextStyle, paper: nextPaper },
    });
  };

  const paperColor =
    NOTE_PAPERS.find((p) => p.id === paper)?.color ?? notePaperColor(parseNoteDress(saved));
  const paperName = paper ?? DEFAULT_NOTE_PAPER_ID;

  return (
    <main id="main-content" className="min-h-page p-4 pt-16 md:p-8 md:pt-20 relative safe-area-inset">
      <div className="relative z-10 max-w-2xl mx-auto space-y-6">
        <PageHeader title={t("title")} icon={StickyNote} />

        <p className="text-sm text-muted-foreground">{t("intro")}</p>

        <Card className="p-6 space-y-5">
          <div id="style" data-setting="style" className="space-y-2">
            <h2 className="text-sm font-medium">{t("styleTitle")}</h2>
            <div className="flex flex-wrap gap-2" role="group" aria-label={t("styleTitle")}>
              {NOTE_STYLES.map((s) => (
                <button
                  key={s}
                  type="button"
                  aria-pressed={style === s}
                  onClick={() => paper !== null && void choose(s, paper)}
                  className={`flex min-h-11 items-center gap-3 rounded-lg border px-3 py-2 transition-colors ${
                    style === s
                      ? "border-foreground bg-accent"
                      : "border-border hover:bg-accent/50"
                  }`}
                >
                  {s === "sticky" ? (
                    <span
                      className="-rotate-6 inline-block size-6 rounded-[3px] elev-sm"
                      style={{ backgroundColor: paperColor }}
                      aria-hidden="true"
                    />
                  ) : (
                    <span
                      className="inline-block size-6 rounded-[3px] border border-border"
                      style={{ backgroundColor: paperColor }}
                      aria-hidden="true"
                    />
                  )}
                  {t(s === "sticky" ? "styleSticky" : "stylePlain")}
                </button>
              ))}
            </div>
          </div>

          <div id="paper" data-setting="paper" className="space-y-2">
            <h2 className="text-sm font-medium">{t("paperTitle")}</h2>
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("paperTitle")}>
              {NOTE_PAPERS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  aria-label={t(`paper.${p.id}`)}
                  aria-pressed={paper === p.id}
                  onClick={() => style !== null && void choose(style, p.id)}
                  className={`size-11 rounded-full border-2 transition-transform ${
                    paper === p.id ? "scale-110 border-foreground" : "border-black/20"
                  }`}
                  style={{ backgroundColor: p.color }}
                />
              ))}
              <span className="ml-2 text-sm text-muted-foreground">{t(`paper.${paperName}`)}</span>
            </div>
          </div>
        </Card>

        <Card className="p-6">
          <Link
            href="/notes"
            className="flex items-center gap-3 rounded-lg px-2 py-2 transition-colors hover:bg-accent/50"
          >
            <span className="min-w-0 flex-1">
              <span className="block font-medium">{t("openNotes")}</span>
            </span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          </Link>
        </Card>
      </div>
    </main>
  );
}

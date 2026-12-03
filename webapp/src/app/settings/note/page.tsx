"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { ChevronRight, PenLine } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { Card } from "@/components/ui/card";
import { useSetting, useUpdateSetting } from "@/hooks/use-supabase-queries";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import {
  DEFAULT_NOTE_PAPER_ID,
  NOTE_PAPERS,
  NOTE_STYLES,
  notePaperColor,
  noteStyle,
  parseFamilyNote,
  type FamilyNote,
  type NotePaperId,
  type NoteStyle,
} from "@/lib/note";

/**
 * Settings → Note: how the note is dressed — a sticky note or a plain
 * sheet, and the paper it is written on — plus a pointer at the paper
 * itself, which is drawn on the Note page. The dress lives in the
 * note's own settings row, next to its strokes, so every surface (the
 * editor included) reads the same choice; a pick is saved the moment
 * it is made, with the strokes and the pin carried over untouched.
 */
export default function NoteSettingsPage() {
  const t = useTranslations("settings.note");
  const { data: saved } = useSetting<unknown>(SETTINGS_KEYS.familyNote, null);
  const updateSetting = useUpdateSetting<FamilyNote | null>();

  // null until the saved note has been read: the pickers are not shown
  // with the defaults for a moment and then corrected.
  const [style, setStyle] = useState<NoteStyle | null>(null);
  const [paper, setPaper] = useState<NotePaperId | null>(null);

  useEffect(() => {
    if (saved === undefined || style !== null) return;
    const note = parseFamilyNote(saved);
    setStyle(noteStyle(note));
    setPaper(
      NOTE_PAPERS.some((p) => p.id === note?.paper)
        ? (note!.paper as NotePaperId)
        : DEFAULT_NOTE_PAPER_ID,
    );
  }, [saved, style]);

  const choose = (nextStyle: NoteStyle, nextPaper: NotePaperId) => {
    setStyle(nextStyle);
    setPaper(nextPaper);
    const note = parseFamilyNote(saved);
    updateSetting.mutate({
      key: SETTINGS_KEYS.familyNote,
      value: {
        strokes: note?.strokes ?? [],
        pinned: note?.pinned ?? false,
        style: nextStyle,
        paper: nextPaper,
        updatedAt: new Date().toISOString(),
      },
    });
  };

  const paperColor =
    NOTE_PAPERS.find((p) => p.id === paper)?.color ?? notePaperColor(parseFamilyNote(saved));
  const paperName = paper ?? DEFAULT_NOTE_PAPER_ID;

  return (
    <main id="main-content" className="min-h-page p-4 pt-16 md:p-8 md:pt-20 relative safe-area-inset">
      <div className="relative z-10 max-w-2xl mx-auto space-y-6">
        <PageHeader title={t("title")} icon={PenLine} />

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
                  onClick={() => paper !== null && choose(s, paper)}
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
                  onClick={() => style !== null && choose(style, p.id)}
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
            href="/note"
            className="flex items-center gap-3 rounded-lg px-2 py-2 transition-colors hover:bg-accent/50"
          >
            <span className="min-w-0 flex-1">
              <span className="block font-medium">{t("openNote")}</span>
            </span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          </Link>
        </Card>
      </div>
    </main>
  );
}

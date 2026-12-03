"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { ChevronRight, PenLine } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { Card } from "@/components/ui/card";

/**
 * Settings → Note: nothing to configure — the note is drawn on the
 * Note page itself. This page exists so the plugin has the settings
 * landing the others have, and it points at the paper.
 */
export default function NoteSettingsPage() {
  const t = useTranslations("settings.note");

  return (
    <main id="main-content" className="min-h-page p-4 pt-16 md:p-8 md:pt-20 relative safe-area-inset">
      <div className="relative z-10 max-w-2xl mx-auto space-y-6">
        <PageHeader title={t("title")} icon={PenLine} />

        <p className="text-sm text-muted-foreground">{t("intro")}</p>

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

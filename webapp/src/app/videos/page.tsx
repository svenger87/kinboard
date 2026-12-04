"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { Clapperboard } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useSetting } from "@/hooks/use-supabase-queries";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import { parseVideoSites, type VideoLaunchMode } from "@/lib/videos";
import { useVideoLaunchMode } from "@/hooks/use-video-launch-mode";

/**
 * The video services (the Videos plugin's surface): one tile per
 * service in the family's list. The streaming sites refuse to be framed,
 * so a tap leaves the board, and how it leaves is chosen per screen so
 * there is always a way back (see `videoLaunchMode`): the desktop app's
 * sheet, a new browser tab, or the installed app's own Done / ✕. Where
 * nothing could bring the board back, the tiles are shown but not links.
 */
const INTRO: Record<VideoLaunchMode, string> = {
  desktop: "introDesktop",
  tab: "introTab",
  "same-window": "introSameWindow",
  "blocked-kiosk": "blockedKiosk",
  "blocked-strict": "blockedStrict",
};
export default function VideosPage() {
  const t = useTranslations("videos");
  const { data: saved } = useSetting(SETTINGS_KEYS.videosServices, null);
  const services = parseVideoSites(saved);
  const mode = useVideoLaunchMode();
  const blocked = mode === "blocked-kiosk" || mode === "blocked-strict";

  return (
    <main id="main-content" className="min-h-page p-4 pt-16 md:p-8 md:pt-20 relative safe-area-inset">
      <div className="relative z-10 mx-auto max-w-5xl space-y-6">
        <div className="flex items-center gap-3">
          <Clapperboard className="size-6 text-muted-foreground" aria-hidden="true" />
          <h1 className="text-xl font-semibold">{t("title")}</h1>
        </div>

        {mode && (
          <p
            className={blocked ? "rounded-xl border border-border bg-card p-4 text-sm" : "text-sm text-muted-foreground"}
            role={blocked ? "status" : undefined}
            data-launch-mode={mode}
          >
            {t(INTRO[mode])}
          </p>
        )}

        {services.length === 0 ? (
          <div className="flex flex-col items-start gap-3 rounded-xl border border-border bg-card p-6">
            <p className="text-sm">{t("empty")}</p>
            <Button asChild variant="outline" size="sm">
              <Link href="/settings/videos">{t("settingsLink")}</Link>
            </Button>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {services.map((service) => (
              <ServiceTile key={service.id} url={service.url} mode={mode}>
                <span
                  className="flex size-12 shrink-0 items-center justify-center rounded-lg text-xl font-bold text-white"
                  style={{ backgroundColor: service.color }}
                  aria-hidden="true"
                >
                  {service.name.charAt(0)}
                </span>
                <span className="min-w-0">
                  <span className="block truncate font-medium">{service.name}</span>
                  <span className="block truncate text-sm text-muted-foreground">
                    {new URL(service.url).hostname.replace(/^www\./, "")}
                  </span>
                </span>
              </ServiceTile>
            ))}
          </div>
        )}
      </div>
    </main>
  );
}

const TILE = "flex items-center gap-4 rounded-xl border border-border bg-card p-5";

/**
 * A service's tile: a link only once it is known where the link leads and
 * that there is a way back from it. Until then, and where there is none,
 * the same tile without a link.
 */
function ServiceTile({ url, mode, children }: { url: string; mode: VideoLaunchMode | null; children: ReactNode }) {
  if (mode === null || mode === "blocked-kiosk" || mode === "blocked-strict") {
    return (
      <div className={`${TILE} opacity-60`} aria-disabled="true" data-video-tile="off">
        {children}
      </div>
    );
  }
  // A browser tab keeps the board in its own tab; everywhere else the same
  // window is what leads back (the desktop app's sheet, the installed app's
  // Done / ✕), and a new tab would leave the app altogether.
  const newTab = mode === "tab";
  return (
    <a
      href={url}
      target={newTab ? "_blank" : undefined}
      rel={newTab ? "noopener noreferrer" : undefined}
      className={`${TILE} transition-colors hover:bg-accent/50`}
      data-video-tile={mode}
    >
      {children}
    </a>
  );
}

"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Info, X } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useVersionCheck } from "@/hooks/use-version-check";
import { AIO_MARKER_VARIABLE, IMAGE_MARKER_LINE, NEW_AIO_IMAGE, NEW_IMAGE } from "@/lib/image-name";

/** Per device: once hidden here, it stays hidden on this device. */
export const LEGACY_IMAGE_NOTICE_KEY = "tiedenwerk:legacy_image_notice_dismissed";

/**
 * The one-time note for an install whose compose file still names the image
 * by its old name (lib/image-name.ts decides, on the server). Settings only,
 * behind its PIN: the people who can change the server see it, and no wall
 * screen's Home or screensaver ever does.
 */
export function LegacyImageNotice() {
  const t = useTranslations("settings.legacyImage");
  const { data: version } = useVersionCheck();
  // Hidden until storage has been read, so a dismissed note never flashes in.
  const [dismissed, setDismissed] = useState(true);

  useEffect(() => {
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(LEGACY_IMAGE_NOTICE_KEY);
    } catch {
      // Storage blocked: show it; dismissing then lasts for this page only.
    }
    setDismissed(stored === "1");
  }, []);

  if (dismissed || !version?.legacyImageName) return null;
  // The all-in-one image has no compose file: its words name the container's
  // image (Unraid: the Repository field) and a variable instead.
  const aio = version.legacyImageKind === "aio";

  const dismiss = () => {
    setDismissed(true);
    try {
      localStorage.setItem(LEGACY_IMAGE_NOTICE_KEY, "1");
    } catch {
      // See above.
    }
  };

  return (
    <Card className="p-5 mb-6 border-primary/30" data-testid="legacy-image-notice" role="status">
      <div className="flex items-start gap-3">
        <div className="p-2 rounded-xl bg-primary/10 shrink-0">
          <Info className="size-5 text-primary" strokeWidth={1.75} />
        </div>
        <div className="min-w-0 flex-1 space-y-2 text-sm">
          <div className="flex items-start justify-between gap-2">
            {/* Not an h2: settings headings are search anchors (settings-search.spec.ts). */}
            <p className="font-medium text-base text-foreground">{t("title")}</p>
            <button
              type="button"
              onClick={dismiss}
              aria-label={t("dismissAria")}
              className="-mt-1 -mr-1 p-1 rounded-md text-muted-foreground hover:text-foreground"
            >
              <X className="size-4" />
            </button>
          </div>
          <p className="text-muted-foreground">{t(aio ? "aioBody" : "body")}</p>
          <pre
            className="rounded-lg bg-muted px-3 py-2 font-mono text-xs overflow-x-auto"
            data-testid="legacy-image-notice-line"
          >
            {aio ? `${NEW_AIO_IMAGE}:latest` : `image: ${NEW_IMAGE}:latest`}
          </pre>
          <p className="text-muted-foreground">{t("tagHint")}</p>
          {/* The switch itself cannot end this note (lib/image-name.ts), so it
              says what does, instead of repeating "change one line" to someone
              who already has. */}
          <p className="text-muted-foreground">{t(aio ? "aioAlreadySwitched" : "alreadySwitched")}</p>
          <pre
            className="rounded-lg bg-muted px-3 py-2 font-mono text-xs overflow-x-auto"
            data-testid="legacy-image-notice-marker"
          >
            {aio ? AIO_MARKER_VARIABLE : IMAGE_MARKER_LINE}
          </pre>
          <p className="text-muted-foreground">{t("nothingElse")}</p>
          <div className="pt-1">
            <Button size="sm" variant="outline" onClick={dismiss}>
              {t("dismiss")}
            </Button>
          </div>
        </div>
      </div>
    </Card>
  );
}

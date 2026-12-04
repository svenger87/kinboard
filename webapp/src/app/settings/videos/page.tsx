"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Clapperboard, Plus, RotateCcw, Trash2 } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useSetting, useUpdateSetting } from "@/hooks/use-supabase-queries";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import {
  DEFAULT_VIDEO_SITES,
  DEFAULT_VIDEO_SITE_COLOR,
  newVideoSiteId,
  parseVideoSites,
  type VideoSite,
} from "@/lib/videos";

/** The href a typed address parses to, or undefined when it is not http(s). */
function hrefOf(raw: string): string | undefined {
  try {
    const url = new URL(raw.trim());
    if (url.protocol === "http:" || url.protocol === "https:") return url.toString();
  } catch {
    // Not a URL at all.
  }
  return undefined;
}

/**
 * Settings → Videos: the family's streaming services, the whole list in
 * one place. Every service — a built-in or one of the family's own —
 * is edited the same way (its name and its address), deleted, or added,
 * and a reset brings the built-ins back. The list is edited here and
 * saved as one; what is written is the list run through the same parser
 * that reads it (lib/videos.ts), so what is stored is exactly what the
 * Videos page will show.
 */
export default function VideosSettingsPage() {
  const t = useTranslations("settings.videos");
  const { data: saved, isPending } = useSetting(SETTINGS_KEYS.videosServices, null);
  const update = useUpdateSetting<VideoSite[]>();
  const [sites, setSites] = useState<VideoSite[] | null>(null);
  const [addName, setAddName] = useState("");
  const [addUrl, setAddUrl] = useState("");

  useEffect(() => {
    if (saved !== undefined && sites === null) setSites(parseVideoSites(saved));
  }, [saved, sites]);

  const list = sites ?? [];

  function editSite(id: string, patch: Partial<VideoSite>) {
    setSites((prev) => (prev ?? []).map((s) => (s.id === id ? { ...s, ...patch } : s)));
  }

  function removeSite(id: string) {
    setSites((prev) => (prev ?? []).filter((s) => s.id !== id));
  }

  function addSite() {
    const name = addName.trim();
    const href = hrefOf(addUrl);
    if (name === "" || !href) {
      toast.error(t("invalidService"));
      return;
    }
    setSites((prev) => [
      ...(prev ?? []),
      { id: newVideoSiteId(prev ?? [], name), name, url: href, color: DEFAULT_VIDEO_SITE_COLOR },
    ]);
    setAddName("");
    setAddUrl("");
  }

  function resetSites() {
    setSites(DEFAULT_VIDEO_SITES.map((s) => ({ ...s })));
  }

  async function save() {
    // Every row is checked before anything is written: a name and an
    // http(s) address, as at add time — an edit cannot save a service
    // the parser would drop on the next read.
    for (const site of list) {
      if (site.name.trim() === "" || !hrefOf(site.url)) {
        toast.error(t("invalidService"));
        return;
      }
    }
    try {
      await update.mutateAsync({
        key: SETTINGS_KEYS.videosServices,
        value: parseVideoSites(list),
      });
      toast.success(t("saved"));
    } catch {
      toast.error(t("saveFailed"));
    }
  }

  return (
    <main id="main-content" className="min-h-page p-4 pt-16 md:p-8 md:pt-20 relative safe-area-inset">
      <div className="relative z-10 max-w-2xl mx-auto space-y-6">
        <PageHeader title={t("title")} icon={Clapperboard} />

        <p className="text-sm text-muted-foreground">{t("intro")}</p>

        <Card id="services" data-setting="services" className="p-6 space-y-4">
          <h3 className="font-medium">{t("servicesHeading")}</h3>
          {list.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("noServices")}</p>
          ) : (
            <div className="space-y-3">
              {list.map((site) => (
                <div key={site.id} className="space-y-3 rounded-md border border-border p-3">
                  <div className="flex items-center gap-3">
                    <span
                      className="flex size-9 shrink-0 items-center justify-center rounded-md text-base font-bold text-white"
                      style={{ backgroundColor: site.color }}
                      aria-hidden="true"
                    >
                      {site.name.charAt(0)}
                    </span>
                    <span className="truncate text-sm font-medium">{site.name}</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="ml-auto"
                      onClick={() => removeSite(site.id)}
                      aria-label={t("removeService", { name: site.name })}
                    >
                      <Trash2 className="size-4" aria-hidden="true" />
                    </Button>
                  </div>
                  <div>
                    <Label htmlFor={`videos-site-${site.id}-name`}>{t("nameLabel")}</Label>
                    <Input
                      id={`videos-site-${site.id}-name`}
                      value={site.name}
                      onChange={(e) => editSite(site.id, { name: e.target.value })}
                      className="mt-2"
                    />
                  </div>
                  <div>
                    <Label htmlFor={`videos-site-${site.id}-url`}>{t("urlLabel")}</Label>
                    <Input
                      id={`videos-site-${site.id}-url`}
                      value={site.url}
                      onChange={(e) => editSite(site.id, { url: e.target.value })}
                      inputMode="url"
                      className="mt-2"
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
          <div className="space-y-3 border-t border-border pt-4">
            <div>
              <Label htmlFor="videos-add-name">{t("nameLabel")}</Label>
              <Input
                id="videos-add-name"
                value={addName}
                onChange={(e) => setAddName(e.target.value)}
                className="mt-2"
              />
            </div>
            <div>
              <Label htmlFor="videos-add-url">{t("urlLabel")}</Label>
              <Input
                id="videos-add-url"
                value={addUrl}
                onChange={(e) => setAddUrl(e.target.value)}
                placeholder="https://"
                inputMode="url"
                className="mt-2"
              />
            </div>
            <Button variant="outline" onClick={addSite} disabled={sites === null}>
              <Plus className="size-4 mr-2" aria-hidden="true" />
              {t("addButton")}
            </Button>
          </div>
        </Card>

        <div className="flex gap-3">
          <Button variant="outline" onClick={resetSites} disabled={sites === null}>
            <RotateCcw className="size-4 mr-2" aria-hidden="true" />
            {t("resetButton")}
          </Button>
          <Button onClick={save} disabled={isPending || sites === null || update.isPending} className="flex-1">
            {t("saveButton")}
          </Button>
        </div>
      </div>
    </main>
  );
}

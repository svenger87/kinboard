"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Cake, Loader2, RefreshCw, AlertCircle } from "lucide-react";
import { toast } from "sonner";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { getGoogleAuthUrl, queryKeys } from "@/hooks";

interface ContactsInfo {
  connected: boolean;
  granted: boolean;
  settings: { enabled: boolean; group: string | null; group_name: string | null };
  state: {
    last_sync: string | null;
    error: "needs_scope" | "needs_reauth" | "group_missing" | "failed" | null;
    counts: { contacts: number; added: number; updated: number; adopted: number; detached: number; noBirthday: number } | null;
  };
  groups?: { resourceName: string; name: string; memberCount: number }[] | null;
  groups_error?: string | null;
}

/**
 * Settings → Google → "Birthdays from Google Contacts" (#625): a switch of
 * its own on the same Google connection, and the label whose birthdays are
 * kept in the family's list. A connection made before the sync existed has
 * no permission to read contacts; the card says so and connects once more,
 * asking Google for that one permission.
 */
export function GoogleContactsCard({ familyId, formatTime }: { familyId: string; formatTime: (iso?: string) => string }) {
  const t = useTranslations("settings.google.contacts");
  const queryClient = useQueryClient();
  const key = ["google-contacts", familyId];
  const { data, isLoading } = useQuery({
    queryKey: key,
    queryFn: async (): Promise<ContactsInfo> => {
      const res = await fetch("/api/google/contacts?groups=1");
      if (!res.ok) throw new Error(String(res.status));
      return res.json();
    },
  });
  const [busy, setBusy] = useState(false);

  const send = async (method: "PUT" | "POST", body?: unknown) => {
    setBusy(true);
    try {
      const res = await fetch("/api/google/contacts", {
        method,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const next = await res.json().catch(() => null);
      if (!res.ok || !next) throw new Error(next?.error ?? String(res.status));
      queryClient.setQueryData(key, (old: ContactsInfo | undefined) => ({ ...old, ...next }));
      const outcome = next.outcome as { status: string; counts?: { added: number; updated: number; adopted: number } } | null;
      if (outcome?.status === "synced" && outcome.counts) {
        toast.success(t("syncedToast", { added: outcome.counts.added, updated: outcome.counts.updated + outcome.counts.adopted }));
        await queryClient.invalidateQueries({ queryKey: queryKeys.birthdays(familyId) });
      }
    } catch {
      toast.error(t("saveFailed"));
    } finally {
      setBusy(false);
    }
  };

  const reconnect = () => {
    window.location.href = `${getGoogleAuthUrl(familyId)}&contacts=1`;
  };

  if (isLoading || !data) return null;
  const { granted, settings, state } = data;
  const groups = data.groups ?? [];
  // The last run's trouble, else why the labels couldn't be read just now.
  const known = ["needs_scope", "needs_reauth", "group_missing", "api_disabled", "failed"] as const;
  const groupsError = known.find((k) => k === data.groups_error) ?? null;
  const error = (state.error === "needs_scope" && granted ? null : state.error) ?? groupsError;

  return (
    <Card id="google-contacts" data-setting="google-contacts" className="p-4" data-testid="google-contacts-card">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Cake className="size-5 shrink-0 text-muted-foreground" />
          <div className="min-w-0">
            <p className="text-sm font-medium">{t("title")}</p>
            <p className="text-xs text-muted-foreground">{t("description")}</p>
          </div>
        </div>
        {granted && (
          <Switch
            aria-label={t("title")}
            data-testid="google-contacts-switch"
            checked={settings.enabled}
            disabled={busy || (!settings.enabled && !settings.group)}
            onCheckedChange={(enabled) => send("PUT", { ...settings, enabled })}
          />
        )}
      </div>

      {!granted ? (
        <div className="mt-3 pt-3 border-t border-border/50 space-y-3" data-testid="google-contacts-needs-scope">
          <p className="text-xs text-muted-foreground">{t("needsScope")}</p>
          <Button variant="outline" size="sm" onClick={reconnect}>
            {t("connectForContacts")}
          </Button>
        </div>
      ) : (
        <div className="mt-3 pt-3 border-t border-border/50 space-y-3">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <span className="text-xs text-muted-foreground">{t("labelHeading")}</span>
            <Select
              value={settings.group ?? undefined}
              disabled={busy || groups.length === 0}
              onValueChange={(group) =>
                send("PUT", { ...settings, group, group_name: groups.find((g) => g.resourceName === group)?.name ?? null })
              }
            >
              <SelectTrigger className="sm:w-64" data-testid="google-contacts-label" aria-label={t("labelHeading")}>
                <SelectValue placeholder={groups.length === 0 ? t("noLabels") : t("labelPlaceholder")}>
                  {settings.group_name ?? undefined}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {groups.map((g) => (
                  <SelectItem key={g.resourceName} value={g.resourceName}>
                    {t("labelOption", { name: g.name, count: g.memberCount })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <p className="text-xs text-muted-foreground">{t("rules")}</p>
          {settings.enabled && (
            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="text-muted-foreground" data-testid="google-contacts-status">
                {t("lastSync", { time: formatTime(state.last_sync ?? undefined) })}
                {state.counts && !error ? ` · ${t("counts", { birthdays: state.counts.contacts - state.counts.noBirthday })}` : ""}
              </span>
              <Button variant="outline" size="sm" onClick={() => send("POST")} disabled={busy} data-testid="google-contacts-sync">
                {busy ? <Loader2 className="size-4 mr-2 animate-spin" /> : <RefreshCw className="size-4 mr-2" />}
                {t("syncNow")}
              </Button>
            </div>
          )}
          {error && (
            <p className="text-xs text-destructive flex items-start gap-1.5" data-testid="google-contacts-error">
              <AlertCircle className="size-3.5 mt-0.5 shrink-0" />
              {t(`errors.${error}`)}
            </p>
          )}
        </div>
      )}
    </Card>
  );
}

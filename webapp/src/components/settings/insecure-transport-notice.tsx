"use client";

import { ShieldAlert } from "lucide-react";
import { useTranslations } from "next-intl";
import { useQuery } from "@tanstack/react-query";

/**
 * Settings, at the top: this page itself came over plain http from a public
 * address (lib/transport-guard.ts). Sign-ins and access tokens are refused
 * from there, and everything else travels readable; the fix is an https
 * reverse proxy. Asked of /api/setup/status, which answers about the
 * caller's own connection only.
 */
export function InsecureTransportNotice() {
  const t = useTranslations("settings.insecureTransport");
  const { data } = useQuery({
    queryKey: ["setup-status"],
    queryFn: async (): Promise<{ insecureWan?: boolean }> => {
      const r = await fetch("/api/setup/status");
      return r.ok ? r.json() : {};
    },
    staleTime: 5 * 60 * 1000,
  });
  if (!data?.insecureWan) return null;
  return (
    <div
      role="status"
      data-testid="insecure-transport-notice"
      className="mb-4 flex items-start gap-3 rounded-2xl border border-destructive/40 bg-destructive/10 px-4 py-3"
    >
      <ShieldAlert className="mt-0.5 size-5 shrink-0 text-destructive" strokeWidth={1.75} aria-hidden="true" />
      <div className="min-w-0 space-y-1">
        <p className="text-sm font-medium">{t("title")}</p>
        <p className="text-xs text-muted-foreground">{t("body")}</p>
      </div>
    </div>
  );
}

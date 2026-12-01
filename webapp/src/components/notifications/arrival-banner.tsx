"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Bell, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useScreenDisplayPolicy } from "@/components/desktop-bridge-provider";
import { useDeviceNotifications, useMarkNotificationsRead } from "@/hooks/use-device-notifications";
import { useFamilyStore } from "@/stores/family-store";
import {
  BANNER_SHOW_MS, bannerAllowed, bannerCandidates, isNight, rememberShown, type AreaNotification,
} from "@/lib/notifications/area";
import { safeDesktopPath } from "@/lib/notifications/desktop";
import { useIsWallScreen } from "./notification-bell";
import { NotificationTime } from "./notification-list";

const SHOWN_KEY = "tiedenwerk-notification-banners";

function readShown(deviceId: string): string[] {
  try {
    const raw = localStorage.getItem(`${SHOWN_KEY}:${deviceId}`);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function writeShown(deviceId: string, ids: string[]) {
  try {
    localStorage.setItem(`${SHOWN_KEY}:${deviceId}`, JSON.stringify(ids));
  } catch {
    // Storage blocked: a banner may come again after a reload, the lesser harm.
  }
}

/** Whether the screensaver covers the page (providers.tsx marks <html> with it). */
function useScreensaverShowing(): boolean {
  const [showing, setShowing] = useState(false);
  useEffect(() => {
    const el = document.documentElement;
    const read = () => setShowing(el.getAttribute("data-screensaver") === "true");
    read();
    const mo = new MutationObserver(read);
    mo.observe(el, { attributes: true, attributeFilter: ["data-screensaver"] });
    return () => mo.disconnect();
  }, []);
  return showing;
}

function usePageVisible(): boolean {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const read = () => setVisible(document.visibilityState !== "hidden");
    read();
    document.addEventListener("visibilitychange", read);
    return () => document.removeEventListener("visibilitychange", read);
  }, []);
  return visible;
}

/** A clock that moves once a minute, for the night window. */
function useMinute(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

/**
 * A wall screen's banner when a notification for it arrives (RFC-026 §5.1):
 * on Home, in the notices that leave by themselves, for 20 seconds. Only on
 * a wall screen (a phone or a PC shows the system's own), only while the
 * screen is awake: not behind the screensaver, not in the screen's night,
 * not while the page is hidden. One that arrived behind the screensaver
 * waits for someone to wake the screen, for an hour at most (§5.4). Each is
 * bannered once per screen; reading is left to a tap.
 */
export function NotificationArrivalBanner() {
  const t = useTranslations("notificationArea");
  const router = useRouter();
  const pathname = usePathname();
  const deviceId = useFamilyStore((s) => s.device?.id ?? "");
  const wall = useIsWallScreen();
  const { rows } = useDeviceNotifications();
  const mark = useMarkNotificationsRead();
  const policy = useScreenDisplayPolicy();
  const screensaver = useScreensaverShowing();
  const visible = usePageVisible();
  const minute = useMinute();
  const [current, setCurrent] = useState<AreaNotification[] | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Until the screen's display rules have loaded it may be night: wait for
  // them rather than show a banner and take it back a moment later.
  const night = useMemo(() => policy === null || isNight(policy, new Date(minute)), [policy, minute]);
  const allowed = bannerAllowed({ kiosk: wall, onHome: pathname === "/", visible, screensaver, night });

  useEffect(() => {
    if (!allowed) {
      setCurrent(null);
      return;
    }
    if (current || !deviceId) return;
    const shown = readShown(deviceId);
    const next = bannerCandidates(rows, new Set(shown), Date.now());
    if (next.length === 0) return;
    writeShown(deviceId, rememberShown(shown, next.map((n) => n.id)));
    setCurrent(next);
  }, [allowed, rows, current, deviceId]);

  useEffect(() => {
    if (!current) return;
    timer.current = setTimeout(() => setCurrent(null), BANNER_SHOW_MS);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [current]);

  if (!current || current.length === 0) return null;
  const [first, ...rest] = current;

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="notification-banner"
      className="flex items-center gap-3 rounded-2xl border border-primary/25 bg-card px-4 py-3 elev-sm"
    >
      <button
        type="button"
        className="flex min-h-[48px] min-w-0 flex-1 items-center gap-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-xl"
        onClick={() => {
          mark.mutate(first.id);
          setCurrent(null);
          router.push(safeDesktopPath(first.url));
        }}
      >
        <span className="icon-badge shrink-0">
          <Bell className="size-5" strokeWidth={1.75} aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate font-semibold leading-snug">{first.title}</span>
          {first.body && <span className="block truncate text-sm text-muted-foreground">{first.body}</span>}
        </span>
        <span className="hidden shrink-0 flex-col items-end text-xs text-muted-foreground sm:flex">
          <NotificationTime at={first.created_at} />
          {rest.length > 0 && <span className="font-medium text-primary">{t("bannerMore", { count: rest.length })}</span>}
        </span>
      </button>
      <Button
        variant="ghost"
        size="icon"
        className="size-12 shrink-0"
        aria-label={t("bannerClose")}
        onClick={() => setCurrent(null)}
      >
        <X className="size-5" aria-hidden="true" />
      </Button>
    </div>
  );
}

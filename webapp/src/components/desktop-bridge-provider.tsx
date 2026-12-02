"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { useLayoutDefaults, useLayouts, useOwnDeviceLayout } from "@/hooks/use-layouts";
import { useViewport } from "@/hooks/use-active-layout";
import { useFamilyTimeZone } from "@/hooks/use-creature-mood";
import { useScreensaverSettings } from "@/hooks/use-screensaver-settings";
import { useSetting } from "@/hooks/use-supabase-queries";
import { DESKTOP_OPEN_EVENT, desktopBridge, layoutSizeToMatch, type LayoutSize } from "@/lib/desktop-bridge";
import { safeDesktopPath } from "@/lib/notifications/desktop";
import { displayPolicyFor, samePolicy, type DisplayPolicy } from "@/lib/desktop-display-policy";
import { readBedtime } from "@/lib/creature-mood";
import { resolveLayout } from "@/lib/layouts/resolve";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import { useFamilyStore } from "@/stores/family-store";

const CAGE_NOTE_KEY = "tiedenwerk-desktop-kiosk-note";
/** Someone at this PC said no to becoming a wall screen (RFC-025 §4). */
const DECLINED_KEY = "tiedenwerk-desktop-kiosk-declined";

function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function store(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage blocked: the app asks again, the lesser harm.
  }
}

/** Keeps the native window in step with this device's live wall-screen flag. */
export function DesktopBridgeProvider() {
  const t = useTranslations("settings");
  const device = useFamilyStore((state) => state.device);
  const deviceId = device?.id;
  const own = useOwnDeviceLayout();
  // Wait for the live device row before changing the native window. A stale
  // store value can otherwise briefly undo a restored kiosk window on startup.
  const isKiosk = own.data?.isKiosk ?? (own.isError ? device?.is_kiosk : undefined);

  useEffect(() => {
    const bridge = desktopBridge();
    if (!bridge || !deviceId || isKiosk === undefined) return;
    // A "no" at the PC holds until the flag is switched off (and on again),
    // instead of the question coming back on every page load.
    if (!isKiosk) store(DECLINED_KEY, null);
    else if (stored(DECLINED_KEY) === deviceId) return;
    bridge.setMode(isKiosk ? "kiosk" : "window").catch((error: unknown) => {
      if (String(error) === "declined") {
        store(DECLINED_KEY, deviceId);
        return;
      }
      // RFC-025 §2.11: on Linux outside Cage the app stays a window and says
      // so once per device, not on every load.
      if (String(error) === "kiosk-needs-cage") {
        if (stored(CAGE_NOTE_KEY) === deviceId) return;
        store(CAGE_NOTE_KEY, deviceId);
        toast.info(t("desktopKioskNeedsCage"), { duration: 12000 });
      } else {
        console.error("desktop setMode:", error);
      }
    });
  }, [deviceId, isKiosk, t]);

  // Only in the app: in a browser the queries below would be for nothing.
  // Read after hydration, so the server's render and the first client one agree.
  const [inApp, setInApp] = useState(false);
  useEffect(() => setInApp(desktopBridge() !== null), []);

  return inApp && deviceId ? <WallScreenChain /> : null;
}

/** The app's half of the wall-screen chain: the display rules and the layout's size. */
function WallScreenChain() {
  useDisplayPolicy();
  useMatchLayout();
  useNotificationClicks();
  return null;
}

/**
 * System notifications (RFC-025 §14): a click opens its page here, without
 * reloading the dashboard, and the app gets the words for its tray in the
 * family's language. Whether notifications are on is Settings' business
 * (hooks/use-desktop-notifications.ts).
 */
function useNotificationClicks() {
  const t = useTranslations("settings.notifications");
  const router = useRouter();
  const open = t("desktopTrayOpen");
  const quit = t("desktopTrayQuit");
  const background = t("desktopBackgroundToast");

  useEffect(() => {
    const bridge = desktopBridge();
    if (!bridge || typeof bridge.notifications !== "function") return;
    bridge.notifications({ texts: { open, quit, background } }).catch((error: unknown) => {
      console.error("desktop notifications:", error);
    });
  }, [open, quit, background]);

  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (typeof detail !== "string") return;
      event.preventDefault();
      router.push(safeDesktopPath(detail));
    };
    window.addEventListener(DESKTOP_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(DESKTOP_OPEN_EVENT, onOpen);
  }, [router]);
}

/**
 * This screen's display rules (RFC-025 §7.2) as the app is handed them, or
 * null until every input has loaded. Also what the notification area's
 * banner reads, so it keeps quiet in the screen's night (RFC-026 §5.4).
 */
export function useScreenDisplayPolicy(): DisplayPolicy | null {
  const own = useOwnDeviceLayout();
  const saver = useScreensaverSettings();
  const bedtime = useSetting<unknown>(SETTINGS_KEYS.creatureBedtime, null, { refetchInterval: 60_000 });
  const timeZone = useFamilyTimeZone();

  return useMemo((): DisplayPolicy | null => {
    if (!own.data || saver.isLoading || bedtime.isLoading || !timeZone) return null;
    return displayPolicyFor({
      stored: own.data.displayPolicy,
      screensaverNight: saver.settings.night,
      bedtime: readBedtime(bedtime.data),
      timeZone,
      hasPresenceSensor: own.data.hasPresenceSensor,
    });
  }, [own.data, saver.isLoading, saver.settings.night, bedtime.isLoading, bedtime.data, timeZone]);
}

/**
 * Hands the app this device's display rules (RFC-025 §7.2): on every page
 * load and whenever they change (Settings -> Devices, the family's bedtime,
 * the screensaver's night switch, the presence switch, the time zone). Only
 * once every input has loaded, so the app never gets a guess first, and only
 * from an app build that has the method.
 */
function useDisplayPolicy() {
  const policy = useScreenDisplayPolicy();
  const sent = useRef<DisplayPolicy | null>(null);

  useEffect(() => {
    const bridge = desktopBridge();
    if (!policy || !bridge || typeof bridge.displayPolicy !== "function") return;
    if (samePolicy(sent.current, policy)) return;
    sent.current = policy;
    bridge.displayPolicy(policy).catch((error: unknown) => {
      sent.current = null; // try again on the next change
      console.error("desktop displayPolicy:", error);
    });
  }, [policy]);
}

/**
 * Tells the app the design size of the layout this screen runs, so it can
 * zoom the page to fit that layout whole (RFC-025 §5.2); null with the
 * built-in screens. The same resolution as the screensaver and the designed
 * Home (resolveLayout: the device's own layout, else on a wall screen the
 * family's default for the way it is turned). A zoom keeps the page's
 * orientation, so the answer does not change under the zoom it causes. The
 * app decides whether to apply it (by default on a wall screen only).
 */
function useMatchLayout() {
  const own = useOwnDeviceLayout();
  const layouts = useLayouts();
  const defaults = useLayoutDefaults();
  const viewport = useViewport();
  const sent = useRef<{ size: LayoutSize | null } | null>(null);

  const ready = !!own.data && !!layouts.data && !!defaults.data && !!viewport;
  const size = useMemo((): LayoutSize | null => {
    if (!own.data || !layouts.data || !defaults.data || !viewport) return null;
    const layout = resolveLayout({
      device: { id: own.data.id, is_kiosk: own.data.isKiosk, layout_id: own.data.layoutId },
      layouts: layouts.data,
      defaults: defaults.data,
      viewport,
    });
    return layoutSizeToMatch(layout);
  }, [own.data, layouts.data, defaults.data, viewport]);

  useEffect(() => {
    const bridge = desktopBridge();
    if (!ready || !bridge || typeof bridge.matchLayout !== "function") return;
    const last = sent.current;
    if (last && last.size?.width === size?.width && last.size?.height === size?.height) return;
    sent.current = { size };
    bridge.matchLayout(size).catch((error: unknown) => {
      sent.current = null;
      console.error("desktop matchLayout:", error);
    });
  }, [ready, size]);
}

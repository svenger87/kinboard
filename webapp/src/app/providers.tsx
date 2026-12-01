"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "next-themes";
import { useState, useEffect, type ReactNode } from "react";
import { Toaster } from "sonner";
import { AnimatePresence } from "framer-motion";
import { useRealtimeSync, useIdleTimeout } from "@/hooks";
import { useReturnToDashboard } from "@/hooks/use-return-to-dashboard";
import { useIsHandheld } from "@/hooks/use-is-handheld";
import { useScreensaverSettings } from "@/hooks/use-screensaver-settings";
import { usePresence } from "@/hooks/use-presence";
import { useRingingTimer } from "@/hooks/use-timers";
import { useTakeoverMessage } from "@/hooks/use-messages";
import { useCameraTakeover } from "@/hooks/use-camera-takeover";
import { CameraTakeover } from "@/components/camera-takeover";
import { useCameras } from "@/hooks/use-cameras";
import { takeoverCamera } from "@/lib/camera-takeover";
import { useFamilyStore } from "@/stores/family-store";
import { Screensaver } from "@/components/screensaver";
import { useLayoutDefaults, useLayouts, useOwnDeviceLayout } from "@/hooks/use-layouts";
import { AuthGuard } from "@/components/auth-guard";
import { clearUnlock, isSettingsPath } from "@/lib/pin-session";
import { PWAProvider } from "@/components/pwa-provider";
import { KioskProvider } from "@/components/kiosk-provider";
import { MotionProvider } from "@/components/motion-provider";
import { TimerAlarm } from "@/components/timer-alarm";
import { ThemeSettingsProvider } from "@/components/theme-settings-provider";
import { usePathname } from "next/navigation";
import { ShellChrome } from "@/components/shell-chrome";
import { RealtimeStatusPill } from "@/components/realtime-status-pill";
import { WhatsNewNotice } from "@/components/whats-new-notice";
import { PageShell } from "@/components/page-shell";
import { ErrorBoundary } from "@/components/error-boundary";
import { KeyboardShortcutsDialog } from "@/components/keyboard-shortcuts-dialog";
import { isScreensaverSkipPath } from "@/lib/constants";
import { previewLayoutOf, screensaverAllowed, SCREENSAVER_PREVIEW_EVENT, wakesScreen, type PreviewLayout } from "@/lib/screensaver-gate";
import { promptShownOn } from "@/lib/home/action-prompt";
import { usePendingAssistantActions } from "@/hooks/use-assistant-actions";
import { useAssistantActionNotices } from "@/stores/assistant-action-notices";
import { AssistantActionPrompt } from "@/components/assistant-action-prompt";
import { DesktopBridgeProvider } from "@/components/desktop-bridge-provider";

// Helper functions for cookie migration
function getCookie(name: string): string | null {
  if (typeof document === "undefined") return null;
  const match = document.cookie.match(new RegExp("(^| )" + name + "=([^;]+)"));
  return match ? decodeURIComponent(match[2]) : null;
}

function setCookie(name: string, value: string, days: number = 365): void {
  if (typeof document === "undefined") return;
  const expires = new Date();
  expires.setTime(expires.getTime() + days * 24 * 60 * 60 * 1000);
  document.cookie = `${name}=${encodeURIComponent(value)};expires=${expires.toUTCString()};path=/;SameSite=Lax`;
}

// Migrate localStorage to cookies for cross-PWA sharing
function useMigrateStorage() {
  useEffect(() => {
    const STORAGE_KEY = "family-calendar-storage";
    const MIGRATION_KEY = "family-calendar-migrated-to-cookies";

    // Only migrate once
    if (typeof window === "undefined") return;
    if (localStorage.getItem(MIGRATION_KEY)) return;

    // Check if there's data in localStorage but not in cookies
    const localData = localStorage.getItem(STORAGE_KEY);
    const cookieData = getCookie(STORAGE_KEY);

    if (localData && !cookieData) {
      // Migrate localStorage to cookies
      setCookie(STORAGE_KEY, localData);
      console.log("Migrated family-calendar storage from localStorage to cookies");
    }

    // Mark migration as complete
    localStorage.setItem(MIGRATION_KEY, "true");
  }, []);
}

// Component to enable realtime subscriptions
function RealtimeProvider({ children }: { children: ReactNode }) {
  useRealtimeSync();
  return <>{children}</>;
}

// Component to handle storage migration
function StorageMigration({ children }: { children: ReactNode }) {
  useMigrateStorage();
  return <>{children}</>;
}

/*
  Ends a settings unlock the moment the board leaves Settings.

  This cannot live in `PinGuard`: the guard is rendered by the settings layout,
  so it has already unmounted by the time the path changes and never observes
  the transition. Clearing from its unmount cleanup would work in production and
  misfire in development, where StrictMode mounts, unmounts and remounts — the
  unlock would be dropped immediately after being granted.

  This component is mounted for the life of the app, so it sees the path both
  before and after. It runs on every route change and does nothing on the ones
  that stay inside Settings, so moving between sub-pages does not re-prompt.
*/
function SettingsUnlockReaper() {
  const pathname = usePathname();
  useEffect(() => {
    if (!isSettingsPath(pathname)) clearUnlock();
  }, [pathname]);
  return null;
}

// Global screensaver - activates on idle on any page (except join/shopping)
/**
 * Keeps the three queries a screensaver resolves its layout from loaded while
 * the screen is awake, so an activation finds them answered: the screensaver
 * is mounted only while idle, and starting them then left a moment in which a
 * kiosk with a layout had nothing to draw (and, before that was gated, drew
 * the built-in screensaver first). Three small rows, kept fresh by the change
 * feed.
 */
function LayoutQueriesWarm() {
  useLayouts();
  useLayoutDefaults();
  useOwnDeviceLayout();
  return null;
}

function ScreensaverProvider({ children }: { children: ReactNode }) {
  // `presenceControlMode` is deliberately not read here. Its other value,
  // 'display_power', would mean cutting power to the panel — which no browser
  // API can do (Wake Lock keeps a screen awake, it cannot sleep one), and
  // which the kiosk's own presence-sensor service already handles over D-Bus
  // on its own timer. The settings page now says so rather than offering a
  // choice that lands nowhere; see types/screensaver.ts for the full note.
  const { screensaverTimeout, presenceTimeout } = useScreensaverSettings();
  const { device } = useFamilyStore();
  const hasPresenceSensor = device?.has_presence_sensor ?? false;
  const presence = usePresence(3000);
  const pathname = usePathname();
  // An assistant waiting for someone to allow a door or an alarm (RFC-011
  // §4.3). Not on /join: no session there, and it would poll into 401s.
  const pendingAssistantActions = usePendingAssistantActions(promptShownOn(pathname, !!device)).length;
  // …and the outcome of one that was allowed, until someone has read it.
  const assistantActionNotices = useAssistantActionNotices((s) => s.notices.length);

  const timeoutMs = screensaverTimeout > 0 ? screensaverTimeout * 1000 : Infinity;
  const presenceTimeoutMs = presenceTimeout * 1000;

  const { isIdle } = useIdleTimeout({
    timeout: timeoutMs,
    presenceDetected: presence.detected,
    presenceEnabled: hasPresenceSensor && !presence.stale,
    presenceTimeout: presenceTimeoutMs,
  });

  // A preview asked for from Settings -> Screensaver: show the
  // screensaver now instead of after the idle timeout. It bypasses the
  // gate below on purpose — a person standing at this screen asked to
  // see it, on whatever page and whatever screen this is — and it ends
  // at the next touch or key, the way waking from the real one does.
  // The layout editor's preview brings the layout it is editing along.
  const [preview, setPreview] = useState<false | { layout: PreviewLayout | null }>(false);
  useEffect(() => {
    const onPreview = (e: Event) => setPreview({ layout: previewLayoutOf(e) });
    window.addEventListener(SCREENSAVER_PREVIEW_EVENT, onPreview);
    return () => window.removeEventListener(SCREENSAVER_PREVIEW_EVENT, onPreview);
  }, []);
  useEffect(() => {
    if (!preview) return;
    // Ends the way waking from the real one does: not on a news item, a creature, or with a modal open.
    const end = (e: Event) => {
      if (wakesScreen(e)) setPreview(false);
    };
    const events = ["pointerdown", "keydown", "touchstart"];
    events.forEach((event) => window.addEventListener(event, end, { passive: true }));
    return () => {
      events.forEach((event) => window.removeEventListener(event, end));
    };
  }, [preview]);

  // Which routes skip the screensaver. This read window.location.pathname once
  // in a mount-only effect, so it never updated on a client-side navigation —
  // whatever route happened to load first decided it for the whole session.
  // usePathname re-renders on every navigation, which is the point.
  // A wall panel left on a sub-page finds its own way home. Kiosk only: a
  // phone is somebody's own screen, and pulling it back mid-read is hostile.
  // Paused while an assistant request waits, so a panel never walks away
  // from somebody typing the PIN.
  useReturnToDashboard({ enabled: (device?.is_kiosk ?? false) && pendingAssistantActions === 0 });

  const skipScreensaver = isScreensaverSkipPath(pathname);

  // The screensaver is a wall-display feature: a full-bleed photo canvas
  // with an overlaid clock and widgets, laid out for a landscape panel.
  // On a phone it renders distorted, and it has no purpose there anyway —
  // a phone locks itself and lives in a pocket. So it simply doesn't
  // activate on handheld-width screens.
  //
  // `is_kiosk` overrides the check: a device explicitly configured as a
  // kiosk should keep its screensaver even on a small panel, which is the
  // one case where a narrow viewport really is a permanent display.
  const isHandheld = useIsHandheld();
  const suppressForViewport = isHandheld && !(device?.is_kiosk ?? false);

  // The idle timer is right about idleness and wrong about what idleness
  // means while an alarm is going: every preset (3-15 min) outlasts the
  // default 120s screensaver timeout, so the ordinary case was tap a preset,
  // walk away, and have the alarm ring behind a photo slideshow nobody sees.
  // A ringing timer holds the screensaver off until it's dismissed.
  const ringingTimer = useRingingTimer();
  // The screensaver is right about idleness and wrong about what idleness
  // means while somebody is being told something. A message arrives precisely
  // when nobody is standing at the board, so without this it is delivered
  // underneath a photo slideshow — which is how the timer alarm shipped until
  // the whole-branch review caught it.
  const takeoverMessage = useTakeoverMessage();
  // A camera put on the wall because the doorbell rang (#335). Like a
  // message, it arrives precisely when nobody is at the board, so it holds
  // the screensaver off; and it sits above the page, wherever the screen is.
  // Closing it is this screen's business: the next call (a new start) shows
  // again.
  const cameraTakeover = useCameraTakeover();
  const [closedCameraStart, setClosedCameraStart] = useState<string | null>(null);
  const shownTakeover =
    cameraTakeover && cameraTakeover.started_at !== closedCameraStart ? cameraTakeover : null;
  // The camera it names, if it is still set up and enabled. Only that holds
  // the screensaver: a takeover for a camera removed since the call puts
  // nothing on screen, so it must not keep the screen awake either. The
  // camera list is only fetched while there is a takeover to resolve.
  const { cameras } = useCameras({ enabled: !!shownTakeover });
  const shownCamera = takeoverCamera(shownTakeover, cameras);

  // Hide nav bars during screensaver to save GPU (backdrop-blur is expensive on ARM)
  // And an assistant request waiting for a person must not sit under it either.
  const showScreensaver = !!preview || screensaverAllowed({
    isIdle,
    skipPath: skipScreensaver,
    handheld: suppressForViewport,
    ringingTimer: !!ringingTimer,
    takeoverMessage: !!takeoverMessage,
    pendingAssistantActions,
    assistantActionNotices,
    cameraTakeover: !!shownCamera,
  });
  useEffect(() => {
    if (showScreensaver) {
      document.documentElement.setAttribute("data-screensaver", "true");
    } else {
      document.documentElement.removeAttribute("data-screensaver");
    }
    return () => document.documentElement.removeAttribute("data-screensaver");
  }, [showScreensaver]);

  return (
    <>
      {children}
      {device && screensaverTimeout > 0 && <LayoutQueriesWarm />}
      {promptShownOn(pathname, !!device) && <AssistantActionPrompt />}
      {shownTakeover && shownCamera && (
        <CameraTakeover
          camera={shownCamera}
          onClose={() => setClosedCameraStart(shownTakeover.started_at)}
        />
      )}
      <AnimatePresence>
        {showScreensaver && <Screensaver key="screensaver" previewLayout={preview ? preview.layout : null} />}
      </AnimatePresence>
    </>
  );
}

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 60 * 1000, // 1 minute
            gcTime: 5 * 60 * 1000, // Garbage collect after 5 min
            refetchOnWindowFocus: true,
          },
        },
      })
  );

  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider
        attribute="class"
        defaultTheme="dark"
        enableSystem
        disableTransitionOnChange
      >
        <MotionProvider>
          <Toaster position="bottom-right" richColors />
          <WhatsNewNotice />
          <SettingsUnlockReaper />
          <StorageMigration>
            <AuthGuard>
              <DesktopBridgeProvider />
              <ThemeSettingsProvider>
                <KioskProvider>
                  <PWAProvider>
                    <RealtimeProvider>
                      <ErrorBoundary>
                        <ScreensaverProvider>
                          <PageShell>
                            {children}
                          </PageShell>
                          <ShellChrome />
                          <RealtimeStatusPill />
                          <TimerAlarm />
                          <KeyboardShortcutsDialog />
                        </ScreensaverProvider>
                      </ErrorBoundary>
                    </RealtimeProvider>
                  </PWAProvider>
                </KioskProvider>
              </ThemeSettingsProvider>
            </AuthGuard>
          </StorageMigration>
        </MotionProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}

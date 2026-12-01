import { useCallback, useEffect, useState } from "react";
import { desktopBridge, type DesktopNotificationsState } from "@/lib/desktop-bridge";

/**
 * Settings -> Notifications inside the desktop app (RFC-025 §14). The same
 * switch and the same event choices as web push, but the app shows the
 * notifications itself: no service worker, no push service, no browser
 * permission. `available` is false in a browser and in an app build without
 * notifications, where the page falls back to web push.
 */
export interface DesktopNotifications {
  available: boolean;
  isSubscribed: boolean;
  isLoading: boolean;
  error: string | null;
  background: DesktopNotificationsState["background"];
  subscribe: () => Promise<boolean>;
  unsubscribe: () => Promise<boolean>;
}

async function serverState(method: "GET" | "PUT" | "DELETE"): Promise<boolean> {
  const response = await fetch("/api/desktop/notifications", { method, cache: "no-store" });
  if (!response.ok) throw new Error(`desktop notifications: ${response.status}`);
  const body = (await response.json()) as { enabled?: boolean };
  return body.enabled === true;
}

export function useDesktopNotifications(failedMessage: string): DesktopNotifications {
  const [available, setAvailable] = useState(false);
  const [isSubscribed, setSubscribed] = useState(false);
  const [isLoading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [background, setBackground] = useState<DesktopNotificationsState["background"]>("none");

  useEffect(() => {
    const bridge = desktopBridge();
    if (!bridge || typeof bridge.notifications !== "function") {
      setLoading(false);
      return;
    }
    setAvailable(true);
    let cancelled = false;
    serverState("GET")
      .then(async (enabled) => {
        if (cancelled) return;
        setSubscribed(enabled);
        // The app follows the server's word, also after a reinstall.
        const state = await bridge.notifications!({ enabled });
        if (!cancelled) setBackground(state.background);
      })
      .catch((err) => {
        console.error("[DesktopNotifications]", err);
        if (!cancelled) setError(failedMessage);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [failedMessage]);

  const set = useCallback(
    async (on: boolean) => {
      const bridge = desktopBridge();
      if (!bridge || typeof bridge.notifications !== "function") return false;
      setLoading(true);
      setError(null);
      try {
        const enabled = await serverState(on ? "PUT" : "DELETE");
        setSubscribed(enabled);
        const state = await bridge.notifications({ enabled });
        setBackground(state.background);
        return true;
      } catch (err) {
        console.error("[DesktopNotifications]", err);
        setError(failedMessage);
        return false;
      } finally {
        setLoading(false);
      }
    },
    [failedMessage],
  );

  return {
    available,
    isSubscribed,
    isLoading,
    error,
    background,
    subscribe: useCallback(() => set(true), [set]),
    unsubscribe: useCallback(() => set(false), [set]),
  };
}

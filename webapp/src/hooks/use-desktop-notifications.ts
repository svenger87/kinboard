import { useCallback, useEffect, useState } from "react";
import {
  desktopBridge,
  refusedBySystem,
  type DesktopBridge,
  type DesktopNotificationPermission,
  type DesktopNotificationsState,
} from "@/lib/desktop-bridge";

/**
 * Settings -> Notifications inside the desktop app (RFC-025 §14). The same
 * switch and the same event choices as web push, but the app shows the
 * notifications itself: no service worker, no push service, no browser
 * permission. `available` is false in a browser and in an app build without
 * notifications, where the page falls back to web push.
 *
 * macOS is the exception: it asks the user once whether the app may show
 * notifications. `systemPermission` is its answer; on a refusal the switch
 * goes back off and Settings says why.
 */
export interface DesktopNotifications {
  available: boolean;
  isSubscribed: boolean;
  isLoading: boolean;
  error: string | null;
  background: DesktopNotificationsState["background"];
  systemPermission: DesktopNotificationPermission | null;
  subscribe: () => Promise<boolean>;
  unsubscribe: () => Promise<boolean>;
}

async function serverState(method: "GET" | "PUT" | "DELETE"): Promise<boolean> {
  const response = await fetch("/api/desktop/notifications", { method, cache: "no-store" });
  if (!response.ok) throw new Error(`desktop notifications: ${response.status}`);
  const body = (await response.json()) as { enabled?: boolean };
  return body.enabled === true;
}

/**
 * Tells the app, and turns this device's switch back off if the system
 * refused (macOS): the server would queue notifications nobody sees.
 */
async function apply(
  bridge: DesktopBridge,
  enabled: boolean,
): Promise<{ enabled: boolean; state: DesktopNotificationsState }> {
  const state = await bridge.notifications!({ enabled });
  if (!refusedBySystem(state)) return { enabled, state };
  const off = await serverState("DELETE");
  const after = await bridge.notifications!({ enabled: off });
  return { enabled: off, state: { ...after, permission: state.permission } };
}

export function useDesktopNotifications(failedMessage: string): DesktopNotifications {
  const [available, setAvailable] = useState(false);
  const [isSubscribed, setSubscribed] = useState(false);
  const [isLoading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [background, setBackground] = useState<DesktopNotificationsState["background"]>("none");
  const [systemPermission, setSystemPermission] = useState<DesktopNotificationPermission | null>(null);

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
        const result = await apply(bridge, enabled);
        if (cancelled) return;
        setSubscribed(result.enabled);
        setBackground(result.state.background);
        setSystemPermission(result.state.permission ?? null);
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
        const result = await apply(bridge, enabled);
        setSubscribed(result.enabled);
        setBackground(result.state.background);
        setSystemPermission(result.state.permission ?? null);
        return result.enabled === on;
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
    systemPermission,
    subscribe: useCallback(() => set(true), [set]),
    unsubscribe: useCallback(() => set(false), [set]),
  };
}

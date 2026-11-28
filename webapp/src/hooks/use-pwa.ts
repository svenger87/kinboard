"use client";

import { useState, useEffect, useCallback } from "react";
import { reloadOntoWaitingWorker } from "@/lib/stale-bundle";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let unavailableNoted = false;

/**
 * Say once per page load that the app runs without a service worker, and why.
 * Info, not an error: nothing is broken, the page just isn't installable or
 * cached offline. Once, because the hook mounts again on client navigations.
 */
function noteServiceWorkerUnavailable(reason: unknown): void {
  if (unavailableNoted) return;
  unavailableNoted = true;
  const why = reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);
  console.info(`[PWA] Running without a service worker (${why})`);
}

/**
 * Hook for PWA service worker registration
 */
export function useServiceWorker() {
  const [isRegistered, setIsRegistered] = useState(false);
  const [isUpdateAvailable, setIsUpdateAvailable] = useState(false);
  const [registration, setRegistration] = useState<ServiceWorkerRegistration | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const container = "serviceWorker" in navigator ? navigator.serviceWorker : undefined;
    if (!container || typeof container.register !== "function") {
      noteServiceWorkerUnavailable("not supported by this browser");
      return;
    }

    const registerSW = async () => {
      // No service worker is a normal way for this app to run: plain http on
      // a LAN address, a self-signed certificate, a privacy mode, a test
      // browser that blocks workers. register() then rejects, or (Playwright's
      // block) resolves to nothing. Either way the app works without one, so
      // it is noted once, not logged as an error on every page.
      let reg: ServiceWorkerRegistration | undefined;
      try {
        reg = await container.register("/sw.js", { scope: "/" });
      } catch (error) {
        noteServiceWorkerUnavailable(error);
        return;
      }
      if (!reg) {
        noteServiceWorkerUnavailable("register() returned no registration");
        return;
      }

      // From here a registration exists, so anything that goes wrong is a
      // real fault and stays an error.
      try {
        setRegistration(reg);
        setIsRegistered(true);
        console.log("[PWA] Service worker registered");

        // A worker can already be waiting when the page loads — the
        // update was found during a previous visit and never applied.
        // `updatefound` won't fire again for it, so without this the
        // prompt never appears and the instance sits on the old build.
        if (reg.waiting && container.controller) {
          setIsUpdateAvailable(true);
        }

        // Check for updates
        const watched = reg;
        watched.addEventListener("updatefound", () => {
          const newWorker = watched.installing;
          if (newWorker) {
            newWorker.addEventListener("statechange", () => {
              if (newWorker.state === "installed" && container.controller) {
                setIsUpdateAvailable(true);
                console.log("[PWA] New version available");
              }
            });
          }
        });
      } catch (error) {
        console.error("[PWA] Service worker setup failed:", error);
      }
    };

    void registerSW();
  }, []);

  const updateServiceWorker = useCallback(() => {
    const waiting = registration?.waiting;
    if (!waiting) {
      // Nothing is waiting — either there is no update, or the page has
      // been open long enough that the worker already took over. Reload
      // anyway rather than leaving the button inert, which is what it
      // used to be: install() called skipWaiting(), so `waiting` was
      // always null and this whole function was a no-op.
      window.location.reload();
      return;
    }

    // Reload once the new worker is actually in control, with a fallback if
    // activation never completes (shared with the stale-bundle recovery).
    reloadOntoWaitingWorker(waiting);
  }, [registration]);

  return { isRegistered, isUpdateAvailable, updateServiceWorker };
}

/**
 * Hook for PWA install prompt
 */
export function useInstallPrompt() {
  const [isInstallable, setIsInstallable] = useState(false);
  const [isInstalled, setIsInstalled] = useState(false);
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;

    // Check if already installed
    const isStandalone =
      window.matchMedia("(display-mode: standalone)").matches ||
      (window.navigator as Navigator & { standalone?: boolean }).standalone === true;

    if (isStandalone) {
      setIsInstalled(true);
      return;
    }

    // Listen for install prompt
    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
      setIsInstallable(true);
      console.log("[PWA] Install prompt available");
    };

    // Listen for successful install
    const handleAppInstalled = () => {
      setIsInstalled(true);
      setIsInstallable(false);
      setDeferredPrompt(null);
      console.log("[PWA] App installed");
    };

    window.addEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
    window.addEventListener("appinstalled", handleAppInstalled);

    return () => {
      window.removeEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
      window.removeEventListener("appinstalled", handleAppInstalled);
    };
  }, []);

  const promptInstall = useCallback(async () => {
    if (!deferredPrompt) return false;

    try {
      await deferredPrompt.prompt();
      const { outcome } = await deferredPrompt.userChoice;

      if (outcome === "accepted") {
        setIsInstalled(true);
        setIsInstallable(false);
      }

      setDeferredPrompt(null);
      return outcome === "accepted";
    } catch (error) {
      console.error("[PWA] Install prompt error:", error);
      return false;
    }
  }, [deferredPrompt]);

  return { isInstallable, isInstalled, promptInstall };
}

/**
 * Combined PWA hook
 */
export function usePWA() {
  const sw = useServiceWorker();
  const install = useInstallPrompt();

  return {
    ...sw,
    ...install,
  };
}

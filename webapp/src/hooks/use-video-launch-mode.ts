"use client";

import { useEffect, useState } from "react";
import { desktopBridge } from "@/lib/desktop-bridge";
import { videoLaunchMode, type VideoLaunchMode } from "@/lib/videos";

/**
 * How a Videos tile opens on this screen (see `videoLaunchMode`). Null until
 * mounted: a launch mode cannot be known during SSR, and a tile must not be
 * offered before it is known where it leads.
 */
export function useVideoLaunchMode(): VideoLaunchMode | null {
  const [mode, setMode] = useState<VideoLaunchMode | null>(null);

  useEffect(() => {
    let cancelled = false;
    const queries = {
      standalone: window.matchMedia("(display-mode: standalone)"),
      minimalUi: window.matchMedia("(display-mode: minimal-ui)"),
      fullscreen: window.matchMedia("(display-mode: fullscreen)"),
    };
    const bridge = desktopBridge();
    let desktopOtherSites: "sheet" | "blocked" | undefined;

    const sync = () => {
      if (cancelled) return;
      setMode(
        videoLaunchMode({
          desktopApp: bridge !== null,
          desktopOtherSites,
          installed:
            queries.standalone.matches ||
            queries.minimalUi.matches ||
            (window.navigator as Navigator & { standalone?: boolean }).standalone === true,
          fullscreen: queries.fullscreen.matches,
        }),
      );
    };

    if (bridge) {
      bridge
        .hello()
        .then((hello) => {
          desktopOtherSites = hello.other_sites;
        })
        .catch(() => {
          // An app that cannot answer still has its sheet.
        })
        .finally(sync);
    } else {
      sync();
    }

    // A desktop browser can enter or leave full screen without a reload.
    const all = Object.values(queries);
    all.forEach((q) => q.addEventListener("change", sync));
    return () => {
      cancelled = true;
      all.forEach((q) => q.removeEventListener("change", sync));
    };
  }, []);

  return mode;
}

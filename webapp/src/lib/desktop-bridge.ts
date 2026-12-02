import type { DisplayPolicy } from "@/lib/desktop-display-policy";

/** A layout's design size, which the app zooms to fit (RFC-025 §5.2). */
export interface LayoutSize {
  width: number;
  height: number;
}

/** The words the app shows around its notifications, in the family's language. */
export interface DesktopNotificationTexts {
  /** The tray menu's and a Linux notification's "Open Tiedenwerk". */
  open: string;
  /** The tray menu's "Quit". */
  quit: string;
  /** Said once, the first time closing the window leaves the app running. */
  background: string;
}

/**
 * What the app does with notifications: `background` is where it keeps
 * running when its window is closed (Windows: the notification area; macOS:
 * the Dock), or `none` when closing quits (Linux, a wall screen).
 */
export interface DesktopNotificationsState {
  enabled: boolean;
  background: "tray" | "dock" | "none";
  /**
   * On switching on, what the system said about showing notifications
   * (macOS asks the user the first time): `unsupported` is macOS refusing
   * this build of the app outright, `pending` the question still on screen.
   * `null` or missing where the system has no such question, and from app
   * builds before 1.51.
   */
  permission?: DesktopNotificationPermission | null;
}

export type DesktopNotificationPermission = "granted" | "denied" | "unsupported" | "pending" | "error";

/**
 * Whether the system refused to show this device's notifications. Settings
 * then turns the switch back off: on, it would promise notifications that
 * never come.
 */
export function refusedBySystem(state: Pick<DesktopNotificationsState, "enabled" | "permission">): boolean {
  return state.enabled && (state.permission === "denied" || state.permission === "unsupported");
}

/**
 * The app's event when a notification is clicked: `detail` is the server's
 * path to open. A listener that opens it calls preventDefault(); otherwise
 * the app loads the path itself.
 */
export const DESKTOP_OPEN_EVENT = "tiedenwerk-desktop-open";

/**
 * The narrow native API injected by the Tiedenwerk desktop app (RFC-025 §4).
 *
 * The optional methods came later (the wall-screen chain, §7.2, §5.2, §5.4):
 * an older app build lacks them, so a caller checks
 * `typeof bridge.displayPolicy === "function"` before calling one.
 */
export interface DesktopBridge {
  hello(): Promise<{
    version: string;
    capabilities: string[];
    kiosk_supported: boolean;
    /** What a link to another site does: opens the sheet, or nothing (kiosk with other sites blocked). Apps before 1.52 leave it out. */
    other_sites?: "sheet" | "blocked";
  }>;
  /** Rejects with `kiosk-needs-cage` (Linux outside Cage) or `kiosk-unsupported`. */
  setMode(mode: "kiosk" | "window"): Promise<void>;
  setZoom(factor: number): Promise<void>;
  reload(): Promise<void>;
  /** The device's display rules; the app keeps the last one for while the page is away. */
  displayPolicy?(policy: DisplayPolicy): Promise<void>;
  /** The running layout's design size, or null (zoom 1): the app zooms so it fits whole. */
  matchLayout?(size: LayoutSize | null): Promise<void>;
  /** The app asks for the Settings PIN itself, and quits after a right one. */
  exitApp?(): Promise<"asked">;
  /** The same, then the wall screen becomes a window until the next start. */
  leaveFullscreen?(): Promise<"asked">;
  /**
   * System notifications (RFC-025 §14): whether this device has them on (the
   * app then fetches them itself), and the words for the tray. Either may be
   * left out. The server's switch is api/desktop/notifications.
   */
  notifications?(options: { enabled?: boolean; texts?: DesktopNotificationTexts }): Promise<DesktopNotificationsState>;
}

declare global {
  interface Window {
    __TIEDENWERK_DESKTOP__?: DesktopBridge;
  }
}

export function desktopBridge(): DesktopBridge | null {
  if (typeof window === "undefined") return null;
  return window.__TIEDENWERK_DESKTOP__ ?? null;
}

/** The design size of the layout a screen runs, or null when it runs the built-in one. */
export function layoutSizeToMatch(layout: { width: number; height: number } | null | undefined): LayoutSize | null {
  if (!layout || !(layout.width > 0) || !(layout.height > 0)) return null;
  return { width: Math.round(layout.width), height: Math.round(layout.height) };
}

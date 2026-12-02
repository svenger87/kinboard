/**
 * The streaming services the Videos plugin offers: a built-in catalog
 * (the services a family usually wants on the board) plus whatever the
 * family adds itself. The shown list is a family setting (Settings →
 * Videos) so it can be trimmed to the services the family actually has
 * and extended with its own, without a rebuild.
 *
 * The streaming sites refuse to be framed, so a tap leaves the board for
 * the service; how it leaves depends on the screen, so that there is
 * always a way back (see videoLaunchMode below).
 */
export interface VideoService {
  name: string;
  url: string;
  /** Brand colour as a #RRGGBB hex string, used for the tile's swatch. */
  color: string;
}

export const VIDEO_SERVICE_CATALOG: readonly VideoService[] = [
  { name: "YouTube", url: "https://www.youtube.com/tv", color: "#FF0000" },
  { name: "Netflix", url: "https://www.netflix.com", color: "#E50914" },
  { name: "Prime Video", url: "https://www.primevideo.com", color: "#00A8E1" },
  { name: "Hulu", url: "https://www.hulu.com", color: "#1CE783" },
  { name: "Disney+", url: "https://www.disneyplus.com", color: "#315BFF" },
];

/** What a family that never touched the setting sees: the whole catalog. */
export const DEFAULT_VIDEO_SERVICES: readonly VideoService[] = VIDEO_SERVICE_CATALOG;

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const FALLBACK_COLOR = "#64748B";

/** The href a URL string parses to, or undefined when it is not http(s). */
function httpHref(raw: string): string | undefined {
  try {
    const url = new URL(raw.trim());
    if (url.protocol === "http:" || url.protocol === "https:") return url.toString();
  } catch {
    // Not a URL at all.
  }
  return undefined;
}

/**
 * The service list to show: the saved value's usable entries, in the
 * saved order. Anything that is not an array at all (nothing saved yet,
 * a hand-edited value) falls back to the catalog; an array is taken at
 * face value, so a family can deliberately show few services — or none.
 * Entries without a name or an http(s) address are dropped, so a
 * `javascript:` address typed into the settings form can never become
 * a tile's link.
 */
export function videoServices(saved: unknown): VideoService[] {
  if (!Array.isArray(saved)) {
    // Normalized like saved entries, so addresses compare equal either way.
    return DEFAULT_VIDEO_SERVICES.map((s) => ({ ...s, url: httpHref(s.url) ?? s.url }));
  }
  const out: VideoService[] = [];
  for (const entry of saved) {
    if (typeof entry !== "object" || entry === null) continue;
    const { name, url, color } = entry as Record<string, unknown>;
    if (typeof name !== "string" || name.trim() === "") continue;
    if (typeof url !== "string") continue;
    const href = httpHref(url);
    if (!href) continue;
    out.push({
      name: name.trim(),
      url: href,
      color: typeof color === "string" && HEX_COLOR.test(color) ? color : FALLBACK_COLOR,
    });
  }
  return out;
}

/** The catalog entry for an address, when the address is a catalog one. */
export function catalogService(url: string): VideoService | undefined {
  const href = httpHref(url);
  if (!href) return undefined;
  return VIDEO_SERVICE_CATALOG.find((s) => httpHref(s.url) === href);
}

/**
 * How a tile opens a service on this screen, chosen so that whoever opened
 * it always has a way back to the board — never stranded on a streaming
 * site, never dropped into another app.
 *
 * - `desktop`: the Tiedenwerk desktop app shows other sites in its sheet,
 *   under a bar with a large ✕ that brings the board back.
 * - `tab`: a browser tab. The service opens in a new tab and the board stays
 *   in its own; closing the service's tab is the way back.
 * - `same-window`: an installed web app. Out of its scope the system shows the
 *   site in its own view with Done / ✕ back to the app; a new tab instead
 *   would leave the app for Safari or Chrome.
 * - `blocked-kiosk`: a browser in kiosk or full-screen mode with no controls
 *   at all. Nothing could bring the board back, so the tiles stay off.
 * - `blocked-strict`: the desktop app in kiosk mode with other sites blocked;
 *   a tap would do nothing, so the page says why instead.
 */
export type VideoLaunchMode = "desktop" | "tab" | "same-window" | "blocked-kiosk" | "blocked-strict";

export interface VideoLaunchEnvironment {
  /** The desktop app's bridge is present. */
  desktopApp: boolean;
  /** What the desktop app does with other sites; absent in apps before 1.52. */
  desktopOtherSites?: "sheet" | "blocked";
  /** `display-mode: standalone` or `minimal-ui`, or iOS `navigator.standalone`. */
  installed: boolean;
  /** `display-mode: fullscreen`: a kiosk browser, or one switched to full screen. */
  fullscreen: boolean;
}

export function videoLaunchMode(env: VideoLaunchEnvironment): VideoLaunchMode {
  if (env.desktopApp) return env.desktopOtherSites === "blocked" ? "blocked-strict" : "desktop";
  if (env.installed) return "same-window";
  if (env.fullscreen) return "blocked-kiosk";
  return "tab";
}

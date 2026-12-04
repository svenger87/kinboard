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
 * One site in the family's Videos list: a catalog service or one of the
 * family's own, now with a stable id of its own. The id is what the
 * settings page edits and deletes by — a service's name and address are
 * the family's to change, so neither can serve as its identity.
 */
export interface VideoSite {
  id: string;
  name: string;
  url: string;
  /** Brand colour as a #RRGGBB hex string, used for the tile's swatch. */
  color: string;
}

/** The swatch colour a site without a brand colour of its own gets. */
export const DEFAULT_VIDEO_SITE_COLOR = FALLBACK_COLOR;

/** Bounds that keep a hand-edited or corrupt value from becoming a payload. */
export const MAX_VIDEO_SITES = 24;
export const MAX_VIDEO_NAME_LENGTH = 80;
export const MAX_VIDEO_URL_LENGTH = 2048;

/**
 * The list a family that never saved one sees: the catalog, each
 * service with its own id. YouTube's address is its television
 * interface — the one the board has always opened — and like every
 * address here it is simply the site's address, the family's to change.
 */
export const DEFAULT_VIDEO_SITES: readonly VideoSite[] = [
  { id: "youtube", name: "YouTube", url: "https://www.youtube.com/tv", color: "#FF0000" },
  { id: "netflix", name: "Netflix", url: "https://www.netflix.com", color: "#E50914" },
  { id: "prime-video", name: "Prime Video", url: "https://www.primevideo.com", color: "#00A8E1" },
  { id: "hulu", name: "Hulu", url: "https://www.hulu.com", color: "#1CE783" },
  { id: "disney-plus", name: "Disney+", url: "https://www.disneyplus.com", color: "#315BFF" },
];

/** A site's id from its name: lower-case words joined by dashes. */
function slugId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug === "" ? "site" : slug;
}

/** `base`, or the first numbered variant of it that `taken` does not hold. */
function claimId(taken: Set<string>, base: string): string {
  if (!taken.has(base)) {
    taken.add(base);
    return base;
  }
  for (let n = 2; ; n++) {
    const id = `${base}-${n}`;
    if (!taken.has(id)) {
      taken.add(id);
      return id;
    }
  }
}

/** An id for a site being added, unique among the sites already there. */
export function newVideoSiteId(existing: readonly VideoSite[], name: string): string {
  return claimId(new Set(existing.map((s) => s.id)), slugId(name));
}

/**
 * One saved entry, validated: an object with a name and an http(s)
 * address, its name and address trimmed to the bounds above. The id is
 * the entry's own when it carries one; a list saved before sites had
 * ids is recognised by address instead — a catalog service gains its
 * catalog id, anything else an id from its name — so an old list keeps
 * its identity the first time the new settings page saves it. An entry
 * that fails any of this is dropped, so a `javascript:` address typed
 * into the settings form can never become a tile's link.
 */
function parseVideoSite(entry: unknown, taken: Set<string>): VideoSite | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const raw = entry as Record<string, unknown>;
  if (typeof raw.name !== "string" || raw.name.trim() === "") return undefined;
  if (typeof raw.url !== "string" || raw.url.length > MAX_VIDEO_URL_LENGTH) return undefined;
  const href = httpHref(raw.url);
  if (!href) return undefined;
  const name = raw.name.trim().slice(0, MAX_VIDEO_NAME_LENGTH);
  const color = typeof raw.color === "string" && HEX_COLOR.test(raw.color) ? raw.color : FALLBACK_COLOR;
  let id = typeof raw.id === "string" && raw.id.trim() !== "" ? raw.id.trim() : undefined;
  if (id === undefined) {
    const builtin = DEFAULT_VIDEO_SITES.find((d) => httpHref(d.url) === href);
    id = builtin ? builtin.id : slugId(name);
  }
  return { id: claimId(taken, id), name, url: href, color };
}

/**
 * The family's Videos list, parsed from the saved value: anything that
 * is not an array at all (nothing saved yet, a hand-edited value) falls
 * back to the defaults; an array is taken at face value, so a family
 * can deliberately show few services — or none. At most MAX_VIDEO_SITES
 * usable entries are kept.
 */
export function parseVideoSites(saved: unknown): VideoSite[] {
  if (!Array.isArray(saved)) {
    // Parsed like saved entries, so addresses compare equal either way.
    return parseVideoSites(DEFAULT_VIDEO_SITES.map((s) => ({ ...s })));
  }
  const out: VideoSite[] = [];
  const taken = new Set<string>();
  for (const entry of saved) {
    if (out.length >= MAX_VIDEO_SITES) break;
    const site = parseVideoSite(entry, taken);
    if (site) out.push(site);
  }
  return out;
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
  return parseVideoSites(saved).map((s) => ({ name: s.name, url: s.url, color: s.color }));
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

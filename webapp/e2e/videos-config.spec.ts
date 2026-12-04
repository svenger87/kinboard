import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_VIDEO_SITES,
  MAX_VIDEO_NAME_LENGTH,
  MAX_VIDEO_SITES,
  VIDEO_SERVICE_CATALOG,
  newVideoSiteId,
  parseVideoSites,
} from "../src/lib/videos";

/**
 * The configurable Videos list: every service in one editable list of
 * sites, each with a stable id of its own. A regression here (a saved
 * list losing a service's identity when it is renamed, an old list
 * without ids being read as another one, a cap quietly letting a
 * hand-edited value grow without bound) would not fail any render test,
 * because the pages would still draw *something*.
 *
 * Like videos-plugin.spec.ts, the parser and the wiring are checked as
 * data and source rather than through the app.
 */

const WEBAPP = join(__dirname, "..");
const SRC = join(WEBAPP, "src");

function read(path: string): string {
  return readFileSync(path, "utf8");
}

const href = (raw: string) => new URL(raw).toString();

test.describe("the videos list, parsed", () => {
  test("a family that never saved a list gets the five built-in sites, with their ids", () => {
    for (const saved of [undefined, null, "nonsense", 42, {}]) {
      const sites = parseVideoSites(saved);
      expect(sites.map((s) => s.id)).toEqual(["youtube", "netflix", "prime-video", "hulu", "disney-plus"]);
      expect(sites.map((s) => ({ name: s.name, url: s.url, color: s.color }))).toEqual(
        VIDEO_SERVICE_CATALOG.map((s) => ({ name: s.name, url: href(s.url), color: s.color })),
      );
    }
    // The defaults are the catalog, service for service.
    expect(DEFAULT_VIDEO_SITES.map((s) => ({ name: s.name, url: s.url, color: s.color }))).toEqual(
      VIDEO_SERVICE_CATALOG.map((s) => ({ ...s })),
    );
    // YouTube's address is the television one the board has always opened.
    expect(DEFAULT_VIDEO_SITES[0].url).toBe("https://www.youtube.com/tv");
  });

  test("a list saved before sites had ids gains them by address, then by name", () => {
    const sites = parseVideoSites([
      { name: "Netflix", url: "https://www.netflix.com", color: "#E50914" },
      { name: "Arte TV", url: "https://www.arte.tv", color: "#ff4f1e" },
      { name: "Arte TV", url: "https://www.arte.tv/fr", color: "#ff4f1e" },
    ]);
    expect(sites.map((s) => s.id)).toEqual(["netflix", "arte-tv", "arte-tv-2"]);
  });

  test("a site keeps its own id, so a rename or a new address is still the same site", () => {
    const sites = parseVideoSites([
      { id: "family-channel", name: "Renamed", url: "https://example.org/elsewhere", color: "#123456" },
    ]);
    expect(sites).toEqual([
      { id: "family-channel", name: "Renamed", url: "https://example.org/elsewhere", color: "#123456" },
    ]);
    // Two entries claiming one id: the second is given its own.
    const dupes = parseVideoSites([
      { id: "one", name: "First", url: "https://a.example.org" },
      { id: "one", name: "Second", url: "https://b.example.org" },
    ]);
    expect(dupes.map((s) => s.id)).toEqual(["one", "one-2"]);
  });

  test("unusable entries are dropped and usable ones bounded", () => {
    const sites = parseVideoSites([
      { name: "Script", url: "javascript:alert(1)" },
      { name: "", url: "https://example.com" },
      { name: "No address", url: "not a url" },
      { name: "Too long", url: `https://example.org/${"a".repeat(2100)}` },
      "junk",
      null,
      { name: "x".repeat(120), url: "https://longname.example.org", color: "not-a-colour" },
    ]);
    expect(sites).toHaveLength(1);
    expect(sites[0].name).toHaveLength(MAX_VIDEO_NAME_LENGTH);
    expect(sites[0].color).toMatch(/^#[0-9a-fA-F]{6}$/);
    // An empty saved list is a choice: no tiles at all.
    expect(parseVideoSites([])).toEqual([]);
    // The list is capped, however long a saved value runs.
    const many = Array.from({ length: MAX_VIDEO_SITES + 6 }, (_, i) => ({
      name: `Service ${i}`,
      url: `https://s${i}.example.org`,
    }));
    expect(parseVideoSites(many)).toHaveLength(MAX_VIDEO_SITES);
  });

  test("a user-added site survives the round trip with the address it was given", () => {
    const sites = parseVideoSites([
      ...DEFAULT_VIDEO_SITES.map((s) => ({ ...s })),
      { id: "kanal-9", name: "Kanal 9", url: "https://kanal9.example.tv/live", color: "#64748B" },
    ]);
    expect(sites.map((s) => s.id)).toContain("kanal-9");
    expect(sites.find((s) => s.id === "kanal-9")?.url).toBe("https://kanal9.example.tv/live");
  });

  test("newVideoSiteId mints a slug, numbered when the slug is taken", () => {
    expect(newVideoSiteId([], "My Channel")).toBe("my-channel");
    expect(newVideoSiteId([{ id: "my-channel", name: "My Channel", url: "https://a.example.org", color: "#000000" }], "My Channel")).toBe("my-channel-2");
    expect(newVideoSiteId([], "+++")).toBe("site");
  });
});

test.describe("the videos list, wired", () => {
  test("the Videos page renders its tiles from the parsed list", () => {
    const page = read(join(SRC, "app", "videos", "page.tsx"));
    expect(page).toContain("parseVideoSites(saved)");
    expect(page).toContain("key={service.id}");
    expect(page).toContain("url={service.url}");
  });

  test("Settings → Videos manages the one list, through the same parser and key", () => {
    const page = read(join(SRC, "app", "settings", "videos", "page.tsx"));
    expect(page).toContain("parseVideoSites(saved)");
    expect(page).toContain("parseVideoSites(list)");
    expect(page).toContain("SETTINGS_KEYS.videosServices");
    expect(page).toContain('data-setting="services"');
    // The old two-card split (built-ins here, own services there) is gone.
    expect(page).not.toContain('data-setting="custom"');
    expect(page).not.toContain("VIDEO_SERVICE_CATALOG");
    // Deleting, adding and resetting are all on the page.
    expect(page).toContain("removeSite");
    expect(page).toContain("addSite");
    expect(page).toContain("DEFAULT_VIDEO_SITES");
  });

  test("settings search lists the services section and no other videos section", () => {
    const registry = read(join(SRC, "lib", "settings-search", "registry.ts"));
    expect(registry).toContain('{ anchor: "services", labelKey: "settings.videos.servicesHeading" }');
    expect(registry).not.toContain("settings.videos.customHeading");
  });
});

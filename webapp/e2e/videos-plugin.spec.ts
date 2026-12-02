import { test, expect } from "@playwright/test";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { VIDEO_SERVICE_CATALOG, videoServices, catalogService } from "../src/lib/videos";

/**
 * The Videos plugin, as data: a launcher page of streaming-service
 * tiles, shipped switched off. A regression here (a frame creeping in,
 * a service dropped from the catalog, a saved list taken at face value
 * so a `javascript:` address becomes a tile's link) would not fail any
 * render test, because the page would still draw *something*.
 *
 * Like games-plugin.spec.ts, the bundles and sources are checked as
 * data rather than through the app; the opt-in itself is covered over
 * HTTP by videos-plugin-live.spec.ts.
 */

const WEBAPP = join(__dirname, "..");
const SRC = join(WEBAPP, "src");
const MESSAGES = join(WEBAPP, "messages");
const LOCALES = ["en", "de", "fr", "zh"] as const;

const EXPECTED_SERVICES = [
  { name: "YouTube", url: "https://www.youtube.com/tv" },
  { name: "Netflix", url: "https://www.netflix.com" },
  { name: "Prime Video", url: "https://www.primevideo.com" },
  { name: "Hulu", url: "https://www.hulu.com" },
  { name: "Disney+", url: "https://www.disneyplus.com" },
] as const;

function read(path: string): string {
  return readFileSync(path, "utf8");
}

function lookup(bundle: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((node, part) => {
    if (node && typeof node === "object") return (node as Record<string, unknown>)[part];
    return undefined;
  }, bundle);
}

test.describe("videos plugin", () => {
  test("the catalog lists exactly the five built-in services, in tile order", () => {
    expect(VIDEO_SERVICE_CATALOG.map((s) => ({ name: s.name, url: s.url }))).toEqual(
      EXPECTED_SERVICES.map((s) => ({ ...s })),
    );
    for (const s of VIDEO_SERVICE_CATALOG) expect(s.color).toMatch(/^#[0-9a-fA-F]{6}$/);
  });

  test("a family that never saved a list sees the whole catalog", () => {
    for (const saved of [undefined, null, "nonsense", 42, {}]) {
      expect(videoServices(saved).map((s) => s.name)).toEqual(EXPECTED_SERVICES.map((s) => s.name));
    }
  });

  test("a saved list is taken at face value: order kept, unusable entries dropped", () => {
    const saved = [
      { name: "  Arte  ", url: "https://www.arte.tv", color: "#ff4f1e" },
      { name: "No address", url: "not a url" },
      { name: "Script", url: "javascript:alert(1)" },
      { name: "", url: "https://example.com" },
      { name: "No colour", url: "https://example.org" },
      "junk",
      null,
    ];
    const shown = videoServices(saved);
    expect(shown.map((s) => s.name)).toEqual(["Arte", "No colour"]);
    expect(shown[0].url).toBe("https://www.arte.tv/");
    expect(shown[0].color).toBe("#ff4f1e");
    // A colour that is not a #RRGGBB hex falls back rather than reaching the style.
    expect(shown[1].color).toMatch(/^#[0-9a-fA-F]{6}$/);
    // An empty saved list is a choice: no tiles at all.
    expect(videoServices([])).toEqual([]);
  });

  test("catalogService recognises a catalog address and nothing else", () => {
    expect(catalogService("https://www.netflix.com")?.name).toBe("Netflix");
    expect(catalogService("https://www.youtube.com/tv")?.name).toBe("YouTube");
    expect(catalogService("https://example.org")).toBeUndefined();
    expect(catalogService("javascript:alert(1)")).toBeUndefined();
  });

  test("the plugin keeps its identity and ships switched off", () => {
    const manifest = read(join(SRC, "plugins", "videos", "index.ts"));
    expect(manifest).toContain('id: "videos"');
    expect(manifest).toContain("defaultEnabled: false");
    expect(manifest).toContain('href: "/videos"');
    expect(manifest).toContain('i18nNamespace: "videos"');
    const registry = read(join(SRC, "plugins", "registry.ts"));
    expect(registry).toContain("videosPlugin");
    const constants = read(join(SRC, "lib", "constants.ts"));
    expect(constants).toContain('href: "/videos"');
  });

  test("the surface is two routes and no frame: a tap leaves for the service", () => {
    expect(existsSync(join(SRC, "app", "videos", "page.tsx")), "route /videos").toBe(true);
    expect(
      existsSync(join(SRC, "app", "settings", "videos", "page.tsx")),
      "route /settings/videos",
    ).toBe(true);
    const surfaces = [
      join(SRC, "app", "videos", "page.tsx"),
      join(SRC, "app", "settings", "videos", "page.tsx"),
      join(SRC, "plugins", "videos", "index.ts"),
      join(SRC, "lib", "videos.ts"),
    ];
    for (const file of surfaces) {
      expect(read(file), `${file} must not frame`).not.toContain("<iframe");
    }
  });

  test("every label the plugin shows exists in every language", () => {
    const paths = [
      "nav.videos",
      "videos.title",
      "videos.intro",
      "videos.empty",
      "videos.settingsLink",
      "settings.itemVideosLabel",
      "settings.itemVideosDescription",
      "settings.videos.title",
      "settings.videos.description",
      "settings.videos.intro",
      "settings.videos.servicesHeading",
      "settings.videos.customHeading",
      "settings.videos.showService",
      "settings.videos.removeService",
      "settings.videos.noCustom",
      "settings.videos.nameLabel",
      "settings.videos.urlLabel",
      "settings.videos.addButton",
      "settings.videos.invalidService",
      "settings.videos.saveButton",
      "settings.videos.saved",
      "settings.videos.saveFailed",
      "settings.plugins.label.videos",
      "settings.plugins.description.videos",
      "settingsSearch.keywords.videos",
      "settingsSearch.keywords.videos_services",
      "settingsSearch.keywords.videos_custom",
    ];
    const missing: string[] = [];
    for (const locale of LOCALES) {
      const bundle = JSON.parse(read(join(MESSAGES, `${locale}.json`)));
      for (const path of paths) {
        const value = lookup(bundle, path);
        if (typeof value !== "string" || value.trim() === "") missing.push(`${locale}: ${path}`);
      }
    }
    expect(missing, `Videos copy missing:\n  ${missing.join("\n  ")}`).toEqual([]);
  });
});

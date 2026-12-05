import { test, expect } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { mainManifest, shoppingManifest } from "../src/lib/pwa-manifest";

/**
 * The two web-app manifests speak the asker's language (lib/pwa-manifest.ts,
 * served by src/app/manifest*.json/route.ts). The shopping app's were German
 * only, and the main one declared `"lang": "de-DE"` over German shortcuts
 * while the app's default language is English.
 */

const WEBAPP = join(__dirname, "..");
const read = (p: string) => readFileSync(join(WEBAPP, p), "utf8");
const words = (locale: string) => {
  const t = JSON.parse(read(`messages/${locale}.json`)).pwaManifest as Record<string, string>;
  return (k: string) => {
    expect(t[k], `${locale}: pwaManifest.${k}`).toBeTruthy();
    return t[k];
  };
};

test("each language gets its own words, and the tag that says which", () => {
  const en = shoppingManifest(words("en"), "en-US");
  const fr = shoppingManifest(words("fr"), "fr-FR");
  expect([en.name, en.short_name, en.lang]).toEqual(["Tiedenwerk · Shopping list", "Shopping", "en-US"]);
  expect(fr.short_name).toBe("Courses");
  expect(en.shortcuts[0].name).toBe("Add item");
  const main = mainManifest(words("zh"), "zh-CN");
  expect(main.lang).toBe("zh-CN");
  expect(main.shortcuts.map((s) => s.name)).toEqual(["日历", "任务", "购物清单", "设置"]);
});

test("a German device reads what the files always said", () => {
  const shop = shoppingManifest(words("de"), "de-DE");
  expect(shop.name).toBe("Tiedenwerk · Einkaufsliste");
  expect(shop.short_name).toBe("Einkauf");
  expect(shop.description).toBe("Einkaufsliste für Familie und Alltag – mit Tiedenwerk.");
  expect(shop.shortcuts[0]).toMatchObject({ name: "Artikel hinzufügen", short_name: "Hinzufügen", url: "/einkaufen?action=add" });
  const main = mainManifest(words("de"), "de-DE");
  expect(main.lang).toBe("de-DE");
  expect(main.shortcuts.map((s) => [s.name, s.url])).toEqual([
    ["Kalender", "/calendar"], ["Aufgaben", "/todos"], ["Einkaufsliste", "/shopping"], ["Einstellungen", "/settings"],
  ]);
});

test("no language changes an app's identity, so no install becomes a second app", () => {
  for (const locale of ["en", "de", "fr", "zh"]) {
    const main = mainManifest(words(locale), locale);
    const shop = shoppingManifest(words(locale), locale);
    expect([main.id, main.start_url, main.scope], locale).toEqual(["/", "/", "/"]);
    expect([shop.id, shop.start_url, shop.scope], locale).toEqual(["/einkaufen", "/einkaufen", "/einkaufen"]);
    expect(shop.icons.map((i) => i.src), locale).toEqual([
      "/icons/icon-shopping-192.png", "/icons/icon-shopping-512.png",
      "/icons/icon-shopping-maskable-192.png", "/icons/icon-shopping-maskable-512.png",
    ]);
  }
});

test("the manifests are served at the addresses they always had, from the routes alone", () => {
  // A file in public/ at the same path would shadow the route.
  expect(existsSync(join(WEBAPP, "public", "manifest.json"))).toBe(false);
  expect(existsSync(join(WEBAPP, "public", "manifest-shopping.json"))).toBe(false);
  for (const route of ["src/app/manifest.json/route.ts", "src/app/manifest-shopping.json/route.ts"]) {
    expect(read(route)).toContain('getTranslations("pwaManifest")');
  }
  expect(read("src/app/layout.tsx")).toContain('manifest: "/manifest.json"');
  expect(read("src/app/einkaufen/layout.tsx")).toContain('manifest: "/manifest-shopping.json"');
  // The service worker still precaches both, at the same paths.
  const sw = read("public/sw.js");
  expect(sw).toContain("'/manifest.json'");
  expect(sw).toContain("'/manifest-shopping.json'");
});

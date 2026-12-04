/**
 * The two web-app manifests — Tiedenwerk itself and the standalone shopping
 * list at /einkaufen — in the language of whoever asks.
 *
 * They were static files in public/, the main one declaring `"lang":
 * "de-DE"` with German shortcuts over an English description, the shopping
 * one German only ("Einkaufsliste", "Artikel hinzufügen"), whatever language
 * the family uses. They are served from /manifest.json and
 * /manifest-shopping.json as before (src/app/manifest*.json/route.ts), now
 * with the words from the catalogue (`pwaManifest`).
 *
 * The language is the one the page itself would be shown in
 * (i18n/request.ts: the language cookie, else the device's languages). A
 * browser fetches a manifest without cookies unless told otherwise, so in
 * practice the device's own language decides, which is also the language
 * the home screen around the icon is in.
 *
 * What an installed app does with this: its identity is `id`, which with
 * `start_url`, `scope` and the icon paths stays exactly as it was, so no
 * install becomes a second app. Android's Chrome re-reads the manifest now
 * and then and takes a changed name over (it may ask once); an iPhone keeps
 * the name it was given when it was added to the home screen. A German
 * device gets the German words these files always had.
 */

type Translate = (key: string) => string;

const MAIN_ICONS = [
  { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
  { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
  { src: "/icons/icon-maskable-192.png", sizes: "192x192", type: "image/png", purpose: "maskable" },
  { src: "/icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
];

const SHOPPING_ICONS = [
  { src: "/icons/icon-shopping-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
  { src: "/icons/icon-shopping-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
  { src: "/icons/icon-shopping-maskable-192.png", sizes: "192x192", type: "image/png", purpose: "maskable" },
  { src: "/icons/icon-shopping-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
];

/** Tiedenwerk's manifest. `lang` is the BCP-47 tag of the language `t` speaks. */
export function mainManifest(t: Translate, lang: string, dir: "ltr" | "rtl" = "ltr") {
  return {
    id: "/",
    name: "Tiedenwerk",
    short_name: "Tiedenwerk",
    description: t("description"),
    start_url: "/",
    scope: "/",
    display: "standalone",
    display_override: ["standalone", "fullscreen"],
    background_color: "#182521",
    theme_color: "#1F4D46",
    orientation: "any",
    lang,
    dir,
    categories: ["productivity", "lifestyle", "utilities"],
    icons: MAIN_ICONS,
    shortcuts: [
      { name: t("calendar"), short_name: t("calendar"), url: "/calendar", description: t("calendarDescription") },
      { name: t("tasks"), short_name: t("tasks"), url: "/todos", description: t("tasksDescription") },
      { name: t("shopping"), short_name: t("shoppingShort"), url: "/shopping", description: t("shoppingDescription") },
      { name: t("settings"), short_name: t("settings"), url: "/settings", description: t("settingsDescription") },
    ],
    screenshots: [],
    prefer_related_applications: false,
  };
}

/** The standalone shopping list's manifest (/einkaufen). */
export function shoppingManifest(t: Translate, lang: string, dir: "ltr" | "rtl" = "ltr") {
  return {
    id: "/einkaufen",
    name: t("shoppingAppName"),
    short_name: t("shoppingAppShortName"),
    description: t("shoppingAppDescription"),
    start_url: "/einkaufen",
    scope: "/einkaufen",
    display: "standalone",
    orientation: "portrait",
    background_color: "#F7F5EF",
    theme_color: "#1F4D46",
    lang,
    dir,
    icons: SHOPPING_ICONS,
    categories: ["shopping", "lifestyle"],
    shortcuts: [
      {
        name: t("shoppingAddItem"),
        short_name: t("shoppingAddItemShort"),
        description: t("shoppingAddItemDescription"),
        url: "/einkaufen?action=add",
        icons: [{ src: "/icons/icon-shopping-96.png", sizes: "96x96" }],
      },
    ],
  };
}

/** The response both routes send. */
export function manifestResponse(manifest: object): Response {
  return new Response(JSON.stringify(manifest), {
    headers: {
      "content-type": "application/manifest+json; charset=utf-8",
      // Its words follow the asker's language, so a cache must keep them apart.
      vary: "Accept-Language, Cookie",
      "cache-control": "no-cache",
    },
  });
}

import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LOCALES } from "../src/i18n/locales";
import { resolveServerLocale, resolveFamilyLanguage } from "../src/lib/family-language";
import { getFamilyLocale, requestServerLocale } from "../src/lib/family-locale";
import { getPushTranslator, getTranslator } from "../src/lib/notifications/messages";
import { mapCondition, openWeatherUrl, weatherLang } from "../src/lib/weather-provider";

type Analyse = (message: string) => { names: Set<string> };
// The translation checker's own reading of a message (a plain .mjs script).
const checker: Promise<{ analyse: Analyse }> = import("../scripts/check-i18n.mjs" as string);

/**
 * RFC-015 §4.1: what the server says (pushes, assistant texts, weather
 * conditions) follows the family's language, with English, not German, as
 * the last resort.
 *
 * Before: getFamilyLocale fell back to German, so a family with no saved
 * language got German pushes, while the assistant hints for the same family
 * were English. The push translators merged only Chinese with English and
 * answered an unknown language in German. Three pushes were German for
 * everyone (todo reminders, the test push, the debug item), and an
 * assistant's status read was always English.
 */

const WEBAPP = join(__dirname, "..");
const read = (path: string) => readFileSync(join(WEBAPP, path), "utf8");
const codeOnly = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

/** A settings table with one family's rows, as the admin client's query chain reads it. */
function fakeDb(rows: Record<string, unknown>, opts: { fail?: boolean } = {}) {
  return {
    from() {
      const filters: Record<string, unknown> = {};
      let keys: string[] | null = null;
      const chain = {
        select() { return chain; },
        eq(column: string, value: unknown) { filters[column] = value; return chain; },
        in(column: string, values: string[]) { if (column === "key") keys = values; return chain; },
        async maybeSingle() {
          if (opts.fail) return { data: null, error: new Error("database down") };
          const key = filters.key as string;
          return { data: key in rows ? { value: rows[key] } : null, error: null };
        },
        then(resolve: (v: unknown) => void) {
          if (opts.fail) return resolve({ data: null, error: new Error("database down") });
          resolve({ data: Object.entries(rows).filter(([k]) => !keys || keys.includes(k)).map(([key, value]) => ({ key, value })), error: null });
        },
      };
      return chain;
    },
  } as never;
}

const region = (code: string | null) => ({ code, chosen: true });

test.describe("one rule for the server's language", () => {
  test("family setting, then its region, then the device, then Accept-Language, then English", () => {
    expect(resolveServerLocale({ family: "fr", region: "DE-BY", device: "zh", acceptLanguage: "de" })).toBe("fr");
    expect(resolveServerLocale({ family: null, region: "DE-BY", device: "zh", acceptLanguage: "fr" })).toBe("de");
    expect(resolveServerLocale({ family: "xx", region: "GB-ENG", device: "zh", acceptLanguage: "fr" })).toBe("zh");
    expect(resolveServerLocale({ family: undefined, region: null, device: "nl", acceptLanguage: "nl-BE,fr;q=0.8" })).toBe("fr");
    expect(resolveServerLocale({ family: undefined, region: null, device: null, acceptLanguage: "nl-BE" })).toBe("en");
    expect(resolveServerLocale({})).toBe("en");
  });

  test("a family's language: saved, else its region's, else English, never German by default", () => {
    expect(resolveFamilyLanguage("zh", "DE-NI")).toBe("zh");
    expect(resolveFamilyLanguage(null, "AT-9")).toBe("de");
    expect(resolveFamilyLanguage(null, "BE")).toBe("fr");
    expect(resolveFamilyLanguage(null, "GB-ENG")).toBe("en");
    expect(resolveFamilyLanguage(null, null)).toBe("en");
  });

  test("getFamilyLocale reads the same rule, and a failed lookup is English, not German", async () => {
    expect(await getFamilyLocale("f", fakeDb({ locale: "fr", holiday_region: region("DE-BY") }))).toBe("fr");
    expect(await getFamilyLocale("f", fakeDb({ holiday_region: region("FR") }))).toBe("fr");
    expect(await getFamilyLocale("f", fakeDb({ holiday_region: region("CH-ZH") }))).toBe("de");
    expect(await getFamilyLocale("f", fakeDb({ holiday_region: region(null) }))).toBe("en");
    expect(await getFamilyLocale("f", fakeDb({}))).toBe("en");
    expect(await getFamilyLocale("f", fakeDb({ locale: "fr" }, { fail: true }))).toBe("en");
  });

  test("a request without a family language falls to the device, then its browser", async () => {
    const req = (cookie: string | null, accept: string | null) => ({
      headers: new Headers(accept ? { "accept-language": accept } : {}),
      cookies: { get: (name: string) => (cookie && name === "NEXT_LOCALE" ? { value: cookie } : undefined) },
    });
    expect(await requestServerLocale(req("zh", "fr"), "f", fakeDb({ locale: "de" }))).toBe("de");
    expect(await requestServerLocale(req("zh", "fr"), "f", fakeDb({ holiday_region: region(null) }))).toBe("zh");
    expect(await requestServerLocale(req(null, "fr-CH,de;q=0.5"), "f", fakeDb({}))).toBe("fr");
    expect(await requestServerLocale(req(null, null), null, fakeDb({ locale: "de" }))).toBe("en");
    // The database being down still answers in the device's language.
    expect(await requestServerLocale(req("zh", null), "f", fakeDb({ locale: "de" }, { fail: true }))).toBe("zh");
  });
});

test.describe("the server's translators", () => {
  test("an unknown language gets English, not German", () => {
    expect(getPushTranslator("nl")("todoNewOne")).toBe("New task");
    expect(getPushTranslator("")("testTitle")).toBe("Test notification");
    expect(getTranslator("xx", "weather.condition")("Clouds")).toBe("Cloudy");
  });

  test("every push text exists in every language, and none renders as its key", async () => {
    const { analyse } = await checker;
    const en = JSON.parse(read("messages/en.json")).push as Record<string, string>;
    for (const { code } of LOCALES) {
      const t = getPushTranslator(code);
      for (const key of Object.keys(en)) {
        // Every argument English's message takes, as a number (it serves plurals and text alike).
        const values = Object.fromEntries([...analyse(en[key]).names].map((n) => [n, 2]));
        const text = t(key as never, values as never) as string;
        expect(text, `${code} push.${key}`).not.toBe(`push.${key}`);
        expect(text.trim(), `${code} push.${key}`).not.toBe("");
      }
    }
  });

  test("the pushes that were German for everyone speak the family's language", () => {
    expect(getPushTranslator("en")("todoDueTitle", { count: 1 })).toBe("Task due");
    expect(getPushTranslator("en")("todoDueTitle", { count: 4 })).toBe("4 tasks due");
    expect(getPushTranslator("de")("todoDueTitle", { count: 4 })).toBe("4 Aufgaben fällig");
    expect(getPushTranslator("fr")("todoDueTitle", { count: 1 })).toBe("Tâche à échéance");
    expect(getPushTranslator("zh")("todoDueTitle", { count: 1 })).toBe("任务到期");
    expect(getPushTranslator("zh")("todoDueTitle", { count: 3 })).toBe("3 个任务到期");
    expect(getPushTranslator("fr")("testBody")).toBe("Les notifications push fonctionnent !");

    for (const file of [
      "src/app/api/cron/todo-reminders/route.ts",
      "src/app/api/notifications/send-test/route.ts",
      "src/app/api/notifications/debug-trigger/route.ts",
      "src/hooks/use-meal-planner.ts",
    ]) {
      const src = codeOnly(read(file));
      for (const german of ["Aufgabe fällig", "Aufgaben fällig", " weitere`", "Test-Benachrichtigung", "funktionieren", "Test-Artikel", "Debug-Testartikel", "Für ${", "Rezept${"]) {
        expect(src, `${file} still says ${german}`).not.toContain(german);
      }
    }
  });

  test("an assistant's status read is in the family's language, not English", () => {
    const route = codeOnly(read("src/app/api/integration/v1/actions/[id]/route.ts"));
    expect(route).not.toContain('getTranslator("en"');
    expect(route).toContain("getTranslator(await getFamilyLocale(context.familyId), \"assistantActions\")");
  });

  test("no server code picks German or English by hand any more", () => {
    for (const file of ["src/lib/notifications/messages.ts", "src/lib/family-locale.ts", "src/lib/weather-provider.ts"]) {
      const src = codeOnly(read(file));
      expect(src, file).not.toMatch(/MESSAGES\.de|\?\? "de"|: "de";/);
    }
  });
});

test.describe("weather conditions", () => {
  test("in every language, from the catalogs", () => {
    expect(mapCondition("Clouds", "de")).toBe("Bewölkt");
    expect(mapCondition("Clouds", "fr")).toBe("Nuageux");
    expect(mapCondition("Clouds", "zh")).toBe("多云");
    expect(mapCondition("Clouds", "en")).toBe("Cloudy");
    // Unknown language: English (it was German). Unknown group: as the provider names it.
    expect(mapCondition("Rain", "nl")).toBe("Rain");
    expect(mapCondition("Thunderstorm", "nl")).toBe("Thunderstorm");
    expect(mapCondition("Clear", "nl")).toBe("Clear");
    expect(mapCondition("Tornado", "de")).toBe("Tornado");
  });

  test("Chinese is asked for in Chinese, with OpenWeatherMap's own code", () => {
    expect(weatherLang("zh")).toBe("zh");
    expect(weatherLang("nl")).toBe("en");
    const url = openWeatherUrl("weather", { lat: 1, lon: 2 }, "metric", weatherLang("zh"), "k");
    expect(url).toContain("&lang=zh_cn&");
    expect(openWeatherUrl("weather", { lat: 1, lon: 2 }, "metric", "de", "k")).toContain("&lang=de&");
  });
});

test.describe("the family language is its own setting", () => {
  const route = () => codeOnly(read("src/app/api/locale/route.ts"));

  test("a device's switch fills in the family's language only when it has none", () => {
    expect(route()).toContain("ignoreDuplicates: !forFamily");
    // School holidays are fetched again only when the family's language was written.
    expect(route()).toMatch(/if \(written\?\.length\) \{\s*after\(async \(\) => \{/);
  });

  test("the family control writes it and leaves this device's cookie alone", () => {
    const src = route();
    const familyReturn = src.indexOf("if (forFamily) return NextResponse.json({ locale, family: true });");
    expect(familyReturn).toBeGreaterThan(0);
    expect(src.indexOf("response.cookies.set(LOCALE_COOKIE")).toBeGreaterThan(familyReturn);
    const page = read("src/app/settings/language/page.tsx");
    expect(page).toContain("postLocale(code, family.id, { family: true })");
    expect(page).toContain('data-setting="family-language"');
  });
});

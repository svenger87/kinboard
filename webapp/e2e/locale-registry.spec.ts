import { test, expect } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_LOCALE,
  LOCALES,
  localeFromAcceptLanguage,
  matchLocale,
  messageChain,
  negotiateLocale,
} from "../src/i18n/locales";
import { LOCALE_DATA, localeData } from "../src/i18n/locale-data";
import { DATE_FNS_LOCALES, getDateFnsLocale } from "../src/lib/date-fns-locale";
import { monthNameCandidates } from "../src/lib/month-names";

/**
 * RFC-015 §4.2: one list of languages (src/i18n/locales.ts), and every place
 * that needs something per language derives it from that list or has a table
 * keyed by it. Chinese arrived in 1.17.0 and was missed at the date picker,
 * the crash screen, image search and the Immich month matcher, because each
 * of those kept its own list. These fail when a language is added to the
 * registry and a site is forgotten.
 */

const WEBAPP = join(__dirname, "..");
const read = (path: string) => readFileSync(join(WEBAPP, path), "utf8");

test.describe("the registry", () => {
  test("every entry is complete and the codes are unique", () => {
    const codes = LOCALES.map((l) => l.code);
    expect(new Set(codes).size).toBe(codes.length);
    expect(codes).toContain(DEFAULT_LOCALE);
    for (const entry of LOCALES) {
      expect(entry.code, "a lower-case language code").toMatch(/^[a-z]{2,3}(-[A-Z]{2})?$/);
      expect(entry.native.trim(), `${entry.code}.native`).not.toBe("");
      expect(entry.label.trim(), `${entry.code}.label`).not.toBe("");
      expect(["maintained", "community"]).toContain(entry.status);
      expect(["ltr", "rtl"]).toContain(entry.dir);
      expect(Intl.DateTimeFormat.supportedLocalesOf([entry.bcp47]), `${entry.code}.bcp47 is a tag Intl knows`).toEqual([entry.bcp47]);
      expect(existsSync(join(WEBAPP, "messages", `${entry.code}.json`)), `messages/${entry.code}.json`).toBe(true);
    }
  });

  test("at most four maintained languages (RFC-015 §4.5)", () => {
    expect(LOCALES.filter((l) => l.status === "maintained").length).toBeLessThanOrEqual(4);
  });

  test("English, German, French and Chinese are maintained: CI holds all four to parity", () => {
    expect(LOCALES.filter((l) => l.status === "maintained").map((l) => l.code)).toEqual(["en", "de", "fr", "zh"]);
  });
});

test.describe("every language reaches every per-language site", () => {
  for (const { code, bcp47 } of LOCALES) {
    test(`${code}`, () => {
      // Typed Record<Locale, …> tables, checked at runtime too.
      expect(LOCALE_DATA[code], `src/i18n/locale-data.ts has no entry for ${code}`).toBeTruthy();
      expect(localeData(code).openWeather).not.toBe("");
      expect(localeData(code).imageSearchBias).not.toBe("");
      expect(DATE_FNS_LOCALES[code], `src/lib/date-fns-locale.ts has no entry for ${code}`).toBeTruthy();
      expect(getDateFnsLocale(code).code?.split("-")[0]).toBe(code);

      // Tables in client components, read as source (they import React).
      const calendar = read("src/components/ui/calendar.tsx");
      const rdp = calendar.match(/const RDP_LOCALES[^=]*=\s*\{([^}]*)\}/)?.[1] ?? "";
      expect(rdp, `components/ui/calendar.tsx RDP_LOCALES lacks ${code}`).toMatch(new RegExp(`(^|[\\s,{])${code}\\b`));
      const globalError = read("src/app/global-error.tsx");
      expect(globalError, `app/global-error.tsx has no ${code} strings`).toMatch(new RegExp(`\\n  ${code}: \\{`));

      // Derived from bcp47: the Immich month matcher knows this language's month names.
      const march = new Intl.DateTimeFormat(bcp47, { month: "long" }).format(new Date(2026, 2, 15)).toLowerCase();
      if (march.length >= 3) expect(monthNameCandidates(new Date(2026, 2, 15))).toContain(march);

      // The desktop app speaks it.
      expect(read("../desktop/ui/i18n.js"), `desktop/ui/i18n.js has no ${code} table`).toMatch(new RegExp(`\\n    ${code}: \\{`));
    });
  }

  test("an unknown code gets English everywhere, never German", () => {
    expect(localeData("nl")).toBe(LOCALE_DATA.en);
    expect(getDateFnsLocale("nl")).toBe(DATE_FNS_LOCALES.en);
    expect(messageChain("nl")).toEqual(["en"]);
  });

  test("Chinese date pickers use Chinese month names now", () => {
    const calendar = read("src/components/ui/calendar.tsx");
    expect(calendar).toMatch(/zh: zhCN/);
  });

  test("nothing keeps its own hardcoded language list any more", () => {
    for (const file of ["src/lib/month-names.ts", "src/lib/safe-image-search.ts"]) {
      const source = read(file);
      expect(source, file).not.toMatch(/\["de-DE", "en-US", "fr-FR"\]/);
      expect(source, file).not.toMatch(/\{ de: "de-DE", fr: "fr-FR", en: "en-US" \}/);
    }
  });
});

test.describe("negotiation", () => {
  test("the longest code wins, on a subtag boundary", () => {
    expect(matchLocale("de-AT")).toBe("de");
    expect(matchLocale("de")).toBe("de");
    expect(matchLocale("zh-Hans-CN")).toBe("zh");
    expect(matchLocale("zh_CN")).toBe("zh");
    expect(matchLocale("FR-ch")).toBe("fr");
    expect(matchLocale("frr")).toBeNull(); // North Frisian is not French
    expect(matchLocale("nl-BE")).toBeNull();
    expect(matchLocale("")).toBeNull();
  });

  test("Accept-Language is read by weight, then by order", () => {
    expect(localeFromAcceptLanguage("nl-BE,nl;q=0.9,fr;q=0.8,de;q=0.85")).toBe("de");
    expect(localeFromAcceptLanguage("nl-BE,nl;q=0.9")).toBeNull();
    expect(localeFromAcceptLanguage("zh-CN,zh;q=0.9,en;q=0.8")).toBe("zh");
    expect(localeFromAcceptLanguage("fr;q=0,de")).toBe("de");
    expect(localeFromAcceptLanguage(null)).toBeNull();
  });

  test("the cookie beats the header, and English is the last resort", () => {
    expect(negotiateLocale("fr", "de-DE")).toBe("fr");
    expect(negotiateLocale("xx", "de-DE")).toBe("de");
    expect(negotiateLocale(undefined, "nl")).toBe("en");
    expect(negotiateLocale(undefined, null)).toBe("en");
  });

  test("messages chain from English", () => {
    expect(messageChain("en")).toEqual(["en"]);
    expect(messageChain("de")).toEqual(["en", "de"]);
    expect(messageChain("zh")).toEqual(["en", "zh"]);
  });
});

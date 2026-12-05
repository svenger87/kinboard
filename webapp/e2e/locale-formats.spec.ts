import { test, expect } from "@playwright/test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { format } from "date-fns";
import { LOCALES } from "../src/i18n/locales";
import { LOCALE_DATA } from "../src/i18n/locale-data";
import { getIntlLocale } from "../src/i18n/intl-locale";
import { getDateFnsLocale, DATE_FNS_LOCALES } from "../src/lib/date-fns-locale";
import { formatCents } from "../src/lib/pocket-money/format";
import { formatEventTime } from "../src/lib/notifications/format";
import { formatDay } from "../src/lib/format-day";

/**
 * RFC-015 §4.3: dates and numbers are written in the screen's language the
 * way the family's region writes it. The region shapes formatting, never the
 * language: German in Austria says "Jänner", German in Switzerland writes
 * 1’234.50, English in England puts the day first. A family without a region
 * (or a language its region doesn't speak) formats exactly as before.
 */

const WEBAPP = join(__dirname, "..");
const read = (path: string) => readFileSync(join(WEBAPP, path), "utf8");
const codeOnly = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const JAN = new Date(2026, 0, 5, 12);
const NUMBER = 1234.5;

test.describe("the Intl tag", () => {
  test("the region picks the variant of the screen's language", () => {
    expect(getIntlLocale("de", "AT-9")).toBe("de-AT");
    expect(getIntlLocale("de", "CH-ZH")).toBe("de-CH");
    expect(getIntlLocale("fr", "CH-VD")).toBe("fr-CH");
    expect(getIntlLocale("fr", "BE")).toBe("fr-BE");
    expect(getIntlLocale("en", "GB-ENG")).toBe("en-GB");
    expect(getIntlLocale("en", "ie")).toBe("en-IE");
  });

  test("no region, or a region that doesn't speak the language, is today's tag", () => {
    for (const { code, bcp47 } of LOCALES) {
      expect(getIntlLocale(code), code).toBe(bcp47);
      expect(getIntlLocale(code, null), code).toBe(bcp47);
      expect(getIntlLocale(code, ""), code).toBe(bcp47);
    }
    expect(getIntlLocale("de", "DE-BY")).toBe("de-DE");
    expect(getIntlLocale("en", "DE-BY")).toBe("en-US"); // an English screen in Germany stays English
    expect(getIntlLocale("zh", "DE-NW")).toBe("zh-CN");
    expect(getIntlLocale("fr", "US")).toBe("fr-FR");
    expect(getIntlLocale("nl", "NL")).toBe("en-US"); // unknown language: English
  });

  test("every country a language lists is a tag this runtime's Intl knows", () => {
    for (const { code } of LOCALES) {
      for (const country of LOCALE_DATA[code].regions) {
        const tag = `${code}-${country}`;
        expect(Intl.DateTimeFormat.supportedLocalesOf([tag]), tag).toEqual([tag]);
        expect(getIntlLocale(code, country), tag).toBe(tag);
      }
    }
  });
});

test.describe("what a family reads", () => {
  // ICU builds differ in the space (NBSP or narrow NBSP) and the Swiss apostrophe (' or ’).
  const plain = (s: string) => s.replace(/[\u00a0\u202f]/g, " ").replace(/’/g, "'");
  const long = (tag: string) => JAN.toLocaleDateString(tag, { day: "numeric", month: "long", year: "numeric" });
  const num = (tag: string) => plain(new Intl.NumberFormat(tag, { minimumFractionDigits: 2 }).format(NUMBER));

  test("German in Austria says Jänner, German in Germany Januar", () => {
    expect(long(getIntlLocale("de", "AT-9"))).toBe("5. Jänner 2026");
    expect(long(getIntlLocale("de", "DE-BY"))).toBe("5. Januar 2026");
    expect(long(getIntlLocale("de", null))).toBe("5. Januar 2026");
  });

  test("German in Switzerland groups with an apostrophe and decimals with a point", () => {
    expect(num(getIntlLocale("de", "CH-ZH"))).toBe("1'234.50");
    expect(num(getIntlLocale("de", "DE-BY"))).toBe("1.234,50");
    expect(num(getIntlLocale("fr", "FR"))).toBe("1 234,50");
  });

  test("English in England puts the day first, without a region the month", () => {
    expect(JAN.toLocaleDateString(getIntlLocale("en", "GB-ENG"))).toBe("05/01/2026");
    expect(JAN.toLocaleDateString(getIntlLocale("en", null))).toBe("1/5/2026");
  });

  test("Chinese and French keep their own forms", () => {
    expect(long(getIntlLocale("zh", null))).toBe("2026年1月5日");
    expect(long(getIntlLocale("fr", null))).toBe("5 janvier 2026");
  });

  test("date-fns follows the same region where it has the variant", () => {
    expect(format(JAN, "MMMM", { locale: getDateFnsLocale("de", "AT-9") })).toBe("Jänner");
    expect(format(JAN, "MMMM", { locale: getDateFnsLocale("de", "DE-BY") })).toBe("Januar");
    expect(format(JAN, "P", { locale: getDateFnsLocale("en", "GB-ENG") })).toBe("05/01/2026");
    expect(format(JAN, "P", { locale: getDateFnsLocale("en", null) })).toBe("01/05/2026");
    expect(format(JAN, "P", { locale: getDateFnsLocale("fr", "CH-GE") })).toBe("05.01.2026");
    // No Swiss German in date-fns: plain German (the numbers come from Intl).
    expect(getDateFnsLocale("de", "CH-ZH")).toBe(DATE_FNS_LOCALES.de);
    for (const { code } of LOCALES) expect(getDateFnsLocale(code, null)).toBe(DATE_FNS_LOCALES[code]);
  });

  test("money is written the screen's way, not the browser's", () => {
    expect(plain(formatCents(123450, "EUR", "de-DE"))).toBe("1.234,50 €");
    expect(plain(formatCents(123450, "EUR", "en-US"))).toBe("€1,234.50");
    expect(plain(formatCents(123450, "CHF", "de-CH"))).toBe("CHF 1'234.50");
    expect(plain(formatCents(123450, "EUR", "zh-CN"))).toBe("€1,234.50");
  });

  test("a day reads in the language's own order; German exactly as before", () => {
    const xmas = new Date(2026, 11, 25, 12);
    // What the German date-fns patterns these replace gave in German.
    expect(formatDay(xmas, "de-DE", "dayMonth")).toBe(format(xmas, "d. MMM", { locale: DATE_FNS_LOCALES.de }));
    expect(formatDay(xmas, "de-DE", "weekdayDayMonth")).toBe(format(xmas, "EEE, d. MMM", { locale: DATE_FNS_LOCALES.de }));
    expect(formatDay(xmas, "de-DE", "fullDate")).toBe(format(xmas, "EEEE, d. MMMM yyyy", { locale: DATE_FNS_LOCALES.de }));
    // And what they gave everyone else: "Fri, 25. Dec", "周五, 25. 12月".
    expect(formatDay(xmas, "en-US", "weekdayDayMonth")).toBe("Fri, Dec 25");
    expect(formatDay(xmas, "en-GB", "weekdayDayMonth")).toBe("Fri 25 Dec");
    expect(formatDay(xmas, "fr-FR", "dayMonthLong")).toBe("25 décembre");
    expect(formatDay(xmas, "zh-CN", "dayMonth")).toBe("12月25日");
    expect(formatDay(new Date(2026, 0, 5, 12), "de-AT", "dayMonthLong")).toBe("5. Jänner");
    // The end of a break and the next school day keep German's comma-less form.
    const wed = new Date(2026, 9, 7, 12);
    expect(formatDay(wed, "de-DE", "weekdayDayMonthCompact")).toBe(format(wed, "EEE d. MMM", { locale: DATE_FNS_LOCALES.de }));
    expect(formatDay(wed, "de-DE", "weekdayDayMonthCompact")).toBe("Mi. 7. Okt.");
    expect(formatDay(wed, "fr-FR", "weekdayDayMonthCompact")).toBe("mer. 7 oct.");
    expect(formatDay(wed, "en-US", "weekdayDayMonthCompact")).toBe("Wed, Oct 7");
  });

  test("a push's event time is the family's clock, not always German", () => {
    const prev = process.env.TZ;
    process.env.TZ = "UTC";
    try {
      expect(formatEventTime("2026-01-05T15:05:00Z", "de-DE")).toBe("15:05");
      expect(plain(formatEventTime("2026-01-05T15:05:00Z", "en-US"))).toBe("03:05 PM");
      expect(formatEventTime("2026-01-05T15:05:00Z", "en-GB")).toBe("15:05");
      expect(formatEventTime("2026-01-05T15:05:00Z", "zh-CN")).toBe("15:05");
    } finally {
      if (prev === undefined) delete process.env.TZ;
      else process.env.TZ = prev;
    }
  });
});

test.describe("nothing formats by the browser or by a fixed language any more", () => {
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return /\.(ts|tsx)$/.test(name) ? [path] : [];
    });
  }
  const files = sources(join(WEBAPP, "src")).map((p) => ({ path: relative(WEBAPP, p), src: codeOnly(readFileSync(p, "utf8")) }));

  test("no toLocale…String() without a locale, no \"default\", no NumberFormat(undefined)", () => {
    const offenders: string[] = [];
    for (const { path, src } of files) {
      for (const pattern of [/\.toLocale(Date|Time)?String\(\)/, /toLocale(Date|Time)?String\("default"/, /Intl\.(NumberFormat|DateTimeFormat|RelativeTimeFormat)\(undefined/]) {
        if (pattern.test(src)) offenders.push(`${path} ${pattern}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("no component picks a date pattern by asking whether the language is German", () => {
    const offenders = files.filter(({ src }) => /locale === "de" \? "/.test(src)).map((f) => f.path);
    expect(offenders).toEqual([]);
  });

  test("no date-fns pattern fixes the German day-then-month order for every language", () => {
    // "d. MMM" read "25. Dec" in English and "25. 12月" in Chinese; formatDay() replaces it.
    const offenders = files.filter(({ src }) => /"(EEEE?,? )?d\. MMMM?( yyyy)?"/.test(src)).map((f) => f.path);
    expect(offenders).toEqual([]);
  });

  test("push times are not German by hand", () => {
    expect(codeOnly(read("src/lib/notifications/format.ts"))).not.toContain('"de-DE"');
  });

  test("components ask the region-aware hooks, not the bare language", () => {
    const bare = files.filter(({ src }) => /getDateFnsLocale\((useLocale\(\)|locale)\)|getIntlLocale\((useLocale\(\)|locale)\)/.test(src)).map((f) => f.path);
    expect(bare).toEqual([]);
  });

  test("the event reminder no longer stores a German body", () => {
    expect(codeOnly(read("src/app/api/cron/schedule-event-reminders/route.ts"))).not.toContain("Beginnt um");
  });
});

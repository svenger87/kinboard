import { DEFAULT_LOCALE, localeEntry, matchLocale } from "./locales";
import { localeData } from "./locale-data";

/**
 * The BCP-47 tag for `Intl` / `toLocaleString` / `toLocaleDateString`: the
 * interface language, written the way the family's region writes it
 * (RFC-015 §4.3). The region shapes the formatting, never the language.
 *
 *   de + AT-9    → de-AT   ("Jänner")
 *   de + CH-ZH   → de-CH   (1’234.50)
 *   fr + CH-VD   → fr-CH
 *   en + GB-ENG  → en-GB   (day before month)
 *   de + no region, or a region where the language isn't spoken (en + DE)
 *                → the registry's default tag (de-DE, en-US): as before
 *
 * `region` is a holiday-region code (`AT-9`, `GB-ENG`, `CH`); its first two
 * letters are the country. Which countries count is `regions` in
 * src/i18n/locale-data.ts. Components use `useIntlLocale()`, which reads the
 * region for them; the server passes the family's region itself.
 */
export function getIntlLocale(locale: string, region?: string | null): string {
  const entry = localeEntry(matchLocale(locale)) ?? localeEntry(DEFAULT_LOCALE)!;
  const country = typeof region === "string" ? region.slice(0, 2).toUpperCase() : "";
  if (country && localeData(entry.code).regions.includes(country)) {
    const tag = `${entry.code}-${country}`;
    if (tag !== entry.bcp47 && isKnownTag(tag)) return tag;
  }
  return entry.bcp47;
}

const known = new Map<string, boolean>();

/** True when this runtime's Intl has the tag itself, not only its language (a runtime with small ICU). */
function isKnownTag(tag: string): boolean {
  let answer = known.get(tag);
  if (answer === undefined) {
    try {
      answer = new Intl.DateTimeFormat(tag).resolvedOptions().locale === tag;
    } catch {
      answer = false;
    }
    known.set(tag, answer);
  }
  return answer;
}

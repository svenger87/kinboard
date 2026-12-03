import {
  de,
  deAT,
  enAU,
  enCA,
  enGB,
  enIE,
  enIN,
  enNZ,
  enUS,
  enZA,
  fr,
  frCA,
  frCH,
  zhCN,
  type Locale as DateFnsLocale,
} from "date-fns/locale";
import { DEFAULT_LOCALE, isSupportedLocale, matchLocale, type Locale } from "@/i18n/locales";
import { getIntlLocale } from "@/i18n/intl-locale";

/**
 * date-fns's locale per interface language. Typed `Record<Locale, …>`, so a
 * language added to src/i18n/locales.ts without an entry here fails tsc.
 */
export const DATE_FNS_LOCALES: Readonly<Record<Locale, DateFnsLocale>> = {
  en: enUS,
  de,
  fr,
  zh: zhCN,
};

/**
 * The regional variants date-fns has, by the Intl tag getIntlLocale picks
 * (RFC-015 §4.3). A tag that isn't here (de-CH, fr-BE…) uses its language's
 * locale: date-fns has no Swiss German, and CLDR's differences there are in
 * numbers, which Intl draws.
 */
const REGIONAL: Readonly<Record<string, DateFnsLocale>> = {
  "de-AT": deAT,
  "en-GB": enGB,
  "en-IE": enIE,
  "en-AU": enAU,
  "en-NZ": enNZ,
  "en-CA": enCA,
  "en-ZA": enZA,
  "en-IN": enIN,
  "fr-CH": frCH,
  "fr-CA": frCA,
};

/**
 * Maps an app UI locale code (from next-intl) to the matching date-fns locale
 * for date/time formatting, in the family's region's variant when it has one
 * (`region` is a holiday-region code). Falls back to English for anything
 * unrecognized. Components use `useDateFnsLocale()`, which reads the region.
 */
export function getDateFnsLocale(locale: string, region?: string | null): DateFnsLocale {
  const code = isSupportedLocale(locale) ? locale : (matchLocale(locale) ?? DEFAULT_LOCALE);
  if (region) {
    const regional = REGIONAL[getIntlLocale(code, region)];
    if (regional) return regional;
  }
  return DATE_FNS_LOCALES[code];
}

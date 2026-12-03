import { de, enUS, fr, zhCN, type Locale as DateFnsLocale } from "date-fns/locale";
import { DEFAULT_LOCALE, isSupportedLocale, type Locale } from "@/i18n/locales";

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
 * Maps an app UI locale code (from next-intl) to the matching date-fns locale
 * for date/time formatting. Falls back to English for anything unrecognized.
 */
export function getDateFnsLocale(locale: string): DateFnsLocale {
  return DATE_FNS_LOCALES[isSupportedLocale(locale) ? locale : DEFAULT_LOCALE];
}

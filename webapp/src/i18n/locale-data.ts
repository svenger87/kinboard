import { DEFAULT_LOCALE, localeEntry, type Locale } from "./locales";

/**
 * Per-language data that isn't a message, keyed by the registry's codes
 * (RFC-015 §4.2). Typed `Record<Locale, …>`, so adding a language to
 * src/i18n/locales.ts without an entry here fails tsc, and
 * e2e/locale-registry.spec.ts checks every entry at runtime too.
 *
 * date-fns and react-day-picker locales are not here: importing them would
 * put every date-fns locale into every bundle that reads this file. They
 * live in src/lib/date-fns-locale.ts and components/ui/calendar.tsx, typed
 * the same way.
 */
export interface LocaleData {
  /** OpenWeatherMap's `lang` parameter for this language. */
  openWeather: string;
  /** Words added to a product image search so it finds the product, not its namesake. */
  imageSearchBias: string;
}

export const LOCALE_DATA: Readonly<Record<Locale, LocaleData>> = {
  en: { openWeather: "en", imageSearchBias: "product buy" },
  de: { openWeather: "de", imageSearchBias: "Produkt kaufen" },
  fr: { openWeather: "fr", imageSearchBias: "produit acheter" },
  zh: { openWeather: "zh_cn", imageSearchBias: "商品 购买" },
};

/** The data for a language, English's for one Tiedenwerk doesn't ship. */
export function localeData(code: string | null | undefined): LocaleData {
  const entry = localeEntry(code);
  return LOCALE_DATA[entry ? entry.code : DEFAULT_LOCALE];
}

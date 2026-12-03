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
  /**
   * Countries whose own way of writing dates and numbers in this language
   * replaces the default (RFC-015 §4.3): a family whose holiday region is in
   * one of them formats as `<code>-<country>`, so German in Austria writes
   * "Jänner" and German in Switzerland 1’234.50. Only countries where the
   * language is spoken: an English screen in Germany keeps English
   * formatting, because CLDR's en-DE mixes the two and date-fns, which draws
   * most dates, has no such locale; the screen would disagree with itself.
   */
  regions: readonly string[];
}

export const LOCALE_DATA: Readonly<Record<Locale, LocaleData>> = {
  en: { openWeather: "en", imageSearchBias: "product buy", regions: ["US", "GB", "IE", "AU", "NZ", "CA", "ZA", "IN"] },
  de: { openWeather: "de", imageSearchBias: "Produkt kaufen", regions: ["DE", "AT", "CH", "LI", "LU", "BE"] },
  fr: { openWeather: "fr", imageSearchBias: "produit acheter", regions: ["FR", "CH", "BE", "LU", "MC", "CA"] },
  zh: { openWeather: "zh_cn", imageSearchBias: "商品 购买", regions: ["CN"] },
};

/** The data for a language, English's for one Tiedenwerk doesn't ship. */
export function localeData(code: string | null | undefined): LocaleData {
  const entry = localeEntry(code);
  return LOCALE_DATA[entry ? entry.code : DEFAULT_LOCALE];
}

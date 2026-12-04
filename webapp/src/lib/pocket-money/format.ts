import { formatNumber } from "@/i18n/format-number";

/**
 * Currency-formatted display string from a cents amount.
 *
 * Falls back to `<n.nn> <code>` for non-ISO-4217 currency codes (Yahoo
 * sometimes hands back `GBp` for London-pence stocks; same kind of
 * problem may surface here on certain locales). Same fallback pattern
 * we already use in the Stonks plugin.
 */
export function formatCents(cents: number, currency: string, locale?: string): string {
  try {
    // `locale` is the screen's Intl tag (useIntlLocale()). Without it the
    // browser's own language decided, so a German board in an English
    // browser wrote "€5.00" (RFC-015 §4.1).
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      maximumFractionDigits: 2,
    }).format(cents / 100);
  } catch {
    return `${formatNumber(cents / 100, locale, 2)} ${currency}`;
  }
}

/**
 * A number for the screen, written the board's way: `locale` is the Intl
 * tag from useIntlLocale() (or getIntlLocale() on the server), so the
 * family's language and region decide the decimal mark and the grouping —
 * 1,5 kW in German, 1.5 kW in English, 1’234.5 in Switzerland.
 *
 * `toFixed` always writes a dot and never groups, which is why a German
 * dashboard read "1.5 kW" beside "9,08 kWh" in the same row.
 * e2e/number-format-source.spec.ts keeps the remaining `toFixed` calls to the
 * ones that are not shown to anyone.
 *
 *   formatNumber(1.5, "de-DE", 1)  → "1,5"     (like toFixed(1))
 *   formatNumber(1.5, "de-DE", 0, 2) → "1,5"   (up to two places)
 */
export function formatNumber(
  value: number,
  locale: string | undefined,
  minimumFractionDigits = 0,
  maximumFractionDigits = minimumFractionDigits,
): string {
  try {
    return new Intl.NumberFormat(locale, { minimumFractionDigits, maximumFractionDigits }).format(value);
  } catch {
    return value.toFixed(maximumFractionDigits);
  }
}

/**
 * A calendar day written the way the screen's language and the family's
 * region write it (RFC-015 §4.3): "Fr., 25. Dez.", "Fri, Dec 25",
 * "ven. 25 déc.", "12月25日周五".
 *
 * These replace date-fns patterns such as "EEE, d. MMM", which fixed the
 * German order for every language: an English screen read "Fri, 25. Dec"
 * and a Chinese one "周五, 25. 12月". German reads exactly as before.
 * `intlLocale` is useIntlLocale() on a screen, getFamilyFormat() on the server.
 */
export const DAY_STYLES = {
  /** 25. Dez. · Dec 25 · 25 déc. · 12月25日 */
  dayMonth: { day: "numeric", month: "short" },
  /** 25. Dezember · December 25 · 25 décembre · 12月25日 */
  dayMonthLong: { day: "numeric", month: "long" },
  /** 25. Dez. 2026 · Dec 25, 2026 · 25 déc. 2026 · 2026年12月25日 */
  dayMonthYear: { day: "numeric", month: "short", year: "numeric" },
  /** Fr., 25. Dez. · Fri, Dec 25 · ven. 25 déc. · 12月25日周五 */
  weekdayDayMonth: { weekday: "short", day: "numeric", month: "short" },
  /** Freitag, 25. Dez. · Friday, Dec 25 */
  longWeekdayDayMonth: { weekday: "long", day: "numeric", month: "short" },
  /** Freitag, 25. Dezember · Friday, December 25 */
  longWeekdayDayMonthLong: { weekday: "long", day: "numeric", month: "long" },
  /** Freitag, 25. Dezember 2026 · Friday, December 25, 2026 */
  fullDate: { weekday: "long", day: "numeric", month: "long", year: "numeric" },
} as const satisfies Record<string, Intl.DateTimeFormatOptions>;

export type DayStyle = keyof typeof DAY_STYLES | "weekdayDayMonthCompact";

/**
 * `weekdayDayMonthCompact` is `weekdayDayMonth` where German keeps the form
 * its date lines always had without a comma after the weekday ("bis Mi.
 * 7. Okt.", "Für Di. 27. Okt. einpacken"): the end of a break, the next
 * school day, a turn's day. Every other language reads as `weekdayDayMonth`.
 *
 * `timeZone` is for a moment that belongs to somewhere else — a photo's
 * taken-at instant, say: the caller shifts the instant by the place's own
 * UTC offset and passes "UTC", so the day named is the day it was there.
 */
export function formatDay(date: Date, intlLocale: string, style: DayStyle, timeZone?: string): string {
  if (style === "weekdayDayMonthCompact") {
    const text = date.toLocaleDateString(intlLocale, { ...DAY_STYLES.weekdayDayMonth, ...(timeZone ? { timeZone } : {}) });
    return /^de\b/i.test(intlLocale) ? text.replace(/^([^\s,]+), /, "$1 ") : text;
  }
  return date.toLocaleDateString(intlLocale, { ...DAY_STYLES[style], ...(timeZone ? { timeZone } : {}) });
}

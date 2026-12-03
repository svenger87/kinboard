// Single source of truth for every language Tiedenwerk ships (RFC-015 §4.2).
//
// To add a language:
//   1. Add one entry below.
//   2. Drop in messages/<code>.json. `npm run i18n:missing -- <code>` lists
//      what is still untranslated; a key you leave out reads in English (see
//      src/i18n/request.ts and src/lib/notifications/messages.ts).
//   3. Fill in the per-language tables that are typed `Record<Locale, …>`:
//      src/i18n/locale-data.ts, getDateFnsLocale() in
//      src/lib/date-fns-locale.ts, RDP_LOCALES in components/ui/calendar.tsx,
//      and STRINGS in app/global-error.tsx. tsc refuses a missing entry, and
//      e2e/locale-registry.spec.ts names the site.
//   4. Add the language to desktop/ui/i18n.js (the desktop app's own words).
//
// Everything else (locale negotiation, both language switchers, server texts,
// Intl formatting, the CI checker) derives from this array.
//
// Fields:
//   code    the language code: the cookie value, the messages file name and
//           the `settings.locale` value.
//   label   the short switcher label.
//   native  the language's name in itself, for Settings → Language.
//   bcp47   the default Intl tag for dates and numbers, used when the family's
//           region doesn't name a better one.
//   status  "maintained": complete and reviewed, CI fails on a missing key.
//           "community": any coverage, missing keys read in English and CI
//           reports the coverage. At most four maintained languages (§4.5).
//   dir     writing direction for <html dir>. Every language so far is ltr.
//   parent  optional: a regional overlay's base language (e.g. "de" for a
//           future de-CH). Messages merge en → parent → the language.
//
// This file has no imports on purpose: scripts/check-i18n.mjs loads it
// directly with Node's type stripping.
export type LocaleStatus = "maintained" | "community";

export const LOCALES = [
  { code: "en", label: "EN", native: "English", bcp47: "en-US", status: "maintained", dir: "ltr" },
  { code: "de", label: "DE", native: "Deutsch", bcp47: "de-DE", status: "maintained", dir: "ltr" },
  { code: "fr", label: "FR", native: "Français", bcp47: "fr-FR", status: "maintained", dir: "ltr" },
  { code: "zh", label: "ZH", native: "简体中文", bcp47: "zh-CN", status: "maintained", dir: "ltr" },
] as const satisfies readonly {
  code: string;
  label: string;
  native: string;
  bcp47: string;
  status: LocaleStatus;
  dir: "ltr" | "rtl";
  parent?: string;
}[];

export type Locale = (typeof LOCALES)[number]["code"];
export type LocaleEntry = (typeof LOCALES)[number];

export const SUPPORTED_LOCALES: readonly Locale[] = LOCALES.map((l) => l.code);

export const DEFAULT_LOCALE: Locale = "en";

export const LOCALE_COOKIE = "NEXT_LOCALE";

export function isSupportedLocale(value: unknown): value is Locale {
  return typeof value === "string" && (SUPPORTED_LOCALES as readonly string[]).includes(value);
}

/** The registry entry for a language, or undefined for one Tiedenwerk doesn't ship. */
export function localeEntry(code: string | null | undefined): LocaleEntry | undefined {
  return LOCALES.find((l) => l.code === code);
}

/**
 * The languages whose messages are laid over each other for `code`, base
 * first: always English, then the parent if there is one, then the language
 * itself. `["en"]` for English and for anything unknown.
 */
export function messageChain(code: string): Locale[] {
  const entry = localeEntry(code);
  if (!entry || entry.code === DEFAULT_LOCALE) return [DEFAULT_LOCALE];
  const parent = (entry as { parent?: string }).parent;
  const chain: Locale[] = [DEFAULT_LOCALE];
  if (isSupportedLocale(parent) && parent !== DEFAULT_LOCALE) chain.push(parent);
  chain.push(entry.code);
  return chain;
}

/**
 * The supported language an IETF tag asks for, matching the longest code: a
 * future `de-CH` beats `de` for "de-CH", "de-AT" gets `de`, "zh-Hans-CN" gets
 * `zh`. A code matches the whole tag or a prefix ending at a subtag boundary,
 * so "frr" (North Frisian) is not French.
 */
export function matchLocale(tag: string | null | undefined): Locale | null {
  const wanted = (tag ?? "").trim().toLowerCase().replace(/_/g, "-");
  if (!wanted) return null;
  let best: Locale | null = null;
  for (const { code } of LOCALES) {
    const c = code.toLowerCase();
    if ((wanted === c || wanted.startsWith(`${c}-`)) && (!best || code.length > best.length)) best = code;
  }
  return best;
}

/** The first supported language in an Accept-Language header, by the order it lists them. */
export function localeFromAcceptLanguage(acceptLanguage: string | null | undefined): Locale | null {
  if (!acceptLanguage) return null;
  const parts = acceptLanguage
    .split(",")
    .map((part, index) => {
      const [tag, ...params] = part.split(";");
      const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
      const weight = q ? Number(q.slice(2)) : 1;
      return { tag: tag.trim(), weight: Number.isFinite(weight) ? weight : 0, index };
    })
    .filter((p) => p.tag && p.weight > 0)
    .sort((a, b) => b.weight - a.weight || a.index - b.index);
  for (const { tag } of parts) {
    const match = matchLocale(tag);
    if (match) return match;
  }
  return null;
}

/**
 * The locale a request is served in: the `NEXT_LOCALE` cookie when it names
 * a supported locale, else the first supported language in Accept-Language,
 * else English. `src/i18n/request.ts` uses it for pages; server routes that
 * put text into their JSON use it so the text matches the page around it.
 */
export function negotiateLocale(cookieValue: string | null | undefined, acceptLanguage: string | null): Locale {
  if (isSupportedLocale(cookieValue)) return cookieValue;
  return localeFromAcceptLanguage(acceptLanguage) ?? DEFAULT_LOCALE;
}

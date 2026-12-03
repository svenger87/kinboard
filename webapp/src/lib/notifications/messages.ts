import { createTranslator } from "next-intl";
import en from "../../../messages/en.json";
import de from "../../../messages/de.json";
import fr from "../../../messages/fr.json";
import zh from "../../../messages/zh.json";
import { deepMerge } from "@/i18n/deep-merge";
import { DEFAULT_LOCALE, isSupportedLocale, messageChain, type Locale } from "@/i18n/locales";

// Every catalog, keyed by the registry's codes: `Record<Locale, …>` makes tsc
// refuse a language added to src/i18n/locales.ts without its import here.
const CATALOGS: Record<Locale, Record<string, unknown>> = { en, de, fr, zh };

// Each language laid over English through its chain (en, its parent, itself),
// exactly as the UI does (src/i18n/request.ts): a key a language lacks reads
// in English, never as its path, and an unknown language gets English. Until
// RFC-015 an unknown language got German, and only zh was merged.
const MESSAGES = Object.fromEntries(
  (Object.keys(CATALOGS) as Locale[]).map((code) => [
    code,
    messageChain(code).reduce<Record<string, unknown>>((merged, link) => deepMerge(merged, CATALOGS[link]), {}),
  ]),
) as Record<Locale, typeof en>;

function resolve(locale: string): { locale: Locale; messages: typeof en } {
  const code = isSupportedLocale(locale) ? locale : DEFAULT_LOCALE;
  return { locale: code, messages: MESSAGES[code] };
}

/** Translator for server-generated push payloads (namespace `push`). */
export function getPushTranslator(locale: string) {
  return createTranslator({ ...resolve(locale), namespace: "push" });
}

/**
 * The same, for another namespace a server-side text borrows its wording
 * from — a push, the Heute-Motor's hints as the Integration API reports
 * them, the weather conditions. `onError` is passed through, so a caller
 * with its own fallback can keep a missing value from being logged as a
 * failure.
 */
export function getTranslator(
  locale: string,
  namespace: "assistantActions" | "attention.hints" | "holidays" | "pocketMoney" | "weather.condition",
  onError?: (error: unknown) => void,
) {
  return createTranslator({ ...resolve(locale), namespace, ...(onError ? { onError } : {}) });
}

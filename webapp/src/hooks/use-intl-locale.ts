"use client";

import { useLocale } from "next-intl";
import { useSetting } from "./use-supabase-queries";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import { parseRegionSetting } from "@/lib/holidays/region";
import { getIntlLocale } from "@/i18n/intl-locale";
import { getDateFnsLocale } from "@/lib/date-fns-locale";

/**
 * The family's holiday region code, for formatting (RFC-015 §4.3). Null
 * before it loads, on /join and for a family without one: formatting is
 * then the language's default, exactly as before. Same query as
 * useHolidayRegion, so this costs no extra request.
 */
export function useFormatRegion(): string | null {
  const { data } = useSetting<unknown>(SETTINGS_KEYS.holidayRegion, null);
  return parseRegionSetting(data)?.code ?? null;
}

/** The Intl tag for this screen: its language, written the way the family's region writes it. */
export function useIntlLocale(): string {
  return getIntlLocale(useLocale(), useFormatRegion());
}

/** date-fns's locale for this screen: its language, in the region's variant where date-fns has one. */
export function useDateFnsLocale() {
  return getDateFnsLocale(useLocale(), useFormatRegion());
}

import { createAdminClient } from "@/lib/db/server";
import { DEFAULT_LOCALE, isSupportedLocale, localeFromAcceptLanguage, type Locale } from "@/i18n/locales";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import { parseRegionSetting, resolveRegion } from "@/lib/holidays/region";
import { familyHolidayRegion } from "@/lib/family-time";

/**
 * The language a region's country speaks, where Tiedenwerk ships it. Small and
 * explicit on purpose: a country that is not here gets English.
 *
 * Switzerland is German: it is the majority language, and the cantons
 * OpenHolidays names in German are most of them. A French- or
 * Italian-speaking canton still gets German names until the family picks a
 * language; picking one always wins. Belgium and Luxembourg get French: of
 * the languages Tiedenwerk ships, it is the one most of their families read
 * (Belgium's majority speaks Dutch, which Tiedenwerk does not ship).
 */
export const COUNTRY_LANGUAGE: Readonly<Record<string, Locale>> = Object.freeze({
  DE: "de",
  AT: "de",
  LI: "de",
  CH: "de",
  FR: "fr",
  MC: "fr",
  LU: "fr",
  BE: "fr",
});

const isSupported = isSupportedLocale;

/** The language a holiday region's country suggests, or null when it suggests none Tiedenwerk ships. */
export function regionLanguage(regionCode: string | null | undefined): Locale | null {
  const country = resolveRegion(regionCode)?.country;
  return (country && COUNTRY_LANGUAGE[country]) || null;
}

/**
 * The language the server speaks in, wherever it says something (RFC-015
 * §4.1): the family's saved `locale` when it is one Tiedenwerk ships, else
 * the language of its holiday region's country, else the asking device's
 * language (its `NEXT_LOCALE` cookie, then its Accept-Language), else
 * English. A push or a cron has no device and stops at the family. The
 * region counts whether or not it was chosen: a migrated DE-NI is still a
 * German family.
 */
export function resolveServerLocale(sources: {
  family?: unknown;
  region?: string | null;
  device?: string | null;
  acceptLanguage?: string | null;
}): Locale {
  if (isSupported(sources.family)) return sources.family;
  const fromRegion = regionLanguage(sources.region);
  if (fromRegion) return fromRegion;
  if (isSupported(sources.device)) return sources.device;
  return localeFromAcceptLanguage(sources.acceptLanguage) ?? DEFAULT_LOCALE;
}

/**
 * The family's language for anything said on its behalf: holiday and school
 * names, attention titles for assistants, pushes. resolveServerLocale with
 * no device.
 */
export function resolveFamilyLanguage(savedLocale: unknown, regionCode: string | null | undefined): Locale {
  return resolveServerLocale({ family: savedLocale, region: regionCode ?? null });
}

/**
 * resolveFamilyLanguage, read from the family's settings. The region is only
 * read when no language is saved. Throws on a database error, so a caller
 * records it rather than naming things in a language nobody chose.
 */
export async function familyContentLanguage(
  familyId: string,
  db: ReturnType<typeof createAdminClient> = createAdminClient(),
): Promise<Locale> {
  const { data, error } = await (db as any)
    .from("settings")
    .select("value")
    .eq("family_id", familyId)
    .eq("key", SETTINGS_KEYS.locale)
    .maybeSingle();
  if (error) throw error;
  const saved = data?.value;
  if (isSupported(saved)) return saved;
  const region = await familyHolidayRegion(familyId, db);
  return resolveFamilyLanguage(saved, region?.code);
}

/** Families per query in familyContentLanguages: 200 UUIDs keep the URL near 8 KB. */
export const LANGUAGE_BATCH = 200;

/**
 * familyContentLanguage for many families: one query per LANGUAGE_BATCH
 * families, reading `locale` and `holiday_region` together, instead of up to
 * two per family. Same rule, so the cron compares against the language
 * syncFamily will actually fetch in. Every family asked for is in the answer.
 * Throws on a database error.
 */
export async function familyContentLanguages(
  familyIds: string[],
  db: ReturnType<typeof createAdminClient> = createAdminClient(),
): Promise<Map<string, Locale>> {
  const ids = [...new Set(familyIds)];
  const saved = new Map<string, { locale?: unknown; region?: unknown }>();
  for (let i = 0; i < ids.length; i += LANGUAGE_BATCH) {
    const chunk = ids.slice(i, i + LANGUAGE_BATCH);
    const { data, error } = await (db as any)
      .from("settings")
      .select("family_id, key, value")
      .in("family_id", chunk)
      .in("key", [SETTINGS_KEYS.locale, SETTINGS_KEYS.holidayRegion]);
    if (error) throw error;
    for (const row of (data ?? []) as { family_id: string; key: string; value: unknown }[]) {
      const entry = saved.get(String(row.family_id)) ?? {};
      if (row.key === SETTINGS_KEYS.locale) entry.locale = row.value;
      else entry.region = row.value;
      saved.set(String(row.family_id), entry);
    }
  }
  return new Map(
    ids.map((id) => {
      const entry = saved.get(id);
      return [id, resolveFamilyLanguage(entry?.locale, parseRegionSetting(entry?.region)?.code ?? null)] as const;
    }),
  );
}

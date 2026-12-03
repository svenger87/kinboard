import { createAdminClient } from "@/lib/db/server";
import { DEFAULT_LOCALE, LOCALE_COOKIE, type Locale } from "@/i18n/locales";
import { familyContentLanguage, resolveServerLocale } from "@/lib/family-language";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import { parseRegionSetting } from "@/lib/holidays/region";

/**
 * The family's language for everything the server says on its behalf with
 * no request to ask (pushes, crons, assistant texts): its saved `locale`,
 * else the language its holiday region's country speaks, else English
 * (RFC-015 §4.1; the rule is resolveServerLocale in family-language.ts).
 *
 * Until RFC-015 this fell back to German and integration-attention.ts to
 * English, so a family with no saved language got German pushes and
 * English assistant hints. Migration 108 saved the language every family
 * had been getting, so nothing changed for an existing family; a new one
 * starts with its creator's language (src/lib/family-create.ts).
 *
 * Never throws: a lookup failure must not fail a notification batch, so it
 * answers English.
 */
export async function getFamilyLocale(familyId: string, db: ReturnType<typeof createAdminClient> = createAdminClient()): Promise<Locale> {
  try {
    return await familyContentLanguage(familyId, db);
  } catch {
    return DEFAULT_LOCALE;
  }
}

/**
 * The language for a server text a device asked for (a test push, an
 * assistant's status read): the family's language when it has one saved or
 * its region implies one, else the device's cookie, else its
 * Accept-Language, else English.
 */
export async function requestServerLocale(
  request: { headers: Headers; cookies?: { get(name: string): { value: string } | undefined } },
  familyId: string | null,
  db: ReturnType<typeof createAdminClient> = createAdminClient(),
): Promise<Locale> {
  let saved: unknown = null;
  let region: string | null = null;
  if (familyId) {
    try {
      const { data, error } = await (db as any)
        .from("settings")
        .select("key, value")
        .eq("family_id", familyId)
        .in("key", [SETTINGS_KEYS.locale, SETTINGS_KEYS.holidayRegion]);
      if (error) throw error;
      for (const row of (data ?? []) as { key: string; value: unknown }[]) {
        if (row.key === SETTINGS_KEYS.locale) saved = row.value;
        else region = parseRegionSetting(row.value)?.code ?? null;
      }
    } catch {
      // The device's own language still applies.
    }
  }
  return resolveServerLocale({
    family: saved,
    region,
    device: request.cookies?.get(LOCALE_COOKIE)?.value ?? null,
    acceptLanguage: request.headers.get("accept-language"),
  });
}

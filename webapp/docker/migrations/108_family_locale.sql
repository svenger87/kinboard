-- migrations/108_family_locale.sql — RFC-015 §4.1: every family has a saved
-- language, so the server's fallback can be English.
--
-- The server speaks a family's language when it has no request to ask
-- (pushes, crons, assistant texts). That language is the `locale` setting;
-- a family without one used to get German pushes (getFamilyLocale's old
-- fallback) and, for holiday names and assistant hints, its holiday
-- region's language or English (familyContentLanguage). From this release
-- on there is one rule everywhere -- saved language, else the region's,
-- else English -- so a family without a saved language would have its
-- pushes change from German to English overnight.
--
-- This writes the language each such family has been getting:
--   * its holiday region's language where the region names one
--     (COUNTRY_LANGUAGE in src/lib/family-language.ts: DE AT LI CH -> de,
--     FR MC LU BE -> fr). Those families got German pushes, which for the
--     French ones was the bug RFC-015 fixes; their holiday names were
--     already in this language.
--   * German when it has no region (or no region row): German pushes, as
--     before. Nothing else named in its language exists without a region.
--   * English for any other region (GB-ENG, US, NL…): its holiday names
--     and assistant hints were English already; only its pushes change,
--     from German to English.
-- e2e/family-locale-migration.spec.ts checks the CASE against
-- COUNTRY_LANGUAGE, so the two cannot drift.
--
-- A family created since 1.x already has a row (the join page saves its
-- creator's language). ON CONFLICT DO NOTHING keeps every row a family or
-- an earlier run wrote, so a second run inserts nothing. `settings` is
-- already in the change feed; nothing needs restarting.

INSERT INTO public.settings (family_id, key, value)
SELECT f.id,
       'locale',
       to_jsonb(
         CASE
           WHEN upper(left(r.value ->> 'code', 2)) IN ('DE', 'AT', 'LI', 'CH') THEN 'de'
           WHEN upper(left(r.value ->> 'code', 2)) IN ('FR', 'MC', 'LU', 'BE') THEN 'fr'
           WHEN coalesce(r.value ->> 'code', '') = '' THEN 'de'
           ELSE 'en'
         END
       )
FROM public.families f
LEFT JOIN public.settings r
  ON r.family_id = f.id AND r.key = 'holiday_region'
ON CONFLICT (family_id, key) DO NOTHING;

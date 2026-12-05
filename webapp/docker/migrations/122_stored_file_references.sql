-- migrations/122_stored_file_references.sql -- which stored files are still
-- referenced by any row (#705).
--
-- Pictures kept from the web (recipes, shopping items, goals, catalogued
-- devices), uploaded pictures and the photo library are files under
-- FILES_DIR (src/lib/files/store.ts). Rows hold their URL
-- (/storage/v1/object/public/<bucket>/<key>) or, for the photo library, the
-- key itself. Nothing removed a file once its row was gone, or once the row
-- was pointed at another picture, so they piled up on disk.
--
-- The webapp's nightly sweep (src/lib/files/sweep.ts) removes a file only
-- when no row anywhere names it. This function is how it asks: every
-- `<bucket>/<key>` that any row of any family names.
--
-- Deliberately wider than any list of image columns:
--   * every text, varchar, json and jsonb column (and arrays of them) of
--     every table in the app's schemas is searched for a storage URL, so a
--     picture referenced from a note, a layout or a column added later still
--     counts without editing this file;
--   * all rows, binned ones included (the recycle bin keeps deleted rows in
--     their tables with deleted_at set): a file goes only once its row is
--     purged and nothing else names it;
--   * every family's rows: a family restored from a JSON backup keeps the
--     URLs of the backup's family, so a file under one family's key can be
--     shown by another, and is kept while it is.
-- public.kept_images is left out: it records where a kept copy came from
-- (093), it does not show anything, and counting it would keep every copy
-- forever.
--
-- Fails rather than answering short: a table that cannot be read raises,
-- and so does a row that row level security would hide (row_security is
-- off for the call, which raises instead of filtering). The sweep then
-- removes nothing. A missed reference must never be the reason a file goes.
--
-- What counts as a URL's key, and which way each error goes: the match
-- stops at whitespace, quotes, brackets of every kind, `?`, `#`, `,`, `;`,
-- `|`, a backtick and a backslash, and a trailing `.`, `:` or `!` (the end
-- of a sentence) is dropped. Cut too short, a reference is still the start
-- of the file's key; too long, the webapp also tries it up to the first
-- character no key contains (lib/files/references.ts). Both keep the file.
-- Array columns are unnested, not read as one `{a,b}` string.
--
-- Answers {"families": <count>, "references": [...]}: the webapp removes
-- nothing when there is no family at all (an empty or wrong database), and
-- one object cannot be shortened by a row limit in front of the database.
-- It carries its own statement_timeout, which PostgREST applies to the
-- call, so a large install is not cut off by the API role's 8 s.
--
-- Additive: one new function. Server only: the browser roles cannot run it.

CREATE OR REPLACE FUNCTION public.stored_file_references()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET row_security = off
SET statement_timeout = '120s'
AS $$
DECLARE
  c record;
  found text[];
  refs text[] := ARRAY[]::text[];
  pattern CONSTANT text := '/storage/v1/object/(?:public|sign)/([A-Za-z0-9_-]+/[^][:space:]"''?#()<>{},;|`\\]+)';
BEGIN
  FOR c IN
    SELECT n.nspname AS sch, cl.relname AS tbl, a.attname AS col, (e.oid IS NOT NULL) AS is_array
      FROM pg_attribute a
      JOIN pg_class cl ON cl.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = cl.relnamespace
      JOIN pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_type e ON e.oid = t.typelem AND t.typcategory = 'A'
     WHERE n.nspname IN ('public', 'kinboard', 'tiedenwerk')
       AND cl.relkind IN ('r', 'p')
       AND a.attnum > 0
       AND NOT a.attisdropped
       AND (t.typcategory = 'S' OR t.typname IN ('json', 'jsonb')
            OR e.typcategory = 'S' OR e.typname IN ('json', 'jsonb'))
       AND NOT (n.nspname = 'public' AND cl.relname = 'kept_images')
  LOOP
    IF c.is_array THEN
      EXECUTE format(
        'SELECT coalesce(array_agg(DISTINCT m[1]), ARRAY[]::text[])
           FROM %I.%I x, unnest(x.%I) u(v), regexp_matches(u.v::text, $1, ''g'') m
          WHERE u.v::text LIKE ''%%/storage/v1/object/%%''',
        c.sch, c.tbl, c.col)
        INTO found USING pattern;
    ELSE
      EXECUTE format(
        'SELECT coalesce(array_agg(DISTINCT m[1]), ARRAY[]::text[])
           FROM %I.%I x, regexp_matches(x.%I::text, $1, ''g'') m
          WHERE x.%I::text LIKE ''%%/storage/v1/object/%%''',
        c.sch, c.tbl, c.col, c.col)
        INTO found USING pattern;
    END IF;
    refs := refs || found;
  END LOOP;

  -- The photo library holds keys in its private bucket, not URLs.
  refs := refs || ARRAY(
    SELECT 'family-photos/' || k
      FROM public.family_photos f, unnest(ARRAY[f.storage_path, f.thumbnail_path]) k
     WHERE k IS NOT NULL AND k <> ''
  );

  RETURN jsonb_build_object(
    'families', (SELECT count(*) FROM public.families),
    'references', to_jsonb(ARRAY(
      SELECT DISTINCT regexp_replace(r, '[.:!]+$', '')
        FROM unnest(refs) r
       ORDER BY 1
    ))
  );
END $$;

-- Only the service role: it reads every family's rows.
DO $$
BEGIN
  REVOKE ALL ON FUNCTION public.stored_file_references() FROM PUBLIC;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.stored_file_references() FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.stored_file_references() FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.stored_file_references() TO service_role;
  END IF;
END $$;

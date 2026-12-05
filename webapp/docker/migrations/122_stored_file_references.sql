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
-- `<bucket>/<key>` that any row of any family names, as one array.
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
-- A table that cannot be read raises, and the sweep then removes nothing:
-- a missed reference must never be the reason a file goes.
--
-- Returns an array rather than a set, so no row limit in front of the
-- database can shorten the list.
--
-- Additive: one new function. Server only: the browser roles cannot run it.

CREATE OR REPLACE FUNCTION public.stored_file_references()
RETURNS text[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c record;
  found text[];
  refs text[] := ARRAY[]::text[];
  -- <bucket>/<key> after the storage path, up to whatever cannot be part of
  -- a key the app writes: whitespace, a quote, a query, a fragment, a
  -- bracket. A key cut short this way is still a prefix of the real one,
  -- which the sweep counts as a reference (lib/files/references.ts).
  pattern CONSTANT text := '/storage/v1/object/(?:public|sign)/([A-Za-z0-9_-]+/[^[:space:]"''?#()<>\\]+)';
BEGIN
  FOR c IN
    SELECT n.nspname AS sch, cl.relname AS tbl, a.attname AS col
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
    EXECUTE format(
      'SELECT coalesce(array_agg(DISTINCT m[1]), ARRAY[]::text[])
         FROM %I.%I x, regexp_matches(x.%I::text, $1, ''g'') m
        WHERE x.%I::text LIKE ''%%/storage/v1/object/%%''',
      c.sch, c.tbl, c.col, c.col)
      INTO found USING pattern;
    refs := refs || found;
  END LOOP;

  -- The photo library holds keys in its private bucket, not URLs.
  refs := refs || ARRAY(
    SELECT 'family-photos/' || k
      FROM public.family_photos f, unnest(ARRAY[f.storage_path, f.thumbnail_path]) k
     WHERE k IS NOT NULL AND k <> ''
  );

  RETURN ARRAY(SELECT DISTINCT r FROM unnest(refs) r ORDER BY r);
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

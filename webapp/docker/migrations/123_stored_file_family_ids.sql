-- migrations/123_stored_file_family_ids.sql -- the file sweep also learns
-- which families exist (#705).
--
-- stored_file_references() (122) now answers
--   {"families": <count>, "family_ids": [...], "references": [...]}
-- The sweep (src/lib/files/sweep.ts) only ever removes a file from the folder
-- of a family that exists: a folder copied in for a family this database does
-- not hold (another server's, a deleted family's) is never its to remove. And
-- an unreferenced file in an existing family's folder that is older than the
-- sweep's first run here becomes removable under the same two runs, caps and
-- refusals as any other, so pictures left over from before the sweep do not
-- stay on disk for ever.
--
-- Same name, same arguments, same return type: CREATE OR REPLACE keeps the
-- grants, which are restated below unchanged. Everything else is 122's body.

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
    'family_ids', to_jsonb(ARRAY(SELECT id::text FROM public.families ORDER BY 1)),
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

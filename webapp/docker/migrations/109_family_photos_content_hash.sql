-- migrations/109_family_photos_content_hash.sql — the uploaded library knows
-- a photo it already has. RFC-009 §4, M2 (the folder drop).
--
-- A folder dropped twice, or dropped again after a run that stopped halfway,
-- must not put every photo in the library twice. The library recognises a
-- photo by the SHA-256 of the bytes that were uploaded: the file exactly as it
-- left the person's computer, before /api/photos/upload rotates and
-- re-encodes it. Two copies of one file are one photo; the same picture
-- exported twice at different sizes is two, which is the honest answer.
--
--   content_sha256  64 lowercase hex characters, written by the upload route
--                   (node:crypto over the request bytes; the browser's own
--                   hash only decides whether to send the file at all).
--
-- NULL for photos uploaded before this migration, and there is no backfill:
-- the route stored the re-encoded image, not the upload, so the hash of the
-- original cannot be recovered from anything on disk. Hashing the stored
-- bytes instead would put a value in the column that no upload can ever
-- match. Those photos simply aren't recognised as duplicates; everything
-- uploaded from now on is.
--
-- One photo per hash per family, enforced here and not only by the route's
-- lookup: two tabs (or two screens) dropping the same folder at once both
-- pass the lookup, and the second insert has to fail rather than leave a
-- second row. Partial, so the old NULL rows are not in it. Per family, so
-- one household's photo never tells another that it exists.
--
-- Safe to run more than once.

ALTER TABLE public.family_photos
  ADD COLUMN IF NOT EXISTS content_sha256 TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'family_photos_content_sha256_format'
       AND conrelid = 'public.family_photos'::regclass
  ) THEN
    ALTER TABLE public.family_photos
      ADD CONSTRAINT family_photos_content_sha256_format
      CHECK (content_sha256 IS NULL OR content_sha256 ~ '^[0-9a-f]{64}$');
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS family_photos_family_content_sha256_key
  ON public.family_photos (family_id, content_sha256)
  WHERE content_sha256 IS NOT NULL;

NOTIFY pgrst, 'reload schema';

-- migrations/111_family_photos_place.sql — an uploaded photo knows where it
-- was taken, and when by the camera's own clock and zone.
--
-- The screensaver's photo line ("Photo taken on 2025/03/14 in Seattle,
-- United States") names the place for iCloud photos from the album's own
-- position. Uploaded photos carry theirs in EXIF, which /api/photos/upload
-- now reads (src/lib/photo-exif.ts) before it re-encodes the image — the
-- stored file has no EXIF left, so this is the only moment it can be read.
--
--   taken_latitude, taken_longitude
--       The position, rounded to three decimals (about 100 m) by the route
--       before it is stored; the column's scale rounds anything finer, so
--       nothing more precise can be kept even by mistake. Both or neither.
--       Resolved to a town and country by /api/photos when the family shows
--       photo information; the name is all that leaves the server.
--   taken_at_utc_offset_sec
--       The camera clock's UTC offset (EXIF OffsetTimeOriginal), when the
--       photo has one. With it, taken_at is the real instant; without it,
--       taken_at is the camera's clock reading stored as if it were UTC, as
--       before. Either way the screensaver reads the camera's day.
--   exif_read_at
--       When this build's EXIF reader last saw the uploaded bytes. NULL for
--       every photo uploaded before this migration: the folder drop sends
--       such a photo again when it is dropped again, so its missing date and
--       place can be filled in from the original file (never overwriting
--       what a row already has). A photo read once is not sent twice.
--
-- NULL for photos uploaded before this migration, and there is no backfill
-- from disk: the stored files are re-encoded without metadata.
--
-- The browser no longer reaches this table at all. A family's token could
-- read its own rows through /rest/v1 (049's family policy, and the table
-- grants every table got), which would now include where each photo was
-- taken. Nothing in the browser reads or writes family_photos directly —
-- every read and write is a route on the service role — so the browser
-- roles lose the table, as kept_images (093) never had it. rls-matrix.spec.ts
-- lists it as SERVER_ONLY; the row-level policy stays as a second fence.
--
-- Additive and idempotent: IF NOT EXISTS on every column, constraints added
-- only when absent, and the REVOKEs land on the same set each run.

ALTER TABLE public.family_photos
  ADD COLUMN IF NOT EXISTS taken_latitude NUMERIC(5, 3),
  ADD COLUMN IF NOT EXISTS taken_longitude NUMERIC(6, 3),
  ADD COLUMN IF NOT EXISTS taken_at_utc_offset_sec INTEGER,
  ADD COLUMN IF NOT EXISTS exif_read_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'family_photos_taken_position_valid'
       AND conrelid = 'public.family_photos'::regclass
  ) THEN
    ALTER TABLE public.family_photos
      ADD CONSTRAINT family_photos_taken_position_valid
      CHECK (
        (taken_latitude IS NULL AND taken_longitude IS NULL)
        -- IS NOT NULL spelled out: a CHECK passes on NULL, so without it
        -- a latitude with no longitude would slip through as "unknown".
        OR (taken_latitude IS NOT NULL AND taken_longitude IS NOT NULL
            AND taken_latitude BETWEEN -90 AND 90
            AND taken_longitude BETWEEN -180 AND 180
            AND NOT (taken_latitude = 0 AND taken_longitude = 0))
      );
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'family_photos_taken_offset_valid'
       AND conrelid = 'public.family_photos'::regclass
  ) THEN
    ALTER TABLE public.family_photos
      ADD CONSTRAINT family_photos_taken_offset_valid
      CHECK (taken_at_utc_offset_sec IS NULL OR taken_at_utc_offset_sec BETWEEN -50400 AND 50400);
  END IF;
END $$;

REVOKE ALL ON TABLE public.family_photos FROM anon;
REVOKE ALL ON TABLE public.family_photos FROM authenticated;

NOTIFY pgrst, 'reload schema';

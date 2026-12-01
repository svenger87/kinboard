-- migrations/096_tiedenwerk_palette.sql — every family on Sand gets the
-- Tiedenwerk palette, once, with the rename.
--
-- Tiedenwerk's own palette is the default for a family with no palette
-- stored (src/lib/palette.ts). Before the rename, the Design page saved
-- the whole theme object, palette included, whenever anything on it was
-- changed: the 24-hour clock, seconds, the month theme. Sand was the
-- default then, so most families that ever touched the page carry
-- `palette: "sand"` without having chosen a tone, and would keep the old
-- look after the update. They can't be told apart from the few who did
-- pick Sand, so all of them move to the new palette; Sand is one click
-- away in Settings → Design (UPGRADING.md says so).
--
-- Runs once: the runner records it in kinboard.schema_migrations, so a
-- family that picks Sand again afterwards keeps it. Running the file by
-- hand a second time would move them again, which is why it is not meant
-- to be re-run. Only the palette key changes; every other theme field,
-- and the other tones (Sage, Warm grey, Graphite), stay as they are.

UPDATE public.settings
   SET value = jsonb_set(value, '{palette}', '"tiedenwerk"'),
       updated_at = now()
 WHERE key = 'theme'
   AND jsonb_typeof(value) = 'object'
   AND value->>'palette' = 'sand';

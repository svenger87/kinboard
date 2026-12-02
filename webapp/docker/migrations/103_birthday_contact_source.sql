-- migrations/103_birthday_contact_source.sql — birthdays read from Google
-- Contacts remember where they came from (#625).
--
-- A family can have the birthdays of one Google Contacts label kept in its
-- birthday list (lib/google-contacts-sync.ts, cron google-contacts). The sync
-- is one way, and what the family does here wins: a birthday edited or
-- deleted in Tiedenwerk is not brought back by the next run. For that each
-- synced row carries two columns:
--
--   birthdays.contact_source   the contact it came from: the People API's
--                              resourceName ("people/c123…"). NULL for every
--                              birthday typed in or imported from a file.
--   birthdays.contact_sync     what the sync last wrote, as hashes:
--                              {"row": <name|date|image_url>, "photo": <the
--                              contact's photo link>}. A row whose name, date
--                              or photo no longer hash to "row" was edited
--                              here; the sync then sets contact_sync to NULL
--                              and leaves the row alone from then on.
--                              contact_source set and contact_sync NULL is
--                              the "detached" marker.
--
-- A deleted synced birthday stays in the recycle bin with its contact_source,
-- which is how the sync sees it was deleted and leaves the contact alone.
-- When the row is deleted for real (the bin's purge, or "Delete forever"),
-- a trigger keeps the contact in a list of its own, so it doesn't come back
-- either:
--
--   public.birthday_contact_tombstones   (family, contact) pairs the sync
--                                        never adds again. Written only by
--                                        the trigger, read only by the sync
--                                        (service role); RLS on, no policy,
--                                        nothing granted to the browser roles.
--
-- The trigger fires AFTER DELETE, which a soft delete never reaches (its
-- BEFORE DELETE trigger turns the delete into an UPDATE and skips it), so
-- only a real delete leaves a tombstone. A family being deleted takes its
-- tombstones along (ON DELETE CASCADE); a row deleted as part of that finds
-- no family any more and leaves none.
--
-- One row per contact and family: a unique index over the two, for synced
-- rows only. Every existing row has contact_source NULL, so nothing in it
-- can clash.
--
-- Additive and idempotent: two nullable columns, a partial index and a
-- table, all IF NOT EXISTS; a function (CREATE OR REPLACE) and a trigger
-- (DROP TRIGGER IF EXISTS + CREATE). Existing rows are not rewritten (a nullable column without a
-- default is metadata only). An older image never reads or writes them;
-- its form's update leaves them as they are.

ALTER TABLE public.birthdays ADD COLUMN IF NOT EXISTS contact_source TEXT;
ALTER TABLE public.birthdays ADD COLUMN IF NOT EXISTS contact_sync JSONB;

COMMENT ON COLUMN public.birthdays.contact_source IS
  'Google Contacts resourceName this birthday is synced from (#625); NULL when typed in or imported from a file';
COMMENT ON COLUMN public.birthdays.contact_sync IS
  'hashes of what the contacts sync last wrote; NULL with contact_source set = edited here, left alone by the sync';

CREATE UNIQUE INDEX IF NOT EXISTS birthdays_contact_source
  ON public.birthdays (family_id, contact_source)
  WHERE contact_source IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.birthday_contact_tombstones (
  family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
  contact_source TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (family_id, contact_source)
);

ALTER TABLE public.birthday_contact_tombstones ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.birthday_contact_tombstones FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public.birthday_contact_tombstones FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public.birthday_contact_tombstones FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON TABLE public.birthday_contact_tombstones TO service_role;
  END IF;
END $$;

-- SECURITY DEFINER: whoever deletes for real (the purge, a family's own
-- "Delete forever") may not write the table itself.
CREATE OR REPLACE FUNCTION public.birthdays_contact_tombstone()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.contact_source IS NOT NULL AND EXISTS (SELECT 1 FROM public.families WHERE id = OLD.family_id) THEN
    INSERT INTO public.birthday_contact_tombstones (family_id, contact_source)
    VALUES (OLD.family_id, OLD.contact_source)
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN OLD;
END $$;

REVOKE ALL ON FUNCTION public.birthdays_contact_tombstone() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.birthdays_contact_tombstone() FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.birthdays_contact_tombstone() FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON FUNCTION public.birthdays_contact_tombstone() FROM service_role;
  END IF;
END $$;

DROP TRIGGER IF EXISTS birthdays_contact_tombstone ON public.birthdays;
CREATE TRIGGER birthdays_contact_tombstone
  AFTER DELETE ON public.birthdays
  FOR EACH ROW EXECUTE FUNCTION public.birthdays_contact_tombstone();

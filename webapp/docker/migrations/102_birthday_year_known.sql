-- migrations/102_birthday_year_known.sql — a birthday can be stored without
-- a birth year (#625).
--
-- birthdays.date is DATE NOT NULL, and Google Contacts, Apple Contacts and
-- most phones keep birthdays without a year (`--03-05`). Until now a missing
-- year was stored as the current year, and "no year" was read off that by
-- comparing the stored year with today's (lib/birthday.ts hasBirthYear). That
-- breaks on 1 January: last year's blank-year birthday then reads as a child
-- turning 1.
--
-- From here on a birthday without a year is stored in the year 2400
-- (lib/birthday.ts UNKNOWN_BIRTH_YEAR): a leap year, so 29 February fits,
-- and in the future, so the existing `year < this year` test — in this
-- image and in an older one started again after a rollback — reads it as
-- "no year" and never shows an age for it. This file adds the explicit
-- flag beside it:
--
--   birthdays.year_known   false exactly when the stored year is 2400.
--
-- The trigger sets it on every insert and update, from the date, so no
-- writer can get the two out of step: the birthday form, the Integration
-- API, the contacts import, a restored backup (which inserts the column as
-- exported) and an older image that has never heard of the column.
--
-- Additive and idempotent: a new column with a default, a function and a
-- trigger (CREATE OR REPLACE / DROP TRIGGER IF EXISTS + CREATE). Existing
-- rows are not rewritten: the column's default fills them in as true, which
-- is what they are unless one holds the year 2400, which nothing has ever
-- written. Running the file twice changes nothing.

ALTER TABLE public.birthdays ADD COLUMN IF NOT EXISTS year_known BOOLEAN NOT NULL DEFAULT true;

COMMENT ON COLUMN public.birthdays.year_known IS
  'false when the birth year is unknown; date then carries the year 2400 (set by trigger birthdays_year_known)';

CREATE OR REPLACE FUNCTION public.birthdays_set_year_known()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  NEW.year_known := EXTRACT(YEAR FROM NEW.date) <> 2400;
  RETURN NEW;
END $$;

-- A trigger function; nobody calls it. The trigger fires for every writer
-- whatever these say (EXECUTE is checked when a trigger is created, not when
-- it fires), so the browser roles' inserts and updates are unaffected.
REVOKE ALL ON FUNCTION public.birthdays_set_year_known() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.birthdays_set_year_known() FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.birthdays_set_year_known() FROM authenticated;
  END IF;
  -- Nor the server's role: nothing calls it, and the security dump stays as it was.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON FUNCTION public.birthdays_set_year_known() FROM service_role;
  END IF;
END $$;

DROP TRIGGER IF EXISTS birthdays_year_known ON public.birthdays;
CREATE TRIGGER birthdays_year_known
  BEFORE INSERT OR UPDATE ON public.birthdays
  FOR EACH ROW EXECUTE FUNCTION public.birthdays_set_year_known();

-- migrations/121_events_all_day_times.sql -- an all-day event's timestamps
-- follow its dates (#733).
--
-- Since 120 an all-day event carries its days as dates (events.starts_on /
-- ends_on), filled from the timestamps whenever a write leaves them out. From
-- here the writers set the dates themselves, and start_at / end_at follow
-- them by one rule, in the family's zone (family_time_zone()):
--
--   start_at = the family's midnight at the start of starts_on
--   end_at   = one millisecond before the family's midnight after ends_on
--
-- -- what the board and the Integration API already stored, in the family's
-- zone. The timestamps stay, filled, for an older image during an update and
-- for queries that look for events in a range of instants; no reader decides
-- an all-day event's day from them any more.
--
-- events_all_day_days() (the trigger 120 added) now decides per write:
--
--   timed row                         dates cleared (as in 120)
--   dates given on INSERT,            timestamps from the dates (new)
--   or changed by an UPDATE,
--   or an UPDATE that moved nothing
--   either comes from
--   timestamps without dates, or an  dates from the timestamps, which are
--   UPDATE that moved the timestamps  kept as written (an older image,
--   but not the dates                 as in 120)
--
-- The third case of the first row is what makes a family's change of zone
-- catch up: the dates stay where they are, and each event's timestamps move
-- to the new zone's midnight the next time anything writes the row. Nothing
-- rewrites every row when the setting changes.
--
-- A midnight the zone skips (Chile, early September) is read with the offset
-- before the change, which is the first instant of the day that exists --
-- the same instant lib/integration-event-input.ts zonedWallTimeToUtc gives.
--
-- Rows already stored keep their timestamps until they are next written:
-- every subscribed all-day row is rewritten once by its next sync. Replacing
-- a function is additive; idempotent.

SELECT pg_advisory_lock(hashtextextended('migration_121_events_all_day_times', 0));

CREATE OR REPLACE FUNCTION public.events_all_day_days() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $fn$
DECLARE
  days RECORD;
  zone TEXT;
BEGIN
  IF NOT coalesce(NEW.all_day, false) THEN
    NEW.starts_on := NULL;
    NEW.ends_on := NULL;
    RETURN NEW;
  END IF;
  zone := public.family_time_zone((SELECT c.family_id FROM public.calendars c WHERE c.id = NEW.calendar_id));
  IF NEW.starts_on IS NOT NULL AND NEW.ends_on IS NOT NULL
     AND (TG_OP = 'INSERT'
          OR (NEW.starts_on, NEW.ends_on) IS DISTINCT FROM (OLD.starts_on, OLD.ends_on)
          OR (NEW.start_at, NEW.end_at, NEW.all_day) IS NOT DISTINCT FROM (OLD.start_at, OLD.end_at, OLD.all_day)) THEN
    -- The dates were written: the timestamps follow them.
    NEW.start_at := NEW.starts_on::timestamp AT TIME ZONE zone;
    NEW.end_at := ((NEW.ends_on + 1)::timestamp AT TIME ZONE zone) - INTERVAL '1 millisecond';
    RETURN NEW;
  END IF;
  SELECT * INTO days FROM public.event_all_day_days(NEW.start_at, NEW.end_at, zone);
  NEW.starts_on := days.starts_on;
  NEW.ends_on := days.ends_on;
  RETURN NEW;
END $fn$;

-- CREATE OR REPLACE keeps 120's privileges; stated again for a database
-- where 120's ran before them.
REVOKE ALL ON FUNCTION public.events_all_day_days() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.events_all_day_days() FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.events_all_day_days() FROM authenticated;
  END IF;
END $$;

SELECT pg_advisory_unlock(hashtextextended('migration_121_events_all_day_times', 0));

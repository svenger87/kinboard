-- migrations/120_events_all_day_days.sql -- an all-day event's days as
-- dates (#733).
--
--   events.starts_on  the first day an all-day event covers
--   events.ends_on    the last day it covers, inclusive
--
-- Both are set exactly when all_day is true, and NULL on a timed event
-- (events_all_day_days_check). The names and the inclusive end follow
-- school_holidays.starts_on / ends_on.
--
-- WHY. An all-day event is a calendar date, but it has only ever been stored
-- as two instants, and every reader turned an instant back into a day in
-- some zone. Each writer picked its own instant: the board stores the
-- device's midnight and 23:59:59.999, the Integration API the family's,
-- repeating series the series zone's, ICS and CalDAV subscriptions 12:00 UTC
-- of the date, Google 12:00 UTC or (#729) noon in the family's zone. 12:00
-- UTC is already the next day from UTC+12 on, so a family in Auckland in
-- summer, Samoa or Tonga saw every subscribed all-day event a day late; the
-- ICS fetcher cannot pick a better instant because it does not know whose
-- calendar it reads. A date has no zone, and these columns hold it.
--
-- THIS FILE ONLY ADDS. start_at / end_at stay as they are, filled by every
-- writer, so an older image and every reader not yet moved to the dates
-- keep working. Nothing here changes a timestamp.
--
-- AN OLDER IMAGE DURING AN UPDATE writes all-day rows without the dates, so
-- the CHECK is not a NOT NULL it would violate: a BEFORE INSERT OR UPDATE
-- trigger fills the dates from the timestamps whenever a write leaves them
-- out, and clears them on a timed row. A write that sets the dates itself
-- keeps them. An update that moves start_at, end_at or all_day without
-- touching the dates (an older image editing an event) gets them derived
-- again, so they cannot go stale.
--
-- DERIVING THE DAYS, event_all_day_days(start, end, zone): one function for
-- the trigger, the backfill and the dry run below. It reads the row's shape,
-- first match wins:
--
--   noon_utc      start and end both at 12:00:00 UTC: the UTC dates. ICS and
--                 CalDAV subscriptions (lib/ics-fetcher.ts allDayAnchor),
--                 Google before #729, and Google after it from UTC-11 to
--                 UTC+11. The UTC date is the feed's own date in every zone,
--                 which is what puts these events back on their day at
--                 UTC+12 and beyond.
--   family_noon   both at 12:00 in the family's zone: those dates. Google
--                 after #729 where 12:00 UTC is not on the day.
--   whole_days    at least 22 hours long: the family date of start + 12 h and
--                 of end - 12 h. The board and the Integration API (midnight
--                 to 23:59:59.999), repeating series, and imports from before
--                 allDayEndAnchor (midnight to the next midnight). The 12
--                 hours keep the day right when the zone that wrote the row
--                 (the device's, the series') is not the family's, and on 23
--                 and 25 hour days.
--   unclassified  anything else (a zero-length row like the demo seed's):
--                 the family date of the start and of the last instant
--                 covered (end - 1 ms), lib/school-day-rule.ts lastDayCovered.
--
-- One shape is ambiguous: an import from before allDayEndAnchor, written on a
-- server whose own zone was exactly UTC+12, runs from 12:00 UTC to 12:00 UTC
-- and reads as noon_utc, one day early. Every full ICS or CalDAV sync since
-- has rewritten such rows (at least weekly since #718).
--
-- The family's zone is family_time_zone() (migrations/066_todo_turns.sql):
-- its `timezone` setting, else the server's as the entrypoint recorded it,
-- else Europe/Berlin -- the zone lib/family-time.ts uses.
--
-- BACKFILL: every all-day row without dates gets them. Read-only dry run of
-- what it sets, by shape:
--
--   SELECT d.kind, count(*)
--     FROM public.events e JOIN public.calendars c ON c.id = e.calendar_id,
--          LATERAL public.event_all_day_days(e.start_at, e.end_at, public.family_time_zone(c.family_id)) d
--    WHERE e.all_day GROUP BY 1 ORDER BY 1;
--
-- WHO MAY CALL. The columns have the table's grants, like every other column
-- of events (no column privileges there). The two functions are not for the
-- browser roles: EXECUTE for the service role only.
--
-- Additive and idempotent: safe to run twice, and twice at once (the
-- advisory lock). A second run sets nothing.

SELECT pg_advisory_lock(hashtextextended('migration_120_events_all_day_days', 0));

ALTER TABLE public.events ADD COLUMN IF NOT EXISTS starts_on DATE;
ALTER TABLE public.events ADD COLUMN IF NOT EXISTS ends_on DATE;

COMMENT ON COLUMN public.events.starts_on IS
  'All-day events only: the first day covered. NULL on a timed event. Filled from start_at by events_all_day_days when a write leaves it out.';
COMMENT ON COLUMN public.events.ends_on IS
  'All-day events only: the last day covered, inclusive. NULL on a timed event.';

CREATE OR REPLACE FUNCTION public.event_all_day_days(
  p_start TIMESTAMPTZ,
  p_end TIMESTAMPTZ,
  p_zone TEXT,
  OUT kind TEXT,
  OUT starts_on DATE,
  OUT ends_on DATE
) LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $fn$
DECLARE
  start_utc TIMESTAMP := p_start AT TIME ZONE 'UTC';
  end_utc TIMESTAMP := p_end AT TIME ZONE 'UTC';
  start_local TIMESTAMP := p_start AT TIME ZONE p_zone;
  end_local TIMESTAMP := p_end AT TIME ZONE p_zone;
BEGIN
  IF p_end >= p_start AND start_utc::time = TIME '12:00' AND end_utc::time = TIME '12:00' THEN
    kind := 'noon_utc';
    starts_on := start_utc::date;
    ends_on := end_utc::date;
  ELSIF p_end >= p_start AND start_local::time = TIME '12:00' AND end_local::time = TIME '12:00' THEN
    kind := 'family_noon';
    starts_on := start_local::date;
    ends_on := end_local::date;
  ELSIF p_end - p_start >= INTERVAL '22 hours' THEN
    kind := 'whole_days';
    starts_on := ((p_start + INTERVAL '12 hours') AT TIME ZONE p_zone)::date;
    ends_on := ((p_end - INTERVAL '12 hours') AT TIME ZONE p_zone)::date;
  ELSE
    kind := 'unclassified';
    starts_on := start_local::date;
    ends_on := ((CASE WHEN p_end > p_start THEN p_end - INTERVAL '1 millisecond' ELSE p_start END) AT TIME ZONE p_zone)::date;
  END IF;
  ends_on := GREATEST(starts_on, ends_on);
END $fn$;

CREATE OR REPLACE FUNCTION public.events_all_day_days() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $fn$
DECLARE
  days RECORD;
BEGIN
  IF NOT coalesce(NEW.all_day, false) THEN
    NEW.starts_on := NULL;
    NEW.ends_on := NULL;
    RETURN NEW;
  END IF;
  IF NEW.starts_on IS NOT NULL AND NEW.ends_on IS NOT NULL THEN
    -- Set by this write, or an update that moved nothing they come from.
    IF TG_OP = 'INSERT'
       OR (NEW.starts_on, NEW.ends_on) IS DISTINCT FROM (OLD.starts_on, OLD.ends_on)
       OR (NEW.start_at, NEW.end_at, NEW.all_day) IS NOT DISTINCT FROM (OLD.start_at, OLD.end_at, OLD.all_day) THEN
      RETURN NEW;
    END IF;
  END IF;
  SELECT * INTO days FROM public.event_all_day_days(
    NEW.start_at, NEW.end_at,
    public.family_time_zone((SELECT c.family_id FROM public.calendars c WHERE c.id = NEW.calendar_id)));
  NEW.starts_on := days.starts_on;
  NEW.ends_on := days.ends_on;
  RETURN NEW;
END $fn$;

DROP TRIGGER IF EXISTS events_all_day_days ON public.events;
CREATE TRIGGER events_all_day_days
  BEFORE INSERT OR UPDATE ON public.events
  FOR EACH ROW EXECUTE FUNCTION public.events_all_day_days();

-- The rows from before: after the trigger exists, so a row an older image
-- writes meanwhile is filled by the trigger instead.
UPDATE public.events e
   SET starts_on = d.starts_on, ends_on = d.ends_on
  FROM (SELECT r.id, days.starts_on, days.ends_on
          FROM public.events r
          JOIN public.calendars c ON c.id = r.calendar_id,
               LATERAL public.event_all_day_days(r.start_at, r.end_at, public.family_time_zone(c.family_id)) days
         WHERE r.all_day IS TRUE AND (r.starts_on IS NULL OR r.ends_on IS NULL)) d
 WHERE e.id = d.id;

-- A timed row never carries dates (none can yet; this keeps the CHECK safe
-- on a database someone wrote to by hand).
UPDATE public.events SET starts_on = NULL, ends_on = NULL
 WHERE all_day IS NOT TRUE AND (starts_on IS NOT NULL OR ends_on IS NOT NULL);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'events_all_day_days_check' AND conrelid = 'public.events'::regclass) THEN
    ALTER TABLE public.events ADD CONSTRAINT events_all_day_days_check CHECK (
      CASE WHEN all_day IS TRUE
           THEN starts_on IS NOT NULL AND ends_on IS NOT NULL AND ends_on >= starts_on
           ELSE starts_on IS NULL AND ends_on IS NULL
      END);
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.event_all_day_days(TIMESTAMPTZ, TIMESTAMPTZ, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.events_all_day_days() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.event_all_day_days(TIMESTAMPTZ, TIMESTAMPTZ, TEXT) FROM anon;
    REVOKE ALL ON FUNCTION public.events_all_day_days() FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.event_all_day_days(TIMESTAMPTZ, TIMESTAMPTZ, TEXT) FROM authenticated;
    REVOKE ALL ON FUNCTION public.events_all_day_days() FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.event_all_day_days(TIMESTAMPTZ, TIMESTAMPTZ, TEXT) TO service_role;
    GRANT EXECUTE ON FUNCTION public.events_all_day_days() TO service_role;
  END IF;
END $$;

SELECT pg_advisory_unlock(hashtextextended('migration_120_events_all_day_days', 0));

NOTIFY pgrst, 'reload schema';

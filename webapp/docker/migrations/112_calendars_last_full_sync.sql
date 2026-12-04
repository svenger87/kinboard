-- migrations/112_calendars_last_full_sync.sql — when an ICS feed or CalDAV
-- calendar was last read in full, as opposed to answered "unchanged".
--
-- The ICS sync sends its stored ETag and skips the parse on a 304; the
-- CalDAV sync skips the REPORT when the CTag is unchanged. Both tokens are
-- about the calendar's content, but the rows a sync writes cover a window
-- measured from the day it parsed (repeating events are expanded only that
-- far ahead). A calendar nobody edits answers "unchanged" for ever, so its
-- window never moved and the far end of it emptied out week by week.
--
-- The ICS sync meant to re-read anyway once a week, but measured that week
-- from last_synced_at, which the 304 path itself refreshes every 30
-- minutes, so it never fired; the CalDAV sync had no limit at all. This
-- column is written only by a full read (src/lib/ics-sync.ts,
-- src/lib/caldav-sync.ts), and src/lib/calendar-full-read.ts trusts the
-- change token only while it is less than seven days old.
--
-- NULL for every existing calendar, which simply means the next sync reads
-- it in full once. Additive and idempotent.

ALTER TABLE public.calendars ADD COLUMN IF NOT EXISTS last_full_sync_at TIMESTAMPTZ;

COMMENT ON COLUMN public.calendars.last_full_sync_at IS
  'Last time an ICS/CalDAV sync parsed the whole calendar (not a 304 / unchanged CTag). Change tokens are trusted only while this is recent.';

-- A plain repeating task pays its points once each time it comes round.
--
-- A weekly chore worth points could be ticked every day, and paid each
-- time: record_todo_points (083_todo_done_by.sql) paid a plain repeating
-- task -- one that neither takes turns nor tracks whether it was done --
-- whenever last_completed_day changed, and nothing checked that the task
-- was due.
--
-- Ticking stays free: a tick on a plain repeating task, due or not, counts
-- it as done on the family's today, moves the day it next comes round, and
-- is logged. What changes is the pay. A tick pays only when a full period
-- has passed since the task's last PAID tick, its newest award -- which the
-- browser cannot write -- and on nothing else a screen can edit:
--
--   never paid       the tick pays
--   daily            1 day or more after the last pay
--   weekly           7 days or more after it
--   fortnightly      14 days or more after it
--   monthly          a calendar month or more after it: the last pay's day
--                    of the month, or the month's last day when the month
--                    is shorter (todo_month_day: paid 31 January, again
--                    from 28 February)
--   picked weekdays  a picked weekday has come round after the last pay
--                    (it, or a later day), and fewer ticks have paid this
--                    Monday-to-Sunday week than the task has picked days
--   anything else    the first tick only
--
-- Every other tick counts as done and pays nothing. "You get the points
-- once a week for this chore." Weekly, paid on day 0:
--   tick on day 3      done, no points
--   tick on day 7      done, paid: a week since the last pay
--   then day 10, 13    done, no points (under a week since day 7)
--   ticked every day   paid on days 0, 7, 14, ...
--   no tick 7..12, tick on day 13   paid
--
-- The task list's "due" (lib/todo-recurrence.ts) still counts from the last
-- tick and, for monthly, from the due date's day of the month: it is what
-- the list shows, not what pays. A family that ticks a chore each time the
-- list says it is due is paid for each of those ticks, except a monthly one
-- whose earlier pay came after its date (paid on the 20th for the 15th: the
-- next pay is from the 20th).
--
-- The day a tick is for is never the caller's: a tick (last_completed moved
-- forward) is for the family's today; any other write to a repeating task
-- keeps last_completed_day as it was (todos_schedule_update then sets a
-- scheduled task's tick and un-tick days itself). An award is keyed and
-- judged on the family's today, never on a later day. A tick or un-tick
-- sent in the same write as a change to anything the repetition is read
-- from -- recurrence, rotation_person_ids, track_completion, due_date,
-- created_at -- is refused, hint tick_with_edit; no screen sends both. A
-- plain repeating task has no un-tick; a write that moves its last tick back
-- takes no award back.
--
-- Picked weekdays and an edit of them: after the days change, the next tick
-- pays once a day of the new set has come round after the last pay, and a
-- week never pays more ticks than the new set has days, nor two on one day.
-- An edit from fewer days to more does allow the new set's count in that
-- week; the rule does not remember the old set.
--
-- Not changed: one-off tasks, tasks that take turns or track (their own
-- trigger decides, and record_todo_points' branches for them are 083's,
-- with only an award for a day after today refused), awards already made,
-- and un-ticks of a one-off or a scheduled task, which take back exactly
-- that award as before.
--
-- Idempotent: safe to re-run.

-- Whether a tick on `p_today` pays, for a plain repeating task last paid on
-- `p_last_paid` (NULL: never) with `p_week_paid` ticks paid in today's
-- Monday-to-Sunday week. Pure: every input comes from the awards and the
-- family's clock.
CREATE OR REPLACE FUNCTION public.todo_plain_pays(
  p_recurrence TEXT, p_last_paid DATE, p_week_paid INTEGER, p_today DATE
) RETURNS BOOLEAN LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  days INTEGER[] := public.todo_weekdays(p_recurrence);
  step INTEGER;
BEGIN
  IF coalesce(p_recurrence, 'once') = 'once' THEN RETURN false; END IF;
  IF p_last_paid IS NULL THEN RETURN true; END IF;
  IF p_today <= p_last_paid THEN RETURN false; END IF;

  IF days IS NOT NULL THEN
    RETURN coalesce(p_week_paid, 0) < cardinality(days) AND EXISTS (
      SELECT 1 FROM generate_series(p_last_paid + 1, least(p_today, p_last_paid + 7), INTERVAL '1 day') AS d
       WHERE extract(dow FROM d)::INTEGER = ANY (days)
    );
  END IF;

  IF p_recurrence = 'monthly' THEN
    RETURN p_today >= public.todo_month_day(p_last_paid, 1);
  END IF;

  step := CASE p_recurrence WHEN 'daily' THEN 1 WHEN 'weekly' THEN 7 WHEN 'biweekly' THEN 14 END;
  RETURN step IS NOT NULL AND p_today - p_last_paid >= step;
END $$;

-- The day a task's points were last paid for a tick: its newest award's
-- key. The browser can read awards and write none, so unlike the task row's
-- own columns it cannot move this back.
CREATE OR REPLACE FUNCTION public.todo_last_award_day(p_todo UUID)
RETURNS DATE LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT max(completion_key::DATE) FROM public.todo_point_awards
   WHERE todo_id = p_todo AND kind = 'task' AND completion_key ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$';
$$;

-- How many ticks of a task were paid in `p_day`'s Monday-to-Sunday week.
CREATE OR REPLACE FUNCTION public.todo_week_awards(p_todo UUID, p_day DATE)
RETURNS INTEGER LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT count(*)::INTEGER FROM public.todo_point_awards
   WHERE todo_id = p_todo AND kind = 'task' AND completion_key ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
     AND date_trunc('week', completion_key::DATE) = date_trunc('week', p_day);
$$;

-- SECURITY DEFINER: a tick from a screen runs as the browser's role, which
-- may not call family_today.
CREATE OR REPLACE FUNCTION public.todo_plain_tick()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF coalesce(current_setting('kinboard.todo_system', true), 'off') = 'on' THEN
    RETURN NEW;
  END IF;
  IF coalesce(NEW.recurrence, 'once') = 'once' AND coalesce(OLD.recurrence, 'once') = 'once' THEN
    RETURN NEW;
  END IF;

  -- A tick or an un-tick is a write of its own. Sent together with a
  -- change to anything the repetition is read from, it would be judged by
  -- neither the old task nor the new one, so it is refused.
  IF NEW.last_completed IS DISTINCT FROM OLD.last_completed
     AND (NEW.recurrence IS DISTINCT FROM OLD.recurrence
          OR NEW.rotation_person_ids IS DISTINCT FROM OLD.rotation_person_ids
          OR NEW.track_completion IS DISTINCT FROM OLD.track_completion
          OR NEW.due_date IS DISTINCT FROM OLD.due_date
          OR NEW.created_at IS DISTINCT FROM OLD.created_at) THEN
    RAISE EXCEPTION 'a tick cannot change how the task repeats in the same write'
      USING ERRCODE = 'P0001', HINT = 'tick_with_edit';
  END IF;

  -- The day is never the caller's. A tick is for the family's today
  -- (todos_schedule_update then moves a scheduled task's to its open day);
  -- anything else keeps the day it had (an un-tick of a scheduled task is
  -- given its day there too).
  IF NEW.last_completed IS NOT NULL
     AND (OLD.last_completed IS NULL OR NEW.last_completed > OLD.last_completed) THEN
    NEW.last_completed_day := public.family_today(NEW.family_id);
  ELSE
    NEW.last_completed_day := OLD.last_completed_day;
  END IF;
  RETURN NEW;
END $$;

-- Replaces 083_todo_done_by.sql's function. Unchanged except: the plain
-- repeating branch pays by todo_plain_pays, keyed on the family's today;
-- and no award is made for a day after the family's today.
CREATE OR REPLACE FUNCTION public.record_todo_points() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  award_key TEXT;
  award_person UUID := coalesce(NEW.last_completed_by, NEW.person_id);
  occ RECORD;
  today DATE;
BEGIN
  -- Reopening a one-off task reverses that task's award.
  IF OLD.completed AND NOT NEW.completed AND COALESCE(OLD.recurrence, 'once') = 'once' THEN
    DELETE FROM public.todo_point_awards WHERE todo_id = NEW.id AND completion_key = 'once';
  END IF;

  IF NEW.schedule_start_day IS NOT NULL OR NEW.carry_day IS NOT NULL THEN
    -- Un-ticked: the day it was done on is no longer done.
    IF OLD.last_completed_day IS NOT NULL
       AND NEW.last_completed_day IS DISTINCT FROM OLD.last_completed_day
       AND NOT EXISTS (
         SELECT 1 FROM public.todo_occurrences
          WHERE todo_id = NEW.id AND day = OLD.last_completed_day AND status = 'done'
       ) THEN
      DELETE FROM public.todo_point_awards
       WHERE todo_id = NEW.id AND completion_key = OLD.last_completed_day::TEXT;
    END IF;
    -- Ticked: the day moves forward, never back (an un-tick moves it back).
    IF NEW.last_completed_day IS NOT NULL
       AND (OLD.last_completed_day IS NULL OR NEW.last_completed_day > OLD.last_completed_day) THEN
      SELECT person_id, completed_by, status INTO occ FROM public.todo_occurrences
       WHERE todo_id = NEW.id AND day = NEW.last_completed_day;
      IF FOUND AND occ.status = 'done' THEN
        award_key := NEW.last_completed_day::TEXT;
        award_person := coalesce(occ.completed_by, occ.person_id);
      END IF;
    END IF;
  ELSIF COALESCE(NEW.recurrence, 'once') = 'once' THEN
    IF NEW.completed AND NOT OLD.completed THEN award_key := 'once'; END IF;
  ELSIF NEW.last_completed_day IS NOT NULL
    AND NEW.last_completed_day IS DISTINCT FROM OLD.last_completed_day THEN
    -- A tick (todo_plain_tick moved the day to today): paid once a full
    -- period has passed since the last paid tick.
    today := public.family_today(NEW.family_id);
    IF public.todo_plain_pays(NEW.recurrence, public.todo_last_award_day(NEW.id),
                              public.todo_week_awards(NEW.id, today), today) THEN
      award_key := today::TEXT;
    END IF;
  END IF;

  -- Never a day still to come.
  IF award_key ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND award_key::DATE > public.family_today(NEW.family_id) THEN
    award_key := NULL;
  END IF;

  IF award_key IS NULL OR award_person IS NULL OR NEW.points <= 0 OR NOT EXISTS (
    SELECT 1 FROM public.people WHERE id = award_person AND family_id = NEW.family_id AND is_child
  ) THEN
    RETURN NEW;
  END IF;

  INSERT INTO public.todo_point_awards (family_id, person_id, todo_id, completion_key, points)
  VALUES (NEW.family_id, award_person, NEW.id, award_key, NEW.points)
  ON CONFLICT (todo_id, completion_key) DO NOTHING;
  RETURN NEW;
END $$;

-- Server-side only, as 066 does for its helpers: these read any task's awards.
REVOKE ALL ON FUNCTION public.todo_last_award_day(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.todo_week_awards(UUID, DATE) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.todo_last_award_day(UUID) FROM anon;
    REVOKE ALL ON FUNCTION public.todo_week_awards(UUID, DATE) FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.todo_last_award_day(UUID) FROM authenticated;
    REVOKE ALL ON FUNCTION public.todo_week_awards(UUID, DATE) FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.todo_last_award_day(UUID) TO service_role;
    GRANT EXECUTE ON FUNCTION public.todo_week_awards(UUID, DATE) TO service_role;
  END IF;
END $$;

-- "todos_plain_…": before todos_schedule_update, which logs a plain task's
-- tick and sets a scheduled task's day, and todos_zz_done_by, which records
-- who did it -- BEFORE triggers fire in name order.
DROP TRIGGER IF EXISTS todos_plain_tick ON public.todos;
CREATE TRIGGER todos_plain_tick BEFORE UPDATE ON public.todos
FOR EACH ROW EXECUTE FUNCTION public.todo_plain_tick();

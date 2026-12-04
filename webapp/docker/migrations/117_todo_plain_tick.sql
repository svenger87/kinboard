-- A plain repeating task is done once each time it comes round.
--
-- A weekly chore worth points could be ticked every day, and paid each
-- time: record_todo_points (083_todo_done_by.sql) pays a plain repeating
-- task -- one that neither takes turns nor tracks whether it was done --
-- whenever last_completed_day changes, and nothing checked that the task
-- was due. A task that keeps a schedule never had this: a second tick of a
-- turn already done is turned back (066_todo_turns.sql), and a tick with no
-- turn open is refused.
--
-- Now a plain repeating task behaves the same way. A tick on one that is
-- not due is turned back -- last_completed and last_completed_day keep
-- what they had -- so it pays nothing, logs nothing, and does not move the
-- day the task next comes round (a weekly chore ticked daily would
-- otherwise never come round again). A tick on one that is due is kept,
-- with last_completed_day set to the family's today, whatever day the
-- caller sent, as todos_schedule_update does for a scheduled task. Any
-- other write to a repeating task leaves last_completed_day alone: only a
-- tick or an un-tick moves the day a tick is paid for. A tick sent in the
-- same write as a change to how the task repeats (recurrence, turns,
-- tracking) is refused, hint tick_with_edit. "Last done" is the later of
-- the task's last tick and the day it was last paid for (its newest award,
-- which the browser cannot write), so editing the row -- its last tick
-- moved back, or the repetition switched away and back -- does not open the
-- window again. record_todo_points is unchanged and pays when that day
-- moves, so the award is once per due period.
--
-- "Due" is lib/todo-recurrence.ts's isRecurringTaskDue, which the task list,
-- the badge, the Integration API and the reminders use, mirrored here:
--   never done                  due (picked weekdays: once one has come
--                               round since the day it was made)
--   daily, weekly, fortnightly  1, 7 or 14 days after the day last done
--   monthly                     its date has come round since the day last
--                               done: the due date's day of the month, else
--                               the day it was made's (todo_month_day: the
--                               month's last day when the month is shorter)
--   picked weekdays             one of them since the day after last done
--   anything else               due until first done, never after
-- Days are the family's (family_time_zone); "last done" is last_completed's
-- day there, as on the screens.
--
-- Not changed: one-off tasks, tasks that take turns or track (their own
-- trigger decides), awards already made, and un-ticks (a plain repeating
-- task has none; a one-off's and a scheduled task's reverse as before).
--
-- Idempotent: safe to re-run.

CREATE OR REPLACE FUNCTION public.todo_plain_is_due(
  p_recurrence TEXT, p_last DATE, p_made DATE, p_anchor DATE, p_today DATE
) RETURNS BOOLEAN LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  days INTEGER[] := public.todo_weekdays(p_recurrence);
  first_day DATE;
  anchor DATE;
  prev DATE;
  step INTEGER;
BEGIN
  IF coalesce(p_recurrence, 'once') = 'once' THEN RETURN false; END IF;

  IF days IS NOT NULL THEN
    -- Seven days hold every weekday, so a longer gap need not be walked.
    first_day := coalesce(p_last + 1, p_made, p_today);
    RETURN EXISTS (
      SELECT 1 FROM generate_series(first_day, least(p_today, first_day + 6), INTERVAL '1 day') AS d
       WHERE extract(dow FROM d)::INTEGER = ANY (days)
    );
  END IF;

  IF p_last IS NULL THEN RETURN true; END IF;

  IF p_recurrence = 'monthly' THEN
    anchor := coalesce(p_anchor, p_last);
    prev := public.todo_prev_due_day('monthly', anchor, p_today, anchor);
    RETURN prev IS NOT NULL AND prev > p_last;
  END IF;

  step := CASE p_recurrence WHEN 'daily' THEN 1 WHEN 'weekly' THEN 7 WHEN 'biweekly' THEN 14 END;
  IF step IS NULL THEN RETURN false; END IF;
  RETURN p_today - p_last >= step;
END $$;

-- The day a task's points were last paid for a tick: its newest task award's
-- key. The browser can read awards and write none, so unlike the task row's
-- own columns it cannot move this back.
CREATE OR REPLACE FUNCTION public.todo_last_award_day(p_todo UUID)
RETURNS DATE LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT max(completion_key::DATE) FROM public.todo_point_awards
   WHERE todo_id = p_todo AND kind = 'task' AND completion_key ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$';
$$;

-- SECURITY DEFINER: a tick from a screen runs as the browser's role, which
-- may neither call family_time_zone nor read another family's awards.
CREATE OR REPLACE FUNCTION public.todo_plain_tick()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  zone TEXT;
  today DATE;
  made DATE;
  last_day DATE;
BEGIN
  IF coalesce(current_setting('kinboard.todo_system', true), 'off') = 'on' THEN
    RETURN NEW;
  END IF;

  IF coalesce(NEW.recurrence, 'once') <> 'once' OR coalesce(OLD.recurrence, 'once') <> 'once' THEN
    -- A tick or an un-tick is a write of its own. Sent together with a
    -- change to how the task repeats, it would be judged by neither the old
    -- rule nor the new one, so it is refused; no screen sends both at once.
    IF NEW.last_completed IS DISTINCT FROM OLD.last_completed
       AND (NEW.recurrence IS DISTINCT FROM OLD.recurrence
            OR NEW.rotation_person_ids IS DISTINCT FROM OLD.rotation_person_ids
            OR NEW.track_completion IS DISTINCT FROM OLD.track_completion) THEN
      RAISE EXCEPTION 'a tick cannot change how the task repeats in the same write'
        USING ERRCODE = 'P0001', HINT = 'tick_with_edit';
    END IF;
    -- Only a tick or an un-tick moves the day a tick is paid for (a
    -- scheduled task's is then set by todos_schedule_update, a plain one's
    -- below): any other write leaves it.
    IF NEW.last_completed IS NOT DISTINCT FROM OLD.last_completed THEN
      NEW.last_completed_day := OLD.last_completed_day;
    END IF;
  END IF;

  -- The rest is for plain repeating tasks: not a one-off, not a task that
  -- keeps a schedule (todos_schedule_update decides those ticks).
  IF coalesce(NEW.recurrence, 'once') = 'once'
     OR public.todo_keeps_schedule(NEW.recurrence, NEW.rotation_person_ids, NEW.track_completion) THEN
    RETURN NEW;
  END IF;

  IF NEW.last_completed IS NOT NULL
     AND (OLD.last_completed IS NULL OR NEW.last_completed > OLD.last_completed) THEN
    zone := public.family_time_zone(NEW.family_id);
    today := (now() AT TIME ZONE zone)::DATE;
    made := (OLD.created_at AT TIME ZONE zone)::DATE;
    -- Last done: the later of the row's own last tick and the last tick it
    -- was paid for, so a row edited back in time (or switched to another
    -- repetition and back) is still due only when the award window allows.
    last_day := coalesce((OLD.last_completed AT TIME ZONE zone)::DATE, OLD.last_completed_day);
    IF NEW.points > 0 THEN
      last_day := greatest(last_day, public.todo_last_award_day(NEW.id));
    END IF;
    IF public.todo_plain_is_due(NEW.recurrence, last_day, made, coalesce(OLD.due_date, made), today) THEN
      -- The family's today, whatever day the caller sent.
      NEW.last_completed_day := today;
    ELSE
      -- Not due: the tick changes nothing.
      NEW.last_completed := OLD.last_completed;
      NEW.last_completed_day := OLD.last_completed_day;
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- Server-side only, as 066 does for its helpers: todo_last_award_day reads
-- any task's awards.
DO $$
DECLARE
  fn TEXT;
BEGIN
  FOREACH fn IN ARRAY ARRAY['public.todo_last_award_day(uuid)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', fn);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', fn);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', fn);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn);
    END IF;
  END LOOP;
END $$;

-- "todos_plain_…": before todos_schedule_update, which logs a plain task's
-- tick, and todos_zz_done_by, which records who did it -- BEFORE triggers
-- fire in name order -- so a tick turned back here is neither.
DROP TRIGGER IF EXISTS todos_plain_tick ON public.todos;
CREATE TRIGGER todos_plain_tick BEFORE UPDATE ON public.todos
FOR EACH ROW EXECUTE FUNCTION public.todo_plain_tick();

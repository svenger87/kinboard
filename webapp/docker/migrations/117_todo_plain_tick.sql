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
-- other write leaves last_completed_day alone: only a tick moves the day a
-- tick is paid for. record_todo_points is unchanged and pays when that day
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

CREATE OR REPLACE FUNCTION public.todo_plain_tick()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  zone TEXT;
  today DATE;
  made DATE;
BEGIN
  IF coalesce(current_setting('kinboard.todo_system', true), 'off') = 'on' THEN
    RETURN NEW;
  END IF;
  -- Plain repeating tasks only, before and after: a one-off, a task that
  -- keeps a schedule, and an edit that changes the repetition are not
  -- this trigger's.
  IF coalesce(NEW.recurrence, 'once') = 'once'
     OR NEW.recurrence IS DISTINCT FROM OLD.recurrence
     OR public.todo_keeps_schedule(NEW.recurrence, NEW.rotation_person_ids, NEW.track_completion)
     OR public.todo_keeps_schedule(OLD.recurrence, OLD.rotation_person_ids, OLD.track_completion) THEN
    RETURN NEW;
  END IF;

  IF NEW.last_completed IS NOT NULL
     AND (OLD.last_completed IS NULL OR NEW.last_completed > OLD.last_completed) THEN
    zone := public.family_time_zone(NEW.family_id);
    today := (now() AT TIME ZONE zone)::DATE;
    made := (OLD.created_at AT TIME ZONE zone)::DATE;
    IF public.todo_plain_is_due(
         NEW.recurrence,
         coalesce((OLD.last_completed AT TIME ZONE zone)::DATE, OLD.last_completed_day),
         made,
         coalesce(OLD.due_date, made),
         today) THEN
      NEW.last_completed_day := today;
    ELSE
      -- Not due: the tick changes nothing.
      NEW.last_completed := OLD.last_completed;
      NEW.last_completed_day := OLD.last_completed_day;
    END IF;
  ELSE
    NEW.last_completed_day := OLD.last_completed_day;
  END IF;
  RETURN NEW;
END $$;

-- "todos_plain_…": before todos_schedule_update, which logs a plain task's
-- tick, and todos_zz_done_by, which records who did it -- BEFORE triggers
-- fire in name order -- so a tick turned back here is neither.
DROP TRIGGER IF EXISTS todos_plain_tick ON public.todos;
CREATE TRIGGER todos_plain_tick BEFORE UPDATE ON public.todos
FOR EACH ROW EXECUTE FUNCTION public.todo_plain_tick();

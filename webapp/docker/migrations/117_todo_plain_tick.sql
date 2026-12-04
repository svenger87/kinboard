-- A plain repeating task pays its points once each time it comes round.
--
-- A weekly chore worth points could be ticked every day, and paid each
-- time: record_todo_points (083_todo_done_by.sql) paid a plain repeating
-- task -- one that neither takes turns nor tracks whether it was done --
-- whenever last_completed_day changed, and nothing checked that the task
-- was due.
--
-- Ticking stays free: a tick on a plain repeating task, due or not, counts
-- it as done on the family's today (whatever day the caller sent), moves
-- the day it next comes round, and is logged. What changes is the pay. A
-- tick pays only when the task has come round since the last tick that
-- PAID -- the task's newest award, which the browser cannot write -- by the
-- plain rule below: a week (fortnight, day) after it, or its date in the
-- month since, or a picked weekday since. Every other tick counts as done
-- and pays nothing. "You get the points once a week for this chore."
--
-- Weekly, paid on day 0:
--   tick on day 3      done, no points (next due on day 10 on the list)
--   tick on day 7      done, paid: a week since the last pay
--   then day 10, 13    done, no points (under a week since day 7)
--   ticked every day   paid on days 0, 7, 14, ...
--   no tick 7..12, tick on day 13   paid
--
-- Because the window counts from the awards, moving the task row back
-- (last_completed written back in time) or switching the repetition away
-- and back does not open it again. To keep the row honest too:
--   - a tick or un-tick sent in the same write as a change to how the task
--     repeats (recurrence, turns, tracking) is refused, hint tick_with_edit;
--   - on any repeating task only a tick or an un-tick moves
--     last_completed_day, so no other write moves the day a tick is paid
--     for. A plain repeating task has no un-tick; a write that moves its
--     last tick back takes no award back.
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
-- Days are the family's (family_time_zone). For the list, "last done" is
-- the last tick (todo_plain_is_due with it is isRecurringTaskDue); for the
-- pay, it is the last paid tick.
--
-- Not changed: one-off tasks, tasks that take turns or track (their own
-- trigger decides, and record_todo_points' branches for them are 083's,
-- word for word), awards already made, and un-ticks of a one-off or a
-- scheduled task, which take back exactly that award as before.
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
-- may not call family_today.
CREATE OR REPLACE FUNCTION public.todo_plain_tick()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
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
    -- below): any other write leaves it. A plain task's last tick written
    -- back in time keeps its day, and takes no award back.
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

  -- A tick: done on the family's today, whatever day the caller sent.
  IF NEW.last_completed IS NOT NULL
     AND (OLD.last_completed IS NULL OR NEW.last_completed > OLD.last_completed) THEN
    NEW.last_completed_day := public.family_today(NEW.family_id);
  END IF;
  RETURN NEW;
END $$;

-- Replaces 083_todo_done_by.sql's function. Unchanged except for the plain
-- repeating branch: a tick there pays only when the task has come round
-- since its last paid tick (todo_last_award_day), by todo_plain_is_due.
CREATE OR REPLACE FUNCTION public.record_todo_points() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  award_key TEXT;
  award_person UUID := coalesce(NEW.last_completed_by, NEW.person_id);
  occ RECORD;
  made DATE;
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
    -- Paid once each time it comes round, counted from the last tick that
    -- paid; a tick before then counts as done and pays nothing.
    made := (NEW.created_at AT TIME ZONE public.family_time_zone(NEW.family_id))::DATE;
    IF public.todo_plain_is_due(NEW.recurrence, public.todo_last_award_day(NEW.id), made,
                                coalesce(NEW.due_date, made), NEW.last_completed_day) THEN
      award_key := NEW.last_completed_day::TEXT;
    END IF;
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

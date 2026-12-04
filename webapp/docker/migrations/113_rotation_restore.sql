-- migrations/113_rotation_restore.sql — a person restored from the recycle
-- bin takes their turns again.
--
-- Putting a person in the bin takes them out of every chore rotation
-- (066_todo_turns.sql, people_leave_rotations): from the next due day the
-- turns pass over them, through the same edit path an edit of the task takes,
-- and the days already written down keep them. Restoring the person did
-- nothing in the other direction, so a child restored a minute after being
-- binned by mistake had silently lost every rotation they were in, and
-- nothing said so.
--
-- The rotation itself cannot simply keep a binned person: whose turn a day is
-- is counted by position in rotation_person_ids, so a person left in the list
-- would keep their turns while in the bin, and todo_clean_rotation() drops a
-- binned person on any edit of the task anyway. So leaving stays as it is, and
-- is remembered instead:
--
--   tiedenwerk.todo_rotation_leaves   one row per task a binned person left:
--                                     where in the list they stood, and what
--                                     the list was right after they left.
--
-- On restore, the person goes back to that place in every rotation that
-- still exists, through the same edit path (so it applies from the next due
-- day, and the turns carry on after the open day's person). A rotation the
-- person was the only one in became NULL when they left; it is given back
-- only if nobody has touched the task's rotation since — a family that
-- switched turns off in between meant it. A task already in the bin is put
-- back too, so restoring the task later finds the person in it.
--
-- The remembered rows go with the person or the task when either is purged
-- (ON DELETE CASCADE), and with the restore.
--
-- Not exposed: the tiedenwerk schema is not served by PostgREST, and only the
-- trigger (SECURITY DEFINER, run as the owner) reads or writes the table.
--
-- Additive: a new table, and a trigger function replaced with one that does
-- what it did before and more. An older image never reads the table.
--
-- Idempotent, as every migration here (migrate.sh).

CREATE SCHEMA IF NOT EXISTS tiedenwerk;
REVOKE ALL ON SCHEMA tiedenwerk FROM PUBLIC;

CREATE TABLE IF NOT EXISTS tiedenwerk.todo_rotation_leaves (
  todo_id UUID NOT NULL REFERENCES public.todos(id) ON DELETE CASCADE,
  person_id UUID NOT NULL REFERENCES public.people(id) ON DELETE CASCADE,
  -- 1-based, as array_position() gives it.
  position INTEGER NOT NULL,
  -- The task's rotation right after the person left (NULL when they were
  -- the only one in it).
  rotation_after UUID[],
  left_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (todo_id, person_id)
);
CREATE INDEX IF NOT EXISTS todo_rotation_leaves_person
  ON tiedenwerk.todo_rotation_leaves (person_id);

REVOKE ALL ON TABLE tiedenwerk.todo_rotation_leaves FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE tiedenwerk.todo_rotation_leaves FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE tiedenwerk.todo_rotation_leaves FROM authenticated;
  END IF;
END $$;

-- Replaces 066's function; the trigger people_leave_rotations (AFTER UPDATE
-- OF deleted_at ON people) stays as 066 made it.
CREATE OR REPLACE FUNCTION public.todo_rotation_person_removed()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  leave RECORD;
  now_ids UUID[];
  pos INTEGER;
BEGIN
  -- The family is being deleted, and everything of it with it.
  IF NOT EXISTS (SELECT 1 FROM public.families WHERE id = NEW.family_id) THEN
    RETURN NEW;
  END IF;

  IF NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL THEN
    -- Where they stood, before they leave.
    INSERT INTO tiedenwerk.todo_rotation_leaves (todo_id, person_id, position)
    SELECT t.id, NEW.id, array_position(t.rotation_person_ids, NEW.id)
      FROM public.todos t
     WHERE t.family_id = NEW.family_id AND NEW.id = ANY (t.rotation_person_ids)
    ON CONFLICT (todo_id, person_id) DO UPDATE
      SET position = EXCLUDED.position, rotation_after = NULL, left_at = now();

    UPDATE public.todos
       SET rotation_person_ids = array_remove(rotation_person_ids, NEW.id)
     WHERE family_id = NEW.family_id AND NEW.id = ANY (rotation_person_ids);

    -- What each rotation became, after the edit path cleaned it.
    UPDATE tiedenwerk.todo_rotation_leaves l
       SET rotation_after = t.rotation_person_ids
      FROM public.todos t
     WHERE l.todo_id = t.id AND l.person_id = NEW.id;

  ELSIF NEW.deleted_at IS NULL AND OLD.deleted_at IS NOT NULL THEN
    FOR leave IN
      SELECT l.todo_id, l.position, l.rotation_after, t.rotation_person_ids AS current_ids
        FROM tiedenwerk.todo_rotation_leaves l
        JOIN public.todos t ON t.id = l.todo_id AND t.family_id = NEW.family_id
       WHERE l.person_id = NEW.id
       ORDER BY l.todo_id
    LOOP
      CONTINUE WHEN leave.current_ids IS NOT NULL AND NEW.id = ANY (leave.current_ids);
      -- A rotation that is gone comes back only if it is as they left it.
      CONTINUE WHEN leave.current_ids IS NULL AND leave.rotation_after IS NOT NULL;
      now_ids := coalesce(leave.current_ids, '{}');
      pos := least(greatest(leave.position, 1), cardinality(now_ids) + 1);
      UPDATE public.todos
         SET rotation_person_ids = now_ids[1:pos - 1] || NEW.id || now_ids[pos:]
       WHERE id = leave.todo_id;
    END LOOP;

    DELETE FROM tiedenwerk.todo_rotation_leaves WHERE person_id = NEW.id;
  END IF;
  RETURN NEW;
END $$;

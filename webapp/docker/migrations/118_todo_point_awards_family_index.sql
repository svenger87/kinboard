-- An index for reading a family's points.
--
-- Every screen reads todo_point_awards by family -- the points row on the
-- task list, rewards, the creatures -- and reads it again on every change
-- to a task, since a tick can move the points. The table's only indexes
-- lead with id, (todo_id, completion_key) and person_id, so each of those
-- reads scanned the whole table, every family's awards, which only ever
-- grows. (family_id, kind) serves the plain family read and the
-- adjustments list, which asks for kind = 'adjustment'.
--
-- A plain CREATE INDEX rather than CONCURRENTLY, as in
-- 051_attention_answered.sql: migrate.sh may run this twice at once (host
-- and entrypoint), and a CONCURRENTLY build that fails leaves an invalid
-- index that IF NOT EXISTS would then keep for good. The table holds a row
-- per ticked task worth points -- thousands a year for a busy family -- so
-- the write lock while it builds lasts milliseconds.
--
-- Idempotent: safe to re-run.

CREATE INDEX IF NOT EXISTS todo_point_awards_family_idx
  ON public.todo_point_awards (family_id, kind);

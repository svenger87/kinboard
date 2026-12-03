-- migrations/108_notes_drawn.sql — a note can be drawn as well as typed.
--
-- The handwritten Note plugin kept its one note per family as strokes in
-- the family's `family_note` settings row. The unified Notes plugin keeps
-- every note in the notes table instead: a note is one of two kinds, and
-- a drawn note's strokes live on the record itself, so a family can have
-- more than one drawn note.
--
--   notes.kind     'typed' for every note written before this migration
--                  (the default does that on its own), 'drawn' for a
--                  handwritten one.
--   notes.strokes  the stroke list of a drawn note, in the shape
--                  lib/note.ts validates; NULL for typed notes.
--
-- A family's existing settings note becomes a drawn record below, with
-- its pin carried over, so what was on the wall stays on the wall. The
-- settings row itself is left exactly as it is: the note's dress (style
-- and paper) still lives there, and an older image running on this
-- schema keeps reading its note from where it always did. The
-- conversion is guarded on the strokes themselves, so applying this
-- file twice adds nothing the second time.
--
-- Two CHECKs at the end bound what can be written at all: the caps in
-- lib/note.ts bind the screens, but a note also reaches this table
-- straight through the REST API, where those caps only apply when the
-- note is read back.
--
-- Safe to run more than once.

ALTER TABLE public.notes
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'typed';

ALTER TABLE public.notes
  ADD COLUMN IF NOT EXISTS strokes JSONB;

COMMENT ON COLUMN public.notes.kind IS
  'typed (written text in content) or drawn (handwriting in strokes)';
COMMENT ON COLUMN public.notes.strokes IS
  'the strokes of a drawn note, as validated by lib/note.ts; NULL for typed notes';

INSERT INTO public.notes (family_id, content, kind, strokes, pinned, created_at, updated_at)
SELECT
  s.family_id,
  '',
  'drawn',
  s.value -> 'strokes',
  COALESCE(s.value -> 'pinned' = 'true'::jsonb, false),
  s.created_at,
  s.updated_at
FROM public.settings s
WHERE s.key = 'family_note'
  AND jsonb_typeof(s.value -> 'strokes') = 'array'
  AND jsonb_array_length(s.value -> 'strokes') > 0
  AND NOT EXISTS (
    SELECT 1 FROM public.notes n
    WHERE n.family_id = s.family_id
      AND n.kind = 'drawn'
      AND n.strokes = s.value -> 'strokes'
  );

-- ---------------------------------------------------------------------------
-- The write side of the same caps.
--
-- A note's kind is one of the two values above, and a drawn note's
-- strokes stay under 2 MiB by pg_column_size — the size of the value
-- as Postgres keeps it. The screens' own caps (400 strokes, 40,000
-- points in lib/note.ts) sit comfortably under that size; these checks
-- are the wall behind them for a write that never goes near a screen.
--
-- Added NOT VALID first, then validated, the migrations/048 pattern:
-- NOT VALID starts enforcing for inserts and updates at once, without
-- scanning the table under lock, and the validation pass is wrapped so
-- a row already outside a check (a settings note converted above,
-- say, whose strokes were stored before any cap existed) warns in the
-- boot log instead of failing the migration. Fix the row, restart,
-- and the validation completes on its own.
--
-- The names are the ones Postgres gives the inline CHECKs in
-- init.sql, so a fresh install already has both under these names
-- and skips this section entirely.
-- ---------------------------------------------------------------------------
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.notes'::regclass
      AND conname = 'notes_kind_check') THEN
    ALTER TABLE public.notes
      ADD CONSTRAINT notes_kind_check CHECK (kind IN ('typed', 'drawn')) NOT VALID;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.notes'::regclass
      AND conname = 'notes_strokes_check') THEN
    ALTER TABLE public.notes
      ADD CONSTRAINT notes_strokes_check
      CHECK (strokes IS NULL OR pg_column_size(strokes) <= 2097152) NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.notes'::regclass
      AND conname = 'notes_kind_check' AND NOT convalidated) THEN
    ALTER TABLE public.notes VALIDATE CONSTRAINT notes_kind_check;
  END IF;
EXCEPTION WHEN check_violation THEN
  RAISE WARNING 'notes.kind holds a value outside (typed, drawn). The constraint is in place for new writes but stays unvalidated until the existing row is corrected.';
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.notes'::regclass
      AND conname = 'notes_strokes_check' AND NOT convalidated) THEN
    ALTER TABLE public.notes VALIDATE CONSTRAINT notes_strokes_check;
  END IF;
EXCEPTION WHEN check_violation THEN
  RAISE WARNING 'a notes.strokes value is larger than 2097152 bytes by pg_column_size. The constraint is in place for new writes but stays unvalidated until the existing row is corrected.';
END $$;

NOTIFY pgrst, 'reload schema';

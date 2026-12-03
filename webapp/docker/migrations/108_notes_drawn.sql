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

NOTIFY pgrst, 'reload schema';

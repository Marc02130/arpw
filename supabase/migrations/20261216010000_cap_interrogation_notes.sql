-- Saved interrogation notes are inserted by the owner through the Data API, and
-- the insert policy only checks that the paper is theirs. Cap each user at 2000
-- notes across all of their papers, the same way passage chunks are capped per
-- file in 20261211020000_cap_passage_chunks.sql.
--
-- The per-user count is kept in a counter row. Every insert increments it under
-- that row's lock before the note row is written, so concurrent writers for one
-- user queue on the counter (whichever paper they write to) and each sees the
-- count the previous writer committed. The counters are only reachable through
-- these SECURITY DEFINER triggers.

CREATE TABLE IF NOT EXISTS public.interrogation_note_counts (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  note_count INTEGER NOT NULL DEFAULT 0
);

ALTER TABLE public.interrogation_note_counts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.interrogation_note_counts FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.enforce_interrogation_note_cap()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.user_id IS NOT DISTINCT FROM OLD.user_id THEN
    RETURN NEW;
  END IF;

  INSERT INTO public.interrogation_note_counts AS counts (user_id, note_count)
  VALUES (NEW.user_id, 1)
  ON CONFLICT (user_id) DO UPDATE
    SET note_count = counts.note_count + 1
    WHERE counts.note_count < 2000;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Interrogation note cap of 2000 notes per user reached'
      USING ERRCODE = 'P0001';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    UPDATE public.interrogation_note_counts
    SET note_count = greatest(note_count - 1, 0)
    WHERE user_id = OLD.user_id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.release_interrogation_note_counts()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.interrogation_note_counts AS counts
  SET note_count = greatest(counts.note_count - released.removed, 0)
  FROM (
    SELECT user_id, count(*)::integer AS removed
    FROM removed_rows
    GROUP BY user_id
  ) AS released
  WHERE counts.user_id = released.user_id;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.reset_interrogation_note_counts()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  DELETE FROM public.interrogation_note_counts;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_interrogation_note_cap() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_interrogation_note_counts() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reset_interrogation_note_counts() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS interrogation_note_cap ON public.interrogation_turns;
CREATE TRIGGER interrogation_note_cap
  BEFORE INSERT OR UPDATE OF user_id ON public.interrogation_turns
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_interrogation_note_cap();

DROP TRIGGER IF EXISTS interrogation_note_release ON public.interrogation_turns;
CREATE TRIGGER interrogation_note_release
  AFTER DELETE ON public.interrogation_turns
  REFERENCING OLD TABLE AS removed_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.release_interrogation_note_counts();

DROP TRIGGER IF EXISTS interrogation_note_reset ON public.interrogation_turns;
CREATE TRIGGER interrogation_note_reset
  AFTER TRUNCATE ON public.interrogation_turns
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.reset_interrogation_note_counts();

-- Runs after the triggers exist: inside the migration transaction, CREATE
-- TRIGGER's lock keeps note writers out until this commits.
INSERT INTO public.interrogation_note_counts (user_id, note_count)
SELECT user_id, count(*)::integer FROM public.interrogation_turns GROUP BY user_id
ON CONFLICT (user_id) DO UPDATE SET note_count = EXCLUDED.note_count;

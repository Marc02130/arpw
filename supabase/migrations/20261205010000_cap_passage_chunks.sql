-- Passage rows are written by the ingest worker, but the insert policies also
-- let an owner add them for any file they own through the Data API. Each
-- chunk is capped at the ingest window (CHUNK_SIZE in
-- supabase/functions/upload_processor/ingest.ts) and each file at 20000
-- chunks, which a 10 MiB upload stepped at 800 characters stays under.
--
-- The per-file count is kept in a counter row tied to the parent file. Every
-- insert increments it under that row's lock before the passage row is
-- written, so concurrent writers for one file queue on the counter and each
-- sees the count the previous writer committed. The counters are only
-- reachable through these SECURITY DEFINER triggers.

CREATE TABLE IF NOT EXISTS public.reference_chunk_counts (
  file_id UUID PRIMARY KEY REFERENCES public."references"(file_id) ON DELETE CASCADE,
  chunk_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS public.example_chunk_counts (
  file_id UUID PRIMARY KEY REFERENCES public.examples(file_id) ON DELETE CASCADE,
  chunk_count INTEGER NOT NULL DEFAULT 0
);

ALTER TABLE public.reference_chunk_counts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.example_chunk_counts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.reference_chunk_counts FROM anon, authenticated;
REVOKE ALL ON public.example_chunk_counts FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.enforce_passage_chunk_cap()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF char_length(NEW.chunk_text) > 1000 THEN
    RAISE EXCEPTION 'Passage chunk exceeds 1000 characters'
      USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.file_id IS NOT DISTINCT FROM OLD.file_id THEN
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'reference_vectors' THEN
    INSERT INTO public.reference_chunk_counts AS counts (file_id, chunk_count)
    VALUES (NEW.file_id, 1)
    ON CONFLICT (file_id) DO UPDATE
      SET chunk_count = counts.chunk_count + 1
      WHERE counts.chunk_count < 20000;
  ELSE
    INSERT INTO public.example_chunk_counts AS counts (file_id, chunk_count)
    VALUES (NEW.file_id, 1)
    ON CONFLICT (file_id) DO UPDATE
      SET chunk_count = counts.chunk_count + 1
      WHERE counts.chunk_count < 20000;
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Passage cap of 20000 chunks per file reached'
      USING ERRCODE = 'P0001';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF TG_TABLE_NAME = 'reference_vectors' THEN
      UPDATE public.reference_chunk_counts
      SET chunk_count = greatest(chunk_count - 1, 0)
      WHERE file_id = OLD.file_id;
    ELSE
      UPDATE public.example_chunk_counts
      SET chunk_count = greatest(chunk_count - 1, 0)
      WHERE file_id = OLD.file_id;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.release_passage_chunk_counts()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_TABLE_NAME = 'reference_vectors' THEN
    UPDATE public.reference_chunk_counts AS counts
    SET chunk_count = greatest(counts.chunk_count - released.removed, 0)
    FROM (
      SELECT file_id, count(*)::integer AS removed
      FROM removed_rows
      GROUP BY file_id
    ) AS released
    WHERE counts.file_id = released.file_id;
  ELSE
    UPDATE public.example_chunk_counts AS counts
    SET chunk_count = greatest(counts.chunk_count - released.removed, 0)
    FROM (
      SELECT file_id, count(*)::integer AS removed
      FROM removed_rows
      GROUP BY file_id
    ) AS released
    WHERE counts.file_id = released.file_id;
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.reset_passage_chunk_counts()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_TABLE_NAME = 'reference_vectors' THEN
    DELETE FROM public.reference_chunk_counts;
  ELSE
    DELETE FROM public.example_chunk_counts;
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_passage_chunk_cap() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_passage_chunk_counts() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reset_passage_chunk_counts() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS reference_chunk_cap ON public.reference_vectors;
CREATE TRIGGER reference_chunk_cap
  BEFORE INSERT OR UPDATE OF chunk_text, file_id ON public.reference_vectors
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_passage_chunk_cap();

DROP TRIGGER IF EXISTS example_chunk_cap ON public.example_vectors;
CREATE TRIGGER example_chunk_cap
  BEFORE INSERT OR UPDATE OF chunk_text, file_id ON public.example_vectors
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_passage_chunk_cap();

DROP TRIGGER IF EXISTS reference_chunk_release ON public.reference_vectors;
CREATE TRIGGER reference_chunk_release
  AFTER DELETE ON public.reference_vectors
  REFERENCING OLD TABLE AS removed_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.release_passage_chunk_counts();

DROP TRIGGER IF EXISTS example_chunk_release ON public.example_vectors;
CREATE TRIGGER example_chunk_release
  AFTER DELETE ON public.example_vectors
  REFERENCING OLD TABLE AS removed_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.release_passage_chunk_counts();

DROP TRIGGER IF EXISTS reference_chunk_reset ON public.reference_vectors;
CREATE TRIGGER reference_chunk_reset
  AFTER TRUNCATE ON public.reference_vectors
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.reset_passage_chunk_counts();

DROP TRIGGER IF EXISTS example_chunk_reset ON public.example_vectors;
CREATE TRIGGER example_chunk_reset
  AFTER TRUNCATE ON public.example_vectors
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.reset_passage_chunk_counts();

-- Runs after the triggers exist: inside the migration transaction, CREATE
-- TRIGGER's lock keeps writers to both passage tables out until this commits.
INSERT INTO public.reference_chunk_counts (file_id, chunk_count)
SELECT file_id, count(*)::integer FROM public.reference_vectors GROUP BY file_id
ON CONFLICT (file_id) DO UPDATE SET chunk_count = EXCLUDED.chunk_count;

INSERT INTO public.example_chunk_counts (file_id, chunk_count)
SELECT file_id, count(*)::integer FROM public.example_vectors GROUP BY file_id
ON CONFLICT (file_id) DO UPDATE SET chunk_count = EXCLUDED.chunk_count;

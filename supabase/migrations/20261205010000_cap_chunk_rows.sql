-- Owners may write chunk rows through the data API, and each row builds a
-- stored tsvector plus a GIN entry on a shared index. Bound both the size of a
-- row and how many rows one file can hold.
--
-- upload_processor slices passages to CHUNK_SIZE (1000) characters, so 4000
-- leaves headroom without letting one row grow without limit. A 10 MiB file
-- stepped by CHUNK_SIZE - CHUNK_OVERLAP (800) yields at most 13108 chunks, so
-- 20000 per file never refuses a real ingest. section and embedding_model only
-- ever hold short labels.

ALTER TABLE public.reference_vectors
  DROP CONSTRAINT IF EXISTS reference_vectors_chunk_text_length_check,
  DROP CONSTRAINT IF EXISTS reference_vectors_section_length_check,
  DROP CONSTRAINT IF EXISTS reference_vectors_embedding_model_length_check;
ALTER TABLE public.reference_vectors
  ADD CONSTRAINT reference_vectors_chunk_text_length_check
    CHECK (char_length(chunk_text) <= 4000),
  ADD CONSTRAINT reference_vectors_section_length_check
    CHECK (section IS NULL OR char_length(section) <= 200),
  ADD CONSTRAINT reference_vectors_embedding_model_length_check
    CHECK (embedding_model IS NULL OR char_length(embedding_model) <= 200);

ALTER TABLE public.example_vectors
  DROP CONSTRAINT IF EXISTS example_vectors_chunk_text_length_check,
  DROP CONSTRAINT IF EXISTS example_vectors_section_length_check,
  DROP CONSTRAINT IF EXISTS example_vectors_embedding_model_length_check;
ALTER TABLE public.example_vectors
  ADD CONSTRAINT example_vectors_chunk_text_length_check
    CHECK (char_length(chunk_text) <= 4000),
  ADD CONSTRAINT example_vectors_section_length_check
    CHECK (section IS NULL OR char_length(section) <= 200),
  ADD CONSTRAINT example_vectors_embedding_model_length_check
    CHECK (embedding_model IS NULL OR char_length(embedding_model) <= 200);

-- Stored generated columns are computed before CHECK constraints run, so the
-- length is also refused in a BEFORE trigger, ahead of building chunk_tsv.
CREATE OR REPLACE FUNCTION public.enforce_chunk_text_length()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF char_length(NEW.chunk_text) > 4000 THEN
    RAISE EXCEPTION 'Chunk text is limited to 4000 characters'
      USING ERRCODE = '22001';
  END IF;
  RETURN NEW;
END;
$$;

-- Runs once per statement over the rows it wrote, so a bulk insert counts each
-- file once instead of once per row. The advisory lock on the file is held
-- until commit, so the next writer for that file counts after this one lands.
-- SECURITY DEFINER so the count covers every row of the file, not only the
-- rows the caller's RLS policies expose.
CREATE OR REPLACE FUNCTION public.enforce_chunk_file_cap()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  target uuid;
  stored bigint;
BEGIN
  IF current_setting('transaction_isolation') = 'repeatable read' THEN
    RAISE EXCEPTION 'Chunk writes require READ COMMITTED or SERIALIZABLE isolation'
      USING ERRCODE = 'P0001';
  END IF;
  FOR target IN SELECT DISTINCT file_id FROM new_chunks ORDER BY file_id LOOP
    PERFORM pg_advisory_xact_lock(
      hashtextextended('chunk_cap:' || TG_TABLE_NAME || ':' || target::text, 0)
    );
    EXECUTE format('SELECT count(*) FROM %I.%I WHERE file_id = $1', TG_TABLE_SCHEMA, TG_TABLE_NAME)
      INTO stored
      USING target;
    IF stored > 20000 THEN
      RAISE EXCEPTION 'Chunk cap of 20000 per file reached'
        USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_chunk_file_cap() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS chunk_text_length ON public.reference_vectors;
CREATE TRIGGER chunk_text_length
  BEFORE INSERT OR UPDATE OF chunk_text ON public.reference_vectors
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_chunk_text_length();

DROP TRIGGER IF EXISTS chunk_text_length ON public.example_vectors;
CREATE TRIGGER chunk_text_length
  BEFORE INSERT OR UPDATE OF chunk_text ON public.example_vectors
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_chunk_text_length();

DROP TRIGGER IF EXISTS chunk_file_cap_insert ON public.reference_vectors;
CREATE TRIGGER chunk_file_cap_insert
  AFTER INSERT ON public.reference_vectors
  REFERENCING NEW TABLE AS new_chunks
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.enforce_chunk_file_cap();

DROP TRIGGER IF EXISTS chunk_file_cap_update ON public.reference_vectors;
CREATE TRIGGER chunk_file_cap_update
  AFTER UPDATE ON public.reference_vectors
  REFERENCING NEW TABLE AS new_chunks
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.enforce_chunk_file_cap();

DROP TRIGGER IF EXISTS chunk_file_cap_insert ON public.example_vectors;
CREATE TRIGGER chunk_file_cap_insert
  AFTER INSERT ON public.example_vectors
  REFERENCING NEW TABLE AS new_chunks
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.enforce_chunk_file_cap();

DROP TRIGGER IF EXISTS chunk_file_cap_update ON public.example_vectors;
CREATE TRIGGER chunk_file_cap_update
  AFTER UPDATE ON public.example_vectors
  REFERENCING NEW TABLE AS new_chunks
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.enforce_chunk_file_cap();

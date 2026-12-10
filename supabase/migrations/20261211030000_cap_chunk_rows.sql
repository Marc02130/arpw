-- section and embedding_model are owner-writable labels on chunk rows. Bound them
-- so one row cannot store an unbounded string in those columns.
--
-- Chunk text length (1000 characters) and the per-file row count (20000) are
-- already enforced by 20261211020000_cap_passage_chunks.sql, including the
-- BEFORE trigger that rejects oversized chunk_text before the stored tsvector
-- is built. Those caps are not created again here.

ALTER TABLE public.reference_vectors
  DROP CONSTRAINT IF EXISTS reference_vectors_section_length_check,
  DROP CONSTRAINT IF EXISTS reference_vectors_embedding_model_length_check;
ALTER TABLE public.reference_vectors
  ADD CONSTRAINT reference_vectors_section_length_check
    CHECK (section IS NULL OR char_length(section) <= 200),
  ADD CONSTRAINT reference_vectors_embedding_model_length_check
    CHECK (embedding_model IS NULL OR char_length(embedding_model) <= 200);

ALTER TABLE public.example_vectors
  DROP CONSTRAINT IF EXISTS example_vectors_section_length_check,
  DROP CONSTRAINT IF EXISTS example_vectors_embedding_model_length_check;
ALTER TABLE public.example_vectors
  ADD CONSTRAINT example_vectors_section_length_check
    CHECK (section IS NULL OR char_length(section) <= 200),
  ADD CONSTRAINT example_vectors_embedding_model_length_check
    CHECK (embedding_model IS NULL OR char_length(embedding_model) <= 200);

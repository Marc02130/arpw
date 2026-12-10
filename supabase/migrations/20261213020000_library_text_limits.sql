-- Source library text fields are capped at 20,000 characters, the same bound as
-- interrogation_turns.content. Column checks hold for every writer: the data API
-- as the owner, and the upload_processor / generate_paper catalog patches.

-- jsonb prints one space after every ':' and ',', so the length is measured on
-- the compact form (what JSON.stringify sends). The printed form is at most twice
-- the compact length, which bounds the walk before any node is visited.
CREATE OR REPLACE FUNCTION public.jsonb_compact_length_within(value jsonb, max_length integer)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
PARALLEL SAFE
SET search_path = ''
AS $$
DECLARE
  printed_length integer := char_length(value::text);
  separator_spaces bigint;
BEGIN
  IF printed_length <= max_length THEN
    RETURN true;
  END IF;
  IF printed_length > 2 * max_length THEN
    RETURN false;
  END IF;
  SELECT coalesce(sum(
    CASE jsonb_typeof(node)
      WHEN 'object' THEN greatest(2 * (SELECT count(*) FROM jsonb_object_keys(node)) - 1, 0)
      WHEN 'array' THEN greatest(jsonb_array_length(node) - 1, 0)
      ELSE 0
    END
  ), 0)
  INTO separator_spaces
  FROM jsonb_path_query(value, 'strict $.**') AS node;
  RETURN printed_length - separator_spaces <= max_length;
END;
$$;

ALTER TABLE public."references"
  DROP CONSTRAINT IF EXISTS references_file_name_length,
  DROP CONSTRAINT IF EXISTS references_citation_text_length,
  DROP CONSTRAINT IF EXISTS references_bibliographic_length;

ALTER TABLE public."references"
  ADD CONSTRAINT references_file_name_length
    CHECK (char_length(file_name) <= 20000),
  ADD CONSTRAINT references_citation_text_length
    CHECK (citation_text IS NULL OR char_length(citation_text) <= 20000),
  ADD CONSTRAINT references_bibliographic_length
    CHECK (bibliographic IS NULL OR public.jsonb_compact_length_within(bibliographic, 20000));

ALTER TABLE public.examples
  DROP CONSTRAINT IF EXISTS examples_file_name_length;

ALTER TABLE public.examples
  ADD CONSTRAINT examples_file_name_length
    CHECK (char_length(file_name) <= 20000);

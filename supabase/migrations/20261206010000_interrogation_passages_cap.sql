-- Cap interrogation_turns.passages next to the content cap so the data API
-- cannot attach a large JSON payload to a short note. The limit is on the
-- UTF-8 byte length of the stored JSON text (32 KiB). NOT VALID keeps the
-- migration from failing on rows written before the cap; new inserts and
-- updates are still checked.

ALTER TABLE public.interrogation_turns
  DROP CONSTRAINT IF EXISTS interrogation_turns_passages_size_check;
ALTER TABLE public.interrogation_turns
  ADD CONSTRAINT interrogation_turns_passages_size_check
  CHECK (octet_length(passages::text) <= 32768) NOT VALID;

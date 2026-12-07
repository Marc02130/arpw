-- Bound what one account can store in public.user_papers: per-column length
-- limits and at most 100 papers per account. The data API lets any signed-in
-- user write these columns directly, so the limits live in the table.
-- Constraints are added NOT VALID so existing rows are not scanned at deploy;
-- every new insert and update is still checked.

CREATE OR REPLACE FUNCTION public.paper_sections_within_limits(sections text[])
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
  SELECT pg_catalog.cardinality(sections) <= 30
     AND NOT EXISTS (
       SELECT 1 FROM pg_catalog.unnest(sections) AS s(section)
       WHERE pg_catalog.char_length(s.section) > 200
     );
$$;

ALTER TABLE public.user_papers
  DROP CONSTRAINT IF EXISTS user_papers_title_length,
  DROP CONSTRAINT IF EXISTS user_papers_content_length,
  DROP CONSTRAINT IF EXISTS user_papers_outline_length,
  DROP CONSTRAINT IF EXISTS user_papers_research_prompt_length,
  DROP CONSTRAINT IF EXISTS user_papers_sections_limits,
  DROP CONSTRAINT IF EXISTS user_papers_attribution_length;

ALTER TABLE public.user_papers
  ADD CONSTRAINT user_papers_title_length
    CHECK (char_length(title) <= 500) NOT VALID,
  ADD CONSTRAINT user_papers_content_length
    CHECK (char_length(content) <= 500000) NOT VALID,
  ADD CONSTRAINT user_papers_outline_length
    CHECK (char_length(outline) <= 100000) NOT VALID,
  ADD CONSTRAINT user_papers_research_prompt_length
    CHECK (char_length(research_prompt) <= 20000) NOT VALID,
  ADD CONSTRAINT user_papers_sections_limits
    CHECK (public.paper_sections_within_limits(sections)) NOT VALID,
  ADD CONSTRAINT user_papers_attribution_length
    CHECK (char_length(attribution::text) <= 200000) NOT VALID;

-- Same serialization as the upload caps: lock the owner, then count with a
-- fresh READ COMMITTED snapshot. Snapshot isolation levels would count with a
-- snapshot taken before the lock, so they are refused.
CREATE OR REPLACE FUNCTION public.enforce_paper_row_cap()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.user_id = NEW.user_id THEN
    RETURN NEW;
  END IF;
  IF current_setting('transaction_isolation') IN ('repeatable read', 'serializable') THEN
    RAISE EXCEPTION 'Paper writes require READ COMMITTED isolation'
      USING ERRCODE = 'P0001';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('paper_cap:' || NEW.user_id::text, 0));
  IF (SELECT count(*) FROM public.user_papers WHERE user_id = NEW.user_id) >= 100 THEN
    RAISE EXCEPTION 'Paper cap of 100 papers reached'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS user_papers_row_cap ON public.user_papers;

CREATE TRIGGER user_papers_row_cap
  BEFORE INSERT OR UPDATE OF user_id ON public.user_papers
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_paper_row_cap();

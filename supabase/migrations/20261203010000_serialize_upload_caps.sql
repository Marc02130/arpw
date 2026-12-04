-- DOCS-1 / DOCS-2: the per-user caps (500 references, 10 examples) must hold
-- under concurrent uploads. Each check takes a transaction-scoped advisory lock
-- on the owner before counting, so the next writer for that owner waits until
-- this transaction commits or aborts and then counts with a fresh snapshot.
-- REPEATABLE READ keeps the pre-lock snapshot, so it is refused; SERIALIZABLE
-- is covered by its own conflict detection.
-- Storage objects in the same buckets are capped the same way, keyed on the
-- `{user_id}/` prefix the storage RLS policies already require.

CREATE OR REPLACE FUNCTION public.enforce_reference_file_cap()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_setting('transaction_isolation') = 'repeatable read' THEN
    RAISE EXCEPTION 'Reference uploads require READ COMMITTED or SERIALIZABLE isolation'
      USING ERRCODE = 'P0001';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('upload_cap:' || NEW.user_id::text, 0));
  IF (SELECT count(*) FROM public."references" WHERE user_id = NEW.user_id) >= 500 THEN
    RAISE EXCEPTION 'Reference cap of 500 files reached'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.enforce_example_file_cap()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_setting('transaction_isolation') = 'repeatable read' THEN
    RAISE EXCEPTION 'Example uploads require READ COMMITTED or SERIALIZABLE isolation'
      USING ERRCODE = 'P0001';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('upload_cap:' || NEW.user_id::text, 0));
  IF (SELECT count(*) FROM public.examples WHERE user_id = NEW.user_id) >= 10 THEN
    RAISE EXCEPTION 'Example cap of 10 files reached'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

-- Runs as whichever role the storage service writes with, so it calls nothing
-- outside pg_catalog and storage.
CREATE OR REPLACE FUNCTION public.enforce_document_object_cap()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  owner_prefix text := split_part(NEW.name, '/', 1);
  object_cap integer := CASE NEW.bucket_id WHEN 'references' THEN 500 ELSE 10 END;
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.bucket_id = NEW.bucket_id
     AND split_part(OLD.name, '/', 1) = owner_prefix THEN
    RETURN NEW;
  END IF;
  IF current_setting('transaction_isolation') = 'repeatable read' THEN
    RAISE EXCEPTION 'Document uploads require READ COMMITTED or SERIALIZABLE isolation'
      USING ERRCODE = 'P0001';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('upload_cap:' || owner_prefix, 0));
  IF (
    SELECT count(*)
    FROM storage.objects
    WHERE bucket_id = NEW.bucket_id
      AND split_part(name, '/', 1) = owner_prefix
      AND name <> NEW.name
  ) >= object_cap THEN
    RAISE EXCEPTION 'Storage cap of % files reached in %', object_cap, NEW.bucket_id
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS document_object_cap ON storage.objects;

CREATE TRIGGER document_object_cap
  BEFORE INSERT OR UPDATE OF bucket_id, name ON storage.objects
  FOR EACH ROW
  WHEN (NEW.bucket_id IN ('references', 'examples'))
  EXECUTE FUNCTION public.enforce_document_object_cap();

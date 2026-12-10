-- Authenticated users may insert under {user_id}/ in the papers bucket
-- (20260907150000_storage_object_rls.sql), so it needs the same per-user object
-- cap as references and examples. enforce_document_object_cap applies the
-- non-reference cap of 10 to every bucket other than references.

DROP TRIGGER IF EXISTS document_object_cap ON storage.objects;

CREATE TRIGGER document_object_cap
  BEFORE INSERT OR UPDATE OF bucket_id, name ON storage.objects
  FOR EACH ROW
  WHEN (NEW.bucket_id IN ('references', 'examples', 'papers'))
  EXECUTE FUNCTION public.enforce_document_object_cap();

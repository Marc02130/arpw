-- AUTH-3: user_profile.email is UNIQUE and handle_new_user aborts the signup
-- when its insert fails, so any client-chosen value in that column could hold
-- an address before its owner registers. The profile email is now always the
-- auth.users email of the same user_id:
--   * authenticated clients may only update full_name and updated_at;
--   * a BEFORE INSERT OR UPDATE trigger rejects any email that is not the
--     account's auth email (inserts) or that changes away from it (updates);
--   * auth email changes are copied onto the profile so it never goes stale.

-- Re-bind rows that no longer match their auth email. The placeholder pass
-- keeps two mismatched rows from colliding on the unique key mid-update.
UPDATE public.user_profile p
SET email = 'rebind:' || p.user_id::text
FROM auth.users u
WHERE u.id = p.user_id
  AND u.email IS NOT NULL
  AND p.email IS DISTINCT FROM u.email;

UPDATE public.user_profile p
SET email = u.email
FROM auth.users u
WHERE u.id = p.user_id
  AND p.email = 'rebind:' || p.user_id::text;

REVOKE INSERT, UPDATE ON TABLE public.user_profile FROM PUBLIC, anon, authenticated;
GRANT INSERT (user_id, email, full_name) ON TABLE public.user_profile TO authenticated;
GRANT UPDATE (full_name, updated_at) ON TABLE public.user_profile TO authenticated;

CREATE OR REPLACE FUNCTION public.bind_user_profile_email()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  account_email text;
BEGIN
  SELECT u.email INTO account_email FROM auth.users u WHERE u.id = NEW.user_id;

  IF TG_OP = 'INSERT' THEN
    IF NEW.email IS DISTINCT FROM account_email THEN
      RAISE EXCEPTION 'Profile email must match the account email'
        USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.email IS DISTINCT FROM OLD.email
    AND NEW.email IS DISTINCT FROM account_email THEN
    RAISE EXCEPTION 'Profile email cannot be changed'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.bind_user_profile_email() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS bind_user_profile_email ON public.user_profile;
CREATE TRIGGER bind_user_profile_email
  BEFORE INSERT OR UPDATE ON public.user_profile
  FOR EACH ROW
  EXECUTE FUNCTION public.bind_user_profile_email();

CREATE OR REPLACE FUNCTION public.handle_user_email_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.user_profile
  SET email = NEW.email
  WHERE user_id = NEW.id;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.handle_user_email_change() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS on_auth_user_email_changed ON auth.users;
CREATE TRIGGER on_auth_user_email_changed
  AFTER UPDATE OF email ON auth.users
  FOR EACH ROW
  WHEN (NEW.email IS NOT NULL AND NEW.email IS DISTINCT FROM OLD.email)
  EXECUTE FUNCTION public.handle_user_email_change();

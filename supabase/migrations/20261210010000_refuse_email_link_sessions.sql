-- Sessions opened from an emailed link (password recovery, signup confirmation) carry
-- amr method "otp" (implicit verify) or "recovery" (PKCE), and keep it across refresh.
-- They may only change the password; account data needs a password-grant session.
-- RESTRICTIVE policies AND with every permissive policy on the table.

DROP POLICY IF EXISTS "Refuse email link sessions" ON public.user_profile;
CREATE POLICY "Refuse email link sessions"
ON public.user_profile AS RESTRICTIVE FOR ALL TO authenticated
USING (NOT jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")'))
WITH CHECK (NOT jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")'));

DROP POLICY IF EXISTS "Refuse email link sessions" ON public."references";
CREATE POLICY "Refuse email link sessions"
ON public."references" AS RESTRICTIVE FOR ALL TO authenticated
USING (NOT jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")'))
WITH CHECK (NOT jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")'));

DROP POLICY IF EXISTS "Refuse email link sessions" ON public.examples;
CREATE POLICY "Refuse email link sessions"
ON public.examples AS RESTRICTIVE FOR ALL TO authenticated
USING (NOT jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")'))
WITH CHECK (NOT jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")'));

DROP POLICY IF EXISTS "Refuse email link sessions" ON public.reference_vectors;
CREATE POLICY "Refuse email link sessions"
ON public.reference_vectors AS RESTRICTIVE FOR ALL TO authenticated
USING (NOT jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")'))
WITH CHECK (NOT jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")'));

DROP POLICY IF EXISTS "Refuse email link sessions" ON public.example_vectors;
CREATE POLICY "Refuse email link sessions"
ON public.example_vectors AS RESTRICTIVE FOR ALL TO authenticated
USING (NOT jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")'))
WITH CHECK (NOT jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")'));

DROP POLICY IF EXISTS "Refuse email link sessions" ON public.user_papers;
CREATE POLICY "Refuse email link sessions"
ON public.user_papers AS RESTRICTIVE FOR ALL TO authenticated
USING (NOT jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")'))
WITH CHECK (NOT jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")'));

DROP POLICY IF EXISTS "Refuse email link sessions" ON public.paper_references;
CREATE POLICY "Refuse email link sessions"
ON public.paper_references AS RESTRICTIVE FOR ALL TO authenticated
USING (NOT jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")'))
WITH CHECK (NOT jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")'));

DROP POLICY IF EXISTS "Refuse email link sessions" ON public.pinned_passages;
CREATE POLICY "Refuse email link sessions"
ON public.pinned_passages AS RESTRICTIVE FOR ALL TO authenticated
USING (NOT jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")'))
WITH CHECK (NOT jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")'));

DROP POLICY IF EXISTS "Refuse email link sessions" ON public.interrogation_turns;
CREATE POLICY "Refuse email link sessions"
ON public.interrogation_turns AS RESTRICTIVE FOR ALL TO authenticated
USING (NOT jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")'))
WITH CHECK (NOT jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")'));

DROP POLICY IF EXISTS "Refuse email link sessions" ON storage.objects;
CREATE POLICY "Refuse email link sessions"
ON storage.objects AS RESTRICTIVE FOR ALL TO authenticated
USING (NOT jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")'))
WITH CHECK (NOT jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")'));

-- SECURITY DEFINER bypasses RLS, so the Grok key RPCs check the session themselves.

CREATE OR REPLACE FUNCTION public.set_grok_api_key(api_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, private
AS $$
DECLARE
  uid uuid := auth.uid();
  trimmed text := btrim(api_key);
  suffix text;
BEGIN
  IF uid IS NULL THEN
    RAISE EXCEPTION 'not authenticated';
  END IF;
  IF jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")') THEN
    RAISE EXCEPTION 'sign in with your password to change the Grok key';
  END IF;
  IF trimmed IS NULL OR length(trimmed) < 10 THEN
    RAISE EXCEPTION 'API key appears to be too short';
  END IF;
  IF left(trimmed, 1) = '/'
     OR left(trimmed, 2) = './'
     OR left(trimmed, 3) = '../'
     OR left(trimmed, 5) = 'file:'
     OR position(chr(92) in trimmed) > 0 THEN
    RAISE EXCEPTION 'API key looks like a file path, not an xAI key';
  END IF;
  IF left(trimmed, 4) IS DISTINCT FROM 'xai-' THEN
    RAISE EXCEPTION 'API key must start with xai-';
  END IF;

  suffix := right(trimmed, 4);

  INSERT INTO public.user_grok_keys (user_id, ciphertext, last4, updated_at)
  VALUES (
    uid,
    extensions.pgp_sym_encrypt(trimmed, private.grok_enc_key()),
    suffix,
    now()
  )
  ON CONFLICT (user_id) DO UPDATE
    SET ciphertext = EXCLUDED.ciphertext,
        last4 = EXCLUDED.last4,
        updated_at = now();

  RETURN jsonb_build_object('set', true, 'last4', suffix);
END;
$$;

CREATE OR REPLACE FUNCTION public.clear_grok_api_key()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  uid uuid := auth.uid();
BEGIN
  IF uid IS NULL THEN
    RAISE EXCEPTION 'not authenticated';
  END IF;
  IF jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")') THEN
    RAISE EXCEPTION 'sign in with your password to change the Grok key';
  END IF;

  DELETE FROM public.user_grok_keys WHERE user_id = uid;
  RETURN jsonb_build_object('set', false, 'last4', null);
END;
$$;

CREATE OR REPLACE FUNCTION public.grok_api_key_status()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  uid uuid := auth.uid();
  suffix text;
BEGIN
  IF uid IS NULL THEN
    RAISE EXCEPTION 'not authenticated';
  END IF;
  IF jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")') THEN
    RAISE EXCEPTION 'sign in with your password to view the Grok key';
  END IF;

  SELECT last4 INTO suffix FROM public.user_grok_keys WHERE user_id = uid;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('set', false, 'last4', null);
  END IF;
  RETURN jsonb_build_object('set', true, 'last4', suffix);
END;
$$;

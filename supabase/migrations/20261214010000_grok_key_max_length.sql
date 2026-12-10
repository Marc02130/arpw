-- Cap saved Grok keys at 256 characters before encryption, and drop stored
-- ciphertext too large to hold a key under that cap (256 chars of UTF-8 is at
-- most 1024 bytes; pgp_sym_encrypt adds well under 1024 bytes of framing).

CREATE OR REPLACE FUNCTION public.set_grok_api_key(api_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, private
AS $$
DECLARE
  uid uuid := auth.uid();
  trimmed text;
  suffix text;
BEGIN
  IF uid IS NULL THEN
    RAISE EXCEPTION 'not authenticated';
  END IF;
  IF jsonb_path_exists(coalesce(auth.jwt() -> 'amr', '[]'::jsonb), '$[*] ? (@ == "otp" || @ == "recovery" || @.method == "otp" || @.method == "recovery")') THEN
    RAISE EXCEPTION 'sign in with your password to change the Grok key';
  END IF;
  -- btrim allocates per character, so bound the raw input before trimming.
  IF octet_length(api_key) > 4096 THEN
    RAISE EXCEPTION 'API key is too long (maximum 256 characters)';
  END IF;
  trimmed := btrim(api_key);
  IF trimmed IS NULL OR length(trimmed) < 10 THEN
    RAISE EXCEPTION 'API key appears to be too short';
  END IF;
  IF length(trimmed) > 256 THEN
    RAISE EXCEPTION 'API key is too long (maximum 256 characters)';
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

REVOKE ALL ON FUNCTION public.set_grok_api_key(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_grok_api_key(text) TO authenticated;

DELETE FROM public.user_grok_keys WHERE octet_length(ciphertext) > 2048;

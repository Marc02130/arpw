-- AUTH-3: user_profile.email and full_name are owner-writable through the data
-- API. Without a cap one row, and the unique index on email, can hold a value of
-- any size. CHECK constraints run before the heap tuple and index entries are
-- written, for every role, so an oversized insert or update stores nothing.
-- 255 matches the email length Auth accepts at signup.

UPDATE public.user_profile
SET full_name = left(full_name, 200)
WHERE char_length(full_name) > 200;

UPDATE public.user_profile AS p
SET email = u.email
FROM auth.users AS u
WHERE u.id = p.user_id
  AND char_length(p.email) > 255
  AND u.email IS NOT NULL
  AND char_length(u.email) <= 255;

ALTER TABLE public.user_profile
  DROP CONSTRAINT IF EXISTS user_profile_full_name_length_check;

ALTER TABLE public.user_profile
  ADD CONSTRAINT user_profile_full_name_length_check
  CHECK (char_length(full_name) <= 200);

ALTER TABLE public.user_profile
  DROP CONSTRAINT IF EXISTS user_profile_email_length_check;

ALTER TABLE public.user_profile
  ADD CONSTRAINT user_profile_email_length_check
  CHECK (char_length(email) <= 255);

-- Signup metadata is caller-supplied; clamp it so a long name cannot fail signup.
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
BEGIN
    INSERT INTO public.user_profile (user_id, email, full_name)
    VALUES (NEW.id, NEW.email, left(NEW.raw_user_meta_data->>'full_name', 200))
    ON CONFLICT (user_id) DO NOTHING;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

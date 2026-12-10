import { execFileSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * Spec for the saved-key length cap.
 *
 * These tests fail while set_grok_api_key encrypts and stores any xai- string
 * of at least 10 characters. They pass once that function rejects a trimmed
 * value longer than a few hundred characters before it encrypts, and the
 * profile-field helper agrees.
 *
 * The database half loads the product migrations and calls set_grok_api_key
 * the way PostgREST does: one transaction, request.jwt.claims for an ordinary
 * authenticated user, role switch, then json_to_record into the text argument.
 */

const DB = 'grok_key_limit_spec'
const USER_ID = '22222222-2222-2222-2222-222222222222'
const ACCEPTED = `xai-${'a'.repeat(196)}`
const OVERSIZED = `xai-${'a'.repeat(596)}`

const lengthGuardBeforeEncrypt =
  /(?:length|char_length|octet_length)\s*\(\s*(?:trimmed|btrim\s*\(\s*api_key\s*\))\s*\)\s*>/

type SqlResult = { ok: true; stdout: string } | { ok: false; stdout: string; stderr: string }

function psql(database: string, sql: string): SqlResult {
  try {
    const stdout = execFileSync(
      'sudo',
      ['-u', 'postgres', 'psql', '-d', database, '-v', 'ON_ERROR_STOP=1', '-X', '-q', '-t', '-A', '--no-psqlrc'],
      { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }
    )
    return { ok: true, stdout: stdout.trim() }
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string }
    return {
      ok: false,
      stdout: String(failed.stdout ?? '').trim(),
      stderr: String(failed.stderr ?? ''),
    }
  }
}

function mustPsql(database: string, sql: string): string {
  const result = psql(database, sql)
  if (!result.ok) {
    throw new Error(result.stderr || result.stdout || 'psql failed')
  }
  return result.stdout
}

function asAuthenticated(sql: string): SqlResult {
  return psql(
    DB,
    `
BEGIN;
SELECT set_config(
  'request.jwt.claims',
  json_build_object('sub', '${USER_ID}', 'role', 'authenticated')::text,
  true
);
SELECT set_config('role', 'authenticated', true);
${sql}
COMMIT;
`
  )
}

function readStoredKey(): string {
  return mustPsql(
    DB,
    `
BEGIN;
SELECT coalesce(public.read_grok_api_key('${USER_ID}'), '')
FROM (SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true)) AS claims;
COMMIT;
`
  )
}

describe('set_grok_api_key length cap', () => {
  beforeAll(() => {
    mustPsql(
      'postgres',
      `
SELECT pg_terminate_backend(pid)
FROM pg_stat_activity
WHERE datname IN ('${DB}', 'grok_key_probe') AND pid <> pg_backend_pid();
DROP DATABASE IF EXISTS ${DB};
DROP DATABASE IF EXISTS grok_key_probe;
CREATE DATABASE ${DB};
`
    )

    mustPsql(
      DB,
      `
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN;
  END IF;
END
$$;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE TABLE auth.users (
  id uuid PRIMARY KEY,
  email text UNIQUE
);
CREATE OR REPLACE FUNCTION auth.uid()
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
  SELECT coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
  )::uuid
$$;
CREATE OR REPLACE FUNCTION auth.role()
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role')
  )::text
$$;
CREATE OR REPLACE FUNCTION auth.jwt()
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
  SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
$$;
CREATE TABLE public.user_profile (
  user_id uuid PRIMARY KEY,
  grok_api_key text
);
INSERT INTO auth.users (id, email)
VALUES ('${USER_ID}', 'length-cap@example.com');
`
    )

    const root = resolve(process.cwd())
    const migrationsDir = resolve(root, 'supabase/migrations')
    mustPsql(DB, readFileSync(resolve(migrationsDir, '20260907000000_grok_key_storage.sql'), 'utf8'))
    mustPsql(DB, readFileSync(resolve(migrationsDir, '20260907270000_grok_key_shape.sql'), 'utf8'))
    const lengthMigration = readdirSync(migrationsDir).find((name) => name.endsWith('_grok_key_max_length.sql'))
    if (!lengthMigration) {
      throw new Error('grok key length migration is missing')
    }
    mustPsql(DB, readFileSync(resolve(migrationsDir, lengthMigration), 'utf8'))

    // The stand-in records a call that would encrypt a value past the cap.
    // pgcrypto's pgp_sym_encrypt encrypts its whole argument; this wrapper
    // delegates short values to that function and refuses long ones.
    mustPsql(
      DB,
      `
ALTER FUNCTION extensions.pgp_sym_encrypt(text, text) RENAME TO pgp_sym_encrypt_real;
CREATE FUNCTION extensions.pgp_sym_encrypt(data text, passphrase text)
RETURNS bytea
LANGUAGE plpgsql
AS $$
BEGIN
  IF length(data) > 512 THEN
    RAISE EXCEPTION 'refusing to encrypt an oversized key';
  END IF;
  RETURN extensions.pgp_sym_encrypt_real(data, passphrase);
END;
$$;
`
    )
  })

  afterAll(() => {
    psql(
      'postgres',
      `
SELECT pg_terminate_backend(pid)
FROM pg_stat_activity
WHERE datname = '${DB}' AND pid <> pg_backend_pid();
DROP DATABASE IF EXISTS ${DB};
`
    )
  })

  it('should reject an oversized key before encryption and leave nothing stored', () => {
    const saved = asAuthenticated(`
SELECT public.set_grok_api_key(api_key)
FROM json_to_record(json_build_object('api_key', '${OVERSIZED}')) AS body(api_key text);
`)
    expect(saved.ok).toBe(false)
    if (!saved.ok) {
      expect(saved.stderr).toMatch(/long|maximum|exceed|too big|too large/i)
      expect(saved.stderr).not.toMatch(/refusing to encrypt an oversized key/i)
    }
    expect(readStoredKey()).toBe('')
  })

  it('should store a key of a few hundred characters and return that trimmed value', () => {
    const saved = asAuthenticated(`
SELECT public.set_grok_api_key(api_key)
FROM json_to_record(json_build_object('api_key', '  ${ACCEPTED}  ')) AS body(api_key text);
`)
    expect(saved.ok).toBe(true)
    expect(readStoredKey()).toBe(ACCEPTED)
  })

  it('should keep the stored key when a later oversized save is refused', () => {
    const saved = asAuthenticated(`
SELECT public.set_grok_api_key(api_key)
FROM json_to_record(json_build_object('api_key', '${OVERSIZED}')) AS body(api_key text);
`)
    expect(saved.ok).toBe(false)
    if (!saved.ok) {
      expect(saved.stderr).not.toMatch(/refusing to encrypt an oversized key/i)
    }
    expect(readStoredKey()).toBe(ACCEPTED)
  })

  it('should place the upper length check before encryption in set_grok_api_key', () => {
    const definition = mustPsql(
      DB,
      `SELECT pg_get_functiondef('public.set_grok_api_key(text)'::regprocedure);`
    )
    const encryptAt = definition.indexOf('pgp_sym_encrypt')
    expect(encryptAt).toBeGreaterThan(0)
    expect(definition.slice(0, encryptAt)).toMatch(lengthGuardBeforeEncrypt)
  })
})

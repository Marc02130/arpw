import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// Platform prelude below is the subset of Supabase Postgres 17.4.1.074 and
// GoTrue v2.178.0 that this product runs on (`supabase/cli` v2.39.2 images).
// Product migrations are applied unchanged from supabase/migrations.

const root = join(dirname(fileURLToPath(import.meta.url)), '../..')
const migrationsDir = join(root, 'supabase/migrations')
const database = `arpw_profile_email_${process.pid}`

type CommandResult = {
  status: number | null
  stdout: string
  stderr: string
}

let psqlCommand: string[] = ['psql']

function run(command: string[], args: string[], input?: string): CommandResult {
  const result = spawnSync(command[0], [...command.slice(1), ...args], {
    encoding: 'utf8',
    input,
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

function psql(args: string[], sql?: string): CommandResult {
  return run(psqlCommand, ['-X', '-v', 'ON_ERROR_STOP=1', ...args], sql)
}

function mustPsql(args: string[], sql?: string): string {
  const result = psql(args, sql)
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || 'psql failed')
  }
  return result.stdout
}

function sqlText(value: string): string {
  if (!/^[A-Za-z0-9@._+-]+$/.test(value)) {
    throw new Error(`Refusing to interpolate ${value}`)
  }
  return `'${value}'`
}

function queryScalar(sql: string): string {
  return mustPsql(['-d', database, '-qAt', '-c', sql]).trim()
}

const platformSql = `
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin') THEN
    CREATE ROLE supabase_admin NOINHERIT NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_auth_admin') THEN
    CREATE ROLE supabase_auth_admin NOINHERIT NOLOGIN;
  END IF;
END $$;

ALTER ROLE supabase_auth_admin SET search_path = auth;

GRANT USAGE ON SCHEMA public TO postgres, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE CURRENT_USER IN SCHEMA public
  GRANT ALL ON TABLES TO postgres, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE CURRENT_USER IN SCHEMA public
  GRANT ALL ON FUNCTIONS TO postgres, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE CURRENT_USER IN SCHEMA public
  GRANT ALL ON SEQUENCES TO postgres, anon, authenticated, service_role;

CREATE SCHEMA IF NOT EXISTS extensions;
GRANT USAGE ON SCHEMA extensions TO postgres, anon, authenticated, service_role;

CREATE SCHEMA IF NOT EXISTS auth AUTHORIZATION supabase_admin;
CREATE TABLE auth.users (
    instance_id uuid NULL,
    id uuid NOT NULL UNIQUE,
    aud varchar(255) NULL,
    role varchar(255) NULL,
    email varchar(255) NULL UNIQUE,
    encrypted_password varchar(255) NULL,
    confirmed_at timestamptz NULL,
    invited_at timestamptz NULL,
    confirmation_token varchar(255) NULL,
    confirmation_sent_at timestamptz NULL,
    recovery_token varchar(255) NULL,
    recovery_sent_at timestamptz NULL,
    email_change_token varchar(255) NULL,
    email_change varchar(255) NULL,
    email_change_sent_at timestamptz NULL,
    last_sign_in_at timestamptz NULL,
    raw_app_meta_data jsonb NULL,
    raw_user_meta_data jsonb NULL,
    is_super_admin bool NULL,
    created_at timestamptz NULL,
    updated_at timestamptz NULL,
    CONSTRAINT users_pkey PRIMARY KEY (id)
);
ALTER TABLE auth.users OWNER TO supabase_auth_admin;
GRANT ALL ON SCHEMA auth TO supabase_auth_admin;
GRANT ALL ON TABLE auth.users TO supabase_auth_admin;

-- GoTrue v2.178.0 migrations/20220224000811_update_auth_functions.up.sql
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
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;

-- Supabase provides auth.jwt(); product migrations read the session claims from it.
CREATE OR REPLACE FUNCTION auth.jwt()
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
  SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
$$;
GRANT EXECUTE ON FUNCTION auth.jwt() TO anon, authenticated, service_role;

CREATE SCHEMA IF NOT EXISTS storage AUTHORIZATION supabase_admin;
GRANT USAGE ON SCHEMA storage TO postgres, anon, authenticated, service_role;
CREATE TABLE storage.buckets (
    id text PRIMARY KEY,
    name text NOT NULL,
    public boolean DEFAULT false,
    file_size_limit bigint
);
CREATE TABLE storage.objects (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    bucket_id text,
    name text
);
GRANT ALL ON storage.buckets, storage.objects TO postgres, anon, authenticated, service_role;
`

function applyMigrations(): void {
  const files = readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .sort()
  for (const name of files) {
    const result = psql(
      ['-d', database, '-c', 'SET search_path TO public, extensions', '-f', join(migrationsDir, name)]
    )
    if (result.status !== 0) {
      throw new Error(`Migration ${name} failed:\n${result.stderr}`)
    }
  }
}

function signUp(userId: string, email: string, fullName: string | null): CommandResult {
  const meta = fullName === null ? '{}' : JSON.stringify({ full_name: fullName })
  const sql = `
BEGIN;
SET LOCAL ROLE supabase_auth_admin;
SET LOCAL search_path TO auth, public;
INSERT INTO users (id, aud, role, email, raw_user_meta_data, created_at, updated_at)
VALUES (
  ${sqlText(userId)}::uuid,
  'authenticated',
  'authenticated',
  ${sqlText(email)},
  $meta$${meta}$meta$::jsonb,
  now(),
  now()
);
COMMIT;
`
  return psql(['-d', database], sql)
}

function asAuthenticated(userId: string, statement: string): CommandResult {
  const claims = JSON.stringify({ sub: userId, role: 'authenticated' })
  const sql = `
BEGIN;
SELECT
  set_config('search_path', 'public, extensions', true),
  set_config('role', 'authenticated', true),
  set_config('request.jwt.claims', $claims$${claims}$claims$, true);
${statement}
COMMIT;
`
  return psql(['-d', database], sql)
}

function profileEmail(userId: string): string {
  return queryScalar(
    `SELECT coalesce(email, '') FROM public.user_profile WHERE user_id = ${sqlText(userId)}::uuid`
  )
}

function authEmail(userId: string): string {
  return queryScalar(
    `SELECT coalesce(email, '') FROM auth.users WHERE id = ${sqlText(userId)}::uuid`
  )
}

describe('profile email cannot block someone else from signing up', () => {
  beforeAll(() => {
    const direct = run(['psql'], ['-d', 'postgres', '-c', 'SELECT 1'])
    if (direct.status !== 0) {
      const viaPostgres = run(
        ['sudo', '-u', 'postgres', 'psql'],
        ['-d', 'postgres', '-c', 'SELECT 1']
      )
      if (viaPostgres.status !== 0) {
        throw new Error(
          'PostgreSQL is not reachable with psql. Install PostgreSQL with pgvector, uuid-ossp, and pgcrypto, and grant this user createdb.'
        )
      }
      psqlCommand = ['sudo', '-u', 'postgres', 'psql']
    }

    psql(['-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${database}`])
    mustPsql(['-d', 'postgres', '-c', `CREATE DATABASE ${database}`])
    mustPsql(['-d', database], platformSql)
    applyMigrations()
  })

  afterAll(() => {
    psql(['-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${database} WITH (FORCE)`])
  })

  it('should reject an authenticated email update and still create the victim account', () => {
    const attackerId = crypto.randomUUID()
    const victimId = crypto.randomUUID()
    const attackerEmail = `attacker-${attackerId}@example.com`
    const victimEmail = `victim-${victimId}@example.com`

    const attacker = signUp(attackerId, attackerEmail, 'Attacker')
    expect(attacker.status, attacker.stderr).toBe(0)
    expect(profileEmail(attackerId)).toBe(attackerEmail)

    const update = asAuthenticated(
      attackerId,
      `UPDATE public.user_profile
         SET email = ${sqlText(victimEmail)}, updated_at = now()
       WHERE user_id = ${sqlText(attackerId)}::uuid;`
    )
    const victim = signUp(victimId, victimEmail, 'Victim')

    expect({
      updateAccepted: update.status === 0,
      attackerProfileEmail: profileEmail(attackerId),
      victimSignupAccepted: victim.status === 0,
      victimSignupError: victim.status === 0 ? '' : victim.stderr,
      victimAuthEmail: authEmail(victimId),
      victimProfileEmail: profileEmail(victimId),
    }).toEqual({
      updateAccepted: false,
      attackerProfileEmail: attackerEmail,
      victimSignupAccepted: true,
      victimSignupError: '',
      victimAuthEmail: victimEmail,
      victimProfileEmail: victimEmail,
    })
  })

  it('should reject an authenticated upsert that replaces profile email', () => {
    const attackerId = crypto.randomUUID()
    const victimId = crypto.randomUUID()
    const attackerEmail = `upsert-attacker-${attackerId}@example.com`
    const victimEmail = `upsert-victim-${victimId}@example.com`

    const attacker = signUp(attackerId, attackerEmail, null)
    expect(attacker.status, attacker.stderr).toBe(0)

    const upsert = asAuthenticated(
      attackerId,
      `INSERT INTO public.user_profile (user_id, email)
       VALUES (${sqlText(attackerId)}::uuid, ${sqlText(victimEmail)})
       ON CONFLICT (user_id) DO UPDATE SET email = EXCLUDED.email;`
    )
    const victim = signUp(victimId, victimEmail, null)

    expect({
      upsertAccepted: upsert.status === 0,
      attackerProfileEmail: profileEmail(attackerId),
      victimSignupAccepted: victim.status === 0,
      victimSignupError: victim.status === 0 ? '' : victim.stderr,
      victimAuthEmail: authEmail(victimId),
      victimProfileEmail: profileEmail(victimId),
    }).toEqual({
      upsertAccepted: false,
      attackerProfileEmail: attackerEmail,
      victimSignupAccepted: true,
      victimSignupError: '',
      victimAuthEmail: victimEmail,
      victimProfileEmail: victimEmail,
    })
  })

  it('should still let the owner update full_name', () => {
    const userId = crypto.randomUUID()
    const email = `name-${userId}@example.com`
    const created = signUp(userId, email, 'Before')
    expect(created.status, created.stderr).toBe(0)

    const update = asAuthenticated(
      userId,
      `UPDATE public.user_profile
         SET full_name = 'Ada Lovelace', updated_at = now()
       WHERE user_id = ${sqlText(userId)}::uuid;`
    )

    expect(update.status, update.stderr).toBe(0)
    expect(queryScalar(
      `SELECT coalesce(full_name, '') FROM public.user_profile WHERE user_id = ${sqlText(userId)}::uuid`
    )).toBe('Ada Lovelace')
    expect(profileEmail(userId)).toBe(email)
  })

  it('should not let delete-and-insert replace the profile email', () => {
    const attackerId = crypto.randomUUID()
    const victimId = crypto.randomUUID()
    const attackerEmail = `delete-attacker-${attackerId}@example.com`
    const victimEmail = `delete-victim-${victimId}@example.com`
    const created = signUp(attackerId, attackerEmail, null)
    expect(created.status, created.stderr).toBe(0)

    const replace = asAuthenticated(
      attackerId,
      `DELETE FROM public.user_profile WHERE user_id = ${sqlText(attackerId)}::uuid;
       INSERT INTO public.user_profile (user_id, email)
       VALUES (${sqlText(attackerId)}::uuid, ${sqlText(victimEmail)});`
    )
    const victim = signUp(victimId, victimEmail, null)

    expect({
      replaceAccepted: replace.status === 0,
      attackerProfileEmail: profileEmail(attackerId),
      victimSignupAccepted: victim.status === 0,
      victimAuthEmail: authEmail(victimId),
    }).toEqual({
      replaceAccepted: false,
      attackerProfileEmail: attackerEmail,
      victimSignupAccepted: true,
      victimAuthEmail: victimEmail,
    })
  })
})

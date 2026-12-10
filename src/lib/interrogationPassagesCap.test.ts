import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * Spec for the interrogation_turns.passages cap.
 *
 * A signed-in user inserts through the data API (PostgREST json_to_record
 * into this table). content is already capped at 20,000 characters. passages
 * must be capped in the database by the UTF-8 byte length of passages::text,
 * so a short note cannot store a large JSON value. 32,768 bytes is the limit:
 * that length is stored, one byte more is rejected with check_violation
 * (23514), and the failed statement leaves no row.
 *
 * Migrations applied: baseline files that mention interrogation_turns, plus a
 * new migration that adds the passages cap. Other new migrations target tables
 * this stub does not build.
 */
const MAX_PASSAGES_JSON_BYTES = 32 * 1024

const DB = 'interrogation_passages_cap'
const USER_ID = '11111111-1111-1111-1111-111111111111'
const PAPER_ID = '22222222-2222-2222-2222-222222222222'
const OTHER_ID = '33333333-3333-3333-3333-333333333333'

const BASELINE_MIGRATIONS = new Set([
  '20260906133100_init.sql',
  '20260907000000_grok_key_storage.sql',
  '20260907010000_reference_upload_cap.sql',
  '20260907120000_example_upload_cap.sql',
  '20260907140000_vector_chunk_metadata.sql',
  '20260907150000_storage_object_rls.sql',
  '20260907160000_reference_source_role.sql',
  '20260907170000_match_reference_chunks.sql',
  '20260907180000_paper_attribution.sql',
  '20260907190000_match_example_chunks.sql',
  '20260907200000_paper_research_prompt.sql',
  '20260907210000_pinned_passages.sql',
  '20260907220000_interrogation_turns.sql',
  '20260907230000_vector_page.sql',
  '20260907240000_prefer_section.sql',
  '20260907250000_filter_embedding_model.sql',
  '20260907260000_hybrid_fts_rrf.sql',
  '20260907270000_grok_key_shape.sql',
  '20260907280000_reference_bibliographic.sql',
  '20260907290000_reference_citation_text.sql',
  '20260908010000_interrogation_turns_delete.sql',
  '20260910010000_paper_outline.sql',
  '20260919010000_vector_chunk_role.sql',
  '20261203010000_serialize_upload_caps.sql',
])

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const migrationsDir = path.join(root, 'supabase/migrations')

type SqlResult = { status: number; stdout: string; stderr: string }

const psql = (database: string, sql: string): SqlResult => {
  const result = spawnSync(
    'sudo',
    [
      '-n',
      '-u',
      'postgres',
      'psql',
      '-d',
      database,
      '-v',
      'ON_ERROR_STOP=1',
      '-v',
      'VERBOSITY=verbose',
      '-X',
      '-q',
      '-A',
      '-t',
    ],
    { input: sql, encoding: 'utf8' }
  )
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: `${result.stderr ?? ''}${result.error ? `\n${result.error.message}` : ''}`,
  }
}

const psqlFile = (database: string, file: string): SqlResult => {
  const result = spawnSync(
    'sudo',
    ['-n', '-u', 'postgres', 'psql', '-d', database, '-v', 'ON_ERROR_STOP=1', '-X', '-q', '-f', file],
    { encoding: 'utf8' }
  )
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: `${result.stderr ?? ''}${result.error ? `\n${result.error.message}` : ''}`,
  }
}

const expectOk = (result: SqlResult): string => {
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout)
  }
  return result.stdout.trim()
}

const turnCount = (): number => Number(expectOk(psql(DB, 'SELECT count(*) FROM public.interrogation_turns;')))

type NoteInsert = {
  claimsSub?: string
  role: 'user' | 'assistant'
  contentSql: string
  passagesSql: string
  filterRole?: string | null
}

/** Same INSERT shape PostgREST uses for a single JSON object: json_to_record of the body. */
const insertNote = (note: NoteInsert): SqlResult => {
  const claimsSub = note.claimsSub ?? USER_ID
  const filterSql = note.filterRole == null ? 'NULL' : `'${note.filterRole}'`
  return psql(
    DB,
    `
BEGIN;
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"${claimsSub}","role":"authenticated"}',
  true
);
SELECT set_config('role', 'authenticated', true);
INSERT INTO public.interrogation_turns (user_id, paper_id, role, content, filter_role, passages)
SELECT user_id, paper_id, role, content, filter_role, passages
FROM (
  SELECT json_build_object(
    'user_id', '${USER_ID}',
    'paper_id', '${PAPER_ID}',
    'role', '${note.role}',
    'content', ${note.contentSql},
    'filter_role', ${filterSql},
    'passages', ${note.passagesSql}
  )::json AS json_data
) pgrst_payload,
LATERAL (
  SELECT user_id, paper_id, role, content, filter_role, passages
  FROM json_to_record(pgrst_payload.json_data) AS _(
    user_id uuid,
    paper_id uuid,
    role text,
    content text,
    filter_role text,
    passages jsonb
  )
) pgrst_body;
COMMIT;
`
  )
}

const expectRejected = (result: SqlResult, sqlstate: string): void => {
  expect(result.status).not.toBe(0)
  expect(result.stderr).toContain(sqlstate)
  expect(turnCount()).toBe(0)
}

describe('interrogation passages payload cap', () => {
  beforeAll(() => {
    expectOk(psql('postgres', `DROP DATABASE IF EXISTS ${DB};`))
    expectOk(psql('postgres', `CREATE DATABASE ${DB};`))
    expectOk(
      psql(
        DB,
        `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN NOINHERIT NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN NOINHERIT;
  END IF;
END $$;
ALTER ROLE authenticated NOLOGIN NOINHERIT NOBYPASSRLS;
ALTER ROLE authenticated SET statement_timeout TO '8s';
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE
AS $$
  SELECT coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
  )::uuid
$$;
GRANT USAGE ON SCHEMA auth TO authenticated;
GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE TABLE public.user_papers (
  paper_id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  UNIQUE (paper_id, user_id)
);
GRANT USAGE ON SCHEMA public TO authenticated;
`
      )
    )

    const files = readdirSync(migrationsDir)
      .filter((name) => name.endsWith('.sql'))
      .sort()
    for (const name of files) {
      const full = path.join(migrationsDir, name)
      const sql = readFileSync(full, 'utf8')
      const isPassagesCap =
        name.includes('interrogation_passages') || sql.includes('interrogation_turns_passages')
      const isTurnsBaseline = BASELINE_MIGRATIONS.has(name) && sql.includes('interrogation_turns')
      if (isPassagesCap || isTurnsBaseline) {
        const applied = psqlFile(DB, full)
        if (applied.status !== 0) {
          throw new Error(`migration ${name} failed\n${applied.stderr}`)
        }
      }
    }

    expectOk(
      psql(
        DB,
        `
INSERT INTO auth.users (id) VALUES ('${USER_ID}');
INSERT INTO public.user_papers (paper_id, user_id) VALUES ('${PAPER_ID}', '${USER_ID}');
`
      )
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

  beforeEach(() => {
    expectOk(psql(DB, 'TRUNCATE public.interrogation_turns;'))
  })

  it('should store a passages value of exactly 32KiB of text', () => {
    const result = insertNote({
      role: 'assistant',
      contentSql: `'x'`,
      filterRole: 'both',
      passagesSql: `jsonb_build_array(repeat('a', ${MAX_PASSAGES_JSON_BYTES - 4}))`,
    })
    expectOk(result)
    expect(turnCount()).toBe(1)
    expect(expectOk(psql(DB, 'SELECT octet_length(passages::text) FROM public.interrogation_turns;'))).toBe(
      String(MAX_PASSAGES_JSON_BYTES)
    )
  })

  it('should store a second capped note for the same paper', () => {
    expectOk(
      insertNote({
        role: 'user',
        contentSql: `'first'`,
        passagesSql: `'[]'::jsonb`,
      })
    )
    expectOk(
      insertNote({
        role: 'assistant',
        contentSql: `'second'`,
        filterRole: 'literature',
        passagesSql: `jsonb_build_array(repeat('a', ${MAX_PASSAGES_JSON_BYTES - 4}))`,
      })
    )
    expect(turnCount()).toBe(2)
  })

  it('should reject passages text one byte over 32KiB and leave no row', () => {
    const before = turnCount()
    const result = insertNote({
      role: 'assistant',
      contentSql: `'x'`,
      filterRole: 'both',
      passagesSql: `jsonb_build_array(repeat('a', ${MAX_PASSAGES_JSON_BYTES - 3}))`,
    })
    expect(before).toBe(0)
    expectRejected(result, '23514')
  })

  it('should reject a one-character note whose passages array is hundreds of kilobytes', () => {
    const result = insertNote({
      role: 'assistant',
      contentSql: `'x'`,
      filterRole: 'primary',
      passagesSql: `jsonb_build_array(repeat('a', 200000))`,
    })
    expectRejected(result, '23514')
  })

  it('should reject the same oversized passages array on a user turn', () => {
    const result = insertNote({
      role: 'user',
      contentSql: `'x'`,
      passagesSql: `jsonb_build_array(repeat('a', 200000))`,
    })
    expectRejected(result, '23514')
  })

  it('should reject an oversized passages object that is not an array', () => {
    const result = insertNote({
      role: 'assistant',
      contentSql: `'x'`,
      filterRole: 'both',
      passagesSql: `jsonb_build_object('chunk_text', repeat('b', 40000))`,
    })
    expectRejected(result, '23514')
  })

  it('should reject passages whose UTF-8 byte length exceeds 32KiB even when the character length does not', () => {
    const fixture = expectOk(
      psql(
        DB,
        `
SELECT octet_length(payload::text) > ${MAX_PASSAGES_JSON_BYTES}
  AND char_length(payload::text) <= ${MAX_PASSAGES_JSON_BYTES}
FROM (SELECT jsonb_build_array(repeat(chr(128512), 9000)) AS payload) sample;
`
      )
    )
    expect(fixture).toBe('t')
    const result = insertNote({
      role: 'assistant',
      contentSql: `'x'`,
      filterRole: 'both',
      passagesSql: `jsonb_build_array(repeat(chr(128512), 9000))`,
    })
    expectRejected(result, '23514')
  })

  it('should reject an incompressible passages array that would consume more than 32KiB on disk', () => {
    const passagesSql = `jsonb_build_array((SELECT string_agg(md5(i::text), '') FROM generate_series(1, 5000) AS i))`
    const size = expectOk(
      psql(
        DB,
        `
SELECT octet_length(payload::text) > ${MAX_PASSAGES_JSON_BYTES}
  AND pg_column_size(payload) > ${MAX_PASSAGES_JSON_BYTES}
FROM (SELECT ${passagesSql} AS payload) sample;
`
      )
    )
    expect(size).toBe('t')
    const result = insertNote({
      role: 'assistant',
      contentSql: `'x'`,
      filterRole: 'both',
      passagesSql,
    })
    expectRejected(result, '23514')
  })

  it('should still store a 20000 character note with an empty passages array', () => {
    const result = insertNote({
      role: 'user',
      contentSql: `repeat('q', 20000)`,
      passagesSql: `'[]'::jsonb`,
    })
    expectOk(result)
    expect(turnCount()).toBe(1)
    expect(expectOk(psql(DB, 'SELECT char_length(content) FROM public.interrogation_turns;'))).toBe('20000')
  })

  it('should still reject note text longer than 20000 characters', () => {
    const result = insertNote({
      role: 'user',
      contentSql: `repeat('q', 20001)`,
      passagesSql: `'[]'::jsonb`,
    })
    expectRejected(result, '23514')
  })

  it('should reject an insert when the JWT subject is not the paper owner', () => {
    const result = insertNote({
      claimsSub: OTHER_ID,
      role: 'assistant',
      contentSql: `'x'`,
      filterRole: 'both',
      passagesSql: `'[]'::jsonb`,
    })
    expectRejected(result, '42501')
  })
})

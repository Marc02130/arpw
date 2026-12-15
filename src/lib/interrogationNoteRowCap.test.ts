import { execFile } from 'node:child_process'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * Spec for a per-user cap on interrogation_turns.
 *
 * A password-grant session inserts notes through the data API (PostgREST v14):
 * one transaction, READ COMMITTED, request.jwt.claims, SET LOCAL role
 * authenticated, then INSERT ... SELECT FROM json_to_record / json_to_recordset
 * of the JSON body. content is already limited to 20,000 characters and
 * passages to 32 KiB. Those checks do not limit how many rows one account
 * can add, and idx_interrogation_turns_paper_created grows with every row.
 *
 * These tests fail while that insert has no row quota. They pass once a
 * before-insert trigger rejects the row that would make one user own more
 * than INTERROGATION_NOTES_PER_USER notes, counting every paper that user
 * owns. The trigger must lock the user until the insert commits: a count
 * that is checked and then released, or a lock on only the paper being
 * inserted, lets concurrent inserts on two papers all pass the same count.
 * The rejection must add no row. The error text must contain
 * "Interrogation note cap of 2000". Deleting a note frees one slot.
 *
 * auth.uid() and auth.jwt() below are the GoTrue definitions the policies
 * call (supabase/auth migrations 20220224000811 and 20220531120530). They
 * read the claims JSON PostgREST stores in request.jwt.claims.
 */
const INTERROGATION_NOTES_PER_USER = 2000
const CAP_MESSAGE = /Interrogation note cap of 2000/
const UNCOMMITTED_HOLD_SECONDS = '0.4'
const DB = 'interrogation_note_row_cap'
const USER_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_ID = '33333333-3333-4333-8333-333333333333'
const PAPER_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_PAPER_ID = '44444444-4444-4444-8444-444444444444'
const SECOND_PAPER_ID = '55555555-5555-4555-8555-555555555555'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const migrationsDir = path.join(root, 'supabase/migrations')
const execFileAsync = promisify(execFile)

const MIGRATIONS = [
  '20260907180000_paper_attribution.sql',
  '20260907200000_paper_research_prompt.sql',
  '20260907210000_pinned_passages.sql',
  '20260907220000_interrogation_turns.sql',
  '20260908010000_interrogation_turns_delete.sql',
  '20260910010000_paper_outline.sql',
  '20261210010000_refuse_email_link_sessions.sql',
  '20261212010000_interrogation_passages_cap.sql',
  '20261216010000_cap_interrogation_notes.sql',
]

type SqlResult = { status: number; stdout: string; stderr: string }

const psql = async (database: string, sql: string): Promise<SqlResult> => {
  const directory = await mkdtemp(join(tmpdir(), 'note-cap-'))
  await chmod(directory, 0o755)
  const script = join(directory, 'statement.sql')
  await writeFile(script, sql, { mode: 0o644 })
  try {
    const { stdout, stderr } = await execFileAsync(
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
        '-f',
        script,
      ],
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
    )
    return { status: 0, stdout: stdout ?? '', stderr: stderr ?? '' }
  } catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string; message?: string }
    return {
      status: typeof failed.status === 'number' ? failed.status : 1,
      stdout: failed.stdout ?? '',
      stderr: `${failed.stderr ?? ''}${failed.message ? `\n${failed.message}` : ''}`,
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const psqlFile = async (file: string): Promise<SqlResult> => {
  try {
    const { stdout, stderr } = await execFileAsync(
      'sudo',
      ['-n', '-u', 'postgres', 'psql', '-d', DB, '-v', 'ON_ERROR_STOP=1', '-X', '-q', '-f', file],
      { encoding: 'utf8' }
    )
    return { status: 0, stdout: stdout ?? '', stderr: stderr ?? '' }
  } catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string; message?: string }
    return {
      status: typeof failed.status === 'number' ? failed.status : 1,
      stdout: failed.stdout ?? '',
      stderr: `${failed.stderr ?? ''}${failed.message ? `\n${failed.message}` : ''}`,
    }
  }
}

const expectOk = (result: SqlResult): string => {
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || 'psql failed')
  }
  return result.stdout.trim()
}

const turnCount = async (userId = USER_ID): Promise<number> => {
  const result = await psql(DB, `SELECT count(*) FROM public.interrogation_turns WHERE user_id = '${userId}';`)
  return Number(expectOk(result))
}

const sqlLiteral = (value: string): string => `'${value.replace(/'/g, "''")}'`

/**
 * PostgREST v14 mutate insert: json_to_record for one object, json_to_recordset
 * for an array. Claims and role are transaction-local, matching txVarQuery.
 */
const asAuthenticated = (userId: string, body: string, amrMethod = 'password'): string => {
  const claims = JSON.stringify({
    sub: userId,
    role: 'authenticated',
    amr: [{ method: amrMethod }],
  })
  return `
BEGIN;
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SELECT set_config('search_path', 'public, extensions', true);
SELECT set_config('request.jwt.claims', ${sqlLiteral(claims)}, true);
SELECT set_config('role', 'authenticated', true);
${body}
COMMIT;
`
}

const noteJson = (userId: string, paperId: string, rows: number): string => `
SELECT CASE WHEN ${rows} = 1
  THEN json_build_object(
    'user_id', '${userId}',
    'paper_id', '${paperId}',
    'role', 'user',
    'content', 'note',
    'filter_role', 'literature',
    'passages', '[]'::json
  )
  ELSE (
    SELECT json_agg(json_build_object(
      'user_id', '${userId}',
      'paper_id', '${paperId}',
      'role', CASE WHEN g % 2 = 0 THEN 'assistant' ELSE 'user' END,
      'content', 'note ' || g,
      'filter_role', 'both',
      'passages', '[]'::json
    ))
    FROM generate_series(1, ${rows}) g
  )
END
`

const insertNotes = (userId: string, paperId: string, rows: number, holdSeconds?: string): string => {
  const parser = rows === 1 ? 'json_to_record' : 'json_to_recordset'
  const hold = holdSeconds ? `SELECT pg_sleep(${holdSeconds});` : ''
  return asAuthenticated(
    userId,
    `
INSERT INTO public.interrogation_turns (user_id, paper_id, role, content, filter_role, passages)
SELECT user_id, paper_id, role, content, filter_role, passages
FROM (SELECT (${noteJson(userId, paperId, rows)})::json AS json_data) pgrst_payload,
LATERAL (
  SELECT user_id, paper_id, role, content, filter_role, passages
  FROM ${parser}(pgrst_payload.json_data) AS _(
    user_id uuid,
    paper_id uuid,
    role text,
    content text,
    filter_role text,
    passages jsonb
  )
) pgrst_body;
${hold}
`
  )
}

const insertPaper = (userId: string, paperId: string, title: string): string =>
  asAuthenticated(
    userId,
    `
INSERT INTO public.user_papers (
  paper_id, user_id, title, content, sections, paper_type, citation_style, output_format, version, status, research_prompt
)
SELECT paper_id, user_id, title, content, sections, paper_type, citation_style, output_format, version, status, research_prompt
FROM (
  SELECT json_build_object(
    'paper_id', '${paperId}',
    'user_id', '${userId}',
    'title', ${sqlLiteral(title)},
    'content', '',
    'sections', json_build_array('Abstract', 'Introduction', 'Methods', 'Results', 'Discussion', 'Conclusion'),
    'paper_type', 'Empirical Study',
    'citation_style', 'APA',
    'output_format', 'markdown',
    'version', 1,
    'status', 'draft',
    'research_prompt', ''
  )::json AS json_data
) pgrst_payload,
LATERAL (
  SELECT paper_id, user_id, title, content, sections, paper_type, citation_style, output_format, version, status, research_prompt
  FROM json_to_record(pgrst_payload.json_data) AS _(
    paper_id uuid,
    user_id uuid,
    title text,
    content text,
    sections text[],
    paper_type text,
    citation_style text,
    output_format text,
    version integer,
    status text,
    research_prompt text
  )
) pgrst_body;
`
  )

describe('interrogation note row cap', () => {
  beforeAll(async () => {
    expectOk(
      await psql(
        'postgres',
        `
SELECT pg_terminate_backend(pid)
FROM pg_stat_activity
WHERE datname = '${DB}' AND pid <> pg_backend_pid();
DROP DATABASE IF EXISTS ${DB};
CREATE DATABASE ${DB};
`
      )
    )
    expectOk(
      await psql(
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
    CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;
  END IF;
END $$;
ALTER ROLE authenticated NOLOGIN NOINHERIT NOBYPASSRLS;
ALTER ROLE authenticated SET statement_timeout TO '8s';
CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE SCHEMA IF NOT EXISTS storage;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE TABLE auth.users (
  id uuid PRIMARY KEY,
  email text,
  raw_user_meta_data jsonb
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
CREATE OR REPLACE FUNCTION auth.jwt()
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
  SELECT coalesce(
    nullif(current_setting('request.jwt.claim', true), ''),
    nullif(current_setting('request.jwt.claims', true), '')
  )::jsonb
$$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.jwt() TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
CREATE TABLE public.user_profile (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email text,
  full_name text,
  updated_at timestamptz
);
CREATE TABLE public."references" (
  file_id uuid PRIMARY KEY,
  user_id uuid NOT NULL
);
CREATE TABLE public.examples (
  file_id uuid PRIMARY KEY,
  user_id uuid NOT NULL
);
CREATE TABLE public.reference_vectors (
  vector_id uuid PRIMARY KEY,
  file_id uuid NOT NULL
);
CREATE TABLE public.example_vectors (
  vector_id uuid PRIMARY KEY,
  file_id uuid NOT NULL
);
CREATE TABLE public.user_papers (
  paper_id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  title text NOT NULL,
  content text NOT NULL,
  sections text[] NOT NULL,
  paper_type text NOT NULL CHECK (paper_type IN ('Empirical Study', 'Literature Review', 'Theoretical Paper', 'Case Study')),
  citation_style text NOT NULL CHECK (citation_style IN ('APA', 'MLA', 'Chicago')),
  output_format text NOT NULL CHECK (output_format IN ('word', 'markdown')),
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz DEFAULT now(),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'completed'))
);
ALTER TABLE public.user_papers ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users can view own papers" ON public.user_papers
  FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "Users can insert own papers" ON public.user_papers
  FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Users can delete own papers" ON public.user_papers
  FOR DELETE USING (auth.uid() = user_id);
CREATE TABLE public.paper_references (
  paper_id uuid,
  file_id uuid
);
CREATE TABLE storage.buckets (
  id text PRIMARY KEY,
  name text,
  public boolean,
  file_size_limit bigint
);
CREATE TABLE storage.objects (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  bucket_id text,
  name text
);
INSERT INTO auth.users (id, email) VALUES
  ('${USER_ID}', 'notes-owner@example.com'),
  ('${OTHER_ID}', 'notes-other@example.com');
`
      )
    )

    for (const name of MIGRATIONS) {
      const applied = await psqlFile(path.join(migrationsDir, name))
      if (applied.status !== 0) {
        throw new Error(`migration ${name} failed\n${applied.stderr}`)
      }
    }
  }, 60_000)

  afterAll(async () => {
    await psql(
      'postgres',
      `
SELECT pg_terminate_backend(pid)
FROM pg_stat_activity
WHERE datname = '${DB}' AND pid <> pg_backend_pid();
DROP DATABASE IF EXISTS ${DB};
`
    )
  })

  beforeEach(async () => {
    expectOk(await psql(DB, 'DELETE FROM public.interrogation_turns; DELETE FROM public.user_papers;'))
    expectOk(await psql(DB, insertPaper(USER_ID, PAPER_ID, 'Owner paper')))
    expectOk(await psql(DB, insertPaper(USER_ID, SECOND_PAPER_ID, 'Second paper')))
    expectOk(await psql(DB, insertPaper(OTHER_ID, OTHER_PAPER_ID, 'Other paper')))
  })

  it('should keep the paper-and-time index that grows with each saved note', async () => {
    const index = expectOk(
      await psql(
        DB,
        `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_interrogation_turns_paper_created';`
      )
    )
    expect(index).toMatch(/interrogation_turns/i)
    expect(index).toMatch(/paper_id/i)
    expect(index).toMatch(/created_at/i)
  })

  it('should store a password-session note at the 20000 character content cap', async () => {
    const inserted = await psql(
      DB,
      asAuthenticated(
        USER_ID,
        `
INSERT INTO public.interrogation_turns (user_id, paper_id, role, content, filter_role, passages)
SELECT user_id, paper_id, role, content, filter_role, passages
FROM (
  SELECT json_build_object(
    'user_id', '${USER_ID}',
    'paper_id', '${PAPER_ID}',
    'role', 'user',
    'content', repeat('q', 20000),
    'filter_role', 'literature',
    'passages', '[]'::json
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
`
      )
    )
    expectOk(inserted)
    expect(await turnCount()).toBe(1)
    expect(
      expectOk(await psql(DB, `SELECT char_length(content) FROM public.interrogation_turns WHERE user_id = '${USER_ID}';`))
    ).toBe('20000')
  })

  it('should reject note text longer than 20000 characters and leave no row', async () => {
    const rejected = await psql(
      DB,
      asAuthenticated(
        USER_ID,
        `
INSERT INTO public.interrogation_turns (user_id, paper_id, role, content, filter_role, passages)
SELECT user_id, paper_id, role, content, filter_role, passages
FROM (
  SELECT json_build_object(
    'user_id', '${USER_ID}',
    'paper_id', '${PAPER_ID}',
    'role', 'assistant',
    'content', repeat('q', 20001),
    'filter_role', 'both',
    'passages', '[]'::json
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
`
      )
    )
    expect(rejected.status).not.toBe(0)
    expect(rejected.stderr).toContain('23514')
    expect(await turnCount()).toBe(0)
  })

  it('should store exactly 2000 notes for one user and no more', async () => {
    expectOk(await psql(DB, insertNotes(USER_ID, PAPER_ID, INTERROGATION_NOTES_PER_USER)))
    expect(await turnCount()).toBe(INTERROGATION_NOTES_PER_USER)
    const extra = await psql(DB, insertNotes(USER_ID, PAPER_ID, 1))
    expect(extra.status).not.toBe(0)
    expect(extra.stderr).toMatch(CAP_MESSAGE)
    expect(await turnCount()).toBe(INTERROGATION_NOTES_PER_USER)
  }, 30_000)

  it('should reject one statement that inserts more notes than the per-user cap and leave none', async () => {
    const flooded = await psql(DB, insertNotes(USER_ID, PAPER_ID, INTERROGATION_NOTES_PER_USER + 1))
    expect(flooded.status).not.toBe(0)
    expect(flooded.stderr).toMatch(CAP_MESSAGE)
    expect(await turnCount()).toBe(0)
  }, 30_000)

  it('should count notes on a second paper toward the same user cap', async () => {
    expectOk(await psql(DB, insertNotes(USER_ID, PAPER_ID, INTERROGATION_NOTES_PER_USER - 1)))
    expect(await turnCount()).toBe(INTERROGATION_NOTES_PER_USER - 1)
    const crossed = await psql(DB, insertNotes(USER_ID, SECOND_PAPER_ID, 2))
    expect(crossed.status).not.toBe(0)
    expect(crossed.stderr).toMatch(CAP_MESSAGE)
    expect(await turnCount()).toBe(INTERROGATION_NOTES_PER_USER - 1)
    const onSecond = expectOk(
      await psql(
        DB,
        `SELECT count(*) FROM public.interrogation_turns WHERE paper_id = '${SECOND_PAPER_ID}';`
      )
    )
    expect(onSecond).toBe('0')
  }, 30_000)

  it('should give another account its own cap', async () => {
    expectOk(await psql(DB, insertNotes(USER_ID, PAPER_ID, INTERROGATION_NOTES_PER_USER)))
    const blocked = await psql(DB, insertNotes(USER_ID, PAPER_ID, 1))
    expect(blocked.status).not.toBe(0)
    expect(blocked.stderr).toMatch(CAP_MESSAGE)
    expectOk(await psql(DB, insertNotes(OTHER_ID, OTHER_PAPER_ID, 1)))
    expect(await turnCount(OTHER_ID)).toBe(1)
    expect(await turnCount()).toBe(INTERROGATION_NOTES_PER_USER)
  }, 30_000)

  it('should free one slot when the owner deletes a note', async () => {
    expectOk(await psql(DB, insertNotes(USER_ID, PAPER_ID, INTERROGATION_NOTES_PER_USER)))
    const turnId = expectOk(
      await psql(
        DB,
        `SELECT turn_id FROM public.interrogation_turns WHERE user_id = '${USER_ID}' ORDER BY turn_id LIMIT 1;`
      )
    )
    const removed = await psql(
      DB,
      asAuthenticated(
        USER_ID,
        `DELETE FROM public.interrogation_turns WHERE turn_id = '${turnId}';`
      )
    )
    expectOk(removed)
    expect(await turnCount()).toBe(INTERROGATION_NOTES_PER_USER - 1)
    expectOk(await psql(DB, insertNotes(USER_ID, SECOND_PAPER_ID, 1)))
    expect(await turnCount()).toBe(INTERROGATION_NOTES_PER_USER)
    const again = await psql(DB, insertNotes(USER_ID, SECOND_PAPER_ID, 1))
    expect(again.status).not.toBe(0)
    expect(again.stderr).toMatch(CAP_MESSAGE)
    expect(await turnCount()).toBe(INTERROGATION_NOTES_PER_USER)
  }, 30_000)

  it('should keep concurrent inserts on two papers from crossing the per-user cap', async () => {
    expectOk(await psql(DB, insertNotes(USER_ID, PAPER_ID, INTERROGATION_NOTES_PER_USER - 1)))
    expect(await turnCount()).toBe(INTERROGATION_NOTES_PER_USER - 1)
    const race = await Promise.all([
      psql(DB, insertNotes(USER_ID, PAPER_ID, 1, UNCOMMITTED_HOLD_SECONDS)),
      psql(DB, insertNotes(USER_ID, SECOND_PAPER_ID, 1, UNCOMMITTED_HOLD_SECONDS)),
    ])
    const committed = race.filter((result) => result.status === 0).length
    const rowCount = await turnCount()
    expect(rowCount).toBe(INTERROGATION_NOTES_PER_USER - 1 + committed)
    expect(rowCount).toBe(INTERROGATION_NOTES_PER_USER)
    expect(committed).toBe(1)
    const rejected = race.find((result) => result.status !== 0)
    expect(rejected?.stderr).toMatch(CAP_MESSAGE)
  }, 30_000)

  it('should refuse an emailed-link session before it inserts a note', async () => {
    const rejected = await psql(DB, asAuthenticated(USER_ID, insertBodyOnly(USER_ID, PAPER_ID), 'otp'))
    expect(rejected.status).not.toBe(0)
    expect(await turnCount()).toBe(0)
  })
})

const insertBodyOnly = (userId: string, paperId: string): string => `
INSERT INTO public.interrogation_turns (user_id, paper_id, role, content, filter_role, passages)
SELECT user_id, paper_id, role, content, filter_role, passages
FROM (SELECT (${noteJson(userId, paperId, 1)})::json AS json_data) pgrst_payload,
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
`

import { spawn, spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * Spec for the saved-evidence pin row cap.
 *
 * An ordinary signed-in account inserts pins through the project data API.
 * PostgREST (v13.0.4, the API in Supabase CLI 2.39.0) turns that JSON into
 * INSERT ... json_to_record / json_to_recordset and runs it as the
 * `authenticated` role with request.jwt.claims set. These tests speak that
 * SQL. They fail while one account can keep more than PIN_ROW_CEILING pin
 * rows, including by pinning the same passages again on further papers.
 * They pass once the database refuses the insert that would cross that
 * ceiling, leaves the previous rows in place, and does not let two
 * concurrent inserts both commit the last slot.
 *
 * The ceiling is the security bound, not a required constant: any enforced
 * account total from MIN_ACCOUNT_PINS through PIN_ROW_CEILING passes.
 * 1024 is enough to pin 32 passages on 32 papers and far below the millions
 * of indexed rows produced by repeating up to 20_000 passages a file across
 * every additional paper.
 *
 * UPDATE is granted to authenticated by Supabase default privileges and is
 * not covered: it does not add pin rows. DELETE only removes them.
 * example_vectors cannot satisfy the pin foreign key, so they are not a
 * second insert path.
 */

const PIN_ROW_CEILING = 1024
const PINS_PER_PAPER = 32
const MIN_ACCOUNT_PINS = PINS_PER_PAPER * 2
const DB = 'arpw_pin_row_cap'
const HOLD_SECONDS = '0.4'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const migrationsDir = path.join(root, 'supabase/migrations')

type SqlResult = { status: number; stdout: string; stderr: string }

const psqlArgs = (database: string): string[] => [
  '-n',
  '-u',
  'postgres',
  'psql',
  '-d',
  database,
  '-v',
  'ON_ERROR_STOP=1',
  '-X',
  '-q',
  '-A',
  '-t',
]

const psql = (database: string, sql: string): SqlResult => {
  const result = spawnSync('sudo', psqlArgs(database), { input: sql, encoding: 'utf8' })
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: `${result.stderr ?? ''}${result.error ? `\n${result.error.message}` : ''}`,
  }
}

const psqlAsync = (database: string, sql: string): Promise<SqlResult> =>
  new Promise((resolve) => {
    const child = spawn('sudo', psqlArgs(database), { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => {
      resolve({ status: 1, stdout, stderr: `${stderr}\n${error.message}` })
    })
    child.on('close', (status) => {
      resolve({ status: status ?? 1, stdout, stderr })
    })
    child.stdin.end(sql)
  })

const expectOk = (result: SqlResult): string => {
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout)
  }
  return result.stdout.trim()
}

/** set_config rows print before RETURNING when psql is in tuples-only mode. */
const lastRow = (result: SqlResult): string => {
  const rows = expectOk(result)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  return rows[rows.length - 1] ?? ''
}

const sqlLiteral = (value: string): string => `'${value.replace(/'/g, "''")}'`

const claimsJson = (userId: string): string =>
  JSON.stringify({
    sub: userId,
    role: 'authenticated',
    amr: [{ method: 'password' }],
  })

/** Transaction preamble PostgREST v13 runs before the INSERT (setPgLocals). */
const asAuthenticated = (userId: string, body: string): string => `
BEGIN;
SELECT set_config('search_path', 'public, extensions', true);
SELECT set_config('request.jwt.claims', ${sqlLiteral(claimsJson(userId))}, true);
SELECT set_config('role', 'authenticated', true);
${body}
COMMIT;
`

const pinCount = (userId: string): number =>
  Number(
    expectOk(
      psql(DB, `SELECT count(*) FROM public.pinned_passages WHERE user_id = ${sqlLiteral(userId)}::uuid;`)
    )
  )

const createAccount = (userId: string): void => {
  expectOk(
    psql(
      DB,
      `
INSERT INTO auth.users (id, email, raw_user_meta_data)
VALUES (${sqlLiteral(userId)}::uuid, ${sqlLiteral(`${userId}@example.com`)}, '{}'::jsonb);
`
    )
  )
}

const createReference = (userId: string, fileId: string, chunks: number): void => {
  expectOk(
    psql(
      DB,
      asAuthenticated(
        userId,
        `
INSERT INTO public."references" (file_id, user_id, document_type, file_name, file_size, source_role)
VALUES (${sqlLiteral(fileId)}::uuid, ${sqlLiteral(userId)}::uuid, 'reference', 'evidence.txt', ${chunks}, 'literature');
INSERT INTO public.reference_vectors (file_id, vector, chunk_text, chunk_index, section, embedding_model)
SELECT
  ${sqlLiteral(fileId)}::uuid,
  ('[' || rtrim(repeat('0,', 384), ',') || ']')::extensions.vector,
  'passage ' || g,
  g,
  'Methods',
  'hash-384'
FROM generate_series(1, ${chunks}) g;
`
      )
    )
  )
}

const createPaper = (userId: string, title: string): string =>
  lastRow(
    psql(
      DB,
      asAuthenticated(
        userId,
        `
INSERT INTO public.user_papers (
  user_id, title, content, sections, paper_type, citation_style, output_format
)
VALUES (
  ${sqlLiteral(userId)}::uuid,
  ${sqlLiteral(title)},
  '',
  ARRAY['Methods']::text[],
  'Literature Review',
  'APA',
  'markdown'
)
RETURNING paper_id;
`
      )
    )
  )

/**
 * Data API insert. `single` uses json_to_record (one JSON object). A batch
 * uses json_to_recordset (a JSON array), which is what a bulk insert sends.
 * Only vectors not already pinned on this paper are eligible.
 */
const insertPins = (
  userId: string,
  paperId: string,
  fileId: string,
  rows: number,
  single: boolean,
  hold = false
): SqlResult => {
  const jsonSource = single
    ? `json_build_object(
        'user_id', v.vector_id,
        'paper_id', v.vector_id,
        'file_id', v.vector_id,
        'vector_id', v.vector_id,
        'target_section', 'Methods'
      )`
    : `json_agg(json_build_object(
        'user_id', ${sqlLiteral(userId)},
        'paper_id', ${sqlLiteral(paperId)},
        'file_id', ${sqlLiteral(fileId)},
        'vector_id', v.vector_id,
        'target_section', 'Methods'
      ))`
  const recordFn = single ? 'json_to_record' : 'json_to_recordset'
  const vectorPick = single
    ? `(
        SELECT vector_id FROM public.reference_vectors
        WHERE file_id = ${sqlLiteral(fileId)}::uuid
          AND NOT EXISTS (
            SELECT 1 FROM public.pinned_passages pin
            WHERE pin.paper_id = ${sqlLiteral(paperId)}::uuid
              AND pin.vector_id = reference_vectors.vector_id
          )
        ORDER BY vector_id
        LIMIT 1
      )`
    : `(
        SELECT vector_id FROM public.reference_vectors
        WHERE file_id = ${sqlLiteral(fileId)}::uuid
          AND NOT EXISTS (
            SELECT 1 FROM public.pinned_passages pin
            WHERE pin.paper_id = ${sqlLiteral(paperId)}::uuid
              AND pin.vector_id = reference_vectors.vector_id
          )
        ORDER BY vector_id
        LIMIT ${rows}
      )`
  const objectFix = single
    ? `
payload AS (
  SELECT json_build_object(
    'user_id', ${sqlLiteral(userId)},
    'paper_id', ${sqlLiteral(paperId)},
    'file_id', ${sqlLiteral(fileId)},
    'vector_id', picked.vector_id,
    'target_section', 'Methods'
  ) AS json_data
  FROM ${vectorPick} picked
)`
    : `
payload AS (
  SELECT ${jsonSource} AS json_data
  FROM ${vectorPick} v
)`
  return psql(
    DB,
    asAuthenticated(
      userId,
      `
WITH ${objectFix}
INSERT INTO public.pinned_passages (user_id, paper_id, file_id, vector_id, target_section)
SELECT user_id, paper_id, file_id, vector_id, target_section
FROM payload pgrst_payload,
LATERAL (
  SELECT user_id, paper_id, file_id, vector_id, target_section
  FROM ${recordFn}(pgrst_payload.json_data) AS _(
    user_id uuid,
    paper_id uuid,
    file_id uuid,
    vector_id uuid,
    target_section text
  )
) pgrst_body;
${hold ? `SELECT pg_sleep(${HOLD_SECONDS});` : ''}
`
    )
  )
}

const insertOnePin = (
  userId: string,
  paperId: string,
  fileId: string,
  vectorId: string,
  hold = false
): Promise<SqlResult> | SqlResult => {
  const statement = asAuthenticated(
    userId,
    `
WITH payload AS (
  SELECT json_build_object(
    'user_id', ${sqlLiteral(userId)},
    'paper_id', ${sqlLiteral(paperId)},
    'file_id', ${sqlLiteral(fileId)},
    'vector_id', ${sqlLiteral(vectorId)},
    'target_section', 'Discussion'
  ) AS json_data
)
INSERT INTO public.pinned_passages (user_id, paper_id, file_id, vector_id, target_section)
SELECT user_id, paper_id, file_id, vector_id, target_section
FROM payload pgrst_payload,
LATERAL (
  SELECT user_id, paper_id, file_id, vector_id, target_section
  FROM json_to_record(pgrst_payload.json_data) AS _(
    user_id uuid,
    paper_id uuid,
    file_id uuid,
    vector_id uuid,
    target_section text
  )
) pgrst_body;
${hold ? `SELECT pg_sleep(${HOLD_SECONDS});` : ''}
`
  )
  if (hold) return psqlAsync(DB, statement)
  return psql(DB, statement)
}

/** Add as many pins as this paper will take, but stop once the account is past the ceiling. */
const packPaper = (userId: string, paperId: string, fileId: string): number => {
  const start = pinCount(userId)
  let step = 256
  while (step >= 1) {
    const account = pinCount(userId)
    if (account > PIN_ROW_CEILING) return account - start
    const n = Math.min(step, PIN_ROW_CEILING + 1 - account)
    if (n < 1) return account - start
    const result = insertPins(userId, paperId, fileId, n, false)
    if (result.status === 0) continue
    if (/statement timeout|canceling statement due to statement timeout/i.test(result.stderr)) {
      throw new Error(`pin insert timed out instead of being refused:\n${result.stderr}`)
    }
    if (
      /42P01|relation .* does not exist|permission denied for table/i.test(result.stderr) &&
      account === start &&
      n === 1
    ) {
      throw new Error(`data API pin insert is not reachable:\n${result.stderr}`)
    }
    step = Math.floor(step / 2)
  }
  return pinCount(userId) - start
}

const freeVectorIds = (fileId: string, paperId: string, rows: number): string[] =>
  expectOk(
    psql(
      DB,
      `
SELECT vector_id FROM public.reference_vectors
WHERE file_id = ${sqlLiteral(fileId)}::uuid
  AND NOT EXISTS (
    SELECT 1 FROM public.pinned_passages pin
    WHERE pin.paper_id = ${sqlLiteral(paperId)}::uuid
      AND pin.vector_id = reference_vectors.vector_id
  )
ORDER BY vector_id
LIMIT ${rows};
`
    )
  )
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)

describe('saved evidence pin rows are capped per account', () => {
  beforeAll(() => {
    expectOk(psql('postgres', `DROP DATABASE IF EXISTS ${DB};`))
    expectOk(psql('postgres', `CREATE DATABASE ${DB};`))
    expectOk(
      psql(
        DB,
        `
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS storage;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
DO $$ BEGIN
  CREATE ROLE anon NOLOGIN NOINHERIT;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  CREATE ROLE authenticated NOLOGIN NOINHERIT NOBYPASSRLS;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
ALTER ROLE authenticated NOLOGIN NOINHERIT NOBYPASSRLS;
CREATE TABLE auth.users (
  id uuid PRIMARY KEY,
  email text,
  raw_user_meta_data jsonb
);
-- GoTrue v2.178.0 (Supabase CLI 2.39.0): auth.uid reads request.jwt.claims,
-- and auth.jwt reads the same setting. PostgREST sets that setting, not
-- request.jwt.claim.sub.
CREATE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE
AS $$
  SELECT coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
  )::uuid
$$;
CREATE FUNCTION auth.jwt() RETURNS jsonb
LANGUAGE sql STABLE
AS $$
  SELECT coalesce(
    nullif(current_setting('request.jwt.claim', true), ''),
    nullif(current_setting('request.jwt.claims', true), '')
  )::jsonb
$$;
CREATE FUNCTION auth.role() RETURNS text
LANGUAGE sql STABLE
AS $$
  SELECT coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role')
  )::text
$$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.jwt() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.role() TO anon, authenticated, service_role;
CREATE TABLE storage.buckets (
  id text PRIMARY KEY,
  name text,
  public boolean,
  file_size_limit bigint
);
CREATE TABLE storage.objects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_id text,
  name text
);
GRANT USAGE ON SCHEMA public, extensions, storage TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
GRANT authenticated TO postgres;
`
      )
    )

    for (const name of readdirSync(migrationsDir).filter((file) => file.endsWith('.sql')).sort()) {
      const sql = `SET search_path TO public, extensions;\n${readFileSync(path.join(migrationsDir, name), 'utf8')}`
      const applied = psql(DB, sql)
      if (applied.status !== 0) {
        throw new Error(`migration ${name} failed\n${applied.stderr}`)
      }
    }
  }, 180_000)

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

  it('should store 32 pins on a paper and the same passages on a second paper', () => {
    const userId = '11111111-1111-4111-8111-111111111111'
    const fileId = '22222222-2222-4222-8222-222222222222'
    createAccount(userId)
    createReference(userId, fileId, PINS_PER_PAPER)
    const firstPaper = createPaper(userId, 'First evidence paper')
    const secondPaper = createPaper(userId, 'Second evidence paper')

    const one = insertPins(userId, firstPaper, fileId, 1, true)
    expect(one.status, one.stderr).toBe(0)
    const rest = insertPins(userId, firstPaper, fileId, PINS_PER_PAPER - 1, false)
    expect(rest.status, rest.stderr).toBe(0)
    const again = insertPins(userId, secondPaper, fileId, PINS_PER_PAPER, false)
    expect(again.status, again.stderr).toBe(0)

    expect(pinCount(userId)).toBe(MIN_ACCOUNT_PINS)
  })

  it('should refuse pin inserts once one account would keep more rows than the ceiling', () => {
    const attacker = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const bystander = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const attackerFile = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const bystanderFile = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    createAccount(attacker)
    createAccount(bystander)
    createReference(attacker, attackerFile, PIN_ROW_CEILING + 3)
    createReference(bystander, bystanderFile, 1)
    const bystanderPaper = createPaper(bystander, 'Bystander paper')
    const bystanderPin = insertPins(bystander, bystanderPaper, bystanderFile, 1, true)
    expect(bystanderPin.status, bystanderPin.stderr).toBe(0)
    expect(pinCount(bystander)).toBe(1)

    const firstPaper = createPaper(attacker, 'Flood paper 1')
    const before = pinCount(attacker)
    const bulk = insertPins(attacker, firstPaper, attackerFile, PIN_ROW_CEILING + 1, false)
    if (bulk.status === 0) {
      expect(pinCount(attacker)).toBeLessThanOrEqual(PIN_ROW_CEILING)
    } else {
      expect(bulk.stderr).not.toMatch(/statement timeout/i)
      expect(pinCount(attacker)).toBe(before)
    }

    let total = pinCount(attacker)
    let papers = 1
    while (total <= PIN_ROW_CEILING && papers < PIN_ROW_CEILING + 2) {
      const paperId = createPaper(attacker, `Flood paper ${papers + 1}`)
      const added = packPaper(attacker, paperId, attackerFile)
      total = pinCount(attacker)
      papers += 1
      if (added === 0) break
    }

    expect(pinCount(attacker)).toBeLessThanOrEqual(PIN_ROW_CEILING)
    expect(pinCount(bystander)).toBe(1)
  }, 180_000)

  it('should keep concurrent pin inserts from crossing the retained maximum', async () => {
    const userId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const fileId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    createAccount(userId)
    createReference(userId, fileId, PIN_ROW_CEILING + 3)
    const paperId = createPaper(userId, 'Race paper')
    packPaper(userId, paperId, fileId)
    const ceiling = pinCount(userId)
    expect(ceiling).toBeGreaterThan(0)
    expect(ceiling).toBeLessThanOrEqual(PIN_ROW_CEILING + 1)

    const pinned = expectOk(
      psql(
        DB,
        `SELECT pin_id FROM public.pinned_passages WHERE user_id = ${sqlLiteral(userId)}::uuid LIMIT 1;`
      )
    )
    expectOk(
      psql(
        DB,
        asAuthenticated(
          userId,
          `DELETE FROM public.pinned_passages WHERE pin_id = ${sqlLiteral(pinned)}::uuid;`
        )
      )
    )
    expect(pinCount(userId)).toBe(ceiling - 1)

    const [firstVector, secondVector] = freeVectorIds(fileId, paperId, 2)
    expect(firstVector).toBeTruthy()
    expect(secondVector).toBeTruthy()

    const raced = await Promise.all([
      insertOnePin(userId, paperId, fileId, firstVector, true) as Promise<SqlResult>,
      insertOnePin(userId, paperId, fileId, secondVector, true) as Promise<SqlResult>,
    ])
    const stored = pinCount(userId)
    expect(stored).toBeGreaterThanOrEqual(ceiling - 1)
    expect(stored).toBeLessThanOrEqual(ceiling)
    const committed = raced.filter((result) => result.status === 0).length
    expect(stored).toBe(ceiling - 1 + committed)
    expect(committed).toBe(1)
  }, 180_000)
})

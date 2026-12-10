import { spawnSync } from 'node:child_process'
import { readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * Spec for the passage-search query cap. These tests fail while
 * match_reference_chunks and match_example_chunks parse the caller's full
 * query text. They pass once both functions reject trimmed query text longer
 * than MAX_PASSAGE_QUERY_CHARS before plainto_tsquery runs.
 *
 * The error text must contain "exceeds 4000 characters". A check that still
 * parses the original string fails the huge-query cases: those strings take
 * seconds inside plainto_tsquery and must instead be rejected in under a second.
 */
const MAX_PASSAGE_QUERY_CHARS = 4000
const LIMIT_MESSAGE = /exceeds 4000 characters/
const HUGE_REJECT_MS = 1000
const DB = 'arpw_passage_query_cap'
const USER_ID = '11111111-1111-4111-8111-111111111111'
const REF_FILE = '22222222-2222-4222-8222-222222222222'
const EX_FILE = '33333333-3333-4333-8333-333333333333'
const MIGRATIONS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../supabase/migrations'
)

const zeroVector = `[${Array.from({ length: 384 }, () => '0').join(',')}]`

type PsqlResult = { status: number; ms: number; output: string }

const psql = (sql: string, database = DB): PsqlResult => {
  const started = Date.now()
  const result = spawnSync(
    'sudo',
    ['-n', '-u', 'postgres', 'psql', '-d', database, '-v', 'ON_ERROR_STOP=1', '-f', '-'],
    { input: sql, encoding: 'utf8' }
  )
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  if (result.error) {
    throw result.error
  }
  return { status: result.status ?? 1, ms: Date.now() - started, output }
}

const psqlFile = (file: string): void => {
  const result = spawnSync(
    'sudo',
    ['-n', '-u', 'postgres', 'psql', '-d', DB, '-v', 'ON_ERROR_STOP=1', '-f', file],
    { encoding: 'utf8' }
  )
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || `psql failed on ${file}`)
  }
}

const callSearch = (
  fn: 'match_reference_chunks' | 'match_example_chunks',
  queryExpr: string
): PsqlResult => {
  const args =
    fn === 'match_reference_chunks'
      ? `
        query_embedding := '${zeroVector}'::extensions.vector,
        match_count := 5,
        filter_role := 'literature',
        prefer_section := 'Methods',
        filter_model := 'hash-384',
        query_text := ${queryExpr}`
      : `
        query_embedding := '${zeroVector}'::extensions.vector,
        match_count := 5,
        prefer_section := 'Methods',
        filter_model := 'hash-384',
        query_text := ${queryExpr}`
  return psql(`
    SET search_path TO public, extensions;
    SELECT set_config('request.jwt.claim.sub', '${USER_ID}', false);
    SET statement_timeout = '8s';
    SET ROLE authenticated;
    SELECT count(*)::text AS hits
    FROM public.${fn}(${args});
  `)
}

describe('passage search query cap', () => {
  beforeAll(() => {
    psql(`DROP DATABASE IF EXISTS ${DB};`, 'postgres')
    psql(`CREATE DATABASE ${DB};`, 'postgres')
    psql(`
      CREATE SCHEMA IF NOT EXISTS extensions;
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE SCHEMA IF NOT EXISTS storage;
      DO $$ BEGIN CREATE ROLE anon NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN CREATE ROLE service_role NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      CREATE TABLE auth.users (
        id uuid PRIMARY KEY,
        email text,
        raw_user_meta_data jsonb
      );
      CREATE FUNCTION auth.uid() RETURNS uuid
      LANGUAGE sql STABLE AS $$
        SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid
      $$;
      CREATE FUNCTION auth.role() RETURNS text
      LANGUAGE sql STABLE AS $$
        SELECT NULLIF(current_setting('request.jwt.claim.role', true), '')
      $$;
      CREATE FUNCTION auth.jwt() RETURNS jsonb
      LANGUAGE sql STABLE AS $$
        SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
      $$;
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
      GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
      GRANT USAGE ON SCHEMA storage TO postgres, anon, authenticated, service_role;
      GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
    `)
    for (const name of readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort()) {
      const wrapped = path.join('/tmp', `arpw-mig-${name}`)
      writeFileSync(wrapped, `SET search_path TO public, extensions;\n`)
      const source = path.join(MIGRATIONS, name)
      const cat = spawnSync('bash', ['-c', `cat ${JSON.stringify(source)} >> ${JSON.stringify(wrapped)}`])
      if (cat.status !== 0) throw new Error(`failed to stage ${name}`)
      psqlFile(wrapped)
    }
    // Supabase Postgres 17.12.0.007 grants API roles access to objects created
    // in public, and gives authenticated an 8s statement timeout at login.
    // SET ROLE does not apply that timeout, so each call sets it explicitly.
    psql(`
      SET search_path TO public, extensions;
      GRANT USAGE ON SCHEMA public, extensions TO authenticated;
      GRANT ALL ON ALL TABLES IN SCHEMA public TO authenticated;
      GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated;
      GRANT authenticated TO postgres;
      ALTER ROLE authenticated SET statement_timeout = '8s';
      INSERT INTO auth.users (id, email, raw_user_meta_data)
      VALUES ('${USER_ID}', 'passage-cap@example.com', '{}');
      INSERT INTO public."references" (file_id, user_id, document_type, file_name, file_size, source_role)
      VALUES ('${REF_FILE}', '${USER_ID}', 'reference', 'one.txt', 40, 'literature');
      INSERT INTO public.reference_vectors (file_id, vector, chunk_text, chunk_index, section, embedding_model)
      VALUES (
        '${REF_FILE}',
        '${zeroVector}'::extensions.vector,
        'alpha methods citation overlap',
        0,
        'Methods',
        'hash-384'
      );
      INSERT INTO public.examples (file_id, user_id, document_type, file_name, file_size)
      VALUES ('${EX_FILE}', '${USER_ID}', 'example', 'ex.txt', 20);
      INSERT INTO public.example_vectors (file_id, vector, chunk_text, chunk_index, section, embedding_model)
      VALUES (
        '${EX_FILE}',
        '${zeroVector}'::extensions.vector,
        'alpha style example passage',
        0,
        'Methods',
        'hash-384'
      );
      CREATE TABLE public.passage_query_payload (
        id text PRIMARY KEY,
        body text NOT NULL
      );
      GRANT SELECT ON public.passage_query_payload TO authenticated;
    `)
    const huge = Array.from({ length: 100_000 }, (_, i) => `zxq${i}`).join(' ')
    const load = psql(`
      INSERT INTO public.passage_query_payload (id, body) VALUES ('huge', $body$${huge}$body$);
    `)
    if (load.status !== 0) {
      throw new Error(load.output)
    }
    const ready = callSearch('match_reference_chunks', "'alpha methods'")
    if (ready.status !== 0 || !/hits\s*\n-+\s*\n\s*1\s*\n/.test(ready.output)) {
      throw new Error(`authenticated reference search did not see the library row:\n${ready.output}`)
    }
  }, 60_000)

  afterAll(() => {
    psql(`DROP DATABASE IF EXISTS ${DB};`, 'postgres')
  })

  it('should keep a trimmed query of 4000 characters for reference and example search', () => {
    const query = `alpha ${'methods '.repeat(600)}`.slice(0, MAX_PASSAGE_QUERY_CHARS)
    expect(query.length).toBe(MAX_PASSAGE_QUERY_CHARS)
    for (const fn of ['match_reference_chunks', 'match_example_chunks'] as const) {
      const result = callSearch(fn, `$$${query}$$`)
      expect(result.status, result.output).toBe(0)
      expect(result.output).toMatch(/\n\s*1\s*\n/)
    }
  })

  it.each(['match_reference_chunks', 'match_example_chunks'] as const)(
    'should reject trimmed query text of 4001 characters in %s before parsing it',
    (fn) => {
      let words = `alpha ${'beta '.repeat(900)}`.slice(0, MAX_PASSAGE_QUERY_CHARS + 1)
      if (/\s$/.test(words)) words = `${words.slice(0, -1)}x`
      const raw = `\n${words}  `
      expect(words.length).toBe(MAX_PASSAGE_QUERY_CHARS + 1)
      expect(raw.trim().length).toBe(MAX_PASSAGE_QUERY_CHARS + 1)
      const result = callSearch(fn, `$q$${raw}$q$`)
      expect(result.status, result.output).not.toBe(0)
      expect(result.output).toMatch(LIMIT_MESSAGE)
      expect(result.output).not.toMatch(/stack depth limit exceeded|tsquery is too large|statement timeout/i)
      expect(result.ms).toBeLessThan(HUGE_REJECT_MS)
    }
  )

  it.each(['match_reference_chunks', 'match_example_chunks'] as const)(
    'should reject a megabyte query in %s before plainto_tsquery',
    (fn) => {
      const result = callSearch(
        fn,
        `(SELECT body FROM public.passage_query_payload WHERE id = 'huge')`
      )
      expect(result.status, result.output).not.toBe(0)
      expect(result.output).toMatch(LIMIT_MESSAGE)
      expect(result.output).not.toMatch(/stack depth limit exceeded|tsquery is too large|statement timeout/i)
      expect(result.ms).toBeLessThan(HUGE_REJECT_MS)
    },
    15_000
  )
})

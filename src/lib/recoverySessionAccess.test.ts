import { createHmac } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest'
import { build } from 'esbuild'
import { PGlite } from '@electric-sql/pglite'

/**
 * Recovery sessions are issued by GoTrue v2.178.0 (Supabase CLI 2.39.2) as ordinary
 * authenticated JWTs. verifyGet calls issueRefreshToken with authentication method OTP,
 * whose string is "otp", and puts type=recovery only in the redirect fragment.
 * These tests require the data API and edge functions to refuse that session while
 * still accepting a password-grant session. They fail until that refusal exists.
 */

const VICTIM = '22222222-2222-2222-2222-222222222222'
const PAPER = '11111111-1111-1111-1111-111111111111'
const FILE = '33333333-3333-3333-3333-333333333333'
const VECTOR = '55555555-5555-5555-5555-555555555555'
const SESSION = '44444444-4444-4444-4444-444444444444'
const PIN = '66666666-6666-6666-6666-666666666666'
const TURN = '77777777-7777-7777-7777-777777777777'
const OBJECT = '88888888-8888-8888-8888-888888888888'
const JWT_SECRET = 'placeholder-jwt-secret'
const REFRESH_TOKEN = 'placeholder-refresh-token'
const GROK_KEY = 'xai-placeholder-key'

const migrationsDir = join(process.cwd(), 'supabase/migrations')

type Claims = Record<string, unknown>

const passwordClaims = (): Claims => accessClaims('password')
const recoveryClaims = (): Claims => accessClaims('otp')

function accessClaims(method: string): Claims {
  return {
    sub: VICTIM,
    role: 'authenticated',
    email: 'victim@example.com',
    aal: 'aal1',
    amr: [{ method, timestamp: 1_700_000_000 }],
    session_id: SESSION,
    is_anonymous: false,
  }
}

function signJwt(payload: Claims): string {
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const body = base64url(JSON.stringify(payload))
  const signature = createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest('base64url')
  return `${header}.${body}.${signature}`
}

function base64url(value: string): string {
  return Buffer.from(value).toString('base64url')
}

/** GoTrue AccessTokenResponse.AsRedirectURL plus the verifyGet type query value. */
function recoveryRedirect(accessToken: string): string {
  const params = new URLSearchParams({
    access_token: accessToken,
    expires_at: '1700003600',
    expires_in: '3600',
    refresh_token: REFRESH_TOKEN,
    token_type: 'bearer',
    type: 'recovery',
  })
  return `http://127.0.0.1:5173/reset-password#${params.toString()}`
}

function fragmentParams(redirect: string): URLSearchParams {
  const hash = redirect.slice(redirect.indexOf('#') + 1)
  return new URLSearchParams(hash)
}

let db: PGlite

beforeAll(async () => {
  db = new PGlite()
  await db.exec(schemaSql())
  await replayProductAuthorization()
  await db.exec(`
    GRANT USAGE ON SCHEMA public, storage, auth, extensions TO authenticated;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA storage TO authenticated;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated;
    ALTER TABLE public.user_papers FORCE ROW LEVEL SECURITY;
    ALTER TABLE public."references" FORCE ROW LEVEL SECURITY;
    ALTER TABLE public.examples FORCE ROW LEVEL SECURITY;
    ALTER TABLE public.reference_vectors FORCE ROW LEVEL SECURITY;
    ALTER TABLE public.paper_references FORCE ROW LEVEL SECURITY;
    ALTER TABLE public.pinned_passages FORCE ROW LEVEL SECURITY;
    ALTER TABLE public.interrogation_turns FORCE ROW LEVEL SECURITY;
    ALTER TABLE public.user_profile FORCE ROW LEVEL SECURITY;
    ALTER TABLE storage.objects FORCE ROW LEVEL SECURITY;
    INSERT INTO public.user_papers (paper_id, user_id, content)
      VALUES ('${PAPER}', '${VICTIM}', 'secret paper');
    INSERT INTO public."references" (file_id, user_id, file_name)
      VALUES ('${FILE}', '${VICTIM}', 'secret-upload.txt');
    INSERT INTO public.examples (file_id, user_id, file_name)
      VALUES ('${FILE}', '${VICTIM}', 'secret-example.txt');
    INSERT INTO public.reference_vectors (vector_id, file_id, chunk_text)
      VALUES ('${VECTOR}', '${FILE}', 'secret chunk');
    INSERT INTO public.paper_references (paper_id, file_id)
      VALUES ('${PAPER}', '${FILE}');
    INSERT INTO public.pinned_passages (pin_id, user_id, paper_id)
      VALUES ('${PIN}', '${VICTIM}', '${PAPER}');
    INSERT INTO public.interrogation_turns (turn_id, user_id, content)
      VALUES ('${TURN}', '${VICTIM}', 'secret question');
    INSERT INTO public.user_profile (user_id, email)
      VALUES ('${VICTIM}', 'victim@example.com');
    INSERT INTO storage.objects (id, bucket_id, name)
      VALUES ('${OBJECT}', 'references', '${VICTIM}/${FILE}');
    INSERT INTO public.user_grok_keys (user_id, ciphertext, last4)
      VALUES ('${VICTIM}', extensions.pgp_sym_encrypt('${GROK_KEY}', private.grok_enc_key()), 'key');
  `)
}, 60_000)

afterAll(async () => {
  await db?.close()
})

describe('password recovery session', () => {
  it('should request an implicit recovery link from the shipped auth client', async () => {
    vi.stubEnv('VITE_SUPABASE_URL', 'http://127.0.0.1:54321')
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'placeholder-anon-key')
    const requests: { url: string; body: string }[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), body: String(init?.body ?? '') })
      return new Response('{}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    const { supabase } = await import('../supabaseClient')
    const { error } = await supabase.auth.resetPasswordForEmail('victim@example.com', {
      redirectTo: 'http://127.0.0.1:5173/reset-password',
    })
    expect(error).toBeNull()
    expect(requests).toHaveLength(1)
    expect(requests[0].url).toContain('/recover')
    const body = JSON.parse(requests[0].body) as { code_challenge?: string | null }
    expect(body.code_challenge ?? null).toBeNull()
  })

  it('should keep the recovery marker out of the access token and in the link fragment', () => {
    const redirect = recoveryRedirect(signJwt(recoveryClaims()))
    const params = fragmentParams(redirect)
    expect(params.get('type')).toBe('recovery')
    expect(params.get('refresh_token')).toBe(REFRESH_TOKEN)
    const payload = JSON.parse(
      Buffer.from(params.get('access_token')!.split('.')[1], 'base64url').toString()
    ) as { amr: { method: string }[]; type?: string }
    expect(payload.type).toBeUndefined()
    expect(payload.amr.map((entry) => entry.method)).toEqual(['otp'])
  })

  it('should refuse a recovery access token when reading papers', async () => {
    const rows = await selectContent(recoveryClaims(), 'SELECT content FROM public.user_papers')
    expect(rows).toEqual([])
  })

  it('should allow a password access token when reading papers', async () => {
    const rows = await selectContent(passwordClaims(), 'SELECT content FROM public.user_papers')
    expect(rows).toEqual(['secret paper'])
  })

  it('should refuse a recovery access token when changing a paper', async () => {
    const attempt = await runAs(recoveryClaims(), `UPDATE public.user_papers SET content = 'taken over'`)
    const content = await ownerValue(`SELECT content FROM public.user_papers WHERE paper_id = '${PAPER}'`)
    expect(attempt.refused || attempt.affected === 0).toBe(true)
    expect(content).toBe('secret paper')
  })

  it('should allow a password access token when changing a paper', async () => {
    const attempt = await runAs(
      passwordClaims(),
      `UPDATE public.user_papers SET content = 'owner edit' WHERE paper_id = '${PAPER}'`
    )
    expect(attempt.refused).toBe(false)
    expect(attempt.affected).toBe(1)
    await db.exec(`UPDATE public.user_papers SET content = 'secret paper' WHERE paper_id = '${PAPER}'`)
  })

  it('should refuse a recovery access token when reading uploads, examples, vectors, pins, notes, and files', async () => {
    await expect(selectContent(recoveryClaims(), 'SELECT file_name FROM public."references"')).resolves.toEqual([])
    await expect(selectContent(recoveryClaims(), 'SELECT file_name FROM public.examples')).resolves.toEqual([])
    await expect(selectContent(recoveryClaims(), 'SELECT chunk_text FROM public.reference_vectors')).resolves.toEqual([])
    await expect(selectContent(recoveryClaims(), 'SELECT paper_id::text FROM public.paper_references')).resolves.toEqual([])
    await expect(selectContent(recoveryClaims(), 'SELECT pin_id::text FROM public.pinned_passages')).resolves.toEqual([])
    await expect(selectContent(recoveryClaims(), 'SELECT content FROM public.interrogation_turns')).resolves.toEqual([])
    await expect(selectContent(recoveryClaims(), 'SELECT email FROM public.user_profile')).resolves.toEqual([])
    await expect(selectContent(recoveryClaims(), 'SELECT name FROM storage.objects')).resolves.toEqual([])
  })

  it('should allow a password access token when reading uploads and stored files', async () => {
    await expect(selectContent(passwordClaims(), 'SELECT file_name FROM public."references"')).resolves.toEqual([
      'secret-upload.txt',
    ])
    await expect(selectContent(passwordClaims(), 'SELECT name FROM storage.objects')).resolves.toEqual([
      `${VICTIM}/${FILE}`,
    ])
  })

  it('should refuse a recovery access token when replacing the stored Grok key', async () => {
    const before = await ownerValue('SELECT last4 FROM public.user_grok_keys')
    const attempt = await runAs(
      recoveryClaims(),
      `SELECT public.set_grok_api_key('${GROK_KEY}')`
    )
    const after = await ownerValue('SELECT last4 FROM public.user_grok_keys')
    expect(attempt.refused).toBe(true)
    expect(after).toBe(before)
  })

  it('should allow a password access token when replacing the stored Grok key', async () => {
    const attempt = await runAs(passwordClaims(), `SELECT public.set_grok_api_key('${GROK_KEY}')`)
    expect(attempt.refused, attempt.message).toBe(false)
    const status = await selectContent(passwordClaims(), 'SELECT public.grok_api_key_status()::text')
    expect(status[0]).toContain('"set": true')
  })

  it('should refuse a recovery access token when clearing the stored Grok key', async () => {
    const attempt = await runAs(recoveryClaims(), 'SELECT public.clear_grok_api_key()')
    const stillThere = await ownerValue('SELECT user_id::text FROM public.user_grok_keys')
    expect(attempt.refused).toBe(true)
    expect(stillThere).toBe(VICTIM)
  })

  it('should refuse a refreshed recovery access token that still carries method otp', async () => {
    const refreshed = recoveryClaims()
    refreshed.iat = 1_700_000_100
    const rows = await selectContent(refreshed, 'SELECT content FROM public.user_papers')
    expect(rows).toEqual([])
  })
})

describe('edge functions and a recovery bearer token', () => {
  const cases: { name: string; entry: string; body: unknown }[] = [
    {
      name: 'generate_paper',
      entry: 'supabase/functions/generate_paper/index.ts',
      body: {
        paperId: PAPER,
        paperType: 'Literature Review',
        sections: ['Introduction'],
        researchPrompt: 'plants in cities',
      },
    },
    {
      name: 'generate_outline',
      entry: 'supabase/functions/generate_outline/index.ts',
      body: {
        paperId: PAPER,
        paperType: 'Literature Review',
        sections: ['Introduction'],
        researchPrompt: 'plants in cities',
      },
    },
    {
      name: 'interrogate_corpus',
      entry: 'supabase/functions/interrogate_corpus/index.ts',
      body: { paperId: PAPER, question: 'What did the upload say?' },
    },
    {
      name: 'embed_text',
      entry: 'supabase/functions/embed_text/index.ts',
      body: { text: 'embed this passage' },
    },
    {
      name: 'lookup_citation',
      entry: 'supabase/functions/lookup_citation/index.ts',
      body: { doi: '10.1000/placeholder', style: 'APA' },
    },
    {
      name: 'upload_processor',
      entry: 'supabase/functions/upload_processor/index.ts',
      body: {
        fileId: FILE,
        fileName: 'notes.txt',
        fileSize: 12,
        documentType: 'reference',
      },
    },
  ]

  it.each(cases)(
    'should refuse $name before it reads or writes account data',
    async ({ entry, body }) => {
      const handler = await loadEdgeHandler(entry)
      const effects = callEffects()
      vi.stubGlobal('fetch', async () => {
        globalThis.__arpwEdgeEffects?.push('fetch')
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      })
      const response = await handler(
        new Request('http://127.0.0.1:54321/functions/v1/test', {
          method: 'POST',
          headers: { authorization: `Bearer ${signJwt(recoveryClaims())}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      )
      expect(response.status).toBe(401)
      expect(effects()).toEqual([])
    },
    60_000
  )

  it('should accept a password bearer token at the generate_paper auth gate', async () => {
    const handler = await loadEdgeHandler('supabase/functions/generate_paper/index.ts')
    const response = await handler(
      new Request('http://127.0.0.1:54321/functions/v1/generate_paper', {
        method: 'POST',
        headers: { authorization: `Bearer ${signJwt(passwordClaims())}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          paperId: PAPER,
          paperType: 'Literature Review',
          sections: ['Introduction'],
          researchPrompt: 'plants in cities',
        }),
      })
    )
    expect(response.status).not.toBe(401)
  }, 60_000)
})

function schemaSql(): string {
  return `
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE SCHEMA IF NOT EXISTS extensions;
    CREATE SCHEMA IF NOT EXISTS private;
    CREATE SCHEMA IF NOT EXISTS storage;
    CREATE ROLE authenticated NOLOGIN;
    CREATE ROLE service_role NOLOGIN;

    CREATE OR REPLACE FUNCTION auth.uid()
    RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT coalesce(
        nullif(current_setting('request.jwt.claim.sub', true), ''),
        (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
      )::uuid
    $$;

    CREATE OR REPLACE FUNCTION auth.role()
    RETURNS text LANGUAGE sql STABLE AS $$
      SELECT coalesce(
        nullif(current_setting('request.jwt.claim.role', true), ''),
        (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role')
      )::text
    $$;

    CREATE OR REPLACE FUNCTION auth.jwt()
    RETURNS jsonb LANGUAGE sql STABLE AS $$
      SELECT coalesce(
        nullif(current_setting('request.jwt.claim', true), ''),
        nullif(current_setting('request.jwt.claims', true), '')
      )::jsonb
    $$;

    CREATE OR REPLACE FUNCTION extensions.pgp_sym_encrypt(data text, key text)
    RETURNS bytea LANGUAGE sql AS $$ SELECT convert_to(data, 'UTF8') $$;
    CREATE OR REPLACE FUNCTION extensions.pgp_sym_decrypt(data bytea, key text)
    RETURNS text LANGUAGE sql AS $$ SELECT convert_from(data, 'UTF8') $$;
    CREATE OR REPLACE FUNCTION private.grok_enc_key()
    RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'placeholder-enc-key' $$;

    CREATE TABLE public.user_profile (
      user_id uuid PRIMARY KEY,
      email text NOT NULL
    );
    CREATE TABLE public."references" (
      file_id uuid PRIMARY KEY,
      user_id uuid NOT NULL,
      file_name text NOT NULL
    );
    CREATE TABLE public.examples (
      file_id uuid PRIMARY KEY,
      user_id uuid NOT NULL,
      file_name text NOT NULL
    );
    CREATE TABLE public.reference_vectors (
      vector_id uuid PRIMARY KEY,
      file_id uuid NOT NULL,
      chunk_text text NOT NULL
    );
    CREATE TABLE public.example_vectors (
      vector_id uuid PRIMARY KEY,
      file_id uuid NOT NULL,
      chunk_text text NOT NULL
    );
    CREATE TABLE public.user_papers (
      paper_id uuid PRIMARY KEY,
      user_id uuid NOT NULL,
      content text NOT NULL
    );
    CREATE TABLE public.paper_references (
      paper_id uuid NOT NULL,
      file_id uuid NOT NULL,
      PRIMARY KEY (paper_id, file_id)
    );
    CREATE TABLE public.pinned_passages (
      pin_id uuid PRIMARY KEY,
      user_id uuid NOT NULL,
      paper_id uuid NOT NULL
    );
    CREATE TABLE public.interrogation_turns (
      turn_id uuid PRIMARY KEY,
      user_id uuid NOT NULL,
      content text NOT NULL
    );
    CREATE TABLE public.user_grok_keys (
      user_id uuid PRIMARY KEY,
      ciphertext bytea NOT NULL,
      last4 text,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE storage.buckets (
      id text PRIMARY KEY,
      name text NOT NULL,
      public boolean NOT NULL DEFAULT false,
      file_size_limit integer
    );
    CREATE TABLE storage.objects (
      id uuid PRIMARY KEY,
      bucket_id text NOT NULL,
      name text NOT NULL
    );
    INSERT INTO storage.buckets (id, name) VALUES
      ('references', 'references'),
      ('examples', 'examples'),
      ('papers', 'papers');
    ALTER TABLE public.user_profile ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public."references" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.examples ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.reference_vectors ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.example_vectors ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.user_papers ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.paper_references ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.pinned_passages ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.interrogation_turns ENABLE ROW LEVEL SECURITY;
    ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
  `
}

async function replayProductAuthorization(): Promise<void> {
  const files = readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .sort()
  const statement =
    /DROP POLICY\b[\s\S]*?;|CREATE POLICY\b[\s\S]*?;|CREATE OR REPLACE FUNCTION public\.(?:set_grok_api_key|clear_grok_api_key|grok_api_key_status)\b[\s\S]*?\$\$;|GRANT EXECUTE ON FUNCTION public\.(?:set_grok_api_key|clear_grok_api_key|grok_api_key_status)\b[\s\S]*?;/g
  for (const file of files) {
    const sql = readFileSync(join(migrationsDir, file), 'utf8')
    const statements = sql.match(statement) ?? []
    for (const text of statements) {
      await db.exec(text)
    }
  }
}

type Attempt = { refused: boolean; affected: number; message?: string }

async function runAs(claims: Claims, statement: string): Promise<Attempt> {
  const payload = JSON.stringify(claims).replaceAll("'", "''")
  try {
    const results = await db.exec(`
      BEGIN;
      SELECT set_config('request.jwt.claims', '${payload}', true);
      SELECT set_config('role', 'authenticated', true);
      ${statement};
      COMMIT;
    `)
    const changed = results.find((result) => result.command === 'UPDATE' || result.command === 'DELETE')
    return { refused: false, affected: changed?.rowCount ?? changed?.affectedRows ?? 0 }
  } catch (error) {
    await db.exec('ROLLBACK')
    const message = error instanceof Error ? error.message : String(error)
    return { refused: true, affected: 0, message }
  }
}

async function selectContent(claims: Claims, statement: string): Promise<string[]> {
  const payload = JSON.stringify(claims).replaceAll("'", "''")
  try {
    const results = await db.exec(`
      BEGIN;
      SELECT set_config('request.jwt.claims', '${payload}', true);
      SELECT set_config('role', 'authenticated', true);
      ${statement};
      COMMIT;
    `)
    const selected = results.find((result) => result.fields.some((field) => field.name !== 'set_config'))
    if (!selected) return []
    return selected.rows.map((row) => String(Object.values(row)[0]))
  } catch (error) {
    await db.exec('ROLLBACK')
    throw error
  }
}

async function ownerValue(statement: string): Promise<string | null> {
  const result = await db.query<{ value: string | null }>(
    `SELECT (${statement.replace(/;$/, '')}) AS value`
  )
  const value = result.rows[0]?.value
  return value == null ? null : String(value)
}

const edgeDir = mkdtempSync(join(tmpdir(), 'arpw-edge-'))
const loadedHandlers = new Map<string, (request: Request) => Promise<Response>>()

async function loadEdgeHandler(entry: string): Promise<(request: Request) => Promise<Response>> {
  const cached = loadedHandlers.get(entry)
  if (cached) return cached
  const outfile = join(edgeDir, `${entry.replaceAll('/', '_')}.mjs`)
  await build({
    absWorkingDir: process.cwd(),
    entryPoints: [entry],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
    plugins: [
      {
        name: 'edge-auth-shim',
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^(std\/http\/server\.ts|@supabase\/supabase-js|fflate|unpdf)$/ }, (args) => ({
            path: args.path,
            namespace: 'shim',
          }))
          pluginBuild.onLoad({ filter: /.*/, namespace: 'shim' }, (args) => {
            if (args.path === 'std/http/server.ts') {
              return {
                loader: 'js',
                contents: `export function serve(handler) { globalThis.__arpwEdgeHandler = handler }`,
              }
            }
            if (args.path === 'fflate') {
              return {
                loader: 'js',
                contents: `export function unzipSync() { return {} } export function strFromU8() { return '' }`,
              }
            }
            if (args.path === 'unpdf') {
              return {
                loader: 'js',
                contents: `export async function extractText() { return { text: '' } }`,
              }
            }
            return { loader: 'js', contents: supabaseShim }
          })
        },
      },
    ],
  })
  globalThis.__arpwJwtSecret = JWT_SECRET
  globalThis.Deno = {
    env: {
      get(name: string) {
        const values: Record<string, string> = {
          SUPABASE_URL: 'http://127.0.0.1:54321',
          SUPABASE_SERVICE_ROLE_KEY: 'placeholder-service-role',
          SUPABASE_ANON_KEY: 'placeholder-anon-key',
          SB_ANON_KEY: 'placeholder-anon-key',
        }
        return values[name] ?? ''
      },
    },
  }
  await import(`${pathToFileURL(outfile).href}?once=${entry}`)
  const handler = globalThis.__arpwEdgeHandler as (request: Request) => Promise<Response>
  loadedHandlers.set(entry, handler)
  return handler
}

function callEffects(): () => string[] {
  const seen: string[] = []
  globalThis.__arpwEdgeEffects = seen
  return () => seen.filter((name) => name !== 'auth.getUser')
}

const supabaseShim = `
import { createHmac } from 'node:crypto'
function record(name) {
  const effects = globalThis.__arpwEdgeEffects
  if (effects) effects.push(name)
}
function userFromToken(token) {
  const parts = String(token ?? '').split('.')
  if (parts.length !== 3) return null
  const secret = globalThis.__arpwJwtSecret
  const expected = createHmac('sha256', secret).update(parts[0] + '.' + parts[1]).digest('base64url')
  if (expected !== parts[2]) return null
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString())
  if (!payload.sub) return null
  return { id: payload.sub, email: payload.email ?? '', role: payload.role ?? 'authenticated' }
}
function query() {
  const builder = new Proxy(function () {}, {
    get(_target, prop) {
      if (prop === 'then') {
        return (resolve) => resolve({ data: null, error: null })
      }
      return () => builder
    },
    apply() {
      return builder
    },
  })
  return builder
}
export function createClient() {
  return {
    auth: {
      async getUser(token) {
        record('auth.getUser')
        const user = userFromToken(token)
        if (!user) return { data: { user: null }, error: { message: 'invalid JWT' } }
        return { data: { user }, error: null }
      },
    },
    rpc(name) {
      record('rpc:' + name)
      return Promise.resolve({ data: null, error: { message: 'stopped' } })
    },
    from(table) {
      record('table:' + table)
      return query()
    },
    storage: {
      from(bucket) {
        return {
          download(key) {
            record('storage:' + bucket + '/' + key)
            return Promise.resolve({ data: null, error: { message: 'stopped' } })
          },
        }
      },
    },
  }
}
`

declare global {
  var __arpwEdgeHandler: ((request: Request) => Promise<Response>) | undefined
  var __arpwEdgeEffects: string[] | undefined
  var __arpwJwtSecret: string | undefined
  var Deno: { env: { get: (name: string) => string } } | undefined
}

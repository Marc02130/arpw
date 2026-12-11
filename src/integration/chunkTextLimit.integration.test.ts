import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

// Node writes `input` to the child's stdin. @types/node omits that field on execFile.
const execFileAsync = promisify(execFile) as (
  file: string,
  args: readonly string[],
  options: { encoding: BufferEncoding; input?: string; timeout?: number }
) => Promise<{ stdout: string; stderr: string }>

// upload_processor slices each passage to 1000 characters (CHUNK_SIZE).
// A few thousand is the ceiling that still matches that ingest size.
const MAX_CHUNK_TEXT_CHARS = 4000
// A 10 MiB text file stepped by CHUNK_SIZE - CHUNK_OVERLAP (800) is at most
// 13108 chunks. 20000 is above that and still a finite per-file cap.
const MAX_CHUNKS_PER_FILE = 20_000
// Each racer stays under the cap alone. Together they pass it unless the
// cap locks the file for the whole insert.
const RACE_CHUNK_COUNT = 15_000

type VectorTable = 'reference_vectors' | 'example_vectors'
type ParentTable = '"references"' | 'examples'
type DocumentType = 'reference' | 'example'

type PsqlResult = { code: number; stdout: string; stderr: string }

const psqlPrefersLocal = (): boolean => {
  if (process.env.CAP_RACE_PSQL === 'local') return true
  if (process.env.CAP_RACE_PSQL === 'docker') return false
  try {
    const state = execFileSync(
      'docker',
      ['inspect', '-f', '{{.State.Running}}', 'supabase_db_arpw'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    )
    return state.trim() !== 'true'
  } catch {
    return true
  }
}

const local = psqlPrefersLocal()

const psql = async (sql: string): Promise<PsqlResult> => {
  const database = process.env.PGDATABASE ?? 'postgres'
  const directory = await mkdtemp(join(tmpdir(), 'chunk-cap-'))
  await chmod(directory, 0o755)
  const script = join(directory, 'statement.sql')
  await writeFile(script, sql, { mode: 0o644 })
  const cmd = local ? 'sudo' : 'docker'
  const args = local
    ? ['-n', '-u', 'postgres', 'psql', '-d', database, '-v', 'ON_ERROR_STOP=1', '-tA', '-f', script]
    : ['exec', '-i', 'supabase_db_arpw', 'psql', '-U', 'postgres', '-d', database, '-v', 'ON_ERROR_STOP=1', '-tA', '-f', '-']
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      encoding: 'utf8',
      input: local ? undefined : sql,
      timeout: 30_000,
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const failed = error as { status?: number; code?: number; stdout?: string; stderr?: string }
    return {
      code: typeof failed.status === 'number' ? failed.status : 1,
      stdout: failed.stdout ?? '',
      stderr: failed.stderr ?? String(error),
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const sqlLiteral = (value: string): string => `'${value.replace(/'/g, "''")}'`

// Same session PostgREST v13 opens for an authenticated request: search_path,
// the role's statement_timeout, then SET ROLE and request.jwt.claims.
const asAuthenticated = (userId: string, statement: string): Promise<PsqlResult> => {
  const claims = JSON.stringify({ sub: userId, role: 'authenticated' })
  return psql(`
BEGIN;
SELECT set_config('search_path', 'public, extensions', true);
SELECT set_config('statement_timeout', '8s', true);
SELECT set_config('role', 'authenticated', true);
SELECT set_config('request.jwt.claims', ${sqlLiteral(claims)}, true);
${statement}
COMMIT;
`)
}

const createUser = async (): Promise<string> => {
  const id = randomUUID()
  const email = `chunk-cap-${id}@example.com`
  const created = await psql(
    `INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES (${sqlLiteral(id)}::uuid, ${sqlLiteral(email)}, '{}'::jsonb);`
  )
  if (created.code !== 0) {
    throw new Error(`could not create auth user (${created.code}): ${created.stderr || created.stdout}`)
  }
  return id
}

const deleteUser = async (id: string): Promise<void> => {
  await psql(`DELETE FROM auth.users WHERE id = ${sqlLiteral(id)}::uuid;`)
}

const insertParent = async (
  table: ParentTable,
  documentType: DocumentType,
  userId: string,
  fileId: string
): Promise<void> => {
  const inserted = await asAuthenticated(
    userId,
    `INSERT INTO public.${table} (file_id, user_id, document_type, file_name, file_size)
     VALUES (${sqlLiteral(fileId)}::uuid, ${sqlLiteral(userId)}::uuid, ${sqlLiteral(documentType)}, 'owned.txt', 16);`
  )
  if (inserted.code !== 0) {
    throw new Error(`parent insert failed: ${inserted.stderr || inserted.stdout}`)
  }
}

type StoredChunks = { count: number; chars: number; tsvBytes: number }

const storedChunks = async (table: VectorTable, fileId: string): Promise<StoredChunks> => {
  const result = await psql(
    `SELECT count(*)::text || ',' ||
            coalesce(max(length(chunk_text)), 0)::text || ',' ||
            coalesce(max(pg_column_size(chunk_tsv)), 0)::text
     FROM public.${table}
     WHERE file_id = ${sqlLiteral(fileId)}::uuid;`
  )
  if (result.code !== 0) {
    throw new Error(`count failed: ${result.stderr || result.stdout}`)
  }
  const [count, chars, tsvBytes] = result.stdout.trim().split(',').map(Number)
  return { count, chars, tsvBytes }
}

const expectRejected = (result: PsqlResult, stored: StoredChunks, label: string): void => {
  const detail = `${label}: stored ${stored.count} row(s), longest ${stored.chars} chars, tsvector ${stored.tsvBytes} bytes; ${result.stderr || result.stdout}`
  expect(stored.count, detail).toBe(0)
  expect(result.code, detail).not.toBe(0)
  expect(result.stderr, detail).not.toMatch(/statement timeout/i)
}

describe('chunk text limits', () => {
  const cases: Array<{
    vector: VectorTable
    parent: ParentTable
    documentType: DocumentType
    label: string
  }> = [
    { vector: 'reference_vectors', parent: '"references"', documentType: 'reference', label: 'reference' },
    { vector: 'example_vectors', parent: 'examples', documentType: 'example', label: 'example' },
  ]

  for (const spec of cases) {
    it(`should reject ${spec.label} chunk text longer than a few thousand characters`, async () => {
      const userId = await createUser()
      const fileId = randomUUID()
      try {
        await insertParent(spec.parent, spec.documentType, userId, fileId)
        const inserted = await asAuthenticated(
          userId,
          `INSERT INTO public.${spec.vector} (file_id, chunk_text)
           VALUES (${sqlLiteral(fileId)}::uuid, left(repeat('alpha beta ', 400), ${MAX_CHUNK_TEXT_CHARS + 1}));`
        )
        expectRejected(inserted, await storedChunks(spec.vector, fileId), spec.label)
      } finally {
        await deleteUser(userId)
      }
    })

    it(`should reject ${spec.label} chunk text that builds a large full-text value`, async () => {
      const userId = await createUser()
      const fileId = randomUUID()
      try {
        await insertParent(spec.parent, spec.documentType, userId, fileId)
        const inserted = await asAuthenticated(
          userId,
          `INSERT INTO public.${spec.vector} (file_id, chunk_text)
           SELECT ${sqlLiteral(fileId)}::uuid, string_agg(md5(g::text), ' ')
           FROM generate_series(1, 3000) AS g;`
        )
        const stored = await storedChunks(spec.vector, fileId)
        expectRejected(inserted, stored, spec.label)
        expect(stored.chars, 'unique-token chunk must stay within a few thousand characters').toBeLessThanOrEqual(
          MAX_CHUNK_TEXT_CHARS
        )
      } finally {
        await deleteUser(userId)
      }
    })

    it(`should not store more ${spec.label} chunks than one file can hold`, async () => {
      const userId = await createUser()
      const fileId = randomUUID()
      try {
        await insertParent(spec.parent, spec.documentType, userId, fileId)
        const inserted = await asAuthenticated(
          userId,
          `INSERT INTO public.${spec.vector} (file_id, chunk_text, chunk_index)
           SELECT ${sqlLiteral(fileId)}::uuid, 'chunk ' || g, g
           FROM generate_series(1, ${MAX_CHUNKS_PER_FILE + 1}) AS g;`
        )
        const stored = await storedChunks(spec.vector, fileId)
        const detail = `${spec.label} stored ${stored.count} chunks; ${inserted.stderr || inserted.stdout}`
        expect(stored.count, detail).toBeLessThanOrEqual(MAX_CHUNKS_PER_FILE)
        expect(inserted.stderr, detail).not.toMatch(/statement timeout/i)
        expect(inserted.code, detail).not.toBe(0)
      } finally {
        await deleteUser(userId)
      }
    })

    it(`should not let two concurrent ${spec.label} chunk inserts pass the per-file cap`, async () => {
      const userId = await createUser()
      const fileId = randomUUID()
      try {
        await insertParent(spec.parent, spec.documentType, userId, fileId)
        const statement = `INSERT INTO public.${spec.vector} (file_id, chunk_text, chunk_index)
           SELECT ${sqlLiteral(fileId)}::uuid, 'race ' || g, g
           FROM generate_series(1, ${RACE_CHUNK_COUNT}) AS g;`
        const [first, second] = await Promise.all([
          asAuthenticated(userId, statement),
          asAuthenticated(userId, statement),
        ])
        const stored = await storedChunks(spec.vector, fileId)
        const detail = `${spec.label} race stored ${stored.count}; first=${first.stderr || first.stdout}; second=${second.stderr || second.stdout}`
        expect(stored.count, detail).toBeLessThanOrEqual(MAX_CHUNKS_PER_FILE)
        expect(`${first.stderr}\n${second.stderr}`, detail).not.toMatch(/statement timeout/i)
      } finally {
        await deleteUser(userId)
      }
    })
  }
})

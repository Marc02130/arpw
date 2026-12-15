import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'

// Node writes `input` to the child's stdin. @types/node omits that field on execFile.
const execFileAsync = promisify(execFile) as (
  file: string,
  args: readonly string[],
  options: { encoding: BufferEncoding; input?: string; timeout?: number }
) => Promise<{ stdout: string; stderr: string }>

/**
 * Spec for the passage-insert cap. Ingest windows are at most 1000 characters
 * (`CHUNK_SIZE` in supabase/functions/upload_processor/ingest.ts). A 10 MiB
 * file stepped at 800 characters is about 13108 chunks, so 20000 per file
 * still fits a max-size upload and stops an unbounded insert.
 */
const PASSAGE_CHUNK_MAX_CHARS = 1000
const PASSAGE_CHUNKS_PER_FILE = 20_000
const OVERSIZED_CHARS = 250_000
const UNCOMMITTED_HOLD_SECONDS = '0.4'
const REFERENCE_FILE_CAP = 500
const EXAMPLE_FILE_CAP = 10

const ZERO_VECTOR = `('[' || rtrim(repeat('0,', 384), ',') || ']')::extensions.vector`

type PassageTable = {
  label: 'reference' | 'example'
  parent: '"references"' | 'examples'
  chunks: 'reference_vectors' | 'example_vectors'
  documentType: 'reference' | 'example'
  tsvIndex: string
  fileCap: number
}

const PASSAGE_TABLES: PassageTable[] = [
  {
    label: 'reference',
    parent: '"references"',
    chunks: 'reference_vectors',
    documentType: 'reference',
    tsvIndex: 'idx_reference_vectors_chunk_tsv',
    fileCap: REFERENCE_FILE_CAP,
  },
  {
    label: 'example',
    parent: 'examples',
    chunks: 'example_vectors',
    documentType: 'example',
    tsvIndex: 'idx_example_vectors_chunk_tsv',
    fileCap: EXAMPLE_FILE_CAP,
  },
]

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
  const directory = await mkdtemp(join(tmpdir(), 'passage-cap-'))
  await chmod(directory, 0o755)
  const script = join(directory, 'statement.sql')
  await writeFile(script, sql, { mode: 0o644 })
  const cmd = local ? 'sudo' : 'docker'
  const args = local
    ? ['-n', '-u', 'postgres', 'psql', '-d', database, '-v', 'ON_ERROR_STOP=1', '-tA', '-f', script]
    : [
        'exec',
        '-i',
        'supabase_db_arpw',
        'psql',
        '-U',
        'postgres',
        '-d',
        database,
        '-v',
        'ON_ERROR_STOP=1',
        '-tA',
        '-f',
        '-',
      ]
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      encoding: 'utf8',
      input: local ? undefined : sql,
      timeout: 120_000,
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string }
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

// Same transaction preamble PostgREST v14 uses for a Data API insert:
// connect as authenticator, SET LOCAL role to the JWT role, and set
// request.jwt.claims. auth.uid() reads that claim. Isolation stays
// READ COMMITTED, which is PostgREST's default for this role.
const asAuthenticated = (userId: string, body: string): string => `
BEGIN;
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET LOCAL ROLE authenticator;
SELECT set_config('search_path', 'public, extensions', true);
SELECT set_config('request.jwt.claims', ${sqlLiteral(JSON.stringify({ sub: userId, role: 'authenticated' }))}, true);
SELECT set_config('role', 'authenticated', true);
${body}
COMMIT;
`

const createUser = async (): Promise<string> => {
  const id = randomUUID()
  const email = `passage-cap-${id}@example.com`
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

const countChunks = async (table: PassageTable, fileId: string): Promise<number> => {
  const result = await psql(
    `SELECT count(*) FROM public.${table.chunks} WHERE file_id = ${sqlLiteral(fileId)}::uuid;`
  )
  if (result.code !== 0) {
    throw new Error(`count failed: ${result.stderr}`)
  }
  return Number(result.stdout.trim())
}

const countFiles = async (table: PassageTable, userId: string): Promise<number> => {
  const result = await psql(
    `SELECT count(*) FROM public.${table.parent} WHERE user_id = ${sqlLiteral(userId)}::uuid;`
  )
  if (result.code !== 0) {
    throw new Error(`file count failed: ${result.stderr}`)
  }
  return Number(result.stdout.trim())
}

const insertFile = (table: PassageTable, userId: string, fileId: string, fileName: string): string => `
INSERT INTO public.${table.parent} (file_id, user_id, document_type, file_name, file_size)
VALUES (${sqlLiteral(fileId)}::uuid, ${sqlLiteral(userId)}::uuid, ${sqlLiteral(table.documentType)}, ${sqlLiteral(fileName)}, 32);
`

const insertChunks = (table: PassageTable, fileId: string, textSql: string, rows: number): string => `
INSERT INTO public.${table.chunks} (file_id, vector, chunk_text)
SELECT ${sqlLiteral(fileId)}::uuid, ${ZERO_VECTOR}, ${textSql}
FROM generate_series(1, ${rows}) g;
`

describe('passage chunk inserts are capped per file', () => {
  const userIds: string[] = []

  afterAll(async () => {
    for (const id of userIds) {
      await deleteUser(id)
    }
  })

  for (const table of PASSAGE_TABLES) {
    it(`should store a ${table.label} chunk at the length cap and its generated search vector`, async () => {
      const userId = await createUser()
      userIds.push(userId)
      const fileId = randomUUID()
      const inserted = await psql(
        asAuthenticated(
          userId,
          `
${insertFile(table, userId, fileId, 'legal.txt')}
INSERT INTO public.${table.chunks} (file_id, vector, chunk_text)
VALUES (
  ${sqlLiteral(fileId)}::uuid,
  ${ZERO_VECTOR},
  rpad('nfrchunkprobe ', ${PASSAGE_CHUNK_MAX_CHARS}, 'x')
);
`
        )
      )
      expect(inserted.code).toBe(0)
      expect(await countFiles(table, userId)).toBe(1)
      expect(await countChunks(table, fileId)).toBe(1)

      const stored = await psql(`
SELECT char_length(chunk_text) || '|' || (chunk_tsv IS NOT NULL AND length(chunk_tsv::text) > 0)
FROM public.${table.chunks}
WHERE file_id = ${sqlLiteral(fileId)}::uuid;
`)
      expect(stored.code).toBe(0)
      expect(stored.stdout.trim()).toBe(`${PASSAGE_CHUNK_MAX_CHARS}|true`)

      const indexed = await psql(`
SELECT count(*) FROM pg_indexes
WHERE schemaname = 'public' AND indexname = ${sqlLiteral(table.tsvIndex)};
`)
      expect(indexed.stdout.trim()).toBe('1')
      const found = await psql(`
SELECT count(*) FROM public.${table.chunks}
WHERE file_id = ${sqlLiteral(fileId)}::uuid
  AND chunk_tsv @@ plainto_tsquery('english', 'nfrchunkprobe');
`)
      expect(found.stdout.trim()).toBe('1')
    })

    it(`should reject a ${table.label} chunk longer than the length cap and leave no row`, async () => {
      const userId = await createUser()
      userIds.push(userId)
      const fileId = randomUUID()
      const opened = await psql(asAuthenticated(userId, insertFile(table, userId, fileId, 'short.txt')))
      expect(opened.code).toBe(0)

      const oneOver = await psql(
        asAuthenticated(
          userId,
          `
INSERT INTO public.${table.chunks} (file_id, vector, chunk_text)
VALUES (
  ${sqlLiteral(fileId)}::uuid,
  ${ZERO_VECTOR},
  rpad('nfrchunkreject ', ${PASSAGE_CHUNK_MAX_CHARS + 1}, 'y')
);
`
        )
      )
      expect(oneOver.code).not.toBe(0)
      expect(oneOver.stderr).toMatch(/Passage chunk exceeds 1000 characters/i)
      expect(await countChunks(table, fileId)).toBe(0)

      const huge = await psql(
        asAuthenticated(
          userId,
          `
INSERT INTO public.${table.chunks} (file_id, vector, chunk_text)
VALUES (
  ${sqlLiteral(fileId)}::uuid,
  ${ZERO_VECTOR},
  rpad('diskfill ', ${OVERSIZED_CHARS}, 'z')
);
`
        )
      )
      expect(huge.code).not.toBe(0)
      expect(huge.stderr).toMatch(/Passage chunk exceeds 1000 characters/i)
      expect(await countChunks(table, fileId)).toBe(0)
      const leaked = await psql(`
SELECT count(*) FROM public.${table.chunks}
WHERE chunk_text LIKE '%diskfill%' OR chunk_tsv @@ plainto_tsquery('english', 'diskfill');
`)
      expect(leaked.stdout.trim()).toBe('0')
      expect(await countFiles(table, userId)).toBeLessThan(table.fileCap)
    })

    it(`should reject a ${table.label} statement that inserts more chunks than the per-file cap`, async () => {
      const userId = await createUser()
      userIds.push(userId)
      const fileId = randomUUID()
      const opened = await psql(asAuthenticated(userId, insertFile(table, userId, fileId, 'flood.txt')))
      expect(opened.code).toBe(0)
      const flooded = await psql(
        asAuthenticated(userId, insertChunks(table, fileId, `'chunk ' || g`, PASSAGE_CHUNKS_PER_FILE + 1))
      )
      expect(flooded.code).not.toBe(0)
      expect(flooded.stderr).toMatch(/Passage cap of 20000 chunks per file reached/i)
      expect(await countChunks(table, fileId)).toBe(0)
      expect(await countFiles(table, userId)).toBe(1)
    }, 120_000)

    it(`should keep a ${table.label} file at the chunk cap and still allow another file`, async () => {
      const userId = await createUser()
      userIds.push(userId)
      const fullFile = randomUUID()
      const otherFile = randomUUID()
      const seeded = await psql(
        asAuthenticated(
          userId,
          `
${insertFile(table, userId, fullFile, 'full.txt')}
${insertFile(table, userId, otherFile, 'other.txt')}
${insertChunks(table, fullFile, `'kept ' || g`, PASSAGE_CHUNKS_PER_FILE)}
`
        )
      )
      expect(seeded.code).toBe(0)
      expect(await countChunks(table, fullFile)).toBe(PASSAGE_CHUNKS_PER_FILE)
      expect(await countFiles(table, userId)).toBe(2)
      expect(await countFiles(table, userId)).toBeLessThan(table.fileCap)

      const extra = await psql(
        asAuthenticated(
          userId,
          insertChunks(table, fullFile, `'overflow ' || g`, 1)
        )
      )
      expect(extra.code).not.toBe(0)
      expect(extra.stderr).toMatch(/Passage cap of 20000 chunks per file reached/i)
      expect(await countChunks(table, fullFile)).toBe(PASSAGE_CHUNKS_PER_FILE)

      const other = await psql(
        asAuthenticated(
          userId,
          insertChunks(table, otherFile, `'sibling ' || g`, 1)
        )
      )
      expect(other.code).toBe(0)
      expect(await countChunks(table, otherFile)).toBe(1)
      expect(await countChunks(table, fullFile)).toBe(PASSAGE_CHUNKS_PER_FILE)
    }, 120_000)

    it(`should not let an update grow a ${table.label} chunk past the length cap`, async () => {
      const userId = await createUser()
      userIds.push(userId)
      const fileId = randomUUID()
      const inserted = await psql(
        asAuthenticated(
          userId,
          `
${insertFile(table, userId, fileId, 'edit.txt')}
INSERT INTO public.${table.chunks} (file_id, vector, chunk_text)
VALUES (${sqlLiteral(fileId)}::uuid, ${ZERO_VECTOR}, 'short legal chunk');
`
        )
      )
      expect(inserted.code).toBe(0)

      const updated = await psql(
        asAuthenticated(
          userId,
          `
UPDATE public.${table.chunks}
SET chunk_text = rpad('grown ', ${OVERSIZED_CHARS}, 'q')
WHERE file_id = ${sqlLiteral(fileId)}::uuid;
`
        )
      )
      const length = await psql(
        `SELECT coalesce(max(char_length(chunk_text)), 0) FROM public.${table.chunks} WHERE file_id = ${sqlLiteral(fileId)}::uuid;`
      )
      expect(length.stdout.trim()).toBe(String('short legal chunk'.length))
      if (updated.code !== 0) {
        expect(updated.stderr).toMatch(/Passage chunk exceeds 1000 characters/i)
      }
    })

    it(`should keep concurrent ${table.label} chunk inserts from crossing the per-file cap`, async () => {
      const userId = await createUser()
      userIds.push(userId)
      const fileId = randomUUID()
      const seeded = await psql(
        asAuthenticated(
          userId,
          `
${insertFile(table, userId, fileId, 'race.txt')}
${insertChunks(table, fileId, `'seed ' || g`, PASSAGE_CHUNKS_PER_FILE - 1)}
`
        )
      )
      expect(seeded.code).toBe(0)
      expect(await countChunks(table, fileId)).toBe(PASSAGE_CHUNKS_PER_FILE - 1)

      const race = [0, 1].map((index) =>
        psql(
          asAuthenticated(
            userId,
            `
INSERT INTO public.${table.chunks} (file_id, vector, chunk_text)
VALUES (${sqlLiteral(fileId)}::uuid, ${ZERO_VECTOR}, ${sqlLiteral(`race-${index}`)});
SELECT pg_sleep(${UNCOMMITTED_HOLD_SECONDS});
`
          )
        )
      )
      const results = await Promise.all(race)
      const committed = results.filter((result) => result.code === 0).length
      const rowCount = await countChunks(table, fileId)
      expect(rowCount).toBe(PASSAGE_CHUNKS_PER_FILE - 1 + committed)
      expect(rowCount).toBe(PASSAGE_CHUNKS_PER_FILE)
      expect(committed).toBe(1)
      const rejected = results.find((result) => result.code !== 0)
      expect(rejected?.stderr).toMatch(/Passage cap of 20000 chunks per file reached/i)
    }, 120_000)
  }
})

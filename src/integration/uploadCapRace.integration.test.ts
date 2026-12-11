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

const EXAMPLE_CAP = 10
const REFERENCE_CAP = 500
const PARALLEL_INSERTS = 12
// Held after the INSERT returns and before COMMIT, so every racer's
// before-insert count runs while the others' rows are still uncommitted.
const UNCOMMITTED_HOLD_SECONDS = '0.4'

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
  const directory = await mkdtemp(join(tmpdir(), 'cap-race-'))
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
      timeout: 25_000,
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

const createUser = async (): Promise<string> => {
  const id = randomUUID()
  const email = `cap-race-${id}@example.com`
  const created = await psql(
    `INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES (${sqlLiteral(id)}::uuid, ${sqlLiteral(email)}, '{}'::jsonb);`
  )
  if (created.code !== 0) {
    throw new Error(`could not create auth user (${created.code}): ${created.stderr || created.stdout}`)
  }
  return id
}

const deleteUser = async (id: string): Promise<void> => {
  await psql(
    `DELETE FROM storage.objects WHERE name LIKE ${sqlLiteral(`${id}/%`)}; DELETE FROM auth.users WHERE id = ${sqlLiteral(id)}::uuid;`
  )
}

const countRows = async (table: '"references"' | 'examples', userId: string): Promise<number> => {
  const result = await psql(
    `SELECT count(*) FROM public.${table} WHERE user_id = ${sqlLiteral(userId)}::uuid;`
  )
  if (result.code !== 0) {
    throw new Error(`count failed: ${result.stderr}`)
  }
  return Number(result.stdout.trim())
}

// One transaction per connection, matching a PostgREST insert: set the JWT
// claims and role, then INSERT. The sleep is inside the open transaction so
// the before-insert counts overlap. A lock that is not held until commit
// still lets every insert observe the pre-race total.
const insertOne = (
  table: '"references"' | 'examples',
  documentType: 'reference' | 'example',
  userId: string,
  fileName: string
): Promise<PsqlResult> => {
  const fileId = randomUUID()
  const sql = `
BEGIN;
SELECT set_config('request.jwt.claims', ${sqlLiteral(JSON.stringify({ sub: userId, role: 'authenticated' }))}, true);
SELECT set_config('role', 'authenticated', true);
INSERT INTO public.${table} (file_id, user_id, document_type, file_name, file_size)
VALUES (${sqlLiteral(fileId)}::uuid, ${sqlLiteral(userId)}::uuid, ${sqlLiteral(documentType)}, ${sqlLiteral(fileName)}, 128);
SELECT pg_sleep(${UNCOMMITTED_HOLD_SECONDS});
COMMIT;
`
  return psql(sql)
}

const pairStorageObjects = async (
  bucket: 'references' | 'examples',
  table: '"references"' | 'examples',
  userId: string
): Promise<number> => {
  const inserted = await psql(`
BEGIN;
SELECT set_config('request.jwt.claims', ${sqlLiteral(JSON.stringify({ sub: userId, role: 'authenticated' }))}, true);
SELECT set_config('role', 'authenticated', true);
INSERT INTO storage.objects (bucket_id, name)
SELECT ${sqlLiteral(bucket)}, user_id::text || '/' || file_id::text
FROM public.${table}
WHERE user_id = ${sqlLiteral(userId)}::uuid;
COMMIT;
`)
  if (inserted.code !== 0) {
    throw new Error(`storage insert failed: ${inserted.stderr}`)
  }
  const counted = await psql(
    `SELECT count(*) FROM storage.objects WHERE bucket_id = ${sqlLiteral(bucket)} AND name LIKE ${sqlLiteral(`${userId}/%`)};`
  )
  if (counted.code !== 0) {
    throw new Error(`storage count failed: ${counted.stderr}`)
  }
  return Number(counted.stdout.trim())
}

describe('reference and example upload cap under concurrent inserts', () => {
  const userIds: string[] = []

  afterAll(async () => {
    for (const id of userIds) {
      await deleteUser(id)
    }
  })

  it('should keep a single statement from crossing the example cap', async () => {
    const userId = await createUser()
    userIds.push(userId)
    const crossed = await psql(`
BEGIN;
SELECT set_config('request.jwt.claims', ${sqlLiteral(JSON.stringify({ sub: userId, role: 'authenticated' }))}, true);
SELECT set_config('role', 'authenticated', true);
INSERT INTO public.examples (file_id, user_id, document_type, file_name, file_size)
SELECT gen_random_uuid(), ${sqlLiteral(userId)}::uuid, 'example', 'batch-' || g || '.txt', 128
FROM generate_series(1, ${EXAMPLE_CAP + 1}) g;
COMMIT;
`)
    expect(crossed.code).not.toBe(0)
    expect(crossed.stderr).toMatch(/Example cap of 10/i)
    expect(await countRows('examples', userId)).toBe(0)
  })

  it('should keep concurrent example inserts at the per-user cap', async () => {
    const userId = await createUser()
    userIds.push(userId)
    const results = await Promise.all(
      Array.from({ length: PARALLEL_INSERTS }, (_, index) =>
        insertOne('examples', 'example', userId, `race-${index}.txt`)
      )
    )
    const committed = results.filter((result) => result.code === 0).length
    const rowCount = await countRows('examples', userId)
    expect(rowCount).toBe(committed)
    expect(rowCount).toBeLessThanOrEqual(EXAMPLE_CAP)
    expect(rowCount).toBe(EXAMPLE_CAP)

    const stored = await pairStorageObjects('examples', 'examples', userId)
    expect(stored).toBe(rowCount)
    expect(stored).toBeLessThanOrEqual(EXAMPLE_CAP)
  })

  it('should keep concurrent reference inserts at the per-user cap', async () => {
    const userId = await createUser()
    userIds.push(userId)
    const seeded = await psql(`
INSERT INTO public."references" (file_id, user_id, document_type, file_name, file_size)
SELECT gen_random_uuid(), ${sqlLiteral(userId)}::uuid, 'reference', 'seed-' || g || '.txt', 128
FROM generate_series(1, ${REFERENCE_CAP - 1}) g;
`)
    expect(seeded.code).toBe(0)
    expect(await countRows('"references"', userId)).toBe(REFERENCE_CAP - 1)

    const results = await Promise.all(
      Array.from({ length: PARALLEL_INSERTS }, (_, index) =>
        insertOne('"references"', 'reference', userId, `race-${index}.txt`)
      )
    )
    const rowCount = await countRows('"references"', userId)
    const committedDuringRace = results.filter((result) => result.code === 0).length
    expect(rowCount).toBe(REFERENCE_CAP - 1 + committedDuringRace)
    expect(rowCount).toBeLessThanOrEqual(REFERENCE_CAP)
    expect(rowCount).toBe(REFERENCE_CAP)

    const stored = await pairStorageObjects('references', '"references"', userId)
    expect(stored).toBe(rowCount)
    expect(stored).toBeLessThanOrEqual(REFERENCE_CAP)
  })
})

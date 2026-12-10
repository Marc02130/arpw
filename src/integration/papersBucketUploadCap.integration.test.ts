import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)

// enforce_document_object_cap uses 500 for references and 10 for every other
// bucket it is attached to (supabase/migrations/20261203010000_serialize_upload_caps.sql).
const NON_REFERENCE_OBJECT_CAP = 10
const PARALLEL_UPLOADS = NON_REFERENCE_OBJECT_CAP + 2
// Held after the committing insert and before COMMIT so concurrent storage
// uploads overlap inside the open transaction.
const UNCOMMITTED_HOLD_SECONDS = '0.25'

// supabase/cli v2.39.2 internal/start/start.go passes these to storage-api.
// storage-api v1.26.4 getStandardMaxFileSizeLimit then keeps the minimum of
// this global limit, UPLOAD_FILE_SIZE_LIMIT_STANDARD, and the bucket column.
const UPLOAD_FILE_SIZE_LIMIT = 52_428_800_000
const UPLOAD_FILE_SIZE_LIMIT_STANDARD = 5_242_880_000

const DATABASE = 'arpw_papers_cap'

type PsqlResult = { code: number; stdout: string; stderr: string }

const sqlLiteral = (value: string): string => `'${value.replace(/'/g, "''")}'`

const psql = async (sql: string, database = DATABASE): Promise<PsqlResult> => {
  const directory = await mkdtemp(join(tmpdir(), 'papers-cap-'))
  await chmod(directory, 0o755)
  const script = join(directory, 'statement.sql')
  await writeFile(script, sql, { mode: 0o644 })
  try {
    const { stdout, stderr } = await execFileAsync(
      'sudo',
      ['-n', '-u', 'postgres', 'psql', '-d', database, '-v', 'ON_ERROR_STOP=1', '-tA', '-f', script],
      { encoding: 'utf8', timeout: 20_000 }
    )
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

const psqlOrThrow = async (sql: string, database = DATABASE): Promise<string> => {
  const result = await psql(sql, database)
  if (result.code !== 0) {
    throw new Error(`psql failed (${result.code}): ${result.stderr || result.stdout}`)
  }
  return result.stdout
}

// Refusal the storage API returns to the caller: RLS on the authenticated
// probe (SQLSTATE 42501) or the cap trigger (P0001). Any other error is an
// infrastructure failure and must not look like a fix.
const isUploadRefusal = (result: PsqlResult): boolean =>
  /row-level security|row violates row-level security policy|Storage cap of|42501|P0001/i.test(
    `${result.stderr}\n${result.stdout}`
  )

const assertRefusal = (result: PsqlResult): void => {
  if (result.code === 0 || !isUploadRefusal(result)) {
    throw new Error(
      `expected the storage upload to be refused, got (${result.code}): ${result.stderr || result.stdout}`
    )
  }
}

// storage-api v1.26.4 TenantConnection.setScope sets these, then createObject
// inserts and testPermission rolls the transaction back. auth.uid() in
// supabase/postgres 17.4.1.074 reads request.jwt.claim.sub.
const probeInsert = (userId: string, bucket: string, name: string): Promise<PsqlResult> => {
  const claims = JSON.stringify({ sub: userId, role: 'authenticated' })
  return psql(`
BEGIN;
SELECT set_config('request.jwt.claim.sub', ${sqlLiteral(userId)}, true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SELECT set_config('request.jwt.claims', ${sqlLiteral(claims)}, true);
SELECT set_config('role', 'authenticated', true);
INSERT INTO storage.objects (bucket_id, name, owner)
VALUES (${sqlLiteral(bucket)}, ${sqlLiteral(name)}, ${sqlLiteral(userId)}::uuid);
ROLLBACK;
`)
}

// completeUpload commits with asSuperUser(), whose role is service_role
// (DB_SERVICE_ROLE default) and BYPASSRLS. The statement shape is upsertObject:
// INSERT ... ON CONFLICT (name, bucket_id) DO UPDATE.
const commitUpsert = (
  userId: string,
  bucket: string,
  name: string,
  holdSeconds?: string
): Promise<PsqlResult> => {
  const claims = JSON.stringify({ role: 'service_role' })
  const hold = holdSeconds ? `SELECT pg_sleep(${holdSeconds});` : ''
  return psql(`
BEGIN;
SELECT set_config('request.jwt.claim.role', 'service_role', true);
SELECT set_config('request.jwt.claims', ${sqlLiteral(claims)}, true);
SELECT set_config('role', 'service_role', true);
INSERT INTO storage.objects (bucket_id, name, owner)
VALUES (${sqlLiteral(bucket)}, ${sqlLiteral(name)}, ${sqlLiteral(userId)}::uuid)
ON CONFLICT (bucket_id, name) DO UPDATE
SET owner = EXCLUDED.owner;
${hold}
COMMIT;
`)
}

// One storage upload: authenticated probe, and only if that insert is allowed,
// the service_role upsert that actually commits. A refused probe must not
// leave a row (the probe transaction rolls back, and the commit is skipped).
const uploadObject = async (
  userId: string,
  bucket: 'papers' | 'examples',
  name: string,
  holdSeconds?: string
): Promise<'committed' | 'refused'> => {
  const probe = await probeInsert(userId, bucket, name)
  if (probe.code !== 0) {
    assertRefusal(probe)
    return 'refused'
  }
  const committed = await commitUpsert(userId, bucket, name, holdSeconds)
  if (committed.code !== 0) {
    assertRefusal(committed)
    return 'refused'
  }
  return 'committed'
}

const uploadMany = async (
  userId: string,
  bucket: 'papers' | 'examples',
  count: number
): Promise<Array<'committed' | 'refused'>> => {
  const results: Array<'committed' | 'refused'> = []
  for (let remaining = count; remaining > 0; remaining -= 1) {
    results.push(await uploadObject(userId, bucket, `${userId}/${randomUUID()}`))
  }
  return results
}

const countObjects = async (bucket: string, userId: string): Promise<number> => {
  const stdout = await psqlOrThrow(
    `SELECT count(*) FROM storage.objects WHERE bucket_id = ${sqlLiteral(bucket)} AND name LIKE ${sqlLiteral(`${userId}/%`)};`
  )
  return Number(stdout.trim())
}

const standardUploadByteLimit = (bucketLimit: number): number => {
  let limit = UPLOAD_FILE_SIZE_LIMIT
  if (typeof bucketLimit === 'number') {
    limit = Math.min(bucketLimit, limit)
  }
  if (UPLOAD_FILE_SIZE_LIMIT_STANDARD > 0) {
    limit = Math.min(UPLOAD_FILE_SIZE_LIMIT_STANDARD, limit)
  }
  return limit
}

const bucketInsertFromInit = (): string => {
  const initSql = readFileSync(
    join(process.cwd(), 'supabase/migrations/20260906133100_init.sql'),
    'utf8'
  )
  const marker = 'INSERT INTO storage.buckets (id, name, public, file_size_limit)'
  const start = initSql.indexOf(marker)
  const ending = 'ON CONFLICT (id) DO NOTHING;'
  const end = initSql.indexOf(ending, start)
  if (start < 0 || end < 0) {
    throw new Error('storage bucket insert is missing from the init migration')
  }
  return initSql.slice(start, end + ending.length)
}

const migrationFiles = (): string[] => {
  const directory = join(process.cwd(), 'supabase/migrations')
  const required = [
    '20260907150000_storage_object_rls.sql',
    '20261203010000_serialize_upload_caps.sql',
  ]
  // Later migrations include unrelated table changes this storage stub cannot
  // apply. Keep the ones that install or extend the storage object cap.
  const later = readdirSync(directory)
    .filter((name) => name > '20261203010000_serialize_upload_caps.sql' && name.endsWith('.sql'))
    .filter((name) => {
      const sql = readFileSync(join(directory, name), 'utf8')
      return sql.includes('document_object_cap')
    })
    .sort()
  return [...required, ...later].map((name) => join(directory, name))
}

// Roles, auth.uid(), and storage tables the product migrations expect.
// Schema behavior is taken from storage-api v1.26.4 migrations/tenant/0002,
// 0008, 0013, 0014, and 0016, and from auth.uid() in supabase/postgres
// 17.4.1.074 migrations/schema-17.sql. The policies and cap trigger are not
// copied here; they are applied from this repo's migration files.
const bootstrapSql = `
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_storage_admin') THEN
    CREATE ROLE supabase_storage_admin NOINHERIT CREATEROLE LOGIN NOREPLICATION;
  END IF;
END $$;

ALTER ROLE service_role BYPASSRLS;

CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS storage;

CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE
AS $$
  SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;

CREATE TABLE IF NOT EXISTS storage.buckets (
  id text PRIMARY KEY,
  name text NOT NULL,
  owner uuid,
  public boolean DEFAULT false,
  file_size_limit bigint,
  allowed_mime_types text[],
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS storage.objects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_id text REFERENCES storage.buckets (id),
  name text,
  owner uuid,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  last_accessed_at timestamptz DEFAULT now(),
  metadata jsonb,
  version text,
  owner_id text
);

CREATE UNIQUE INDEX IF NOT EXISTS bucketid_objname ON storage.objects (bucket_id, name);

ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
ALTER TABLE storage.objects OWNER TO supabase_storage_admin;
ALTER TABLE storage.buckets OWNER TO supabase_storage_admin;

-- storage-api v1.26.4 migrations/tenant/0002 grants the storage admin (the
-- table owner, which PostgreSQL uses for the foreign-key check) full rights
-- on the schema. authenticated and service_role are the roles setScope uses.
GRANT ALL PRIVILEGES ON SCHEMA storage TO supabase_storage_admin;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA storage TO supabase_storage_admin;
GRANT USAGE ON SCHEMA storage, auth TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO authenticated, service_role;
GRANT SELECT ON storage.buckets TO authenticated, service_role;
`

describe('papers bucket upload cap', () => {
  beforeAll(async () => {
    await psqlOrThrow(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${sqlLiteral(DATABASE)} AND pid <> pg_backend_pid();
       DROP DATABASE IF EXISTS ${DATABASE};
       CREATE DATABASE ${DATABASE};`,
      'postgres'
    )
    await psqlOrThrow(bootstrapSql)
    await psqlOrThrow(bucketInsertFromInit())
    for (const file of migrationFiles()) {
      await psqlOrThrow(readFileSync(file, 'utf8'))
    }
  })

  afterAll(async () => {
    await psql(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${sqlLiteral(DATABASE)} AND pid <> pg_backend_pid();
       DROP DATABASE IF EXISTS ${DATABASE};`,
      'postgres'
    )
  })

  it('should keep the papers per-object byte limit at the bucket column', async () => {
    const stdout = await psqlOrThrow(
      `SELECT file_size_limit FROM storage.buckets WHERE id = 'papers';`
    )
    const bucketLimit = Number(stdout.trim())
    const accepted = standardUploadByteLimit(bucketLimit)
    expect(bucketLimit).toBe(10_485_760)
    expect(accepted).toBe(10_485_760)
    expect(10_485_760 <= accepted).toBe(true)
    expect(10_485_761 > accepted).toBe(true)
  })

  it('should keep example uploads at the per-user cap on the storage upload sequence', async () => {
    const userId = randomUUID()
    const results = await uploadMany(userId, 'examples', NON_REFERENCE_OBJECT_CAP + 1)
    const committed = results.filter((result) => result === 'committed').length
    expect(committed).toBe(await countObjects('examples', userId))
    expect(committed).toBe(NON_REFERENCE_OBJECT_CAP)
  })

  it('should refuse papers uploads past the non-reference cap or refuse the bucket', async () => {
    const userId = randomUUID()
    const results = await uploadMany(userId, 'papers', NON_REFERENCE_OBJECT_CAP + 1)
    const committed = results.filter((result) => result === 'committed').length
    const stored = await countObjects('papers', userId)
    expect(stored).toBe(committed)
    expect(stored).toBeLessThanOrEqual(NON_REFERENCE_OBJECT_CAP)
  })

  it('should keep concurrent papers uploads within the non-reference cap', async () => {
    const userId = randomUUID()
    const results = await Promise.all(
      Array.from({ length: PARALLEL_UPLOADS }, () =>
        uploadObject(userId, 'papers', `${userId}/${randomUUID()}`, UNCOMMITTED_HOLD_SECONDS)
      )
    )
    const committed = results.filter((result) => result === 'committed').length
    const stored = await countObjects('papers', userId)
    expect(stored).toBe(committed)
    expect(stored).toBeLessThanOrEqual(NON_REFERENCE_OBJECT_CAP)
  })

  it('should not commit a papers object under another user prefix', async () => {
    const attacker = randomUUID()
    const victim = randomUUID()
    const name = `${victim}/${randomUUID()}`
    const probe = await probeInsert(attacker, 'papers', name)
    expect(probe.code).not.toBe(0)
    assertRefusal(probe)
    expect(await countObjects('papers', victim)).toBe(0)
    expect(await countObjects('papers', attacker)).toBe(0)
  })
})

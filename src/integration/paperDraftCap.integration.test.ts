import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)

// Caps the data API must enforce on public.user_papers. Authenticated
// inserts and updates reach this table with no length check: PostgREST sets
// the role and JWT claims, then inserts the body as given. createDraftPaper,
// createRegenerateDraft, updatePaperConfig, and saveGeneratedDraft all write
// that same table. generate_outline and generate_paper write outline and
// content through it too; those edge calls are not invoked here.
const PAPER_ROW_CAP = 100
const PAPER_TITLE_MAX = 500
const PAPER_CONTENT_MAX = 500_000
const PAPER_OUTLINE_MAX = 100_000
const PAPER_RESEARCH_PROMPT_MAX = 20_000
const PAPER_SECTION_MAX = 200
const PAPER_SECTION_COUNT_MAX = 30
const PAPER_ATTRIBUTION_MAX = 200_000
const MULTI_MEGABYTE = 2_000_000
const PARALLEL_INSERTS = 12
const UNCOMMITTED_HOLD_SECONDS = '0.4'

type PsqlResult = { code: number; stdout: string; stderr: string }

const useLocalPsql = (): boolean => {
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

const local = useLocalPsql()

const psql = async (sql: string): Promise<PsqlResult> => {
  const database = process.env.PGDATABASE ?? 'postgres'
  const directory = await mkdtemp(join(tmpdir(), 'paper-cap-'))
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

const createUser = async (): Promise<string> => {
  const id = randomUUID()
  const email = `paper-cap-${id}@example.com`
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

// Same transaction shape as a PostgREST write: search_path, the authenticated
// role's statement_timeout, SET LOCAL role, then the JWT claims used by auth.uid().
const asUser = (userId: string, statement: string, begin = 'BEGIN'): Promise<PsqlResult> => {
  const claims = JSON.stringify({ sub: userId, role: 'authenticated' })
  const sql = `
${begin};
SELECT set_config('search_path', 'public, extensions', true);
SELECT set_config('statement_timeout', '8s', true);
SELECT set_config('role', 'authenticated', true);
SELECT set_config('request.jwt.claims', ${sqlLiteral(claims)}, true);
${statement}
COMMIT;
`
  return psql(sql)
}

const countPapers = async (userId: string): Promise<number> => {
  const result = await psql(
    `SELECT count(*) FROM public.user_papers WHERE user_id = ${sqlLiteral(userId)}::uuid;`
  )
  if (result.code !== 0) throw new Error(`count failed: ${result.stderr}`)
  return Number(result.stdout.trim())
}

const paperField = async (userId: string, expression: string): Promise<string> => {
  const result = await psql(
    `SELECT coalesce((SELECT ${expression}::text FROM public.user_papers WHERE user_id = ${sqlLiteral(userId)}::uuid LIMIT 1), '');`
  )
  if (result.code !== 0) throw new Error(`read failed: ${result.stderr}`)
  return result.stdout.trim()
}

const insertPaper = (
  userId: string,
  fields: {
    title: string
    content?: string
    sections?: string
    researchPrompt?: string
    outline?: string
    attribution?: string
  }
): string => {
  const content = fields.content ?? `''`
  const sections = fields.sections ?? `ARRAY['Abstract']::text[]`
  const researchPrompt = fields.researchPrompt ?? `''`
  const outline = fields.outline ?? `''`
  const attribution = fields.attribution ?? `'[]'::jsonb`
  return `
INSERT INTO public.user_papers (
  user_id, title, content, sections, paper_type, citation_style, output_format,
  research_prompt, outline, attribution
) VALUES (
  ${sqlLiteral(userId)}::uuid,
  ${fields.title},
  ${content},
  ${sections},
  'Empirical Study',
  'APA',
  'markdown',
  ${researchPrompt},
  ${outline},
  ${attribution}
);`
}

const repeated = (char: string, length: number): string => `repeat(${sqlLiteral(char)}, ${length})`

describe('paper draft size and row caps', () => {
  const userIds: string[] = []

  afterAll(async () => {
    for (const id of userIds) {
      await deleteUser(id)
    }
  })

  it('should store a normal draft for the signed-in account', async () => {
    const userId = await createUser()
    userIds.push(userId)
    const inserted = await asUser(
      userId,
      insertPaper(userId, { title: sqlLiteral('Citation overlap') })
    )
    expect(inserted.code).toBe(0)
    expect(await countPapers(userId)).toBe(1)
    expect(await paperField(userId, 'title')).toBe('Citation overlap')
  })

  it('should keep a body at the content cap', async () => {
    const userId = await createUser()
    userIds.push(userId)
    const inserted = await asUser(
      userId,
      insertPaper(userId, {
        title: sqlLiteral('at content cap'),
        content: repeated('A', PAPER_CONTENT_MAX),
      })
    )
    expect(inserted.code).toBe(0)
    expect(await paperField(userId, 'char_length(content)')).toBe(String(PAPER_CONTENT_MAX))
  })

  it('should reject a body one character over the cap and store nothing', async () => {
    const userId = await createUser()
    userIds.push(userId)
    const inserted = await asUser(
      userId,
      insertPaper(userId, {
        title: sqlLiteral('over content cap'),
        content: repeated('A', PAPER_CONTENT_MAX + 1),
      })
    )
    expect(inserted.code).not.toBe(0)
    expect(await countPapers(userId)).toBe(0)
  })

  it('should reject a multi-megabyte paper body and store nothing', async () => {
    const userId = await createUser()
    userIds.push(userId)
    const inserted = await asUser(
      userId,
      insertPaper(userId, {
        title: sqlLiteral('multi megabyte body'),
        content: repeated('B', MULTI_MEGABYTE),
      })
    )
    expect(inserted.code).not.toBe(0)
    expect(await countPapers(userId)).toBe(0)
  })

  it('should reject a title over the cap and store nothing', async () => {
    const userId = await createUser()
    userIds.push(userId)
    const inserted = await asUser(
      userId,
      insertPaper(userId, { title: repeated('T', PAPER_TITLE_MAX + 1) })
    )
    expect(inserted.code).not.toBe(0)
    expect(await countPapers(userId)).toBe(0)
  })

  it('should keep a title at the cap', async () => {
    const userId = await createUser()
    userIds.push(userId)
    const inserted = await asUser(
      userId,
      insertPaper(userId, { title: repeated('T', PAPER_TITLE_MAX) })
    )
    expect(inserted.code).toBe(0)
    expect(await paperField(userId, 'char_length(title)')).toBe(String(PAPER_TITLE_MAX))
  })

  it('should reject an oversized outline, research prompt, and section list on update', async () => {
    const userId = await createUser()
    userIds.push(userId)
    const created = await asUser(
      userId,
      insertPaper(userId, {
        title: sqlLiteral('config'),
        researchPrompt: sqlLiteral('short prompt'),
        outline: sqlLiteral('## Introduction'),
        sections: `ARRAY['Abstract','Introduction']::text[]`,
      })
    )
    expect(created.code).toBe(0)

    const outline = await asUser(
      userId,
      `UPDATE public.user_papers SET outline = ${repeated('O', PAPER_OUTLINE_MAX + 1)} WHERE user_id = ${sqlLiteral(userId)}::uuid;`
    )
    expect(outline.code).not.toBe(0)
    expect(await paperField(userId, 'outline')).toBe('## Introduction')

    const prompt = await asUser(
      userId,
      `UPDATE public.user_papers SET research_prompt = ${repeated('R', PAPER_RESEARCH_PROMPT_MAX + 1)} WHERE user_id = ${sqlLiteral(userId)}::uuid;`
    )
    expect(prompt.code).not.toBe(0)
    expect(await paperField(userId, 'research_prompt')).toBe('short prompt')

    const sections = await asUser(
      userId,
      `UPDATE public.user_papers SET sections = ARRAY[${repeated('S', PAPER_SECTION_MAX + 1)}] WHERE user_id = ${sqlLiteral(userId)}::uuid;`
    )
    expect(sections.code).not.toBe(0)
    expect(await paperField(userId, 'sections::text')).toBe('{Abstract,Introduction}')

    const tooMany = await asUser(
      userId,
      `UPDATE public.user_papers SET sections = ARRAY(SELECT 'Section ' || g FROM generate_series(1, ${PAPER_SECTION_COUNT_MAX + 1}) g) WHERE user_id = ${sqlLiteral(userId)}::uuid;`
    )
    expect(tooMany.code).not.toBe(0)
    expect(await paperField(userId, 'cardinality(sections)')).toBe('2')
  })

  it('should reject a multi-megabyte outline, research prompt, and section on update', async () => {
    const userId = await createUser()
    userIds.push(userId)
    const created = await asUser(userId, insertPaper(userId, { title: sqlLiteral('huge config') }))
    expect(created.code).toBe(0)

    const outline = await asUser(
      userId,
      `UPDATE public.user_papers SET outline = ${repeated('O', MULTI_MEGABYTE)} WHERE user_id = ${sqlLiteral(userId)}::uuid;`
    )
    expect(outline.code).not.toBe(0)
    expect(await paperField(userId, 'char_length(outline)')).toBe('0')

    const prompt = await asUser(
      userId,
      `UPDATE public.user_papers SET research_prompt = ${repeated('R', MULTI_MEGABYTE)} WHERE user_id = ${sqlLiteral(userId)}::uuid;`
    )
    expect(prompt.code).not.toBe(0)
    expect(await paperField(userId, 'char_length(research_prompt)')).toBe('0')

    const sections = await asUser(
      userId,
      `UPDATE public.user_papers SET sections = ARRAY[${repeated('S', MULTI_MEGABYTE)}] WHERE user_id = ${sqlLiteral(userId)}::uuid;`
    )
    expect(sections.code).not.toBe(0)
    expect(await paperField(userId, 'char_length(sections[1])')).toBe(String('Abstract'.length))
  })

  it('should reject an oversized body and attribution on update and keep the saved draft', async () => {
    const userId = await createUser()
    userIds.push(userId)
    const created = await asUser(
      userId,
      insertPaper(userId, {
        title: sqlLiteral('generated'),
        content: sqlLiteral('## Abstract\n\nShort draft.'),
        attribution: `'[{"uncited":false}]'::jsonb`,
      })
    )
    expect(created.code).toBe(0)

    const content = await asUser(
      userId,
      `UPDATE public.user_papers SET content = ${repeated('C', PAPER_CONTENT_MAX + 1)} WHERE user_id = ${sqlLiteral(userId)}::uuid;`
    )
    expect(content.code).not.toBe(0)
    expect(await paperField(userId, 'content')).toBe('## Abstract\n\nShort draft.')

    const attribution = await asUser(
      userId,
      `UPDATE public.user_papers SET attribution = to_jsonb(${repeated('A', PAPER_ATTRIBUTION_MAX)}) WHERE user_id = ${sqlLiteral(userId)}::uuid;`
    )
    expect(attribution.code).not.toBe(0)
    expect(await paperField(userId, 'attribution::text')).toBe('[{"uncited": false}]')

    const hugeAttribution = await asUser(
      userId,
      `UPDATE public.user_papers SET attribution = to_jsonb(${repeated('A', MULTI_MEGABYTE)}) WHERE user_id = ${sqlLiteral(userId)}::uuid;`
    )
    expect(hugeAttribution.code).not.toBe(0)
    expect(await paperField(userId, 'attribution::text')).toBe('[{"uncited": false}]')
  })

  it('should reject an insert whose outline, prompt, sections, or attribution exceed the cap', async () => {
    const userId = await createUser()
    userIds.push(userId)
    const cases = [
      insertPaper(userId, {
        title: sqlLiteral('outline insert'),
        outline: repeated('O', PAPER_OUTLINE_MAX + 1),
      }),
      insertPaper(userId, {
        title: sqlLiteral('prompt insert'),
        researchPrompt: repeated('R', PAPER_RESEARCH_PROMPT_MAX + 1),
      }),
      insertPaper(userId, {
        title: sqlLiteral('section insert'),
        sections: `ARRAY[${repeated('S', PAPER_SECTION_MAX + 1)}]`,
      }),
      insertPaper(userId, {
        title: sqlLiteral('attribution insert'),
        attribution: `to_jsonb(${repeated('A', PAPER_ATTRIBUTION_MAX)})`,
      }),
    ]
    for (const statement of cases) {
      const inserted = await asUser(userId, statement)
      expect(inserted.code).not.toBe(0)
    }
    expect(await countPapers(userId)).toBe(0)
  })

  it('should store papers up to the per-account cap and reject the next insert', async () => {
    const userId = await createUser()
    userIds.push(userId)
    const seeded = await asUser(
      userId,
      `
INSERT INTO public.user_papers (user_id, title, content, sections, paper_type, citation_style, output_format)
SELECT ${sqlLiteral(userId)}::uuid, 'seed-' || g, '', ARRAY['Abstract'], 'Empirical Study', 'APA', 'markdown'
FROM generate_series(1, ${PAPER_ROW_CAP}) g;`
    )
    expect(seeded.code).toBe(0)
    expect(await countPapers(userId)).toBe(PAPER_ROW_CAP)

    const extra = await asUser(userId, insertPaper(userId, { title: sqlLiteral('one past the cap') }))
    expect(extra.code).not.toBe(0)
    expect(await countPapers(userId)).toBe(PAPER_ROW_CAP)
  })

  it('should keep a single statement from crossing the paper cap', async () => {
    const userId = await createUser()
    userIds.push(userId)
    const crossed = await asUser(
      userId,
      `
INSERT INTO public.user_papers (user_id, title, content, sections, paper_type, citation_style, output_format)
SELECT ${sqlLiteral(userId)}::uuid, 'batch-' || g, '', ARRAY['Abstract'], 'Empirical Study', 'APA', 'markdown'
FROM generate_series(1, ${PAPER_ROW_CAP + 1}) g;`
    )
    expect(crossed.code).not.toBe(0)
    expect(await countPapers(userId)).toBe(0)
  })

  it('should keep concurrent paper inserts at the per-account cap', async () => {
    const userId = await createUser()
    userIds.push(userId)
    const seeded = await asUser(
      userId,
      `
INSERT INTO public.user_papers (user_id, title, content, sections, paper_type, citation_style, output_format)
SELECT ${sqlLiteral(userId)}::uuid, 'seed-' || g, '', ARRAY['Abstract'], 'Empirical Study', 'APA', 'markdown'
FROM generate_series(1, ${PAPER_ROW_CAP - 1}) g;`
    )
    expect(seeded.code).toBe(0)
    expect(await countPapers(userId)).toBe(PAPER_ROW_CAP - 1)

    const results = await Promise.all(
      Array.from({ length: PARALLEL_INSERTS }, (_, index) =>
        asUser(
          userId,
          `
${insertPaper(userId, { title: sqlLiteral(`race-${index}`) })}
SELECT pg_sleep(${UNCOMMITTED_HOLD_SECONDS});`
        )
      )
    )
    const committed = results.filter((result) => result.code === 0).length
    const rowCount = await countPapers(userId)
    expect(rowCount).toBe(PAPER_ROW_CAP - 1 + committed)
    expect(rowCount).toBeLessThanOrEqual(PAPER_ROW_CAP)
    expect(rowCount).toBe(PAPER_ROW_CAP)
  })

  it('should not commit a paper insert in repeatable read', async () => {
    const userId = await createUser()
    userIds.push(userId)
    const inserted = await asUser(
      userId,
      insertPaper(userId, { title: sqlLiteral('repeatable read') }),
      'BEGIN ISOLATION LEVEL REPEATABLE READ'
    )
    expect(inserted.code).not.toBe(0)
    expect(await countPapers(userId)).toBe(0)
  })
})

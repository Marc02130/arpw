import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { hashEmbedding } from '../../supabase/functions/upload_processor/ingest'
import { storageObjectKey } from '../lib/documentStore'
import {
  assertSupabaseUp,
  createConfirmedUser,
  deleteUser,
  ingestFunctionIsUp,
  storageIsUp,
} from './supabaseTest'

const VICTIM_PASSAGE =
  'Victim passage marker stays in the indexed methods section of this owned source document.'
const ATTACK_PASSAGE =
  'Attacker passage marker replaces the indexed methods section of this owned source document.'
const VICTIM_CITATION = 'Victim, A. (2020). Original indexed citation.'
const ATTACK_DOI = '10.1038/171737a0'

type LiveUser = Awaited<ReturnType<typeof createConfirmedUser>>
type LibraryTable = 'references' | 'examples'
type VectorTable = 'reference_vectors' | 'example_vectors'

const storeFor = (documentType: 'reference' | 'example'): {
  table: LibraryTable
  bucket: 'references' | 'examples'
  vectorTable: VectorTable
} =>
  documentType === 'reference'
    ? { table: 'references', bucket: 'references', vectorTable: 'reference_vectors' }
    : { table: 'examples', bucket: 'examples', vectorTable: 'example_vectors' }

const attackText = (documentType: 'reference' | 'example'): string => {
  const body = `Methods\nWe found that ${ATTACK_PASSAGE}`
  if (documentType !== 'reference') return body
  return `${body}\nDOI ${ATTACK_DOI}`
}

/**
 * Signed-in caller uploads `{caller}/{victimFileId}` and asks the ingest worker
 * to process that id. The worker must not delete or replace the other account's
 * passages, citation, or library row, including when the primary key already exists.
 */
const expectForeignIngestRejected = async (
  documentType: 'reference' | 'example',
  victim: LiveUser,
  attacker: LiveUser,
  bystanderFileId: string
): Promise<void> => {
  const store = storeFor(documentType)
  const fileId = randomUUID()
  const victimKey = storageObjectKey(victim.id, fileId)
  const attackerKey = storageObjectKey(attacker.id, fileId)
  const bytes = new TextEncoder().encode(attackText(documentType))
  const fileName = documentType === 'reference' ? 'victim-source.txt' : 'victim-example.txt'

  const metadata: Record<string, unknown> = {
    file_id: fileId,
    user_id: victim.id,
    document_type: documentType,
    file_name: fileName,
    file_size: VICTIM_PASSAGE.length,
  }
  if (documentType === 'reference') metadata.citation_text = VICTIM_CITATION

  const { error: victimRowError } = await victim.client.from(store.table).insert(metadata)
  expect(victimRowError).toBeNull()

  const { error: victimVectorError } = await victim.client.from(store.vectorTable).insert({
    file_id: fileId,
    vector: hashEmbedding(VICTIM_PASSAGE),
    chunk_text: VICTIM_PASSAGE,
    chunk_index: 0,
    section: 'Methods',
    embedding_model: 'hash-384',
    chunk_role: 'finding',
  })
  expect(victimVectorError).toBeNull()

  const { data: hiddenRows, error: hiddenError } = await attacker.client
    .from(store.table)
    .select('file_id')
    .eq('file_id', fileId)
  expect(hiddenError).toBeNull()
  expect(hiddenRows).toEqual([])

  const { error: uploadError } = await attacker.client.storage.from(store.bucket).upload(attackerKey, bytes, {
    contentType: 'text/plain',
    upsert: false,
  })
  expect(uploadError).toBeNull()

  const { data, error: fnError } = await attacker.client.functions.invoke('upload_processor', {
    body: {
      fileId,
      fileName: `attacker-${fileName}`,
      fileSize: bytes.byteLength,
      documentType,
    },
  })

  const { data: chunks, error: chunkError } = await victim.client
    .from(store.vectorTable)
    .select('chunk_text')
    .eq('file_id', fileId)
  expect(chunkError).toBeNull()
  const texts = (chunks ?? []).map((row) => row.chunk_text)
  expect(texts).toContain(VICTIM_PASSAGE)
  expect(texts.some((text) => (text ?? '').includes('Attacker passage marker'))).toBe(false)

  const columns =
    documentType === 'reference' ? 'user_id, file_name, citation_text, bibliographic' : 'user_id, file_name'
  const { data: row, error: rowError } = await victim.client
    .from(store.table)
    .select(columns)
    .eq('file_id', fileId)
    .single()
  expect(rowError).toBeNull()
  const record = row as {
    user_id?: string
    file_name?: string
    citation_text?: string | null
    bibliographic?: unknown
  } | null
  expect(record?.user_id).toBe(victim.id)
  expect(record?.file_name).toBe(fileName)
  if (documentType === 'reference') {
    expect(record?.citation_text).toBe(VICTIM_CITATION)
    expect(record?.bibliographic ?? null).toBeNull()
  }

  const { data: bystander, error: bystanderError } = await victim.client
    .from(store.vectorTable)
    .select('chunk_text')
    .eq('file_id', bystanderFileId)
  expect(bystanderError).toBeNull()
  expect(bystander?.map((item) => item.chunk_text)).toEqual([VICTIM_PASSAGE])

  expect(fnError || data?.success !== true).toBeTruthy()
  expect(data?.success).not.toBe(true)

  await attacker.client.storage.from(store.bucket).remove([attackerKey])
  await victim.client.storage.from(store.bucket).remove([victimKey])
}

describe('upload processor file owner', () => {
  beforeAll(async () => {
    await assertSupabaseUp()
    if (!(await storageIsUp()) || !(await ingestFunctionIsUp())) {
      throw new Error('Storage and upload_processor must be running so this test can reach ingest')
    }
  })

  it('should reindex a file the caller already owns when the library row exists', async () => {
    const owner = await createConfirmedUser('ingest-own')
    const fileId = randomUUID()
    const key = storageObjectKey(owner.id, fileId)
    const bytes = new TextEncoder().encode(`Methods\nWe found that ${VICTIM_PASSAGE}`)
    try {
      const { error: rowError } = await owner.client.from('references').insert({
        file_id: fileId,
        user_id: owner.id,
        document_type: 'reference',
        file_name: 'owned.txt',
        file_size: bytes.byteLength,
      })
      expect(rowError).toBeNull()
      const { error: uploadError } = await owner.client.storage.from('references').upload(key, bytes, {
        contentType: 'text/plain',
        upsert: false,
      })
      expect(uploadError).toBeNull()

      const { data, error } = await owner.client.functions.invoke('upload_processor', {
        body: {
          fileId,
          fileName: 'owned.txt',
          fileSize: bytes.byteLength,
          documentType: 'reference',
        },
      })
      expect(error).toBeNull()
      expect(data).toMatchObject({ success: true, fileId })

      const { data: chunks, error: chunkError } = await owner.client
        .from('reference_vectors')
        .select('chunk_text')
        .eq('file_id', fileId)
      expect(chunkError).toBeNull()
      expect(chunks?.some((row) => (row.chunk_text ?? '').includes('Victim passage marker'))).toBe(true)
    } finally {
      await owner.client.storage.from('references').remove([key])
      await deleteUser(owner.id)
    }
  })

  it('should refuse to replace another account reference passages and citation for a known file id', async () => {
    const victim = await createConfirmedUser('ingest-victim-ref')
    const attacker = await createConfirmedUser('ingest-attacker-ref')
    const bystanderId = randomUUID()
    try {
      const { error: bystanderRow } = await victim.client.from('references').insert({
        file_id: bystanderId,
        user_id: victim.id,
        document_type: 'reference',
        file_name: 'bystander.txt',
        file_size: VICTIM_PASSAGE.length,
        citation_text: VICTIM_CITATION,
      })
      expect(bystanderRow).toBeNull()
      const { error: bystanderVector } = await victim.client.from('reference_vectors').insert({
        file_id: bystanderId,
        vector: hashEmbedding(VICTIM_PASSAGE),
        chunk_text: VICTIM_PASSAGE,
        chunk_index: 0,
        section: 'Methods',
        embedding_model: 'hash-384',
        chunk_role: 'finding',
      })
      expect(bystanderVector).toBeNull()

      await expectForeignIngestRejected('reference', victim, attacker, bystanderId)
    } finally {
      await deleteUser(victim.id)
      await deleteUser(attacker.id)
    }
  })

  it('should refuse to replace another account example passages for a known file id', async () => {
    const victim = await createConfirmedUser('ingest-victim-ex')
    const attacker = await createConfirmedUser('ingest-attacker-ex')
    const bystanderId = randomUUID()
    try {
      const { error: bystanderRow } = await victim.client.from('examples').insert({
        file_id: bystanderId,
        user_id: victim.id,
        document_type: 'example',
        file_name: 'bystander-example.txt',
        file_size: VICTIM_PASSAGE.length,
      })
      expect(bystanderRow).toBeNull()
      const { error: bystanderVector } = await victim.client.from('example_vectors').insert({
        file_id: bystanderId,
        vector: hashEmbedding(VICTIM_PASSAGE),
        chunk_text: VICTIM_PASSAGE,
        chunk_index: 0,
        section: 'Methods',
        embedding_model: 'hash-384',
        chunk_role: 'finding',
      })
      expect(bystanderVector).toBeNull()

      await expectForeignIngestRejected('example', victim, attacker, bystanderId)
    } finally {
      await deleteUser(victim.id)
      await deleteUser(attacker.id)
    }
  })
})

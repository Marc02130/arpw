/**
 * Spec for the upload_processor DOCX decompress path.
 *
 * These tests fail while every ZIP entry is inflated with no cap. They pass
 * when the handler rejects, before those entries are copied into memory, when
 * either of these is true:
 * - the downloaded object is larger than 10 MiB, whatever fileSize the request claims
 * - the archive's uncompressed sizes sum to more than 20 MiB
 * - the archive contains more than 128 entries
 *
 * Run:
 *   deno test --config=supabase/functions/upload_processor/docx_decompression_limit.deno.json --allow-net=esm.sh,deno.land --allow-env supabase/functions/upload_processor/docx_decompression_limit_test.ts
 *
 * PDF ingest (unpdf) is a different parser and is not covered here.
 */
import { assert, assertEquals } from 'https://deno.land/std@0.168.0/testing/asserts.ts'
import { strToU8, zipSync } from 'fflate'
import {
  materializedUncompressedBytesSinceReset,
  resetMaterializedUncompressedBytes,
} from './docx_decompression_limit_stubs/fflate.ts'
import {
  putStoredObject,
  resetUploadProcessorDoubles,
  uploadProcessorEffects,
} from './docx_decompression_limit_stubs/supabase_client.ts'

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const FILE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const WORD_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024
const MAX_UNCOMPRESSED_BYTES = 20 * 1024 * 1024
const MAX_ZIP_ENTRIES = 128
const MATERIALIZE_BUDGET = 1024 * 1024

const DOCUMENT_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>Methods paragraph describing the sample collection protocol and the measured outcome in plain language for ingest.</w:t></w:r></w:p>
  </w:body>
</w:document>`

type Handler = (request: Request) => Promise<Response>

const handlerPromise: Promise<Handler> = import('./index.ts').then(() => {
  const handler = Reflect.get(globalThis, '__uploadProcessorHandler')
  if (typeof handler !== 'function') throw new Error('upload processor handler was not registered')
  return handler as Handler
})

const documentXmlBytes = () => strToU8(DOCUMENT_XML)

const compressible = (size: number): Uint8Array => new Uint8Array(size)

const archive = (entries: Record<string, Uint8Array>): Uint8Array =>
  zipSync(entries, { level: 9 })

const benignDocx = (): Uint8Array => archive({ 'word/document.xml': documentXmlBytes() })

const keyFor = (fileId: string) => `${USER_ID}/${fileId}`

const withIngest = async (
  run: () => Promise<Response>
): Promise<{ response: Response; materialized: number }> => {
  resetMaterializedUncompressedBytes()
  const response = await run()
  return { response, materialized: materializedUncompressedBytesSinceReset() }
}

const post = async (
  documentType: 'reference' | 'example',
  fileName: string,
  fileSize: number,
  fileId = FILE_ID
): Promise<Response> => {
  const handler = await handlerPromise
  return await handler(
    new Request('http://localhost/functions/v1/upload_processor', {
      method: 'POST',
      headers: {
        authorization: 'Bearer signed-in-user',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ fileId, fileName, fileSize, documentType }),
    })
  )
}

const storeBomb = (
  documentType: 'reference' | 'example',
  bytes: Uint8Array,
  fileId = FILE_ID
): void => {
  const bucket = documentType === 'reference' ? 'references' : 'examples'
  putStoredObject(bucket, keyFor(fileId), bytes, WORD_TYPE)
}

const rejection = async (response: Response): Promise<string> => {
  const body = await response.json()
  assertEquals(response.status, 400)
  assertEquals(body.success, false)
  assert(typeof body.error === 'string' && body.error.length > 0)
  return body.error as string
}

const assertNoWrites = (): void => {
  const writes = uploadProcessorEffects().filter((effect) => !effect.startsWith('download'))
  assertEquals(writes, [])
}

Deno.test('should index a small docx stored for the signed-in user', async () => {
  resetUploadProcessorDoubles()
  const bytes = benignDocx()
  storeBomb('reference', bytes)
  const response = await post('reference', 'notes.docx', bytes.byteLength)
  const body = await response.json()
  assertEquals(response.status, 200)
  assertEquals(body.success, true)
  assert(body.chunks > 0)
  assert(
    uploadProcessorEffects().includes(`download references/${keyFor(FILE_ID)}`)
  )
  assert(uploadProcessorEffects().includes('insert references'))
})

Deno.test(
  'should reject a docx whose uncompressed entries exceed 20 MiB before inflating them',
  async () => {
    resetUploadProcessorDoubles()
    const bytes = archive({
      'word/document.xml': documentXmlBytes(),
      'word/media/payload.bin': compressible(MAX_UNCOMPRESSED_BYTES + 4 * 1024 * 1024),
    })
    assert(bytes.byteLength < MAX_DOWNLOAD_BYTES)
    storeBomb('reference', bytes)
    const { response, materialized } = await withIngest(() => post('reference', 'payload.docx', 1024))
    assert(
      materialized < MATERIALIZE_BUDGET,
      `inflated ${materialized} uncompressed bytes before rejecting`
    )
    const error = await rejection(response)
    assert(/uncompressed|expanded|decompression|entries/i.test(error))
    assertNoWrites()
    assert(
      uploadProcessorEffects().includes(`download references/${keyFor(FILE_ID)}`)
    )
  }
)

Deno.test(
  'should reject when several entries sum past 20 MiB even if each entry is under the cap',
  async () => {
    resetUploadProcessorDoubles()
    const half = 11 * 1024 * 1024
    const bytes = archive({
      'word/document.xml': documentXmlBytes(),
      'word/media/a.bin': compressible(half),
      'word/media/b.bin': compressible(half),
    })
    assert(bytes.byteLength < MAX_DOWNLOAD_BYTES)
    storeBomb('example', bytes)
    const { response, materialized } = await withIngest(() =>
      post('example', 'split.docx', bytes.byteLength)
    )
    assert(
      materialized < MATERIALIZE_BUDGET,
      `inflated ${materialized} uncompressed bytes before rejecting`
    )
    await rejection(response)
    assertNoWrites()
    assert(uploadProcessorEffects().includes(`download examples/${keyFor(FILE_ID)}`))
  }
)

Deno.test('should reject a docx with more than 128 entries before inflating them', async () => {
  resetUploadProcessorDoubles()
  const entries: Record<string, Uint8Array> = {
    'word/document.xml': documentXmlBytes(),
  }
  for (let i = 0; i < MAX_ZIP_ENTRIES + 8; i += 1) {
    entries[`word/media/part-${i}.bin`] = compressible(32 * 1024)
  }
  const bytes = archive(entries)
  assert(bytes.byteLength < MAX_DOWNLOAD_BYTES)
  storeBomb('reference', bytes)
  const { response, materialized } = await withIngest(() => post('reference', 'many.docx', bytes.byteLength))
  assert(
    materialized < MATERIALIZE_BUDGET,
    `inflated ${materialized} uncompressed bytes before rejecting`
  )
  const error = await rejection(response)
  assert(/entr(y|ies)/i.test(error))
  assertNoWrites()
})

Deno.test(
  'should reject a downloaded object over 10 MiB before copying it when fileSize is under the cap',
  async () => {
    resetUploadProcessorDoubles()
    const bytes = zipSync(
      {
        'word/document.xml': documentXmlBytes(),
        'word/media/stored.bin': compressible(MAX_DOWNLOAD_BYTES),
      },
      { level: 0 }
    )
    assert(bytes.byteLength > MAX_DOWNLOAD_BYTES)
    storeBomb('reference', bytes)
    const { response, materialized } = await withIngest(() => post('reference', 'oversize.docx', 2048))
    assert(
      !uploadProcessorEffects().includes('materialize'),
      `copied the object before rejecting: ${uploadProcessorEffects().join(', ')}`
    )
    assert(
      materialized < MATERIALIZE_BUDGET,
      `inflated ${materialized} uncompressed bytes before rejecting`
    )
    await rejection(response)
    assertNoWrites()
  }
)

Deno.test('should not inflate a zip when the caller names the object as plain text', async () => {
  resetUploadProcessorDoubles()
  const bytes = archive({
    'word/document.xml': documentXmlBytes(),
    'word/media/payload.bin': compressible(MAX_UNCOMPRESSED_BYTES + 1024 * 1024),
  })
  storeBomb('reference', bytes)
  const { materialized } = await withIngest(() => post('reference', 'notes.txt', bytes.byteLength))
  assertEquals(materialized, 0)
})

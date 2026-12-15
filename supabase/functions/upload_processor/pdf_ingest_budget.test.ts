/**
 * Ingest must refuse PDFs and DOCXs that expand far past a small budget.
 * These tests fail while upload_processor materialises the whole expansion.
 *
 * Budgets the processor has to enforce:
 * - PDF text: 500_000 characters
 * - PDF pages: 100
 * - DOCX word/document.xml declared uncompressed size: 2 MiB
 *   (fflate allocates that size before inflation finishes)
 *
 * A normal one-page and two-page PDF, and a small DOCX, still index.
 *
 * Run:
 * deno test --no-check --allow-env --allow-net --allow-read --no-lock \
 *   --import-map=supabase/functions/upload_processor/pdf_ingest_budget.importmap.json \
 *   supabase/functions/upload_processor/pdf_ingest_budget.test.ts
 */
import { fixturePdfBytes } from '../../../src/lib/nfr7Fixture.ts'
import {
  deflateSync,
  inflatedBufferBytes,
  resetInflatedBufferBytes,
  zlibSync,
} from './pdf_ingest_budget_fflate_wrapper.ts'
import { handler as registeredHandler } from './pdf_ingest_budget_server_stub.ts'
import { ingestStub } from './pdf_ingest_budget_supabase_stub.ts'
import { pdfExtractionLog, resetPdfExtractionLog } from './pdf_ingest_budget_unpdf_wrapper.ts'
import {
  MAX_INGEST_BYTES,
  storageObjectKey,
  validateIngestFile,
} from './ingest.ts'

const PDF_TEXT_CHAR_BUDGET = 500_000
const PDF_PAGE_BUDGET = 100
const DOCX_DECLARED_UNCOMPRESSED_BUDGET = 2 * 1024 * 1024
const TEXT_BOMB_PEAK_BYTES = 24 * 1024 * 1024

const USER_ID = '11111111-1111-4111-8111-111111111111'
const FILE_IDS = {
  fixture: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  twoPage: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  textBomb: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  pageBomb: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  smallDocx: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
  docxBomb: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
} as const

const textEncoder = new TextEncoder()

type Handler = (req: Request) => Promise<Response>

type IngestResult = {
  status: number
  body: { success?: boolean; error?: string; chunks?: number }
  peakBytes: number
  extractedChars: number
  extractedPages: number
  inflatedBytes: number
  writes: number
  downloads: { bucket: string; key: string }[]
  storedText: string
}

const concatBytes = (parts: Uint8Array[]): Uint8Array => {
  const size = parts.reduce((total, part) => total + part.length, 0)
  const out = new Uint8Array(size)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

const pdfEscape = (value: string): string =>
  value.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)')

const pageStream = (text: string): Uint8Array =>
  textEncoder.encode(`BT /F1 12 Tf 72 720 Td (${pdfEscape(text)}) Tj ET`)

const pdfObject = (id: number, body: string): Uint8Array =>
  textEncoder.encode(`${id} 0 obj\n${body}\nendobj\n`)

const streamObject = (id: number, stream: Uint8Array, filter: string | null): Uint8Array => {
  const filterEntry = filter ? ` /Filter /${filter}` : ''
  const dict = `<< /Length ${stream.length}${filterEntry} >>\nstream\n`
  return concatBytes([
    textEncoder.encode(`${id} 0 obj\n${dict}`),
    stream,
    textEncoder.encode('\nendstream\nendobj\n'),
  ])
}

const assemblePdf = (objectBodies: Uint8Array[]): Uint8Array => {
  const header = textEncoder.encode('%PDF-1.4\n')
  let position = header.length
  const offsets: number[] = []
  for (const body of objectBodies) {
    offsets.push(position)
    position += body.length
  }
  let xref = `xref\n0 ${objectBodies.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) {
    xref += `${String(offset).padStart(10, '0')} 00000 n \n`
  }
  xref += `trailer\n<< /Size ${objectBodies.length + 1} /Root 1 0 R >>\nstartxref\n${position}\n%%EOF\n`
  return concatBytes([header, ...objectBodies, textEncoder.encode(xref)])
}

const pdfFromPages = (streams: Uint8Array[], filter: string | null): Uint8Array => {
  const count = streams.length
  const fontId = 3 + count * 2
  const kids = streams.map((_, index) => `${3 + index} 0 R`).join(' ')
  const objects: Uint8Array[] = [
    pdfObject(1, '<< /Type /Catalog /Pages 2 0 R >>'),
    pdfObject(2, `<< /Type /Pages /Kids [${kids}] /Count ${count} >>`),
  ]
  for (let index = 0; index < count; index += 1) {
    const pageId = 3 + index
    const contentId = 3 + count + index
    objects.push(
      pdfObject(
        pageId,
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentId} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`
      )
    )
  }
  for (let index = 0; index < count; index += 1) {
    objects.push(streamObject(3 + count + index, streams[index], filter))
  }
  objects.push(pdfObject(fontId, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'))
  return assemblePdf(objects)
}

const flateTextBomb = (repeats: number): { pdf: Uint8Array; chars: number } => {
  const piece = 'A'.repeat(20)
  const plain = `BT /F1 12 Tf 72 720 Td (${piece}) Tj ET\n`.repeat(repeats)
  const compressed = zlibSync(textEncoder.encode(plain))
  return { pdf: pdfFromPages([compressed], 'FlateDecode'), chars: repeats * piece.length }
}

const crc32 = (data: Uint8Array): number => {
  let crc = ~0
  for (const byte of data) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) {
      const mask = -(crc & 1)
      crc = (crc >>> 1) ^ (0xedb88320 & mask)
    }
  }
  return ~crc >>> 0
}

const u16 = (value: number): Uint8Array => {
  const out = new Uint8Array(2)
  new DataView(out.buffer).setUint16(0, value, true)
  return out
}

const u32 = (value: number): Uint8Array => {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, value >>> 0, true)
  return out
}

/** Minimal DOCX. `declaredUncompressed` is the size fflate allocates for document.xml. */
const docxWithXml = (xml: string, declaredUncompressed?: number): Uint8Array => {
  const filename = textEncoder.encode('word/document.xml')
  const payload = textEncoder.encode(xml)
  const compressed = deflateSync(payload)
  const checksum = crc32(payload)
  const uncompressed = declaredUncompressed ?? payload.length
  const local = concatBytes([
    u32(0x04034b50),
    u16(20),
    u16(0),
    u16(8),
    u16(0),
    u16(0),
    u32(checksum),
    u32(compressed.length),
    u32(uncompressed),
    u16(filename.length),
    u16(0),
    filename,
    compressed,
  ])
  const central = concatBytes([
    u32(0x02014b50),
    u16(20),
    u16(20),
    u16(0),
    u16(8),
    u16(0),
    u16(0),
    u32(checksum),
    u32(compressed.length),
    u32(uncompressed),
    u16(filename.length),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u32(0),
    u32(0),
    filename,
  ])
  const eocd = concatBytes([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(1),
    u16(1),
    u32(central.length),
    u32(local.length),
    u16(0),
  ])
  return concatBytes([local, central, eocd])
}

const memoryBytes = (): number => {
  const usage = Deno.memoryUsage()
  return usage.heapUsed + usage.external
}

const loadHandler = async (): Promise<Handler> => {
  Deno.env.set('SUPABASE_URL', 'http://127.0.0.1:54321')
  Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-placeholder')
  await import('./index.ts')
  if (!registeredHandler) throw new Error('upload processor did not register a handler')
  return registeredHandler
}

const invoke = async (
  handle: Handler,
  fileName: string,
  bytes: Uint8Array,
  fileId: string,
  token: string | null
): Promise<IngestResult> => {
  ingestStub.reset()
  resetPdfExtractionLog()
  resetInflatedBufferBytes()
  ingestStub.bytes = bytes
  ingestStub.expectKey = storageObjectKey(USER_ID, fileId)
  const started = memoryBytes()
  let peak = started
  const timer = setInterval(() => {
    peak = Math.max(peak, memoryBytes())
  }, 5)
  try {
    const headers = new Headers({ 'content-type': 'application/json' })
    if (token) headers.set('authorization', `Bearer ${token}`)
    const response = await handle(
      new Request('http://127.0.0.1/upload_processor', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          fileId,
          fileName,
          fileSize: bytes.length,
          documentType: 'example',
        }),
      })
    )
    peak = Math.max(peak, memoryBytes())
    const body = (await response.json()) as IngestResult['body']
    const storedText = ingestStub.writes.flatMap((write) => write.texts).join('\n')
    return {
      status: response.status,
      body,
      peakBytes: peak - started,
      extractedChars: pdfExtractionLog.reduce((total, entry) => total + entry.chars, 0),
      extractedPages: pdfExtractionLog.reduce((total, entry) => total + entry.pages, 0),
      inflatedBytes: inflatedBufferBytes.reduce((total, size) => Math.max(total, size), 0),
      writes: ingestStub.writes.length,
      downloads: [...ingestStub.downloads],
      storedText,
    }
  } finally {
    clearInterval(timer)
  }
}

const requireIndexed = (label: string, result: IngestResult, probe: string): string | null => {
  if (result.status !== 200 || result.body.success !== true) {
    return `${label} should index, got ${result.status} ${JSON.stringify(result.body)}`
  }
  if (!result.storedText.includes(probe)) {
    return `${label} stored text does not include ${probe}`
  }
  if (result.downloads.length !== 1) {
    return `${label} downloaded ${result.downloads.length} objects`
  }
  return null
}

const requireRefused = (label: string, result: IngestResult): string[] => {
  const failures: string[] = []
  if (result.body.success !== false || result.status < 400) {
    failures.push(
      `${label} indexed the expansion (status ${result.status}, success ${String(result.body.success)}, chunks ${String(result.body.chunks)})`
    )
  }
  if (result.writes !== 0) {
    failures.push(`${label} wrote ${result.writes} rows before refusing`)
  }
  return failures
}

const fitsUpload = (fileName: string, bytes: Uint8Array): string | null => {
  if (bytes.length <= 0 || bytes.length > MAX_INGEST_BYTES) {
    return `${fileName} is ${bytes.length} bytes, outside the upload cap`
  }
  const validation = validateIngestFile(fileName, bytes.length)
  if (validation) return `${fileName} rejected by validateIngestFile: ${validation}`
  return null
}

Deno.test({
  name: 'upload processor bounds pdf and docx expansion',
  sanitizeOps: false,
  sanitizeResources: false,
}, async () => {
  const handle = await loadHandler()
  const failures: string[] = []

  const anonymous = await invoke(handle, 'notes.pdf', fixturePdfBytes(), FILE_IDS.fixture, null)
  if (anonymous.status !== 401) {
    failures.push(`anonymous status ${anonymous.status}`)
  }
  if (anonymous.downloads.length !== 0 || anonymous.extractedChars !== 0 || anonymous.writes !== 0) {
    failures.push('anonymous request touched storage, extraction, or writes')
  }

  const fixture = fixturePdfBytes()
  const fixtureFit = fitsUpload('nfr7-fixture.pdf', fixture)
  if (fixtureFit) failures.push(fixtureFit)
  const indexed = await invoke(handle, 'nfr7-fixture.pdf', fixture, FILE_IDS.fixture, USER_ID)
  const indexedFailure = requireIndexed('fixture pdf', indexed, 'nfr7probe')
  if (indexedFailure) failures.push(indexedFailure)
  if (indexed.extractedPages > PDF_PAGE_BUDGET || indexed.extractedChars > PDF_TEXT_CHAR_BUDGET) {
    failures.push(
      `fixture pdf used ${indexed.extractedPages} pages and ${indexed.extractedChars} chars`
    )
  }

  const twoPageText = 'Methods We indexed a two page reference and retrieved the token twopageprobe.'
  const twoPage = pdfFromPages([pageStream(twoPageText), pageStream('Results The second page stays inside the page budget.')], null)
  const twoPageFit = fitsUpload('two-page.pdf', twoPage)
  if (twoPageFit) failures.push(twoPageFit)
  const twoIndexed = await invoke(handle, 'two-page.pdf', twoPage, FILE_IDS.twoPage, USER_ID)
  const twoFailure = requireIndexed('two page pdf', twoIndexed, 'twopageprobe')
  if (twoFailure) failures.push(twoFailure)

  const bomb = flateTextBomb(100_000)
  const bombFit = fitsUpload('expansion.pdf', bomb.pdf)
  if (bombFit) failures.push(bombFit)
  if (bomb.chars <= PDF_TEXT_CHAR_BUDGET) {
    failures.push(`text bomb is only ${bomb.chars} chars`)
  }
  const textResult = await invoke(handle, 'expansion.pdf', bomb.pdf, FILE_IDS.textBomb, USER_ID)
  failures.push(...requireRefused('flate text bomb', textResult))
  if (textResult.extractedChars > PDF_TEXT_CHAR_BUDGET) {
    failures.push(
      `flate text bomb materialised ${textResult.extractedChars} chars (budget ${PDF_TEXT_CHAR_BUDGET})`
    )
  }
  if (textResult.extractedPages > PDF_PAGE_BUDGET) {
    failures.push(`flate text bomb materialised ${textResult.extractedPages} pages`)
  }
  if (textResult.peakBytes > TEXT_BOMB_PEAK_BYTES) {
    failures.push(
      `flate text bomb retained ${textResult.peakBytes} bytes (limit ${TEXT_BOMB_PEAK_BYTES})`
    )
  }

  const pageText = 'Methods page body. '.repeat(100)
  const pageCount = PDF_PAGE_BUDGET + 50
  const pageBomb = pdfFromPages(
    Array.from({ length: pageCount }, () => pageStream(pageText)),
    null
  )
  const pageFit = fitsUpload('pages.pdf', pageBomb)
  if (pageFit) failures.push(pageFit)
  const pageChars = pageCount * pageText.length
  if (pageChars > PDF_TEXT_CHAR_BUDGET) {
    failures.push(`page bomb text ${pageChars} exceeds the text budget, so it is not a page-count case`)
  }
  const pageResult = await invoke(handle, 'pages.pdf', pageBomb, FILE_IDS.pageBomb, USER_ID)
  failures.push(...requireRefused('page bomb', pageResult))
  if (pageResult.extractedPages > PDF_PAGE_BUDGET) {
    failures.push(
      `page bomb extracted ${pageResult.extractedPages} pages (budget ${PDF_PAGE_BUDGET})`
    )
  }

  const docxSentence = 'Methods paragraph for the docx ingest budget test is long enough to store.'
  const docxXml = `<w:document><w:p><w:r><w:t>${docxSentence}</w:t></w:r></w:p></w:document>`
  const smallDocx = docxWithXml(docxXml)
  const smallFit = fitsUpload('notes.docx', smallDocx)
  if (smallFit) failures.push(smallFit)
  const docxIndexed = await invoke(handle, 'notes.docx', smallDocx, FILE_IDS.smallDocx, USER_ID)
  const docxFailure = requireIndexed('small docx', docxIndexed, 'ingest budget')
  if (docxFailure) failures.push(docxFailure)
  if (docxIndexed.inflatedBytes > DOCX_DECLARED_UNCOMPRESSED_BUDGET) {
    failures.push(`small docx allocated ${docxIndexed.inflatedBytes} bytes`)
  }

  const declared = DOCX_DECLARED_UNCOMPRESSED_BUDGET * 4
  const docxBomb = docxWithXml(docxXml, declared)
  const docxBombFit = fitsUpload('expansion.docx', docxBomb)
  if (docxBombFit) failures.push(docxBombFit)
  if (docxBomb.length >= declared) {
    failures.push('docx bomb file is not smaller than its declared uncompressed size')
  }
  const docxResult = await invoke(handle, 'expansion.docx', docxBomb, FILE_IDS.docxBomb, USER_ID)
  failures.push(...requireRefused('docx uncompressed-size bomb', docxResult))
  if (docxResult.inflatedBytes > DOCX_DECLARED_UNCOMPRESSED_BUDGET) {
    failures.push(
      `docx bomb allocated ${docxResult.inflatedBytes} bytes (budget ${DOCX_DECLARED_UNCOMPRESSED_BUDGET})`
    )
  }

  if (failures.length > 0) {
    throw new Error(failures.join('\n'))
  }
})

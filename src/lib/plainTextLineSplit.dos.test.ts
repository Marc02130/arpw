import { describe, expect, it } from 'vitest'
import {
  MAX_INGEST_BYTES,
  chunkPages,
  chunkText,
  linesFromPages,
  linesFromText,
  validateIngestFile,
} from '../../supabase/functions/upload_processor/ingest'

/**
 * Plain-text ingest builds one SourceLine per newline inside linesFromText
 * (upload_processor/ingest.ts). upload_processor/index.ts selects that parser
 * when the caller file name ends in .txt, after validateIngestFile has looked
 * only at the caller-supplied file size:
 *
 *   case 'txt':
 *     return linesFromText(new TextDecoder().decode(fileData))
 *   const parsedText = lines.map((line) => line.text).join('\n').trim()
 *
 * linesFromPages, chunkText, and chunkPages call the same split. parsePdfLines
 * in index.ts does too, after unpdf; that extraction is not run here.
 * linesFromDocxXml allocates one object per paragraph and is a different path.
 */

const LINE_LIMIT = /too many lines|line limit/i
const SIZE_LIMIT = /character limit|byte limit|exceeds 10MB/i

/** Short lines, still far under the 10MB storage cap. */
const REJECT_LINES = 100_000
/** Large enough that splitting every newline retains megabytes of line objects. */
const ALLOCATION_LINES = 2_000_000
const ALLOCATION_HEAP_BUDGET = 12 * 1024 * 1024

const shortLineBomb = (lines: number, separator = '\n'): string =>
  `a${separator}`.repeat(lines)

const decodePlainText = (fileName: string, bytes: Uint8Array): string => {
  const extension = fileName.split('.').pop()?.toLowerCase()
  if (extension !== 'txt') {
    throw new Error(`Unsupported file type: ${extension}`)
  }
  return new TextDecoder().decode(bytes)
}

describe('plain-text line cap', () => {
  it('should keep a normal paragraph document', () => {
    const text = `Introduction\n\n${'We measured citation overlap across twelve papers. '.repeat(40)}`
    const lines = linesFromText(text)
    expect(lines.length).toBeGreaterThan(1)
    expect(lines.length).toBeLessThan(100)
    expect(chunkText(text).length).toBeGreaterThan(0)
    expect(linesFromPages([text, 'References\n\nSmith, A. (2020). A paper.'])).toEqual([
      ...lines.map((line) => ({ ...line, page: 1 })),
      { text: 'References', page: 2 },
      { text: '', page: 2 },
      { text: 'Smith, A. (2020). A paper.', page: 2 },
    ])
  })

  it('should reject a short-line text file under the 10MB check before one object per newline', () => {
    const claimedSize = 64
    const bytes = new TextEncoder().encode(shortLineBomb(REJECT_LINES))
    expect(bytes.byteLength).toBeLessThan(MAX_INGEST_BYTES)
    expect(validateIngestFile('notes.txt', claimedSize)).toBeNull()
    expect(validateIngestFile('notes.txt', bytes.byteLength)).toBeNull()
    expect(decodePlainText('Notes.TXT', bytes).length).toBe(bytes.byteLength)

    expect(() => linesFromText(decodePlainText('notes.txt', bytes))).toThrow(LINE_LIMIT)
  })

  it('should reject CRLF and newline-only files before the empty-text check', () => {
    expect(() => linesFromText(shortLineBomb(REJECT_LINES, '\r\n'))).toThrow(LINE_LIMIT)
    expect(() => linesFromText('\n'.repeat(REJECT_LINES))).toThrow(LINE_LIMIT)
  })

  it('should reject the same bomb from every plain-text splitter', () => {
    const bomb = shortLineBomb(REJECT_LINES)
    expect(() => linesFromPages([bomb])).toThrow(LINE_LIMIT)
    expect(() => chunkText(bomb)).toThrow(LINE_LIMIT)
    expect(() => chunkPages([bomb])).toThrow(LINE_LIMIT)
  })

  it('should reject downloaded text over the character cap when the caller reports a small size', () => {
    const claimedSize = 128
    const bytes = new Uint8Array(MAX_INGEST_BYTES + 1)
    bytes.fill('a'.charCodeAt(0))
    expect(validateIngestFile('notes.txt', claimedSize)).toBeNull()
    expect(bytes.byteLength).toBeGreaterThan(MAX_INGEST_BYTES)

    expect(() => linesFromText(decodePlainText('notes.txt', bytes))).toThrow(SIZE_LIMIT)
  })

  it('should stop before allocating one object per newline', () => {
    const text = shortLineBomb(ALLOCATION_LINES)
    expect(text.length).toBeLessThan(MAX_INGEST_BYTES)

    const before = process.memoryUsage().heapUsed
    const started = performance.now()
    expect(() => linesFromText(text)).toThrow(LINE_LIMIT)
    const elapsed = performance.now() - started
    const retained = process.memoryUsage().heapUsed - before

    expect(retained).toBeLessThan(ALLOCATION_HEAP_BUDGET)
    expect(elapsed).toBeLessThan(100)
  })
})

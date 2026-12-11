import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  MAX_INGEST_BYTES,
  linesFromDocxXml,
  validateIngestFile,
  type SourceLine,
} from '../../supabase/functions/upload_processor/ingest'

/**
 * ZIP reader for the method-8 path in fflate 0.8.4 unzipSync
 * (esm/index.mjs unzipSync, zh, slzh). upload_processor calls that
 * unzipSync and then strFromU8, which uses TextDecoder for UTF-8.
 */
const readU16 = (data: Uint8Array, offset: number): number =>
  data[offset] | (data[offset + 1] << 8)

const readU32 = (data: Uint8Array, offset: number): number =>
  (data[offset] |
    (data[offset + 1] << 8) |
    (data[offset + 2] << 16) |
    (data[offset + 3] << 24)) >>>
  0

const unzipDocumentXml = (data: Uint8Array): Uint8Array => {
  let eocd = data.length - 22
  for (; readU32(data, eocd) !== 0x06054b50; eocd -= 1) {
    if (!eocd || data.length - eocd > 65558) {
      throw new Error('invalid zip')
    }
  }
  const entries = readU16(data, eocd + 8)
  if (!entries) {
    throw new Error('DOCX missing word/document.xml')
  }
  let central = readU32(data, eocd + 16)
  for (let i = 0; i < entries; i += 1) {
    const nameLength = readU16(data, central + 28)
    const name = new TextDecoder().decode(data.subarray(central + 46, central + 46 + nameLength))
    const compressedSize = readU32(data, central + 20)
    const uncompressedSize = readU32(data, central + 24)
    const method = readU16(data, central + 10)
    const local = readU32(data, central + 42)
    const dataStart = local + 30 + readU16(data, local + 26) + readU16(data, local + 28)
    const next =
      central + 46 + nameLength + readU16(data, central + 30) + readU16(data, central + 32)
    if (name === 'word/document.xml') {
      const compressed = data.subarray(dataStart, dataStart + compressedSize)
      if (method === 0) return compressed
      if (method !== 8) throw new Error(`unknown compression type ${method}`)
      const inflated = inflateRawSync(compressed)
      if (inflated.length !== uncompressedSize) {
        throw new Error('inflated size does not match the zip header')
      }
      return inflated
    }
    central = next
  }
  throw new Error('DOCX missing word/document.xml')
}

const u16 = (value: number): Buffer => {
  const out = Buffer.alloc(2)
  out.writeUInt16LE(value)
  return out
}

const u32 = (value: number): Buffer => {
  const out = Buffer.alloc(4)
  out.writeUInt32LE(value >>> 0)
  return out
}

/** Minimal DOCX: one deflated word/document.xml, the member parseDocxLines reads. */
const docxWithDocumentXml = (xml: string): Uint8Array => {
  const filename = Buffer.from('word/document.xml')
  const payload = Buffer.from(xml)
  const compressed = deflateRawSync(payload)
  const checksum = crc32(payload) >>> 0
  const local = Buffer.concat([
    u32(0x04034b50),
    u16(20),
    u16(0),
    u16(8),
    u16(0),
    u16(0),
    u32(checksum),
    u32(compressed.length),
    u32(payload.length),
    u16(filename.length),
    u16(0),
    filename,
    compressed,
  ])
  const central = Buffer.concat([
    u32(0x02014b50),
    u16(20),
    u16(20),
    u16(0),
    u16(8),
    u16(0),
    u16(0),
    u32(checksum),
    u32(compressed.length),
    u32(payload.length),
    u16(filename.length),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u32(0),
    u32(0),
    filename,
  ])
  const eocd = Buffer.concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(1),
    u16(1),
    u32(central.length),
    u32(local.length),
    u16(0),
  ])
  return new Uint8Array(Buffer.concat([local, central, eocd]))
}

/** Same steps as parseDocxLines in upload_processor/index.ts. */
const parseDocxLines = (fileData: Uint8Array): SourceLine[] => {
  const xmlBytes = unzipDocumentXml(fileData)
  return linesFromDocxXml(new TextDecoder().decode(xmlBytes))
}

const unclosedParagraphs = (count: number): string => '<w:p>'.repeat(count)

const median = (samples: number[]): number => {
  const ordered = [...samples].sort((a, b) => a - b)
  return ordered[Math.floor(ordered.length / 2)]
}

const timeUnclosedDocx = (tags: number): number => {
  const zip = docxWithDocumentXml(unclosedParagraphs(tags))
  const started = performance.now()
  parseDocxLines(zip)
  return performance.now() - started
}

describe('docx paragraph matching', () => {
  it('should read a closed paragraph from word/document.xml', () => {
    const xml =
      '<w:document><w:p><w:r><w:t>Methods paragraph for ingest.</w:t></w:r></w:p></w:document>'
    const lines = parseDocxLines(docxWithDocumentXml(xml))
    expect(lines.map((line) => line.text)).toEqual(['Methods paragraph for ingest.'])
  })

  it('should accept a docx whose inflated document.xml is past the 10MB check', () => {
    const tags = Math.ceil((MAX_INGEST_BYTES + 1) / '<w:p>'.length)
    const xml = unclosedParagraphs(tags)
    const zip = docxWithDocumentXml(xml)
    expect(xml.length).toBeGreaterThan(MAX_INGEST_BYTES)
    expect(zip.length).toBeLessThan(MAX_INGEST_BYTES)
    expect(validateIngestFile('paper.docx', zip.length)).toBeNull()
    expect(new TextDecoder().decode(unzipDocumentXml(zip))).toBe(xml)
  })

  it('should match unclosed paragraphs in linear time', () => {
    timeUnclosedDocx(4000)
    timeUnclosedDocx(16000)
    const small: number[] = []
    const large: number[] = []
    for (let i = 0; i < 5; i += 1) {
      small.push(timeUnclosedDocx(4000))
      large.push(timeUnclosedDocx(16000))
    }
    const ratio = median(large) / median(small)
    // Four times the tags. A single left-to-right scan stays near 4x.
    // The lazy global match scans to the end from every start tag (~16x).
    expect(ratio).toBeLessThan(8)
  }, 20000)
})

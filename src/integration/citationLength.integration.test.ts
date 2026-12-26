import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { saveSourceCitation } from '../lib/papers'
import { MAX_UPLOAD_BYTES } from '../lib/validateFile'
import {
  adminClient,
  assertSupabaseUp,
  createConfirmedUser,
  deleteUser,
} from './supabaseTest'

/** Same bound as interrogation_turns.content. Writes above it must be rejected. */
const TEXT_LIMIT = 20_000

const overLimit = (char: string): string => char.repeat(TEXT_LIMIT + 1)
const overFileCap = (char: string): string => char.repeat(MAX_UPLOAD_BYTES + 1)
const pdfName = (length: number): string => `${'n'.repeat(length - 4)}.pdf`

/** jsonb text form is `{"title":"..."}`. */
const bibliographicOfSerializedLength = (length: number): { title: string } => ({
  title: 'k'.repeat(length - '{"title":""}'.length),
})

type SignedIn = { id: string; client: SupabaseClient }

const withUser = async (label: string, run: (user: SignedIn) => Promise<void>): Promise<void> => {
  const user = await createConfirmedUser(label)
  try {
    await run(user)
  } finally {
    await adminClient().from('references').delete().eq('user_id', user.id)
    await adminClient().from('examples').delete().eq('user_id', user.id)
    await deleteUser(user.id)
  }
}

const seedReference = async (user: SignedIn, fileName = 'paper.pdf'): Promise<string> => {
  const fileId = randomUUID()
  const { error } = await user.client.from('references').insert({
    file_id: fileId,
    user_id: user.id,
    document_type: 'reference',
    file_name: fileName,
    file_size: 32,
    citation_text: 'Short cite.',
    bibliographic: { title: 'A paper', year: '2024' },
  })
  expect(error).toBeNull()
  return fileId
}

const seedExample = async (user: SignedIn): Promise<string> => {
  const fileId = randomUUID()
  const { error } = await user.client.from('examples').insert({
    file_id: fileId,
    user_id: user.id,
    document_type: 'example',
    file_name: 'style.pdf',
    file_size: 32,
  })
  expect(error).toBeNull()
  return fileId
}

describe('citation and file name length', () => {
  beforeAll(assertSupabaseUp)

  it('should reject an inserted citation_text longer than 20000 characters', async () => {
    await withUser('cite-ins', async (user) => {
      const fileId = randomUUID()
      const { error } = await user.client.from('references').insert({
        file_id: fileId,
        user_id: user.id,
        document_type: 'reference',
        file_name: 'paper.pdf',
        file_size: 32,
        citation_text: overLimit('c'),
      })
      expect(error).toBeTruthy()
      const { data } = await user.client.from('references').select('file_id').eq('file_id', fileId)
      expect(data ?? []).toEqual([])
    })
  })

  it('should reject an updated citation_text longer than 20000 characters', async () => {
    await withUser('cite-upd', async (user) => {
      const fileId = await seedReference(user)
      const { error } = await user.client
        .from('references')
        .update({ citation_text: overLimit('d') })
        .eq('file_id', fileId)
      expect(error).toBeTruthy()
      const { data } = await user.client
        .from('references')
        .select('citation_text')
        .eq('file_id', fileId)
        .single()
      expect(data?.citation_text).toBe('Short cite.')
    })
  })

  it('should reject saveSourceCitation when the citation exceeds 20000 characters', async () => {
    await withUser('cite-helper', async (user) => {
      const fileId = await seedReference(user)
      await expect(saveSourceCitation(user.client, fileId, overLimit('e'))).rejects.toThrow()
      const { data } = await user.client
        .from('references')
        .select('citation_text')
        .eq('file_id', fileId)
        .single()
      expect(data?.citation_text).toBe('Short cite.')
    })
  })

  it('should reject citation_text larger than the 10MB file cap', async () => {
    await withUser('cite-mib', async (user) => {
      const fileId = await seedReference(user)
      const { error } = await user.client
        .from('references')
        .update({ citation_text: overFileCap('g') })
        .eq('file_id', fileId)
      expect(error).toBeTruthy()
      const { data } = await user.client
        .from('references')
        .select('citation_text')
        .eq('file_id', fileId)
        .single()
      expect(data?.citation_text).toBe('Short cite.')
    })
  }, 60_000)

  it('should keep a citation_text of 20000 characters', async () => {
    await withUser('cite-ok', async (user) => {
      const fileId = await seedReference(user)
      const citation = 'f'.repeat(TEXT_LIMIT)
      await saveSourceCitation(user.client, fileId, citation)
      const { data, error } = await user.client
        .from('references')
        .select('citation_text')
        .eq('file_id', fileId)
        .single()
      expect(error).toBeNull()
      expect(data?.citation_text).toBe(citation)
    })
  })

  it('should reject an inserted bibliographic value longer than 20000 characters', async () => {
    await withUser('bib-ins', async (user) => {
      const fileId = randomUUID()
      const { error } = await user.client.from('references').insert({
        file_id: fileId,
        user_id: user.id,
        document_type: 'reference',
        file_name: 'study.pdf',
        file_size: 32,
        bibliographic: { title: overLimit('h') },
      })
      expect(error).toBeTruthy()
      const { data } = await user.client.from('references').select('file_id').eq('file_id', fileId)
      expect(data ?? []).toEqual([])
    })
  })

  it('should reject an updated bibliographic value longer than 20000 characters', async () => {
    await withUser('bib-upd', async (user) => {
      const fileId = await seedReference(user)
      const { error } = await user.client
        .from('references')
        .update({ bibliographic: { title: overLimit('h') } })
        .eq('file_id', fileId)
      expect(error).toBeTruthy()
      const { data } = await user.client
        .from('references')
        .select('bibliographic')
        .eq('file_id', fileId)
        .single()
      expect(data?.bibliographic).toEqual({ title: 'A paper', year: '2024' })
    })
  })

  it('should reject bibliographic JSON larger than the 10MB file cap', async () => {
    await withUser('bib-mib', async (user) => {
      const fileId = await seedReference(user)
      const { error } = await user.client
        .from('references')
        .update({ bibliographic: { title: overFileCap('i') } })
        .eq('file_id', fileId)
      expect(error).toBeTruthy()
      const { data } = await user.client
        .from('references')
        .select('bibliographic')
        .eq('file_id', fileId)
        .single()
      expect(data?.bibliographic).toEqual({ title: 'A paper', year: '2024' })
    })
  }, 60_000)

  it('should keep bibliographic JSON whose text form is 20000 characters', async () => {
    await withUser('bib-ok', async (user) => {
      const fileId = await seedReference(user)
      const record = bibliographicOfSerializedLength(TEXT_LIMIT)
      expect(JSON.stringify(record)).toHaveLength(TEXT_LIMIT)
      const { error } = await user.client
        .from('references')
        .update({ bibliographic: record })
        .eq('file_id', fileId)
      expect(error).toBeNull()
      const { data } = await user.client
        .from('references')
        .select('bibliographic')
        .eq('file_id', fileId)
        .single()
      expect(data?.bibliographic).toEqual(record)
    })
  })

  it('should reject an inserted reference file name longer than 20000 characters', async () => {
    await withUser('ref-name-ins', async (user) => {
      const fileId = randomUUID()
      const { error } = await user.client.from('references').insert({
        file_id: fileId,
        user_id: user.id,
        document_type: 'reference',
        file_name: pdfName(TEXT_LIMIT + 1),
        file_size: 32,
      })
      expect(error).toBeTruthy()
      const { data } = await user.client.from('references').select('file_id').eq('file_id', fileId)
      expect(data ?? []).toEqual([])
    })
  })

  it('should reject an updated reference file name longer than 20000 characters', async () => {
    await withUser('ref-name-upd', async (user) => {
      const fileId = await seedReference(user)
      const { error } = await user.client
        .from('references')
        .update({ file_name: pdfName(TEXT_LIMIT + 1) })
        .eq('file_id', fileId)
      expect(error).toBeTruthy()
      const { data } = await user.client
        .from('references')
        .select('file_name')
        .eq('file_id', fileId)
        .single()
      expect(data?.file_name).toBe('paper.pdf')
    })
  })

  it('should reject a reference file name larger than the 10MB file cap', async () => {
    await withUser('ref-name-mib', async (user) => {
      const fileId = await seedReference(user)
      const { error } = await user.client
        .from('references')
        .update({ file_name: pdfName(MAX_UPLOAD_BYTES + 1) })
        .eq('file_id', fileId)
      expect(error).toBeTruthy()
      const { data } = await user.client
        .from('references')
        .select('file_name')
        .eq('file_id', fileId)
        .single()
      expect(data?.file_name).toBe('paper.pdf')
    })
  }, 60_000)

  it('should reject an inserted example file name longer than 20000 characters', async () => {
    await withUser('ex-name-ins', async (user) => {
      const fileId = randomUUID()
      const { error } = await user.client.from('examples').insert({
        file_id: fileId,
        user_id: user.id,
        document_type: 'example',
        file_name: pdfName(TEXT_LIMIT + 1),
        file_size: 32,
      })
      expect(error).toBeTruthy()
      const { data } = await user.client.from('examples').select('file_id').eq('file_id', fileId)
      expect(data ?? []).toEqual([])
    })
  })

  it('should reject an updated example file name longer than 20000 characters', async () => {
    await withUser('ex-name-upd', async (user) => {
      const fileId = await seedExample(user)
      const { error } = await user.client
        .from('examples')
        .update({ file_name: pdfName(TEXT_LIMIT + 1) })
        .eq('file_id', fileId)
      expect(error).toBeTruthy()
      const { data } = await user.client
        .from('examples')
        .select('file_name')
        .eq('file_id', fileId)
        .single()
      expect(data?.file_name).toBe('style.pdf')
    })
  })

  it('should reject an example file name larger than the 10MB file cap', async () => {
    await withUser('ex-name-mib', async (user) => {
      const fileId = await seedExample(user)
      const { error } = await user.client
        .from('examples')
        .update({ file_name: pdfName(MAX_UPLOAD_BYTES + 1) })
        .eq('file_id', fileId)
      expect(error).toBeTruthy()
      const { data } = await user.client
        .from('examples')
        .select('file_name')
        .eq('file_id', fileId)
        .single()
      expect(data?.file_name).toBe('style.pdf')
    })
  }, 60_000)

  it('should keep reference and example file names of 20000 characters', async () => {
    await withUser('name-ok', async (user) => {
      const name = pdfName(TEXT_LIMIT)
      const { error: refError } = await user.client.from('references').insert({
        file_id: randomUUID(),
        user_id: user.id,
        document_type: 'reference',
        file_name: name,
        file_size: 32,
      })
      expect(refError).toBeNull()
      const { error: exError } = await user.client.from('examples').insert({
        file_id: randomUUID(),
        user_id: user.id,
        document_type: 'example',
        file_name: name,
        file_size: 32,
      })
      expect(exError).toBeNull()
    })
  })
})

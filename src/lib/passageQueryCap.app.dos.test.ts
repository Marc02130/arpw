import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { PaperType } from '../types'
import { parseGenerateRequest } from './generatePaper'
import { parseOutlineRequest } from './generateOutline'
import { buildRetrievalQuery } from './generationTemplates'
import { parseInterrogateRequest } from './interrogateCorpus'
import {
  retrieveExamplePassages,
  retrieveForQuestion,
  retrieveForSection,
} from './retrievePassages'

const PAPER_ID = '11111111-1111-4111-8111-111111111111'
const MAX_PASSAGE_QUERY_CHARS = 4000
const LIMIT_MESSAGE = /exceeds 4000 characters/

const searchClient = (calls: string[]): SupabaseClient =>
  ({
    rpc: (name: string) => {
      calls.push(`rpc:${name}`)
      return Promise.resolve({ data: [], error: null })
    },
    from: () => {
      throw new Error('table read should not run for an over-cap query')
    },
  }) as unknown as SupabaseClient

const embed =
  (calls: string[]) =>
  async (): Promise<{ vector: number[]; model: string }> => {
    calls.push('embed')
    return { vector: Array.from({ length: 384 }, () => 0), model: 'hash-384' }
  }

describe('passage query cap at the app boundary', () => {
  it('should reject a research prompt and a question above 4000 characters', () => {
    const over = 'p'.repeat(MAX_PASSAGE_QUERY_CHARS + 1)
    const request = {
      paperId: PAPER_ID,
      paperType: PaperType.EMPIRICAL_STUDY,
      sections: ['Methods'],
      researchPrompt: `  ${over}  `,
    }
    expect(() => parseGenerateRequest(request)).toThrow(LIMIT_MESSAGE)
    expect(() => parseOutlineRequest(request)).toThrow(LIMIT_MESSAGE)
    expect(() =>
      parseInterrogateRequest({
        paperId: PAPER_ID,
        question: `  ${over}  `,
        filterRole: 'literature',
      })
    ).toThrow(LIMIT_MESSAGE)
  })

  it('should still accept a trimmed prompt and question of 4000 characters', () => {
    const atCap = 'p'.repeat(MAX_PASSAGE_QUERY_CHARS)
    expect(
      parseGenerateRequest({
        paperId: PAPER_ID,
        paperType: PaperType.EMPIRICAL_STUDY,
        sections: ['Methods'],
        researchPrompt: `  ${atCap}  `,
      }).researchPrompt
    ).toBe(atCap)
    expect(
      parseOutlineRequest({
        paperId: PAPER_ID,
        paperType: PaperType.EMPIRICAL_STUDY,
        sections: ['Methods'],
        researchPrompt: atCap,
      }).researchPrompt
    ).toBe(atCap)
    expect(
      parseInterrogateRequest({
        paperId: PAPER_ID,
        question: ` ${atCap} `,
      }).question
    ).toBe(atCap)
  })

  it('should refuse an over-cap retrieval query before embedding or calling search', async () => {
    const prompt = 'p'.repeat(MAX_PASSAGE_QUERY_CHARS)
    const forwarded = buildRetrievalQuery(PaperType.EMPIRICAL_STUDY, 'Methods', prompt)
    expect(forwarded.trim().length).toBeGreaterThan(MAX_PASSAGE_QUERY_CHARS)

    const referenceCalls: string[] = []
    await expect(
      retrieveForSection(
        searchClient(referenceCalls),
        PaperType.EMPIRICAL_STUDY,
        'Methods',
        prompt,
        { pins: [], embed: embed(referenceCalls) }
      )
    ).rejects.toThrow(LIMIT_MESSAGE)
    expect(referenceCalls).toEqual([])

    const exampleCalls: string[] = []
    await expect(
      retrieveExamplePassages(
        searchClient(exampleCalls),
        PaperType.EMPIRICAL_STUDY,
        'Methods',
        prompt,
        4,
        embed(exampleCalls)
      )
    ).rejects.toThrow(LIMIT_MESSAGE)
    expect(exampleCalls).toEqual([])

    const questionCalls: string[] = []
    await expect(
      retrieveForQuestion(
        searchClient(questionCalls),
        `\n${'q'.repeat(MAX_PASSAGE_QUERY_CHARS + 1)} `,
        'both',
        5,
        embed(questionCalls)
      )
    ).rejects.toThrow(LIMIT_MESSAGE)
    expect(questionCalls).toEqual([])
  })

  it('should still search with a short prompt and question', async () => {
    const referenceCalls: string[] = []
    await retrieveForSection(
      searchClient(referenceCalls),
      PaperType.EMPIRICAL_STUDY,
      'Methods',
      'alpha methods',
      { pins: [], embed: embed(referenceCalls) }
    )
    expect(referenceCalls).toContain('rpc:match_reference_chunks')

    const exampleCalls: string[] = []
    await retrieveExamplePassages(
      searchClient(exampleCalls),
      PaperType.EMPIRICAL_STUDY,
      'Methods',
      'alpha methods',
      4,
      embed(exampleCalls)
    )
    expect(exampleCalls).toContain('rpc:match_example_chunks')

    const questionCalls: string[] = []
    await retrieveForQuestion(
      searchClient(questionCalls),
      'alpha methods',
      'literature',
      5,
      embed(questionCalls)
    )
    expect(questionCalls).toContain('rpc:match_reference_chunks')
  })
})

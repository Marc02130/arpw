import { hashEmbedding } from '../ingest.ts'

export const embedTexts = async (
  texts: string[],
  _options?: { apiKey?: string | null; purpose?: string; allowHashFallback?: boolean }
): Promise<{ vectors: number[][]; model: string }> => ({
  vectors: texts.map((text) => hashEmbedding(text)),
  model: 'hash-384',
})

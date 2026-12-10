/** Must match the cap in public.passage_query_text (database migration). */
export const MAX_PASSAGE_QUERY_CHARS = 4000

/** Trims `text` and throws when the result is longer than the passage search cap. */
export const capPassageQuery = (text: string, label = 'Search query'): string => {
  const trimmed = text.trim()
  if (trimmed.length > MAX_PASSAGE_QUERY_CHARS) {
    throw new Error(`${label} exceeds ${MAX_PASSAGE_QUERY_CHARS} characters`)
  }
  return trimmed
}

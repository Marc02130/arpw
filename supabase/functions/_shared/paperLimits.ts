/** Mirrors the user_papers constraints in 20261207010000_paper_draft_caps.sql. */
export const PAPER_LIMITS = {
  papersPerAccount: 100,
  title: 500,
  content: 500_000,
  outline: 100_000,
  researchPrompt: 20_000,
  sectionCount: 30,
  sectionLength: 200,
  attribution: 200_000,
} as const

export type PaperLimitedFields = {
  title?: string
  content?: string
  outline?: string
  research_prompt?: string
  sections?: string[]
  attribution?: unknown
}

/** Postgres char_length counts code points, which never exceed UTF-16 units. */
const exceeds = (value: string, max: number): boolean =>
  value.length > max && Array.from(value).length > max

const tooLong = (label: string, max: number): string =>
  `${label} exceeds ${max.toLocaleString('en-US')} characters`

export const paperFieldsLimitError = (fields: PaperLimitedFields): string | null => {
  if (fields.title !== undefined && exceeds(fields.title, PAPER_LIMITS.title)) {
    return tooLong('Title', PAPER_LIMITS.title)
  }
  if (fields.content !== undefined && exceeds(fields.content, PAPER_LIMITS.content)) {
    return tooLong('Paper content', PAPER_LIMITS.content)
  }
  if (fields.outline !== undefined && exceeds(fields.outline, PAPER_LIMITS.outline)) {
    return tooLong('Outline', PAPER_LIMITS.outline)
  }
  if (
    fields.research_prompt !== undefined &&
    exceeds(fields.research_prompt, PAPER_LIMITS.researchPrompt)
  ) {
    return tooLong('Research prompt', PAPER_LIMITS.researchPrompt)
  }
  if (fields.sections !== undefined) {
    if (fields.sections.length > PAPER_LIMITS.sectionCount) {
      return `A paper can have at most ${PAPER_LIMITS.sectionCount} sections`
    }
    if (fields.sections.some((section) => exceeds(section, PAPER_LIMITS.sectionLength))) {
      return tooLong('Section name', PAPER_LIMITS.sectionLength)
    }
  }
  if (fields.attribution !== undefined) {
    const serialized = JSON.stringify(fields.attribution) ?? ''
    if (exceeds(serialized, PAPER_LIMITS.attribution)) {
      return tooLong('Attribution', PAPER_LIMITS.attribution)
    }
  }
  return null
}

export const assertPaperFieldsWithinLimits = (fields: PaperLimitedFields): void => {
  const message = paperFieldsLimitError(fields)
  if (message) throw new Error(message)
}

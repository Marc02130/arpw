/**
 * Test stand-in for the supabase-js client the upload processor constructs.
 * getUser mirrors the branch in GoTrueClient: a token is exchanged for
 * `{ data: { user }, error }` and a missing user is an error. This stub does
 * that exchange locally. The bearer token is the user id, an obvious
 * placeholder, not a real session secret.
 * storage.download returns the bytes planted for `{userId}/{fileId}` only.
 */

export type IngestWrite = {
  op: 'insert' | 'delete' | 'rpc'
  table: string
  texts: string[]
}

export const ingestStub = {
  bytes: null as Uint8Array | null,
  expectKey: null as string | null,
  downloads: [] as { bucket: string; key: string }[],
  writes: [] as IngestWrite[],
  reset(): void {
    this.bytes = null
    this.expectKey = null
    this.downloads = []
    this.writes = []
  },
}

const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const textsFrom = (row: unknown): string[] => {
  const rows = Array.isArray(row) ? row : [row]
  const texts: string[] = []
  for (const item of rows) {
    if (!item || typeof item !== 'object' || !('chunk_text' in item)) continue
    const text = (item as { chunk_text?: unknown }).chunk_text
    if (typeof text === 'string') texts.push(text)
  }
  return texts
}

export const createClient = (_url: string, _key: string) => ({
  auth: {
    getUser: async (jwt?: string) => {
      const token = (jwt ?? '').trim()
      if (!USER_ID.test(token)) {
        return { data: { user: null }, error: { message: 'Invalid authentication' } }
      }
      return { data: { user: { id: token } }, error: null }
    },
  },
  storage: {
    from: (bucket: string) => ({
      download: async (key: string) => {
        ingestStub.downloads.push({ bucket, key })
        if (!ingestStub.bytes || key !== ingestStub.expectKey) {
          return { data: null, error: { message: 'missing object' } }
        }
        return { data: new Blob([ingestStub.bytes]), error: null }
      },
    }),
  },
  from: (table: string) => ({
    insert: async (row: unknown) => {
      ingestStub.writes.push({ op: 'insert', table, texts: textsFrom(row) })
      return { error: null }
    },
    delete: () => ({
      eq: async () => {
        ingestStub.writes.push({ op: 'delete', table, texts: [] })
        return { error: null }
      },
    }),
    update: () => ({
      eq: async () => ({ error: null }),
    }),
  }),
  rpc: async (name: string) => {
    ingestStub.writes.push({ op: 'rpc', table: name, texts: [] })
    return { data: null, error: null }
  },
})

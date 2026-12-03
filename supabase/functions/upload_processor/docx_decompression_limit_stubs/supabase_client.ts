type StoredObject = {
  bytes: Uint8Array
  contentType: string
}

const store = new Map<string, StoredObject>()
const effects: string[] = []

export const resetUploadProcessorDoubles = (): void => {
  store.clear()
  effects.length = 0
}

export const putStoredObject = (
  bucket: string,
  key: string,
  bytes: Uint8Array,
  contentType: string
): void => {
  store.set(`${bucket}/${key}`, { bytes, contentType })
}

export const uploadProcessorEffects = (): readonly string[] => effects.slice()

const missing = { data: null, error: { message: 'missing object' } }

const asDownloadBlob = (object: StoredObject) => ({
  size: object.bytes.byteLength,
  type: object.contentType,
  arrayBuffer: async () => {
    effects.push('materialize')
    const { bytes } = object
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  },
})

export const createClient = (_url: string, _key: string): any => ({
  auth: {
    getUser: async (token: string) => {
      if (token !== 'signed-in-user') {
        return { data: { user: null }, error: { message: 'Invalid authentication' } }
      }
      return {
        data: { user: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } },
        error: null,
      }
    },
  },
  storage: {
    from: (bucket: string) => ({
      download: async (key: string) => {
        const object = store.get(`${bucket}/${key}`)
        if (!object) return missing
        effects.push(`download ${bucket}/${key}`)
        return { data: asDownloadBlob(object), error: null }
      },
    }),
  },
  from: (table: string) => ({
    insert: async () => {
      effects.push(`insert ${table}`)
      return { error: null }
    },
    delete: () => ({
      eq: async () => {
        effects.push(`delete ${table}`)
        return { error: null }
      },
    }),
    update: () => ({
      eq: async () => {
        effects.push(`update ${table}`)
        return { error: null }
      },
    }),
  }),
  rpc: async () => ({ data: null, error: null }),
})

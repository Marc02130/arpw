/**
 * Same fflate@0.8.2 unzipSync the processor imports. Records the backing
 * buffer of each inflated member. unzipSync allocates `new Uint8Array(su)`
 * from the zip uncompressed-size field and returns a view of that buffer.
 */
import { unzipSync as realUnzipSync } from 'https://esm.sh/fflate@0.8.2'

export {
  strFromU8,
  unzip,
  zip,
  zipSync,
  inflate,
  inflateSync,
  deflate,
  deflateSync,
  zlibSync,
} from 'https://esm.sh/fflate@0.8.2'

export const inflatedBufferBytes: number[] = []

export const resetInflatedBufferBytes = (): void => {
  inflatedBufferBytes.length = 0
}

export const unzipSync = (data: Uint8Array, opts?: unknown): Record<string, Uint8Array> => {
  const files = realUnzipSync(data, opts as Parameters<typeof realUnzipSync>[1]) as Record<
    string,
    Uint8Array
  >
  for (const file of Object.values(files)) {
    inflatedBufferBytes.push(file.buffer.byteLength)
  }
  return files
}

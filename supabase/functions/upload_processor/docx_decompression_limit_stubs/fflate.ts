import {
  strFromU8,
  strToU8,
  unzipSync as unzipSyncReal,
  zipSync,
} from 'https://esm.sh/fflate@0.8.2'

export { strFromU8, strToU8, zipSync }

let materializedUncompressedBytes = 0

export const resetMaterializedUncompressedBytes = (): void => {
  materializedUncompressedBytes = 0
}

export const materializedUncompressedBytesSinceReset = (): number => materializedUncompressedBytes

export const unzipSync: typeof unzipSyncReal = (data, opts) => {
  const files = unzipSyncReal(data, opts)
  for (const name of Object.keys(files)) {
    materializedUncompressedBytes += files[name]?.length ?? 0
  }
  return files
}

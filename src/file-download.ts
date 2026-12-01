import { createWriteStream } from 'node:fs'
import { link, mkdtemp, rmdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export const MAX_ORIGINAL_BYTES = 512 * 1024 * 1024

/** Treat the name from WeKnora as a display name, never as a path. */
export function safeDownloadName(fileName: string): string {
  const leaf = path.win32.basename(fileName).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .slice(0, 100).replace(/[. ]+$/, '')
  if (!leaf || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(leaf)) return 'weknora-file'
  return leaf
}

export async function saveDownload(
  open: () => Promise<Response>,
  directory: string,
  fileName: string,
  mime: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ path: string, bytes: number }> {
  const staging = await mkdtemp(path.join(directory, '.weknora-download-'))
  const temporaryFile = path.join(staging, 'data')
  const destination = path.join(directory, safeDownloadName(fileName))
  try {
    const response = await open()
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    const length = Number(response.headers.get('content-length'))
    if (!response.body || contentType !== mime || length > maxBytes) {
      await response.body?.cancel()
      throw new Error(`Download must be ${mime} and must not exceed ${maxBytes} bytes`)
    }
    let bytes = 0
    const countBytes = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length
        callback(bytes > maxBytes ? new Error(`Download exceeded ${maxBytes} bytes`) : null, chunk)
      },
    })
    await pipeline(Readable.fromWeb(response.body), countBytes, createWriteStream(temporaryFile, { flags: 'wx' }), { signal })
    signal.throwIfAborted()
    // Publish only a complete file and fail atomically if that name already exists.
    await link(temporaryFile, destination)
    return { path: destination, bytes }
  } finally {
    await unlink(temporaryFile).catch(error => { if (error.code !== 'ENOENT') throw error })
    await rmdir(staging)
  }
}

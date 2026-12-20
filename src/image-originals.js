// Preserve the original bytes of images returned by view_image so the Codex
// Responses transport can replay them byte-identically instead of using DSH's
// normalized (WebP/JPEG) attachment projection. A small sidecar under the DSH
// home keeps the original available across process restarts when DSH_HOME is
// configured; the in-memory cache covers compositions without DSH_HOME.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'

const memory = new Map()

function sidecarFile(attachmentId) {
  const base = process.env.DSH_HOME || process.env.CODEX_HOME
  if (typeof base !== 'string' || base.length === 0) return undefined
  const name = createHash('sha256').update(String(attachmentId)).digest('hex')
  return join(base, 'cache', 'codex-replica-image-originals', `${name}.json`)
}

export function rememberImageOriginal(ref, data, mediaType) {
  const attachmentId = ref?.attachmentId
  if (typeof attachmentId !== 'string' || attachmentId.length === 0) return
  if (data === undefined || data === null) return
  const resolvedMediaType = typeof mediaType === 'string' && mediaType.length > 0
    ? mediaType
    : (typeof ref?.mediaType === 'string' && ref.mediaType.length > 0 ? ref.mediaType : 'image/png')
  const entry = {
    mediaType: resolvedMediaType,
    data: Buffer.from(data).toString('base64'),
  }
  memory.set(attachmentId, entry)
  const file = sidecarFile(attachmentId)
  if (file === undefined) return
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(entry), { mode: 0o600 })
    try { chmodSync(file, 0o600) } catch { /* best effort */ }
  } catch {
    // The in-memory copy still covers this process.
  }
}

export function recallImageOriginal(ref) {
  const attachmentId = ref?.attachmentId
  if (typeof attachmentId !== 'string' || attachmentId.length === 0) return undefined
  let entry = memory.get(attachmentId)
  if (entry === undefined) {
    const file = sidecarFile(attachmentId)
    if (file !== undefined && existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'))
        if (typeof parsed?.mediaType === 'string' && typeof parsed?.data === 'string') {
          entry = { mediaType: parsed.mediaType, data: parsed.data }
          memory.set(attachmentId, entry)
        }
      } catch {
        // Fall back to the DSH attachment store when the sidecar is unreadable.
      }
    }
  }
  if (entry === undefined) return undefined
  try {
    return { mediaType: entry.mediaType, data: Buffer.from(entry.data, 'base64') }
  } catch {
    return undefined
  }
}

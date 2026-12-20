// Preserve the original bytes of images returned by view_image so the Codex
// Responses transport can replay them byte-identically instead of using DSH's
// normalized (WebP/JPEG) attachment projection. A small sidecar under the DSH
// home keeps the original available across process restarts when DSH_HOME is
// configured; the in-memory cache covers compositions without DSH_HOME.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'

const memory = new Map()

// Codex 0.179.0 preserves PNG/JPEG/WebP bytes verbatim only while the image
// fits within a 6000px long edge and 10,240,000 pixels; GIF is converted to a
// single-frame PNG and larger images are re-encoded.
export function isImageOriginalPreservable(ref, mediaType) {
  if (mediaType === undefined || mediaType === 'image/gif') return false
  const width = ref?.originalDimensions?.width ?? ref?.width
  const height = ref?.originalDimensions?.height ?? ref?.height
  if (!(Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0)) return false
  return Math.max(width, height) <= 6000 && width * height <= 10_240_000
}

function sidecarFile(attachmentId) {
  const base = process.env.DSH_HOME || process.env.CODEX_HOME
  if (typeof base !== 'string' || base.length === 0) return undefined
  const name = createHash('sha256').update(String(attachmentId)).digest('hex')
  return join(base, 'cache', 'codex-replica-image-originals', `${name}.json`)
}

function normalizeEntry(parsed) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const entry = {}
  if (typeof parsed.mediaType === 'string' && parsed.mediaType.length > 0) entry.mediaType = parsed.mediaType
  if (typeof parsed.data === 'string') entry.data = parsed.data
  if (typeof parsed.name === 'string') entry.name = parsed.name
  if (parsed.names !== null && typeof parsed.names === 'object' && !Array.isArray(parsed.names)) {
    const names = {}
    for (const [key, value] of Object.entries(parsed.names)) {
      if (typeof value === 'string') names[key] = value
    }
    if (Object.keys(names).length > 0) entry.names = names
  }
  if (parsed.unprocessable === true) entry.unprocessable = true
  return entry
}

function readEntry(attachmentId) {
  let entry = memory.get(attachmentId)
  if (entry !== undefined) return entry
  const file = sidecarFile(attachmentId)
  if (file === undefined || !existsSync(file)) return undefined
  try {
    entry = normalizeEntry(JSON.parse(readFileSync(file, 'utf8')))
    if (entry !== undefined) memory.set(attachmentId, entry)
  } catch {
    // Fall back to the DSH attachment store when the sidecar is unreadable.
  }
  return entry
}

function writeEntry(attachmentId, entry) {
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

function updateEntry(attachmentId, update) {
  const next = { ...(readEntry(attachmentId) ?? {}) }
  update(next)
  writeEntry(attachmentId, next)
}

function setEntryName(entry, ref, name) {
  if (typeof name !== 'string') return
  entry.name = name
  const key = typeof ref?.name === 'string' ? ref.name : ''
  entry.names = { ...(entry.names ?? {}), [key]: name }
}

export function rememberImageOriginal(ref, data, mediaType, metadata = {}) {
  const attachmentId = ref?.attachmentId
  if (typeof attachmentId !== 'string' || attachmentId.length === 0) return
  if (data === undefined || data === null) return
  const resolvedMediaType = typeof mediaType === 'string' && mediaType.length > 0
    ? mediaType
    : (typeof ref?.mediaType === 'string' && ref.mediaType.length > 0 ? ref.mediaType : 'image/png')
  updateEntry(attachmentId, (entry) => {
    entry.mediaType = resolvedMediaType
    entry.data = Buffer.from(data).toString('base64')
    setEntryName(entry, ref, metadata?.name)
    delete entry.unprocessable
  })
}

export function rememberImageName(ref, name) {
  const attachmentId = ref?.attachmentId
  if (typeof attachmentId !== 'string' || attachmentId.length === 0) return
  if (typeof name !== 'string') return
  updateEntry(attachmentId, (entry) => {
    setEntryName(entry, ref, name)
  })
}

export function rememberImageUnprocessable(ref, metadata = {}) {
  const attachmentId = ref?.attachmentId
  if (typeof attachmentId !== 'string' || attachmentId.length === 0) return
  updateEntry(attachmentId, (entry) => {
    entry.unprocessable = true
    delete entry.data
    setEntryName(entry, ref, metadata?.name)
  })
}

export function recallImageRecord(ref) {
  const attachmentId = ref?.attachmentId
  if (typeof attachmentId !== 'string' || attachmentId.length === 0) return undefined
  const entry = readEntry(attachmentId)
  if (entry === undefined) return undefined
  const record = {}
  if (entry.mediaType !== undefined) record.mediaType = entry.mediaType
  const nameKey = typeof ref?.name === 'string' ? ref.name : ''
  const name = typeof entry.names?.[nameKey] === 'string' ? entry.names[nameKey] : entry.name
  if (name !== undefined) record.name = name
  if (entry.unprocessable === true) {
    record.unprocessable = true
    return record
  }
  if (typeof entry.data === 'string') {
    try {
      record.data = Buffer.from(entry.data, 'base64')
    } catch {
      // Ignore malformed sidecar data; callers fall back to DSH storage.
    }
  }
  return record
}

export function recallImageOriginal(ref) {
  const record = recallImageRecord(ref)
  if (record === undefined || record.unprocessable === true || record.data === undefined) return undefined
  return {
    mediaType: record.mediaType ?? 'image/png',
    data: record.data,
    ...(record.name === undefined ? {} : { name: record.name }),
  }
}

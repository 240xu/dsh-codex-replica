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

function sidecarFile(key) {
  const base = process.env.DSH_HOME || process.env.CODEX_HOME
  if (typeof base !== 'string' || base.length === 0) return undefined
  const name = createHash('sha256').update(String(key)).digest('hex')
  return join(base, 'cache', 'codex-replica-image-originals', `${name}.json`)
}

function refKeys(ref) {
  const keys = []
  if (typeof ref?.codexImageKey === 'string' && ref.codexImageKey.length > 0) keys.push(ref.codexImageKey)
  const attachmentId = ref?.attachmentId
  if (typeof attachmentId === 'string' && attachmentId.length > 0 && !keys.includes(attachmentId)) {
    keys.push(attachmentId)
  }
  return keys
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

function readEntryForKeys(keys) {
  for (const key of keys) {
    let entry = memory.get(key)
    if (entry === undefined) {
      const file = sidecarFile(key)
      if (file === undefined || !existsSync(file)) continue
      try {
        entry = normalizeEntry(JSON.parse(readFileSync(file, 'utf8')))
        if (entry !== undefined) memory.set(key, entry)
      } catch {
        // Fall back to the DSH attachment store when the sidecar is unreadable.
      }
    }
    if (entry !== undefined) return entry
  }
  return undefined
}

function readEntry(ref) {
  return readEntryForKeys(refKeys(ref))
}

function writeEntry(key, entry) {
  memory.set(key, entry)
  const file = sidecarFile(key)
  if (file === undefined) return
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(entry), { mode: 0o600 })
    try { chmodSync(file, 0o600) } catch { /* best effort */ }
  } catch {
    // The in-memory copy still covers this process.
  }
}

function updateEntry(ref, update) {
  const keys = refKeys(ref)
  if (keys.length === 0) return
  const next = { ...(readEntry(ref) ?? {}) }
  update(next)
  writeEntry(keys[0], next)
}

function setEntryName(entry, ref, name) {
  if (typeof name !== 'string') return
  entry.name = name
  const key = typeof ref?.name === 'string' ? ref.name : ''
  entry.names = { ...(entry.names ?? {}), [key]: name }
}

export function rememberImageOriginal(ref, data, mediaType, metadata = {}) {
  if (refKeys(ref).length === 0) return
  if (data === undefined || data === null) return
  const resolvedMediaType = typeof mediaType === 'string' && mediaType.length > 0
    ? mediaType
    : (typeof ref?.mediaType === 'string' && ref.mediaType.length > 0 ? ref.mediaType : 'image/png')
  updateEntry(ref, (entry) => {
    entry.mediaType = resolvedMediaType
    entry.data = Buffer.from(data).toString('base64')
    setEntryName(entry, ref, metadata?.name)
    delete entry.unprocessable
  })
}

export function rememberImageName(ref, name) {
  if (refKeys(ref).length === 0) return
  if (typeof name !== 'string') return
  updateEntry(ref, (entry) => {
    setEntryName(entry, ref, name)
  })
}

export function rememberImageUnprocessable(ref, metadata = {}) {
  if (refKeys(ref).length === 0) return
  updateEntry(ref, (entry) => {
    entry.unprocessable = true
    delete entry.data
    setEntryName(entry, ref, metadata?.name)
  })
}

export function recallImageRecord(ref) {
  if (refKeys(ref).length === 0) return undefined
  const entry = readEntry(ref)
  const explicitPath = typeof ref?.codexClientPath === 'string' && ref.codexClientPath.length > 0
    ? ref.codexClientPath
    : undefined
  if (entry === undefined) {
    return explicitPath === undefined ? undefined : { name: explicitPath }
  }
  const record = {}
  if (entry.mediaType !== undefined) record.mediaType = entry.mediaType
  const nameKey = typeof ref?.name === 'string' ? ref.name : ''
  const storedName = typeof entry.names?.[nameKey] === 'string' ? entry.names[nameKey] : entry.name
  const name = explicitPath ?? storedName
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

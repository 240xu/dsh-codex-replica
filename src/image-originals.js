// Preserve the original bytes of images returned by view_image so the Codex
// Responses transport can replay them byte-identically instead of using DSH's
// normalized (WebP/JPEG) attachment projection. A small sidecar under the DSH
// home keeps the original available across process restarts when DSH_HOME is
// configured; the in-memory cache covers compositions without DSH_HOME.

import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

const memory = new Map()
const memorySizes = new Map()
let memoryBytes = 0
const MAX_MEMORY_ENTRIES = 256
const MAX_MEMORY_BYTES = 64 * 1024 * 1024
const SIDECAR_TTL_MS = 7 * 24 * 60 * 60 * 1000
const DEFAULT_MAX_SIDECAR_FILES = 512
const DEFAULT_MAX_SIDECAR_ENTRY_BYTES = 64 * 1024 * 1024
const DEFAULT_MAX_SIDECAR_BYTES = 256 * 1024 * 1024
const PRUNE_INTERVAL_MS = 60 * 1000
let maxSidecarFiles = DEFAULT_MAX_SIDECAR_FILES
let maxSidecarEntryBytes = DEFAULT_MAX_SIDECAR_ENTRY_BYTES
let maxSidecarBytes = DEFAULT_MAX_SIDECAR_BYTES
let lastPruneAt = 0
let sidecarCountKnown = false
let knownSidecarCount = 0
let knownSidecarBytes = 0

export function setImageOriginalsSidecarLimitsForTests(limits = {}) {
  maxSidecarFiles = Number.isFinite(limits?.maxFiles) && limits.maxFiles > 0
    ? limits.maxFiles
    : DEFAULT_MAX_SIDECAR_FILES
  maxSidecarEntryBytes = Number.isFinite(limits?.entryBytes) && limits.entryBytes > 0
    ? limits.entryBytes
    : DEFAULT_MAX_SIDECAR_ENTRY_BYTES
  maxSidecarBytes = Number.isFinite(limits?.maxBytes) && limits.maxBytes > 0
    ? limits.maxBytes
    : DEFAULT_MAX_SIDECAR_BYTES
  lastPruneAt = 0
  sidecarCountKnown = false
  knownSidecarCount = 0
  knownSidecarBytes = 0
}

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

function sidecarDir() {
  const base = process.env.DSH_HOME || process.env.CODEX_HOME
  if (typeof base !== 'string' || base.length === 0) return undefined
  return join(base, 'cache', 'codex-replica-image-originals')
}

function sidecarFile(key) {
  const dir = sidecarDir()
  if (dir === undefined) return undefined
  const name = createHash('sha256').update(String(key)).digest('hex')
  return join(dir, `${name}.json`)
}

function entryBytes(entry) {
  try {
    return JSON.stringify(entry).length
  } catch {
    return 0
  }
}

function trimMemory(keepKey) {
  while (memory.size > MAX_MEMORY_ENTRIES || memoryBytes > MAX_MEMORY_BYTES) {
    if (memory.size <= 1) break
    let oldest
    for (const key of memory.keys()) {
      if (key !== keepKey) {
        oldest = key
        break
      }
    }
    if (oldest === undefined) break
    memory.delete(oldest)
    memoryBytes -= memorySizes.get(oldest) ?? 0
    memorySizes.delete(oldest)
  }
}

function storeMemory(key, entry) {
  const previous = memorySizes.get(key)
  if (previous !== undefined) memoryBytes -= previous
  memory.delete(key)
  memory.set(key, entry)
  const bytes = entryBytes(entry)
  memorySizes.set(key, bytes)
  memoryBytes += bytes
  trimMemory(key)
}

function touchMemory(key, entry) {
  if (!memory.has(key)) return
  memory.delete(key)
  memory.set(key, entry)
}

function readSidecarEntry(file) {
  try {
    const stats = statSync(file)
    if (Date.now() - stats.mtimeMs > SIDECAR_TTL_MS) {
      try { unlinkSync(file) } catch { /* best effort */ }
      return undefined
    }
    return normalizeEntry(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return undefined
  }
}

function writeTextAtomic(file, text) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(temporary, text, { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(temporary, 0o600) } catch { /* best effort */ }
    renameSync(temporary, file)
    return true
  } catch {
    try { unlinkSync(temporary) } catch { /* best effort */ }
    return false
  }
}

export function pruneImageOriginalsSidecars(now = Date.now(), maxFiles = maxSidecarFiles, maxBytes = maxSidecarBytes) {
  const directory = sidecarDir()
  if (directory === undefined) return { removed: 0, kept: 0, bytes: 0 }
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch {
    return { removed: 0, kept: 0, bytes: 0 }
  }
  const kept = []
  let removed = 0
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const path = join(directory, entry.name)
    if (!entry.name.endsWith('.json')) {
      if (entry.name.endsWith('.tmp')) {
        try {
          if (now - statSync(path).mtimeMs > SIDECAR_TTL_MS) {
            unlinkSync(path)
            removed += 1
          }
        } catch {
          // Ignore files that disappeared concurrently.
        }
      }
      continue
    }
    try {
      const stats = statSync(path)
      if (now - stats.mtimeMs > SIDECAR_TTL_MS) {
        unlinkSync(path)
        removed += 1
        continue
      }
      kept.push({ path, mtimeMs: stats.mtimeMs, size: stats.size })
    } catch {
      // Ignore files that disappeared concurrently.
    }
  }
  kept.sort((left, right) => left.mtimeMs - right.mtimeMs)
  while (kept.length > maxFiles) {
    const oldest = kept.shift()
    try {
      unlinkSync(oldest.path)
      removed += 1
    } catch {
      // Ignore files that disappeared concurrently.
    }
  }
  let totalBytes = 0
  for (const item of kept) totalBytes += item.size
  while (totalBytes > maxBytes && kept.length > 0) {
    const oldest = kept.shift()
    totalBytes -= oldest.size
    try {
      unlinkSync(oldest.path)
      removed += 1
    } catch {
      // Ignore files that disappeared concurrently.
    }
  }
  return { removed, kept: kept.length, bytes: totalBytes }
}

function pruneImageOriginalsSidecarsToTarget(now) {
  const result = pruneImageOriginalsSidecars(now, Math.floor(maxSidecarFiles * 3 / 4), maxSidecarBytes)
  sidecarCountKnown = true
  knownSidecarCount = result.kept
  knownSidecarBytes = result.bytes
  lastPruneAt = now
}

function noteSidecarWrite(bytes) {
  const now = Date.now()
  if (!sidecarCountKnown) {
    pruneImageOriginalsSidecarsToTarget(now)
    return
  }
  knownSidecarCount += 1
  knownSidecarBytes += bytes
  if (knownSidecarCount > maxSidecarFiles
    || knownSidecarBytes > maxSidecarBytes
    || now - lastPruneAt >= PRUNE_INTERVAL_MS) {
    pruneImageOriginalsSidecarsToTarget(now)
  }
}

export function clearImageOriginalsMemory() {
  memory.clear()
  memorySizes.clear()
  memoryBytes = 0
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
    if (entry !== undefined) {
      touchMemory(key, entry)
    } else {
      const file = sidecarFile(key)
      if (file === undefined) continue
      entry = readSidecarEntry(file)
      if (entry !== undefined) storeMemory(key, entry)
    }
    if (entry !== undefined) return entry
  }
  return undefined
}

function readEntry(ref) {
  return readEntryForKeys(refKeys(ref))
}

function writeEntry(key, entry) {
  storeMemory(key, entry)
  const file = sidecarFile(key)
  if (file === undefined) return
  // The in-memory copy still covers this process when the sidecar fails.
  const text = JSON.stringify(entry)
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > maxSidecarEntryBytes) return
  if (writeTextAtomic(file, text)) noteSidecarWrite(bytes)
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

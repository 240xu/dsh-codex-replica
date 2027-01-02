// Snapshots used to reproduce Codex MultiAgentV2 full-history forks. DSH's
// in-process fork backend seeds only completed parent turns, but Codex forks a
// child while the parent's spawn_agent tool call is still in flight, so the
// child request contains the parent's current request prefix plus the spawn
// call with an "aborted" output. The Responses transport records each
// non-auxiliary request input and the latest response tool items; spawn_agent
// captures the pair at delegation time for the child session.
//
// The in-process tables are bounded FIFO caches. Fork snapshots are also
// written once to a durable per-child sidecar under DSH_HOME so an evicted or
// cold-restored child keeps its inherited prefix. The host Session log cannot
// carry this metadata safely: unknown log-only event types are refused on
// restore unless marked ignorable, which an out-of-repo plugin cannot set
// through Session.append().
//
// Sidecars are deliberately bounded: oversized snapshots stay memory-only, and
// records expire after 24 hours or are pruned when the per-directory file caps
// are exceeded. Only hash-named files inside child-forks/{snapshots,aliases}
// are ever touched.

import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dshHomeDir } from './account-proxy.js'
import { isPlaintextToolCall } from './multiagent-v2-messages.js'

const MAX_ENTRIES = 64
const STORE_VERSION = 1
const FORK_STORE_TTL_MS = 24 * 60 * 60 * 1000
const MAX_SNAPSHOT_FILES = 128
const MAX_ALIAS_FILES = 512
const MAX_PERSISTED_STRING_CHARS = 32 * 1024
const MAX_PERSISTED_BYTES = 512 * 1024
const STORE_FILE_PATTERN = /^[0-9a-f]{64}\.json$/
const NEGATIVE_TTL_MS = 5000
const MAX_NEGATIVE_ENTRIES = 512
const MAX_SESSION_CLEANUP_IDS = 4096
const MAX_SESSION_CLEANUP_ID_LENGTH = 1024
const MAX_REQUEST_INPUT_ENTRY_BYTES = 4 * 1024 * 1024
const MAX_REQUEST_INPUT_TOTAL_BYTES = 8 * 1024 * 1024
const MAX_RESPONSE_TOOL_ENTRY_BYTES = 4 * 1024 * 1024
const MAX_RESPONSE_TOOL_TOTAL_BYTES = 8 * 1024 * 1024
const MAX_CHILD_FORK_MEMORY_BYTES = 8 * 1024 * 1024
const MEMORY_PRUNE_INTERVAL_MS = 60 * 60 * 1000
const requestInputs = new Map()
const responseToolItems = new Map()
const requestInputSizes = new Map()
const requestInputTotals = { bytes: 0 }
const responseToolItemSizes = new Map()
const responseToolItemTotals = { bytes: 0 }
// Every child or alias key mapped to its snapshot.
const childForks = new Map()
// Distinct children in FIFO order. Aliases attach to one child entry and never
// consume additional cache slots.
const childForkPrimaries = new Map()
const childForkMisses = new Map()
const childForkPayloadSizes = new WeakMap()
let lastMemoryPruneAt = 0

function jsonBytes(value) {
  try {
    return JSON.stringify(value).length
  } catch {
    return 0
  }
}

function payloadBytes(value) {
  if (value === null || typeof value !== 'object') return 0
  let bytes = childForkPayloadSizes.get(value)
  if (bytes === undefined) {
    bytes = jsonBytes(value)
    childForkPayloadSizes.set(value, bytes)
  }
  return bytes
}

function childForksPayloadBytes() {
  const seen = new Set()
  let total = 0
  for (const entry of childForkPrimaries.values()) {
    for (const value of [entry?.snapshot?.parentInput, entry?.snapshot?.toolItem]) {
      if (value === null || typeof value !== 'object' || seen.has(value)) continue
      seen.add(value)
      total += payloadBytes(value)
    }
  }
  return total
}

function entryHasPayload(entry) {
  const snapshot = entry?.snapshot
  return snapshot !== null && typeof snapshot === 'object'
    && (snapshot.parentInput !== undefined || snapshot.toolItem !== undefined)
}

function evictEntryPayload(entry) {
  const snapshot = entry?.snapshot
  if (snapshot === null || typeof snapshot !== 'object') return false
  let changed = false
  if (snapshot.parentInput !== undefined) {
    snapshot.parentInput = undefined
    changed = true
  }
  if (snapshot.toolItem !== undefined) {
    snapshot.toolItem = undefined
    changed = true
  }
  if (changed) entry.payloadHydrationChecked = false
  return changed
}

function touchChildFork(primary) {
  const entry = childForkPrimaries.get(primary)
  if (entry === undefined) return
  childForkPrimaries.delete(primary)
  childForkPrimaries.set(primary, entry)
}

function trimChildForkPayloads() {
  let total = childForksPayloadBytes()
  if (total <= MAX_CHILD_FORK_MEMORY_BYTES) return
  // Prefer evicting persisted (recoverable on lookup) payloads first, then
  // the least-recently-used non-persisted snapshots. Metadata stays available.
  const ordered = [...childForkPrimaries.values()].sort((left, right) => {
    const leftPersisted = left?.persisted === true ? 0 : 1
    const rightPersisted = right?.persisted === true ? 0 : 1
    return leftPersisted - rightPersisted
  })
  for (const entry of ordered) {
    const snapshot = entry?.snapshot
    if (snapshot === null || typeof snapshot !== 'object') continue
    if (snapshot.parentInput === undefined && snapshot.toolItem === undefined) continue
    evictEntryPayload(entry)
    total = childForksPayloadBytes()
    if (total <= MAX_CHILD_FORK_MEMORY_BYTES) return
  }
}

function setBoundedEntry(map, sizes, totals, key, value, bytes, maxEntryBytes, maxTotalBytes) {
  const previous = sizes.get(key)
  if (previous !== undefined) {
    totals.bytes -= previous
    sizes.delete(key)
    map.delete(key)
  }
  if (bytes > maxEntryBytes) return false
  map.set(key, value)
  sizes.set(key, bytes)
  totals.bytes += bytes
  while (map.size > MAX_ENTRIES || totals.bytes > maxTotalBytes) {
    if (map.size <= 1) break
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
    totals.bytes -= sizes.get(oldest) ?? 0
    sizes.delete(oldest)
  }
  return true
}

function cloneJson(value) {
  if (value === undefined) return undefined
  try { return JSON.parse(JSON.stringify(value)) } catch { return undefined }
}

export function childForkStoreDir(env = process.env) {
  return join(dshHomeDir(env), 'state', 'codex-replica', 'child-forks')
}

function keyDigest(key) {
  return createHash('sha256').update(String(key)).digest('hex')
}

function forkSnapshotPath(key) {
  return join(childForkStoreDir(), 'snapshots', `${keyDigest(key)}.json`)
}

function forkAliasPath(key) {
  return join(childForkStoreDir(), 'aliases', `${keyDigest(key)}.json`)
}

function removeStoreFile(file) {
  try { rmSync(file, { force: true }) } catch { /* best effort */ }
}

function writeTextAtomic(file, text) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(temporary, text, { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, file)
    return true
  } catch {
    removeStoreFile(temporary)
    return false
  }
}

function writeJsonAtomic(file, value) {
  return writeTextAtomic(file, JSON.stringify(value))
}

function exceedsPersistedLimits(value, depth = 0) {
  if (typeof value === 'string') return value.length > MAX_PERSISTED_STRING_CHARS
  if (value === null || typeof value !== 'object') return false
  if (depth > 32) return true
  if (Array.isArray(value)) {
    for (const item of value) {
      if (exceedsPersistedLimits(item, depth + 1)) return true
    }
    return false
  }
  for (const key of Object.keys(value)) {
    if (exceedsPersistedLimits(value[key], depth + 1)) return true
  }
  return false
}

function serializeSnapshotRecord(key, snapshot, createdAt = Date.now()) {
  if (exceedsPersistedLimits(snapshot, 0)) return undefined
  let text
  try {
    text = JSON.stringify({ version: STORE_VERSION, childId: key, createdAt, snapshot })
  } catch {
    return undefined
  }
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_PERSISTED_BYTES) return undefined
  return text
}

function sanitizeSnapshot(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const toolItem = raw.toolItem !== null && typeof raw.toolItem === 'object' && !Array.isArray(raw.toolItem)
    ? cloneJson(raw.toolItem)
    : undefined
  const parentInput = Array.isArray(raw.parentInput) ? cloneJson(raw.parentInput) : undefined
  const stringOrUndefined = (value) => (typeof value === 'string' ? value : undefined)
  const format = raw.messageFormat === 'plaintext' || raw.messageFormat === 'encrypted'
    ? raw.messageFormat
    : (isPlaintextToolCall(toolItem) ? 'plaintext' : 'encrypted')
  return {
    parentSessionId: raw.parentSessionId === undefined || raw.parentSessionId === null
      ? undefined
      : String(raw.parentSessionId),
    callId: raw.callId === undefined || raw.callId === null ? undefined : String(raw.callId),
    taskName: stringOrUndefined(raw.taskName),
    taskPath: stringOrUndefined(raw.taskPath),
    message: stringOrUndefined(raw.message),
    authorPath: stringOrUndefined(raw.authorPath),
    fork: raw.fork === true,
    messageFormat: format,
    parentInput,
    toolItem,
  }
}

function storeFiles(directory) {
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch {
    return []
  }
  const files = []
  for (const entry of entries) {
    if (!entry.isFile() || !STORE_FILE_PATTERN.test(entry.name)) continue
    const path = join(directory, entry.name)
    try {
      const stats = statSync(path)
      files.push({ name: entry.name, path, mtimeMs: stats.mtimeMs })
    } catch {
      // Raced deletion; ignore.
    }
  }
  return files
}

function pruneChildForkStore(now = Date.now()) {
  const snapshotDirectory = join(childForkStoreDir(), 'snapshots')
  const aliasDirectory = join(childForkStoreDir(), 'aliases')
  const keptSnapshots = []
  for (const file of storeFiles(snapshotDirectory)) {
    if (now - file.mtimeMs > FORK_STORE_TTL_MS) removeStoreFile(file.path)
    else keptSnapshots.push(file)
  }
  keptSnapshots.sort((left, right) => left.mtimeMs - right.mtimeMs)
  while (keptSnapshots.length > MAX_SNAPSHOT_FILES) {
    const oldest = keptSnapshots.shift()
    removeStoreFile(oldest.path)
  }
  const remainingSnapshotNames = new Set(keptSnapshots.map((file) => file.name))

  const keptAliases = []
  for (const file of storeFiles(aliasDirectory)) {
    if (now - file.mtimeMs > FORK_STORE_TTL_MS) {
      removeStoreFile(file.path)
      continue
    }
    let record
    try {
      record = JSON.parse(readFileSync(file.path, 'utf8'))
    } catch {
      removeStoreFile(file.path)
      continue
    }
    if (record === null || typeof record !== 'object'
      || typeof record.childId !== 'string' || record.childId.length === 0
      || !remainingSnapshotNames.has(`${keyDigest(record.childId)}.json`)) {
      removeStoreFile(file.path)
      continue
    }
    keptAliases.push(file)
  }
  keptAliases.sort((left, right) => left.mtimeMs - right.mtimeMs)
  while (keptAliases.length > MAX_ALIAS_FILES) {
    const oldest = keptAliases.shift()
    removeStoreFile(oldest.path)
  }
}

function persistChildForkSnapshot(key, snapshot, createdAt = Date.now()) {
  const file = forkSnapshotPath(key)
  const text = serializeSnapshotRecord(key, snapshot, createdAt)
  if (text === undefined) {
    // Do not keep stale history for this child; memory still has the snapshot.
    removeStoreFile(file)
    return false
  }
  if (!writeTextAtomic(file, text)) return false
  pruneChildForkStore()
  return true
}

function persistChildForkAlias(alias, primary) {
  if (alias === primary) return
  const record = { version: STORE_VERSION, alias, childId: primary, createdAt: Date.now() }
  if (writeJsonAtomic(forkAliasPath(alias), record)) pruneChildForkStore()
}

function readFreshRecord(file) {
  let stats
  let record
  try {
    stats = lstatSync(file)
    if (stats.isSymbolicLink() || !stats.isFile()) return undefined
    record = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return undefined
  const createdAt = typeof record.createdAt === 'number' && Number.isFinite(record.createdAt)
    ? record.createdAt
    : stats.mtimeMs
  if (Date.now() - createdAt > FORK_STORE_TTL_MS) {
    removeStoreFile(file)
    return undefined
  }
  return record
}

function readSnapshotRecord(primary) {
  const record = readFreshRecord(forkSnapshotPath(primary))
  if (record === undefined) return undefined
  if (record.version !== STORE_VERSION || record.childId !== primary) return undefined
  const snapshot = sanitizeSnapshot(record.snapshot)
  if (snapshot === undefined) return undefined
  const createdAt = typeof record.createdAt === 'number' && Number.isFinite(record.createdAt)
    ? record.createdAt
    : Date.now()
  return { snapshot, createdAt }
}

function readAliasRecord(alias) {
  const record = readFreshRecord(forkAliasPath(alias))
  if (record === undefined) return undefined
  if (record.version !== STORE_VERSION || record.alias !== alias) return undefined
  if (typeof record.childId !== 'string' || record.childId.length === 0 || record.childId === alias) return undefined
  return record.childId
}

function loadChildForkFromStore(key) {
  const direct = readSnapshotRecord(key)
  if (direct !== undefined) return { primary: key, snapshot: direct.snapshot, createdAt: direct.createdAt }
  const target = readAliasRecord(key)
  if (target === undefined) return undefined
  const snapshotRecord = readSnapshotRecord(target)
  if (snapshotRecord === undefined) {
    removeStoreFile(forkAliasPath(key))
    return undefined
  }
  return { primary: target, snapshot: snapshotRecord.snapshot, createdAt: snapshotRecord.createdAt }
}

function evictPersistedPayloadsForRoom(keepPrimary, neededBytes) {
  if (childForksPayloadBytes() + neededBytes <= MAX_CHILD_FORK_MEMORY_BYTES) return true
  for (const [primary, entry] of childForkPrimaries) {
    if (primary === keepPrimary) continue
    if (entry?.persisted !== true || !entryHasPayload(entry)) continue
    evictEntryPayload(entry)
    if (childForksPayloadBytes() + neededBytes <= MAX_CHILD_FORK_MEMORY_BYTES) return true
  }
  return childForksPayloadBytes() + neededBytes <= MAX_CHILD_FORK_MEMORY_BYTES
}

function hydrateEntryPayload(primary, entry) {
  const snapshot = entry?.snapshot
  if (snapshot === null || typeof snapshot !== 'object') return
  const needsParent = snapshot.parentInput === undefined
  const needsTool = snapshot.toolItem === undefined
  if (!needsParent && !needsTool) return
  if (entry.payloadHydrationChecked === true) return
  const loaded = loadChildForkFromStore(primary)
  if (loaded === undefined) {
    entry.persisted = false
    entry.payloadHydrationChecked = true
    return
  }
  const additions = []
  if (needsParent && loaded.snapshot.parentInput !== undefined) additions.push(['parentInput', loaded.snapshot.parentInput])
  if (needsTool && loaded.snapshot.toolItem !== undefined) additions.push(['toolItem', loaded.snapshot.toolItem])
  if (additions.length === 0) {
    entry.payloadHydrationChecked = true
    return
  }
  const seen = new Set()
  let addBytes = 0
  for (const [, value] of additions) {
    if (value === null || typeof value !== 'object' || seen.has(value)) continue
    seen.add(value)
    addBytes += payloadBytes(value)
  }
  if (!evictPersistedPayloadsForRoom(primary, addBytes)) {
    // Memory pressure is transient: leave hydration unchecked so a later
    // lookup retries once another payload eviction frees enough room.
    entry.payloadHydrationChecked = false
    return
  }
  for (const [field, value] of additions) snapshot[field] = value
  entry.persisted = true
  entry.payloadHydrationChecked = true
}

function trimChildForks() {
  while (childForkPrimaries.size > MAX_ENTRIES) {
    const oldest = childForkPrimaries.entries().next().value
    if (oldest === undefined) break
    const [primary, entry] = oldest
    childForkPrimaries.delete(primary)
    for (const key of entry.aliases) {
      if (childForks.get(key) === entry.snapshot) childForks.delete(key)
    }
    if (childForks.get(primary) === entry.snapshot) childForks.delete(primary)
  }
  trimChildForkPayloads()
}

function expireChildFork(primary) {
  const entry = childForkPrimaries.get(primary)
  if (entry === undefined) return
  childForkPrimaries.delete(primary)
  for (const key of entry.aliases) {
    if (childForks.get(key) === entry.snapshot) childForks.delete(key)
  }
  if (childForks.get(primary) === entry.snapshot) childForks.delete(primary)
}

function negativeMissActive(key, now = Date.now()) {
  const until = childForkMisses.get(key)
  if (until === undefined) return false
  if (until <= now) {
    childForkMisses.delete(key)
    return false
  }
  childForkMisses.delete(key)
  childForkMisses.set(key, until)
  return true
}

function rememberNegativeMiss(key, now = Date.now()) {
  childForkMisses.delete(key)
  childForkMisses.set(key, now + NEGATIVE_TTL_MS)
  while (childForkMisses.size > MAX_NEGATIVE_ENTRIES) {
    const oldest = childForkMisses.keys().next().value
    if (oldest === undefined) break
    childForkMisses.delete(oldest)
  }
}

function clearNegativeMiss(key) {
  childForkMisses.delete(key)
}

function rememberChildFork(primary, snapshot, extraKey, createdAt = Date.now()) {
  let entry = childForkPrimaries.get(primary)
  if (entry !== undefined) {
    entry.snapshot = snapshot
    entry.createdAt = createdAt
    entry.persisted = false
    entry.payloadHydrationChecked = false
    childForkPrimaries.delete(primary)
  } else {
    entry = { snapshot, aliases: new Set(), createdAt, persisted: false, payloadHydrationChecked: false }
  }
  childForkPrimaries.set(primary, entry)
  entry.aliases.add(primary)
  if (extraKey !== undefined && extraKey !== null) {
    const key = String(extraKey)
    if (key.length > 0) entry.aliases.add(key)
  }
  for (const key of entry.aliases) childForks.set(key, snapshot)
  trimChildForks()
}

function primaryInMemory(key) {
  if (childForkPrimaries.has(key)) return key
  for (const [primary, entry] of childForkPrimaries) {
    if (entry.aliases.has(key)) return primary
  }
  const snapshot = childForks.get(key)
  if (snapshot === undefined) return undefined
  for (const [primary, entry] of childForkPrimaries) {
    if (entry.snapshot === snapshot) return primary
  }
  return undefined
}

export function rememberRequestInput(sessionId, input) {
  if (sessionId === undefined || sessionId === null) return
  const key = String(sessionId)
  if (key.length === 0 || !Array.isArray(input)) return
  const cloned = cloneJson(input)
  if (cloned === undefined) return
  setBoundedEntry(
    requestInputs,
    requestInputSizes,
    requestInputTotals,
    key,
    cloned,
    jsonBytes(cloned),
    MAX_REQUEST_INPUT_ENTRY_BYTES,
    MAX_REQUEST_INPUT_TOTAL_BYTES,
  )
}

export function rememberResponseToolItems(sessionId, items) {
  if (sessionId === undefined || sessionId === null) return
  const key = String(sessionId)
  if (key.length === 0 || !Array.isArray(items)) return
  const byCallId = new Map()
  let bytes = 0
  for (const item of items) {
    if (item === null || typeof item !== 'object') continue
    if (typeof item.call_id !== 'string' || item.call_id.length === 0) continue
    const cloned = cloneJson(item)
    if (cloned === undefined) continue
    byCallId.set(item.call_id, cloned)
    bytes += jsonBytes(cloned)
  }
  setBoundedEntry(
    responseToolItems,
    responseToolItemSizes,
    responseToolItemTotals,
    key,
    byCallId,
    bytes,
    MAX_RESPONSE_TOOL_ENTRY_BYTES,
    MAX_RESPONSE_TOOL_TOTAL_BYTES,
  )
}

export function lookupResponseToolItem(sessionId, callId) {
  if (sessionId === undefined || sessionId === null) return undefined
  if (callId === undefined || callId === null) return undefined
  const byCallId = responseToolItems.get(String(sessionId))
  return byCallId?.get(String(callId))
}

export function captureChildForkSnapshot({
  childId,
  parentSessionId,
  callId,
  taskName,
  taskPath,
  message,
  authorPath,
  fork,
  messageFormat,
}) {
  if (childId === undefined || childId === null) return
  const key = String(childId)
  if (key.length === 0) return
  const parentKey = parentSessionId === undefined || parentSessionId === null ? undefined : String(parentSessionId)
  const parentInput = parentKey === undefined ? undefined : requestInputs.get(parentKey)
  const toolItems = parentKey === undefined ? undefined : responseToolItems.get(parentKey)
  const toolItem = toolItems?.get(String(callId ?? ''))
  const format = messageFormat === 'plaintext' || messageFormat === 'encrypted'
    ? messageFormat
    : (isPlaintextToolCall(toolItem) ? 'plaintext' : 'encrypted')
  const snapshot = {
    parentSessionId: parentKey,
    callId: callId === undefined || callId === null ? undefined : String(callId),
    taskName,
    taskPath,
    message,
    authorPath,
    fork: fork === true,
    messageFormat: format,
    // Inputs in requestInputs/responseToolItems are already cloned and never
    // mutated after insertion; share them across snapshots instead of
    // retaining a full copy per child.
    parentInput,
    toolItem,
  }
  for (const [primary, entry] of childForkPrimaries) {
    if (primary === key) continue
    if (entry.aliases.delete(key) && childForks.get(key) === entry.snapshot) childForks.delete(key)
  }
  const createdAt = Date.now()
  clearNegativeMiss(key)
  rememberChildFork(key, snapshot, undefined, createdAt)
  const persisted = persistChildForkSnapshot(key, snapshot, createdAt)
  const entry = childForkPrimaries.get(key)
  if (entry !== undefined) {
    entry.persisted = persisted && entryHasPayload(entry)
    entry.payloadHydrationChecked = false
  }
}

export function aliasChildFork(aliasId, childId) {
  if (aliasId === undefined || aliasId === null) return
  const alias = String(aliasId)
  if (alias.length === 0 || alias === String(childId)) return
  const childKey = String(childId)
  clearNegativeMiss(alias)
  clearNegativeMiss(childKey)
  let primary = primaryInMemory(childKey)
  if (primary === undefined) {
    const loaded = loadChildForkFromStore(childKey)
    if (loaded !== undefined) {
      primary = loaded.primary
      const loadedHasPayload = loaded.snapshot.parentInput !== undefined || loaded.snapshot.toolItem !== undefined
      rememberChildFork(primary, loaded.snapshot, childKey, loaded.createdAt)
      const loadedEntry = childForkPrimaries.get(primary)
      if (loadedEntry !== undefined) {
        loadedEntry.persisted = loadedHasPayload
        loadedEntry.payloadHydrationChecked = true
      }
    }
  }
  if (primary === undefined) return
  if (primary !== alias && childForkPrimaries.has(alias)) return
  const entry = childForkPrimaries.get(primary)
  if (entry === undefined) return
  for (const [otherPrimary, otherEntry] of childForkPrimaries) {
    if (otherPrimary === primary) continue
    if (otherEntry.aliases.delete(alias) && childForks.get(alias) === otherEntry.snapshot) {
      childForks.delete(alias)
    }
  }
  entry.aliases.add(alias)
  childForks.set(alias, entry.snapshot)
  persistChildForkAlias(alias, primary)
}

export function lookupChildFork(childSessionId) {
  if (childSessionId === undefined || childSessionId === null) return undefined
  const key = String(childSessionId)
  if (key.length === 0) return undefined
  const cached = childForks.get(key)
  if (cached !== undefined) {
    const primary = primaryInMemory(key)
    const entry = primary === undefined ? undefined : childForkPrimaries.get(primary)
    if (entry === undefined || Date.now() - entry.createdAt <= FORK_STORE_TTL_MS) {
      if (entry !== undefined) {
        touchChildFork(primary)
        if (entry.persisted === true) hydrateEntryPayload(primary, entry)
      }
      return cached
    }
    expireChildFork(primary)
  }
  if (negativeMissActive(key)) return undefined
  const loaded = loadChildForkFromStore(key)
  if (loaded === undefined) {
    const now = Date.now()
    if (now - lastMemoryPruneAt >= MEMORY_PRUNE_INTERVAL_MS) {
      lastMemoryPruneAt = now
      pruneChildForkStore(now)
    }
    rememberNegativeMiss(key)
    return undefined
  }
  clearNegativeMiss(key)
  const loadedHasPayload = loaded.snapshot.parentInput !== undefined || loaded.snapshot.toolItem !== undefined
  rememberChildFork(loaded.primary, loaded.snapshot, key, loaded.createdAt)
  const loadedEntry = childForkPrimaries.get(loaded.primary)
  if (loadedEntry !== undefined) {
    loadedEntry.persisted = loadedHasPayload
    loadedEntry.payloadHydrationChecked = true
  }
  return loaded.snapshot
}

function deleteSessionMemoryKey(key) {
  const requestBytes = requestInputSizes.get(key)
  if (requestBytes !== undefined) {
    requestInputSizes.delete(key)
    requestInputTotals.bytes = Math.max(0, requestInputTotals.bytes - requestBytes)
  }
  requestInputs.delete(key)
  const responseBytes = responseToolItemSizes.get(key)
  if (responseBytes !== undefined) {
    responseToolItemSizes.delete(key)
    responseToolItemTotals.bytes = Math.max(0, responseToolItemTotals.bytes - responseBytes)
  }
  responseToolItems.delete(key)
  childForkMisses.delete(key)
}

/**
 * Drop process-local fork-history state for permanently deleted sessions.
 * Removing a child's id, alias, or primary also drops the sibling aliases and
 * the other primary id that name the same fork, plus their request inputs,
 * response tool items, and negative lookups, keeping bounded-map totals exact.
 * @param {Iterable<unknown>} ids
 */
export function clearForkHistoryForSessions(ids) {
  const wanted = new Set()
  for (const raw of Array.isArray(ids) ? ids : [ids]) {
    if (typeof raw !== 'string' && typeof raw !== 'number') continue
    const key = String(raw)
    if (key.length === 0 || key.length > MAX_SESSION_CLEANUP_ID_LENGTH) continue
    wanted.add(key)
    if (wanted.size >= MAX_SESSION_CLEANUP_IDS) break
  }
  if (wanted.size === 0) return
  for (const key of wanted) deleteSessionMemoryKey(key)
  for (const [primary, entry] of [...childForkPrimaries]) {
    let remove = wanted.has(primary)
    if (!remove) {
      for (const alias of entry.aliases) {
        if (wanted.has(alias)) {
          remove = true
          break
        }
      }
    }
    if (!remove) continue
    childForkPrimaries.delete(primary)
    const keys = new Set([primary, ...entry.aliases])
    for (const key of keys) {
      if (childForks.get(key) === entry.snapshot) childForks.delete(key)
      deleteSessionMemoryKey(key)
    }
  }
  for (const key of wanted) childForks.delete(key)
}

export function forkHistoryCacheStatsForTests() {
  return { primaries: childForkPrimaries.size, keys: childForks.size, bytes: childForksPayloadBytes() }
}

export function resetForkHistoryForTests() {
  requestInputs.clear()
  requestInputSizes.clear()
  requestInputTotals.bytes = 0
  responseToolItems.clear()
  responseToolItemSizes.clear()
  responseToolItemTotals.bytes = 0
  childForks.clear()
  childForkPrimaries.clear()
  childForkMisses.clear()
  lastMemoryPruneAt = 0
}

export function resetForkHistoryPersistenceForTests() {
  try { rmSync(childForkStoreDir(), { recursive: true, force: true }) } catch { /* best effort */ }
}

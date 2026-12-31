// Side channel for Code Mode notify() outputs. The JS runtime returns notify
// values as extra custom_tool_call_output history items rather than folding
// them into the main exec output; DSH tool messages cannot carry that extra
// item, so the tool host records it by session/call id and the Responses
// transport replays it after the main output. A sidecar under the DSH home
// preserves the notifications across process restarts when DSH_HOME is set.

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
const memoryTotals = { bytes: 0 }
const objectiveMemory = new Map()
const objectiveSizes = new Map()
const objectiveTotals = { bytes: 0 }
const MAX_MEMORY_ENTRIES = 512
const MAX_MEMORY_BYTES = 16 * 1024 * 1024
const SIDECAR_TTL_MS = 7 * 24 * 60 * 60 * 1000
const DEFAULT_MAX_SIDECAR_FILES = 512
const DEFAULT_MAX_SIDECAR_ENTRY_BYTES = 1024 * 1024
const DEFAULT_MAX_SIDECAR_BYTES = 64 * 1024 * 1024
const PRUNE_INTERVAL_MS = 60 * 1000
let maxSidecarFiles = DEFAULT_MAX_SIDECAR_FILES
let maxSidecarEntryBytes = DEFAULT_MAX_SIDECAR_ENTRY_BYTES
let maxSidecarBytes = DEFAULT_MAX_SIDECAR_BYTES
let lastPruneAt = 0
const sidecarCounts = {
  notify: { known: false, count: 0, bytes: 0 },
  goal: { known: false, count: 0, bytes: 0 },
}

export function setCodeModeNotifySidecarLimitsForTests(limits = {}) {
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
  sidecarCounts.notify = { known: false, count: 0, bytes: 0 }
  sidecarCounts.goal = { known: false, count: 0, bytes: 0 }
}

function cacheKey(sessionId, callId) {
  return `${String(sessionId ?? '')}\u0000${String(callId ?? '')}`
}

function sidecarDirectory(name) {
  const base = process.env.DSH_HOME || process.env.CODEX_HOME
  if (typeof base !== 'string' || base.length === 0) return undefined
  return join(base, 'cache', name)
}

function sidecarFile(sessionId, callId) {
  const directory = sidecarDirectory('codex-replica-code-mode-notify')
  if (directory === undefined) return undefined
  const name = createHash('sha256').update(cacheKey(sessionId, callId)).digest('hex')
  return join(directory, `${name}.json`)
}

function jsonBytes(value) {
  try {
    return JSON.stringify(value).length
  } catch {
    return 0
  }
}

function trimMemory(map, sizes, totals, keepKey) {
  while (map.size > MAX_MEMORY_ENTRIES || totals.bytes > MAX_MEMORY_BYTES) {
    if (map.size <= 1) break
    let oldest
    for (const key of map.keys()) {
      if (key !== keepKey) {
        oldest = key
        break
      }
    }
    if (oldest === undefined) break
    map.delete(oldest)
    totals.bytes -= sizes.get(oldest) ?? 0
    sizes.delete(oldest)
  }
}

function storeMemory(map, sizes, totals, key, value) {
  const previous = sizes.get(key)
  if (previous !== undefined) totals.bytes -= previous
  map.delete(key)
  map.set(key, value)
  const bytes = jsonBytes(value)
  sizes.set(key, bytes)
  totals.bytes += bytes
  trimMemory(map, sizes, totals, key)
}

function deleteMemoryKeys(map, sizes, totals, keys) {
  for (const key of keys) {
    if (!map.delete(key)) continue
    totals.bytes -= sizes.get(key) ?? 0
    sizes.delete(key)
  }
}

function touchMemory(map, key, value) {
  if (!map.has(key)) return
  map.delete(key)
  map.set(key, value)
}

function readSidecarJson(file) {
  try {
    const stats = statSync(file)
    if (Date.now() - stats.mtimeMs > SIDECAR_TTL_MS) {
      try { unlinkSync(file) } catch { /* best effort */ }
      return undefined
    }
    return JSON.parse(readFileSync(file, 'utf8'))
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

function pruneDirectory(directory, now, maxFiles = maxSidecarFiles, maxBytes = maxSidecarBytes) {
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

export function pruneCodeModeNotifySidecars(now = Date.now(), maxFiles = maxSidecarFiles, maxBytes = maxSidecarBytes) {
  return {
    notify: pruneDirectory(sidecarDirectory('codex-replica-code-mode-notify'), now, maxFiles, maxBytes),
    goal: pruneDirectory(sidecarDirectory('codex-replica-code-mode-goal'), now, maxFiles, maxBytes),
  }
}

function pruneCodeModeNotifySidecarsToTarget(now) {
  const result = pruneCodeModeNotifySidecars(now, Math.floor(maxSidecarFiles * 3 / 4), maxSidecarBytes)
  sidecarCounts.notify = { known: true, count: result.notify.kept, bytes: result.notify.bytes }
  sidecarCounts.goal = { known: true, count: result.goal.kept, bytes: result.goal.bytes }
  lastPruneAt = now
}

function noteSidecarWrite(kind, bytes) {
  const now = Date.now()
  const state = sidecarCounts[kind]
  if (!state.known) {
    pruneCodeModeNotifySidecarsToTarget(now)
    return
  }
  state.count += 1
  state.bytes += bytes
  if (state.count > maxSidecarFiles
    || state.bytes > maxSidecarBytes
    || now - lastPruneAt >= PRUNE_INTERVAL_MS) {
    pruneCodeModeNotifySidecarsToTarget(now)
  }
}

export function rememberCodeModeNotification(sessionId, callId, text, displayCallId = callId) {
  if (typeof callId !== 'string' || callId.length === 0) return
  if (typeof text !== 'string' || text.length === 0) return
  const key = cacheKey(sessionId, callId)
  const list = memory.get(key) ?? []
  list.push({
    output: text,
    callId: typeof displayCallId === 'string' && displayCallId.length > 0 ? displayCallId : callId,
  })
  storeMemory(memory, memorySizes, memoryTotals, key, list)
  const file = sidecarFile(sessionId, callId)
  if (file === undefined) return
  // Keep the in-memory notifications when the sidecar is unavailable.
  const payloadText = JSON.stringify(list)
  const bytes = Buffer.byteLength(payloadText, 'utf8')
  if (bytes > maxSidecarEntryBytes) return
  if (writeTextAtomic(file, payloadText)) noteSidecarWrite('notify', bytes)
}

function recallCodeModeNotificationRecords(sessionId, callId) {
  if (typeof callId !== 'string' || callId.length === 0) return []
  const key = cacheKey(sessionId, callId)
  let list = memory.get(key)
  if (list !== undefined) {
    touchMemory(memory, key, list)
  } else {
    const file = sidecarFile(sessionId, callId)
    if (file !== undefined) {
      const parsed = readSidecarJson(file)
      if (Array.isArray(parsed) && parsed.every((value) => typeof value === 'string'
        || (value !== null && typeof value === 'object' && typeof value.output === 'string'))) {
        list = parsed.map((value) => typeof value === 'string'
          ? { output: value, callId }
          : {
              output: value.output,
              callId: typeof value.callId === 'string' && value.callId.length > 0 ? value.callId : callId,
            })
        storeMemory(memory, memorySizes, memoryTotals, key, list)
      }
    }
  }
  if (!Array.isArray(list)) return []
  return list.map((value) => typeof value === 'string'
    ? { output: value, callId }
    : { output: value.output, callId: value.callId })
}

export function recallCodeModeNotifications(sessionId, callId) {
  return recallCodeModeNotificationRecords(sessionId, callId).map((record) => record.output)
}

export function recallCodeModeNotificationRecordsForHistory(sessionId, callId) {
  return recallCodeModeNotificationRecords(sessionId, callId)
}

function objectiveSidecarFile(sessionId, callId) {
  const directory = sidecarDirectory('codex-replica-code-mode-goal')
  if (directory === undefined) return undefined
  const name = createHash('sha256').update(cacheKey(sessionId, callId)).digest('hex')
  return join(directory, `${name}.json`)
}

export function rememberCodeModeGoalObjective(sessionId, callId, objective) {
  if (typeof callId !== 'string' || callId.length === 0) return
  if (typeof objective !== 'string' || objective.length === 0) return
  const key = cacheKey(sessionId, callId)
  storeMemory(objectiveMemory, objectiveSizes, objectiveTotals, key, objective)
  const file = objectiveSidecarFile(sessionId, callId)
  if (file === undefined) return
  // Keep the in-memory objective when the sidecar is unavailable.
  const payloadText = JSON.stringify(objective)
  const bytes = Buffer.byteLength(payloadText, 'utf8')
  if (bytes > maxSidecarEntryBytes) return
  if (writeTextAtomic(file, payloadText)) noteSidecarWrite('goal', bytes)
}

export function recallCodeModeGoalObjective(sessionId, callId) {
  if (typeof callId !== 'string' || callId.length === 0) return undefined
  const key = cacheKey(sessionId, callId)
  let objective = objectiveMemory.get(key)
  if (objective !== undefined) {
    touchMemory(objectiveMemory, key, objective)
  } else {
    const file = objectiveSidecarFile(sessionId, callId)
    if (file !== undefined) {
      const parsed = readSidecarJson(file)
      if (typeof parsed === 'string' && parsed.length > 0) {
        objective = parsed
        storeMemory(objectiveMemory, objectiveSizes, objectiveTotals, key, objective)
      }
    }
  }
  return objective
}

/**
 * Drop in-memory notification/objective entries for disposed sessions. The
 * durable sidecars remain available for cold history replay until their TTL or
 * capacity prune evicts them.
 */
export function clearCodeModeNotifySession(ids) {
  for (const id of Array.isArray(ids) ? ids : [ids]) {
    if (id === undefined || id === null) continue
    const prefix = `${String(id)}\u0000`
    deleteMemoryKeys(
      memory,
      memorySizes,
      memoryTotals,
      [...memory.keys()].filter((key) => key.startsWith(prefix)),
    )
    deleteMemoryKeys(
      objectiveMemory,
      objectiveSizes,
      objectiveTotals,
      [...objectiveMemory.keys()].filter((key) => key.startsWith(prefix)),
    )
  }
}

export function resetCodeModeNotifyForTests() {
  memory.clear()
  memorySizes.clear()
  memoryTotals.bytes = 0
  objectiveMemory.clear()
  objectiveSizes.clear()
  objectiveTotals.bytes = 0
}

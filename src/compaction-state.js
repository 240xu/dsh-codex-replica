// Shared in-process carryover state for Codex's post-compaction user messages.
//
// DSH keeps its shadowed history out of the active surface after compaction,
// while Codex retains the newest real user messages up to a 20,000-token
// budget before appending the summary. The compaction wrapper computes those
// messages before the transaction; the transport replays them immediately
// before the summary item. Context refresh on resume rebuilds the state from
// the durable DSH session log if the process was restarted.

import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const COMPACT_USER_MESSAGE_MAX_TOKENS = 20_000
const APPROX_BYTES_PER_TOKEN = 4

/** @type {Map<string, Array<{ text: string }>>} */
const carryovers = new Map()
/** @type {Map<string, { trigger: string, reason: string, implementation: string, phase: string, strategy: string }>} */
const compactionTriggerMetadata = new Map()
/** @type {Map<string, string>} */
const compactionTurnModels = new Map()
/** @type {Map<string, string>} */
const compactionEfforts = new Map()

function byteLength(text) {
  return Buffer.byteLength(text, 'utf8')
}

function approxTokens(text) {
  const bytes = byteLength(text)
  return bytes === 0 ? 0 : Math.ceil(bytes / APPROX_BYTES_PER_TOKEN)
}

function truncateHeadTail(text, maxBytes) {
  if (maxBytes <= 0) return ''
  if (byteLength(text) <= maxBytes) return text
  const notice = `…${Math.max(1, Math.ceil((byteLength(text) - maxBytes) / APPROX_BYTES_PER_TOKEN))} tokens truncated…`
  const noticeBytes = byteLength(notice)
  if (maxBytes <= noticeBytes) return text.slice(0, Math.max(0, maxBytes))
  const available = maxBytes - noticeBytes
  const headBytes = Math.floor(available / 2)
  const tailBytes = available - headBytes
  const chars = [...text]
  let head = ''
  let headUsed = 0
  for (const char of chars) {
    const bytes = byteLength(char)
    if (headUsed + bytes > headBytes) break
    head += char
    headUsed += bytes
  }
  let tail = ''
  let tailUsed = 0
  for (let index = chars.length - 1; index >= 0; index--) {
    const char = chars[index]
    const bytes = byteLength(char)
    if (tailUsed + bytes > tailBytes) break
    tail = char + tail
    tailUsed += bytes
  }
  return `${head}${notice}${tail}`
}

function realUserMessageText(event) {
  if (event?.type !== 'user/message') return undefined
  const data = event.data ?? {}
  const sourceKind = data.source?.kind ?? data.message?.source?.kind
  if (sourceKind !== undefined && sourceKind !== 'user') return undefined
  const content = data.content ?? data.message?.content
  if (!Array.isArray(content)) return undefined
  const parts = []
  let hasNonText = false
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else hasNonText = true
  }
  const text = parts.join('')
  // Codex's non-text input drops media and keeps only the text parts (or an
  // empty text fallback for media-only input).
  return { text, hasNonText }
}

/**
 * Select real user messages newest-first under Codex's 20k-token carryover
 * budget, then restore chronological order.
 * @param {readonly any[]} events session events in log order.
 * @param {number} maxTokens carryover token budget.
 * @returns {Array<{ text: string }>}
 */
export function computeCompactionCarryover(events, maxTokens = COMPACT_USER_MESSAGE_MAX_TOKENS) {
  const candidates = []
  for (const event of events ?? []) {
    const candidate = realUserMessageText(event)
    if (candidate !== undefined) candidates.push(candidate)
  }
  const selected = []
  let remaining = maxTokens
  for (let index = candidates.length - 1; index >= 0; index--) {
    if (remaining === 0) break
    const candidate = candidates[index]
    const text = candidate.text
    const tokens = approxTokens(text)
    if (tokens <= remaining && !candidate.hasNonText) {
      selected.push({ text })
      remaining -= tokens
    } else {
      const truncated = truncateHeadTail(text, Math.max(0, remaining) * APPROX_BYTES_PER_TOKEN)
      selected.push({ text: truncated })
      remaining = 0
    }
  }
  selected.reverse()
  return selected
}

export function setCompactionCarryover(sessionId, messages) {
  const key = String(sessionId ?? '')
  if (key.length === 0) return
  if (!Array.isArray(messages) || messages.length === 0) carryovers.delete(key)
  else carryovers.set(key, messages.map((message) => ({ text: String(message.text ?? '') })))
}

export function getCompactionCarryover(sessionId) {
  const key = String(sessionId ?? '')
  if (key.length === 0) return undefined
  return carryovers.get(key)
}

export function ensureCompactionCarryover(sessionId, events) {
  const key = String(sessionId ?? '')
  if (key.length === 0) return undefined
  if (carryovers.has(key)) return carryovers.get(key)
  const list = Array.isArray(events) ? events : []
  // Only events shadowed by the latest compaction checkpoint belong to the
  // carryover. Post-checkpoint user messages are still visible in the surface
  // and must not be duplicated around the summary; events replaced by a later
  // surface operation are shadowed and must not be resurrected.
  let checkpointIndex = -1
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const event = list[index]
    if (event?.type === 'user/message'
      && (event?.data?.source?.kind === 'compact-checkpoint' || event?.data?.message?.source?.kind === 'compact-checkpoint')) {
      checkpointIndex = index
      break
    }
  }
  const scope = checkpointIndex === -1 ? list : list.slice(0, checkpointIndex)
  // Exclude events replaced by non-checkpoint surface operations (model
  // switch system messages, hook/context replacements). Checkpoint events
  // themselves cite every pre-checkpoint event they shadow — those are
  // exactly the real-user messages carryover must preserve.
  const replaced = new Set()
  for (const event of list) {
    if (!Array.isArray(event?.sourceEventSeqs)) continue
    const isCheckpoint = event?.type === 'user/message'
      && (event?.data?.source?.kind === 'compact-checkpoint' || event?.data?.message?.source?.kind === 'compact-checkpoint')
    if (isCheckpoint) continue
    for (const seq of event.sourceEventSeqs) replaced.add(seq)
  }
  const visibleScope = replaced.size === 0 ? scope : scope.filter((event) => !replaced.has(event?.seq))
  const messages = computeCompactionCarryover(visibleScope)
  if (messages.length > 0) carryovers.set(key, messages)
  return carryovers.get(key)
}

export function clearCompactionCarryover(sessionId) {
  carryovers.delete(String(sessionId ?? ''))
}

export function resetCompactionCarryoverForTests() {
  carryovers.clear()
}

/**
 * Record the official trigger metadata for the next compaction request on a
 * session. The transport copies it into transport session state when the
 * durable `compaction/start` event is emitted.
 * @param {string} sessionId
 * @param {{ trigger: string, reason: string, implementation: string, phase: string, strategy: string }} metadata
 */
export function setCompactionTriggerMetadata(sessionId, metadata) {
  const key = String(sessionId ?? '')
  if (key.length === 0) return
  compactionTriggerMetadata.set(key, {
    trigger: String(metadata?.trigger ?? 'auto'),
    reason: String(metadata?.reason ?? 'context_limit'),
    implementation: String(metadata?.implementation ?? 'responses'),
    phase: String(metadata?.phase ?? 'pre_turn'),
    strategy: String(metadata?.strategy ?? 'memento'),
  })
}

export function getCompactionTriggerMetadata(sessionId) {
  const key = String(sessionId ?? '')
  if (key.length === 0) return undefined
  const metadata = compactionTriggerMetadata.get(key)
  return metadata === undefined ? undefined : { ...metadata }
}

export function clearCompactionTriggerMetadata(sessionId) {
  compactionTriggerMetadata.delete(String(sessionId ?? ''))
}

export function setCompactionTurnModel(sessionId, model) {
  const key = String(sessionId ?? '')
  if (key.length === 0) return
  if (typeof model === 'string' && model.length > 0) compactionTurnModels.set(key, model)
  else compactionTurnModels.delete(key)
}

export function getCompactionTurnModel(sessionId) {
  const key = String(sessionId ?? '')
  if (key.length === 0) return undefined
  return compactionTurnModels.get(key)
}

export function clearCompactionTurnModel(sessionId) {
  compactionTurnModels.delete(String(sessionId ?? ''))
}

export function setCompactionEffort(sessionId, effort) {
  const key = String(sessionId ?? '')
  if (key.length === 0) return
  if (typeof effort === 'string' && effort.length > 0) compactionEfforts.set(key, effort)
  else compactionEfforts.delete(key)
}

export function getCompactionEffort(sessionId) {
  const key = String(sessionId ?? '')
  if (key.length === 0) return undefined
  return compactionEfforts.get(key)
}

export function clearCompactionEffort(sessionId) {
  compactionEfforts.delete(String(sessionId ?? ''))
}

/**
 * Release every process-local compaction entry tracked for disposed
 * agents/sessions (carryover, trigger metadata, turn model and effort).
 */
export function clearCompactionStateForSessions(ids) {
  for (const id of Array.isArray(ids) ? ids : [ids]) {
    if (id === undefined || id === null) continue
    const key = String(id)
    if (key.length === 0) continue
    carryovers.delete(key)
    compactionTriggerMetadata.delete(key)
    compactionTurnModels.delete(key)
    compactionEfforts.delete(key)
  }
}

function persistedFingerprintPath(sessionId) {
  const digest = createHash('sha256').update(String(sessionId)).digest('hex')
  return join(persistedFingerprintDirectory(), `${digest}.json`)
}

const FINGERPRINT_VERSION = 1
const FINGERPRINT_TTL_MS = 30 * 24 * 60 * 60 * 1000
const MAX_FINGERPRINT_FILES = 1024
const FINGERPRINT_PRUNE_TARGET = Math.floor(MAX_FINGERPRINT_FILES * 3 / 4)
const FINGERPRINT_TEMP_TTL_MS = 60 * 60 * 1000
const FINGERPRINT_PRUNE_INTERVAL_MS = 60 * 60 * 1000
let lastFingerprintPruneAt = 0
let fingerprintCountKnown = false
let knownFingerprintCount = 0

function persistedFingerprintDirectory() {
  const dshHome = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(dshHome, 'state', 'codex-replica-compaction', 'fingerprints')
}

export function prunePersistedFingerprints(now = Date.now(), maxFiles = MAX_FINGERPRINT_FILES) {
  const directory = persistedFingerprintDirectory()
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch {
    return { removed: 0, kept: 0 }
  }
  const kept = []
  let removed = 0
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const path = join(directory, entry.name)
    if (!entry.name.endsWith('.json')) {
      if (entry.name.endsWith('.tmp')) {
        try {
          if (now - statSync(path).mtimeMs > FINGERPRINT_TEMP_TTL_MS) {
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
      if (now - stats.mtimeMs > FINGERPRINT_TTL_MS) {
        unlinkSync(path)
        removed += 1
        continue
      }
      kept.push({ path, mtimeMs: stats.mtimeMs })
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
  return { removed, kept: kept.length }
}

function noteFingerprintWrite() {
  const now = Date.now()
  if (!fingerprintCountKnown) {
    const result = prunePersistedFingerprints(now, FINGERPRINT_PRUNE_TARGET)
    fingerprintCountKnown = true
    knownFingerprintCount = result.kept
    lastFingerprintPruneAt = now
    return
  }
  knownFingerprintCount += 1
  if (knownFingerprintCount > MAX_FINGERPRINT_FILES
    || now - lastFingerprintPruneAt >= FINGERPRINT_PRUNE_INTERVAL_MS) {
    const result = prunePersistedFingerprints(now, FINGERPRINT_PRUNE_TARGET)
    knownFingerprintCount = result.kept
    lastFingerprintPruneAt = now
  }
}

/**
 * Persist the last request's model/catalog comp_hash fingerprint for a session.
 * Official Codex restores `previous_turn_settings.comp_hash` from the rollout
 * across process restarts; DSH request headers do not carry comp_hash, so the
 * bundle keeps a small per-session sidecar under DSH_HOME/state.
 * @param {string} sessionId
 * @param {{ model: string, compHash?: string }} fingerprint
 */
export function savePersistedFingerprint(sessionId, fingerprint) {
  const key = String(sessionId ?? '')
  if (key.length === 0) return
  if (typeof fingerprint?.model !== 'string' || fingerprint.model.length === 0) return
  const record = {
    version: FINGERPRINT_VERSION,
    sessionId: key,
    model: fingerprint.model,
    ...(typeof fingerprint.compHash === 'string' ? { compHash: fingerprint.compHash } : {}),
  }
  let temporary
  try {
    const path = persistedFingerprintPath(key)
    const directory = join(path, '..')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
    writeFileSync(temporary, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, path)
    temporary = undefined
    noteFingerprintWrite()
  } catch {
    // Persistence is best effort; fingerprinting still works in-process.
    if (temporary !== undefined) {
      try { unlinkSync(temporary) } catch { /* best effort */ }
    }
  }
}

/**
 * Load the persisted last-request fingerprint for a session, if available.
 * @param {string} sessionId
 * @returns {{ model: string, compHash?: string } | undefined}
 */
export function loadPersistedFingerprint(sessionId, now = Date.now()) {
  const key = String(sessionId ?? '')
  if (key.length === 0) return undefined
  const path = persistedFingerprintPath(key)
  try {
    const stats = statSync(path)
    if (now - stats.mtimeMs > FINGERPRINT_TTL_MS) {
      try { unlinkSync(path) } catch { /* best effort */ }
      return undefined
    }
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return undefined
    if (parsed.version !== FINGERPRINT_VERSION) return undefined
    if (parsed.sessionId !== key) return undefined
    if (typeof parsed.model !== 'string' || parsed.model.length === 0) return undefined
    return {
      model: parsed.model,
      ...(typeof parsed.compHash === 'string' ? { compHash: parsed.compHash } : {}),
    }
  } catch {
    return undefined
  }
}

export function resetCompactionTriggerMetadataForTests() {
  compactionTriggerMetadata.clear()
  compactionTurnModels.clear()
  compactionEfforts.clear()
}

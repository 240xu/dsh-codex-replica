// Codex-compatible time-ordered UUIDv7 turn identifiers for hook payloads and
// shadow rollout transcripts.

import { createHash } from 'node:crypto'

const turnIdOverrides = new Map()
const turnStartTimes = new Map()
const FALLBACK_EPOCH_MS = 1_735_689_600_000 // 2025-01-01T00:00:00Z

function formatUuid(bytes) {
  const hex = Buffer.from(bytes).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function writeTimestamp(bytes, timestampMs) {
  const value = BigInt(Math.max(0, Math.floor(timestampMs)))
  for (let index = 0; index < 6; index += 1) {
    bytes[5 - index] = Number((value >> BigInt(index * 8)) & 0xffn)
  }
}

function fallbackTimestampMs(digest) {
  let value = 0
  for (let index = 0; index < 6; index += 1) value = value * 256 + digest[index]
  // Keep fallback timestamps in the same 48-bit range as real Unix ms values.
  return FALLBACK_EPOCH_MS + (value % (10 * 365 * 24 * 3600 * 1000))
}

function uuidV7(sessionId, turnNumber, timeMs) {
  const digest = createHash('sha256')
    .update(`codex-hook-turn\0${String(sessionId ?? '')}\0${turnNumber}`)
    .digest()
  const timestamp = Number.isFinite(timeMs) && timeMs > 0
    ? Math.floor(timeMs)
    : fallbackTimestampMs(digest)
  const bytes = Buffer.alloc(16)
  writeTimestamp(bytes, timestamp)
  bytes[6] = 0x70 | (digest[0] & 0x0f)
  bytes[7] = digest[1]
  bytes[8] = 0x80 | (digest[2] & 0x3f)
  for (let index = 9; index < 16; index += 1) bytes[index] = digest[index - 6]
  return formatUuid(bytes)
}

/** Record durable DSH turn/start timestamps so hook turn ids are time-ordered. */
export function noteHookTurnTimes(sessionId, events) {
  const id = String(sessionId ?? '')
  if (id.length === 0 || !Array.isArray(events)) return
  let byTurn = turnStartTimes.get(id)
  for (const event of events) {
    if (event?.type !== 'turn/start') continue
    const turn = Number(event?.data?.turn)
    const time = Number(event?.time)
    if (!Number.isFinite(turn) || turn < 1 || !Number.isFinite(time) || time <= 0) continue
    if (byTurn === undefined) {
      byTurn = new Map()
      turnStartTimes.set(id, byTurn)
    }
    byTurn.set(Math.trunc(turn), time)
  }
}

/** Stable Codex-shaped UUIDv7 turn id for one DSH session turn. */
export function hookTurnUuid(sessionId, turnNumber, timeMs) {
  const id = String(sessionId ?? '')
  const turn = Number.isFinite(Number(turnNumber)) ? Math.max(1, Math.trunc(Number(turnNumber))) : 1
  const recorded = turnStartTimes.get(id)?.get(turn)
  const explicit = Number.isFinite(timeMs) ? Number(timeMs) : recorded
  return uuidV7(id, turn, explicit)
}

export function hookTurnIdForSession(sessionId, turnNumber, timeMs) {
  const id = String(sessionId ?? '')
  const turn = Number.isFinite(Number(turnNumber)) ? Math.max(1, Math.trunc(Number(turnNumber))) : 1
  if (Number.isFinite(timeMs) && timeMs > 0) {
    noteHookTurnTimes(id, [{ type: 'turn/start', data: { turn }, time: timeMs }])
  }
  const override = turnIdOverrides.get(id)?.get(turn)
  return override ?? hookTurnUuid(id, turn, timeMs)
}

export function bindHookTurnId(sessionId, turnNumber, turnId) {
  const id = String(sessionId ?? '')
  if (id.length === 0 || typeof turnId !== 'string' || turnId.length === 0) return turnId
  const turn = Number.isFinite(Number(turnNumber)) ? Math.max(1, Math.trunc(Number(turnNumber))) : 1
  let byTurn = turnIdOverrides.get(id)
  if (byTurn === undefined) {
    byTurn = new Map()
    turnIdOverrides.set(id, byTurn)
  }
  byTurn.set(turn, turnId)
  return turnId
}

export function clearHookTurnOverrides(sessionId) {
  if (sessionId === undefined || sessionId === null) {
    turnIdOverrides.clear()
    turnStartTimes.clear()
  } else {
    turnIdOverrides.delete(String(sessionId))
    turnStartTimes.delete(String(sessionId))
  }
}

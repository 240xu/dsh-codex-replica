// Deterministic Codex-shaped UUIDv7 identifiers for outbound protocol fields.
//
// DSH identifies sessions as `codex-<uuidv4>` (root) or bare UUIDv4
// (subagents), while official Codex 0.179.0 exposes UUIDv7 identifiers in
// request headers, `client_metadata`, `x-codex-turn-metadata`, turn ids, and
// context-window ids. Internal DSH session keys must stay unchanged, so only
// the protocol-facing copies are normalized here.

import * as nodeCrypto from 'node:crypto'

const { createHash, randomUUID } = nodeCrypto
const randomUUIDv7 = typeof nodeCrypto.randomUUIDv7 === 'function'
  ? nodeCrypto.randomUUIDv7.bind(nodeCrypto)
  : undefined

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function formatUuid(bytes) {
  const hex = Buffer.from(bytes).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** Deterministic UUIDv7-shaped identifier derived from an arbitrary seed. */
export function deterministicUuidV7(seed) {
  const digest = createHash('sha256').update(String(seed ?? '')).digest()
  const bytes = Buffer.from(digest.subarray(0, 16))
  bytes[6] = 0x70 | (bytes[6] & 0x0f)
  bytes[8] = 0x80 | (bytes[8] & 0x3f)
  return formatUuid(bytes)
}

/** Deterministic UUIDv4 (used by official-shaped fallbacks such as installation_id). */
export function deterministicUuidV4(seed) {
  const digest = createHash('sha256').update(String(seed ?? '')).digest()
  const bytes = Buffer.from(digest.subarray(0, 16))
  bytes[6] = 0x40 | (bytes[6] & 0x0f)
  bytes[8] = 0x80 | (bytes[8] & 0x3f)
  return formatUuid(bytes)
}

/** Fresh time-ordered UUIDv7; falls back to deterministic derivation on old Node. */
export function newUuidV7() {
  if (typeof randomUUIDv7 === 'function') return randomUUIDv7()
  return deterministicUuidV7(`${Date.now()}:${randomUUID()}`)
}

/**
 * Normalize a protocol-facing identifier to UUIDv7 form.
 * - already UUIDv7 (with or without the DSH `codex-` prefix) → unchanged (prefix stripped)
 * - UUIDv4 or other UUID versions / `codex-*` ids → stable deterministic UUIDv7
 * - non-UUID strings (test fixtures, legacy keys) and non-strings → unchanged
 */
export function protocolUuid(value) {
  if (typeof value !== 'string') return value
  if (value.length === 0) return value
  if (UUID_V7_PATTERN.test(value)) return value.toLowerCase()
  const stripped = value.startsWith('codex-') ? value.slice('codex-'.length) : value
  if (UUID_V7_PATTERN.test(stripped)) return stripped.toLowerCase()
  if (UUID_PATTERN.test(stripped)) return deterministicUuidV7(value)
  if (value.startsWith('codex-')) return deterministicUuidV7(value)
  return value
}

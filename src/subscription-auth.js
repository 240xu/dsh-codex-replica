// ChatGPT subscription account bridge for the Codex Replica transport.
//
// Account vault layout, OAuth refresh conventions, and the dedicated proxy
// file contract are adapted from WSL043/dsh-codex-subscription (MIT, v3.5.0).
// This module intentionally does NOT implement the model request/response
// protocol: callers supply the Codex Replica Responses transport body and SSE
// parser. It only resolves a valid subscription token and performs an HTTPS
// request through the same dedicated proxy.

import { readFileSync } from 'node:fs'
import http from 'node:http'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Readable, pipeline } from 'node:stream'
import { createBrotliDecompress, createGunzip, createInflate, createZstdDecompress } from 'node:zlib'
import { createHash } from 'node:crypto'
import tls from 'node:tls'
import { normalizeSubscriptionProxyUrl } from './account-proxy.js'
import { requiresResponsesLite } from './model-profiles.js'
import { redactSecrets } from './redaction.js'
import {
  buildCodexResponseHeaders,
  buildCodexRoutingHintHeader,
  codexUserAgent,
  CODEX_ACCEPT_ENCODING,
  CODEX_ROUTING_HINT_HEADER,
} from './codex-headers.js'
import { attributionUserAgentFor, mergeUserAgentAttribution } from './host-attribution.js'

export const SUBSCRIPTION_PROVIDER = 'openai-codex'
export const SUBSCRIPTION_VAULT_KEY = 'codex-subscription/accounts'
export const SUBSCRIPTION_LEGACY_REFS = ['OPENAI_CODEX_SUBSCRIPTION_OAUTH', 'WSL043_OPENAI_CODEX_OAUTH']
export const SUBSCRIPTION_TOKEN_URL = 'https://auth.openai.com/oauth/token'
export const SUBSCRIPTION_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
export const SUBSCRIPTION_DEFAULT_BASE_URL = 'https://chatgpt.com/backend-api'
export const SUBSCRIPTION_EXPIRY_SKEW_MS = 5 * 60 * 1000
export const SUBSCRIPTION_PROXY_FILE = 'codex-subscription.proxy'

const VAULT_VERSION = 1
const REVOKED_TOKEN_LIMIT = 256
// Key revocations by token hash (Cordis `ctx.get()` returns fresh Proxies) and
// serialize refresh work per credential service so fresh, unrelated credentials
// never queue behind a stalled refresh.
const revokedTokens = new Set()
const credentialLocks = new WeakMap()
let legacyCredentialTail = Promise.resolve()
const CORDIS_ORIGINAL = Symbol.for('cordis.original')
const JSON_PARSE_SNIPPET = /^(Unexpected token .*?), .* is not valid JSON$/s

// V8's JSON.parse errors embed a short excerpt of the input (`"sk-proj-..."`).
// Strip that excerpt before redaction/capping: a truncated token prefix no
// longer matches token-shaped redaction patterns and would leak credential or
// upstream response fragments into session-visible errors.
export function sanitizeJsonParseErrorMessage(error) {
  return redactSecrets(
    String(error?.message ?? error).replace(JSON_PARSE_SNIPPET, '$1 is not valid JSON'),
  ).slice(0, 300)
}

function tokenHash(access) {
  return createHash('sha256').update(String(access)).digest('hex')
}

/** Remember an access token the server rejected with `token_revoked`. */
export function noteSubscriptionTokenRevoked(credentials, access) {
  if (typeof access !== 'string' || access.length === 0) return
  revokedTokens.add(tokenHash(access))
  while (revokedTokens.size > REVOKED_TOKEN_LIMIT) revokedTokens.delete(revokedTokens.values().next().value)
}

export function isSubscriptionTokenRevoked(credentials, access) {
  if (typeof access !== 'string' || access.length === 0) return false
  return revokedTokens.has(tokenHash(access))
}

export function resetRevokedSubscriptionTokensForTest() {
  revokedTokens.clear()
}

const RESTRICTION_MESSAGES = new Set([
  'ChatGPT denied this request (HTTP 403). Check account access or contact OpenAI Support; signing in again may not resolve it.',
  'ChatGPT does not allow this paid account on this device. Use another permitted account you own or contact OpenAI Support. Signing out or resetting usage does not clear this restriction.',
  'ChatGPT blocked this purchase because too many subscriptions are associated with this card or device. Contact OpenAI Support if this is unexpected.',
])

function isRestrictionBody(message) {
  if (typeof message !== 'string') return false
  const text = message.trim().replace(/\s+/gu, ' ')
  if (RESTRICTION_MESSAGES.has(text)) return true
  if (/^Device limit reached[.!]?$/iu.test(text)) return true
  return /^Too many subscriptions associated with this card or device\. We can[’']t complete this purchase\.$/u.test(text)
}

/**
 * Recognize the native 3.6.5 `token_revoked` shape: `error.code ?? code`
 * (never `error.type` alone), with known account restrictions taking
 * precedence over status-based revocation handling.
 */
export function isSubscriptionTokenRevokedBody(status, bodyText) {
  if (status !== 401) return false
  let parsed
  try {
    parsed = JSON.parse(String(bodyText ?? ''))
  } catch {
    return false
  }
  const message = parsed?.error?.message ?? parsed?.detail?.message ?? parsed?.detail ?? parsed?.message
  if (isRestrictionBody(message)) return false
  return (parsed?.error?.code ?? parsed?.code) === 'token_revoked'
}

// Short-lived tokens must refresh before their real expiry without inflating
// the stored `expires`. Bound the skew to half the token's actual lifetime so
// a freshly refreshed credential is never stale at the same `now` while a
// short token still refreshes promptly on later resolves.
function credentialRefreshSkewMs(credential) {
  let lifetime
  if (typeof credential?.lifetimeMs === 'number'
    && Number.isFinite(credential.lifetimeMs) && credential.lifetimeMs > 0) {
    lifetime = credential.lifetimeMs
  } else if (typeof credential?.issuedAt === 'number' && Number.isFinite(credential.issuedAt)) {
    lifetime = credential.expires - credential.issuedAt
  }
  if (typeof lifetime === 'number' && Number.isFinite(lifetime) && lifetime > 0) {
    return Math.min(SUBSCRIPTION_EXPIRY_SKEW_MS, lifetime / 2)
  }
  return SUBSCRIPTION_EXPIRY_SKEW_MS
}

function credentialNeedsRefresh(credentials, credential, now) {
  return isSubscriptionTokenRevoked(credentials, credential.access)
    || credential.expires <= now + credentialRefreshSkewMs(credential)
}

const clone = (value) => value === undefined ? undefined : structuredClone(value)

function decodeJwtPayload(access) {
  if (typeof access !== 'string') return undefined
  const encoded = access.split('.')[1]
  if (typeof encoded !== 'string' || encoded.length === 0) return undefined
  try {
    return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
}

export function accountIdFromAccessToken(access) {
  const payload = decodeJwtPayload(access)
  const id = payload?.['https://api.openai.com/auth']?.chatgpt_account_id
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

export function isFedrampAccessToken(access) {
  return decodeJwtPayload(access)?.['https://api.openai.com/auth']?.chatgpt_account_is_fedramp === true
}

function emailFromAccessToken(access) {
  const payload = decodeJwtPayload(access)
  const email = payload?.['https://api.openai.com/profile']?.email ?? payload?.email
  return typeof email === 'string' && email.length > 0 ? email : undefined
}

export function accountPlanFromAccessToken(access) {
  const payload = decodeJwtPayload(access)
  const plan = payload?.['https://api.openai.com/auth']?.chatgpt_plan_type
    ?? payload?.chatgpt_plan_type
  return typeof plan === 'string' && plan.length > 0 ? plan : undefined
}

export function assertOAuthCredential(value) {
  if (value === null || typeof value !== 'object' || value.type !== 'oauth'
    || typeof value.access !== 'string' || value.access.length === 0
    || typeof value.refresh !== 'string' || value.refresh.length === 0
    || typeof value.expires !== 'number' || !Number.isFinite(value.expires)) {
    throw new Error('ChatGPT subscription credential is malformed')
  }
  return clone(value)
}

function assertVaultPayload(record) {
  const payload = record?.payload
  if (record?.kind !== 'grant' || payload?.version !== VAULT_VERSION
    || typeof payload.activeId !== 'string' || !Array.isArray(payload.accounts) || payload.accounts.length === 0) {
    throw new Error('ChatGPT subscription account vault is malformed')
  }
  const ids = new Set()
  for (const account of payload.accounts) {
    if (account === null || typeof account !== 'object' || typeof account.id !== 'string' || account.id.length === 0) {
      throw new Error('ChatGPT subscription account vault contains a malformed account')
    }
    if (ids.has(account.id)) {
      throw new Error('ChatGPT subscription account vault contains duplicate account ids')
    }
    ids.add(account.id)
    if (typeof account.label !== 'string') {
      throw new Error('ChatGPT subscription account vault contains a malformed account label')
    }
    const label = account.label.trim().replace(/\s+/gu, ' ')
    if (label.length === 0 || label.length > 48) {
      throw new Error('ChatGPT subscription account vault contains a malformed account label')
    }
    assertOAuthCredential(account.credential)
  }
  if (!ids.has(payload.activeId)) {
    throw new Error('ChatGPT subscription account vault active account is missing')
  }
  if (payload.legacyAccountId !== undefined && !ids.has(payload.legacyAccountId)) {
    throw new Error('ChatGPT subscription account vault legacy account is missing')
  }
  return payload
}

/** Validate a stored subscription vault record with the same strict rules as runtime auth. */
export function validateSubscriptionVaultRecord(record) {
  return assertVaultPayload(record)
}

function vaultSnapshotForAccount(payload, accountId) {
  const account = payload.accounts.find((candidate) => candidate.id === accountId)
  if (account === undefined) return undefined
  return {
    accountId: account.id,
    label: account.label,
    credential: clone(account.credential),
    source: 'vault',
    legacyAccount: payload.legacyAccountId === account.id,
  }
}

function vaultSnapshot(payload) {
  return vaultSnapshotForAccount(payload, payload.activeId)
}

async function readActiveFromVault(credentials) {
  const record = await credentials.readRecord(SUBSCRIPTION_VAULT_KEY)
  if (record === undefined) return undefined
  return vaultSnapshot(assertVaultPayload(record))
}

async function readLegacyCredential(credentials) {
  for (const ref of SUBSCRIPTION_LEGACY_REFS) {
    let hit
    try {
      hit = await credentials.resolve(ref)
    } catch (error) {
      throw new Error(`ChatGPT subscription legacy credential ${ref} could not be read: ${redactSecrets(error?.message ?? error)}`)
    }
    if (hit?.value === undefined || hit.value === '') continue
    let parsed
    try {
      parsed = JSON.parse(hit.value)
    } catch (error) {
      throw new Error(`ChatGPT subscription legacy credential ${ref} is malformed: ${sanitizeJsonParseErrorMessage(error)}`)
    }
    return {
      accountId: undefined,
      label: undefined,
      credential: assertOAuthCredential(parsed),
      source: 'legacy',
      legacyRef: ref,
    }
  }
  return undefined
}

function sameStoredCredential(left, right) {
  return left?.access === right?.access
    && left?.refresh === right?.refresh
    && left?.expires === right?.expires
}

function assertExpectedVaultAccount(expected, actual) {
  if (expected === undefined) return
  if (expected === null) {
    if (actual !== undefined) throw new Error('ChatGPT subscription account changed during request')
    return
  }
  if (typeof expected !== 'string' || expected.length === 0 || actual !== expected) {
    throw new Error('ChatGPT subscription account changed during request')
  }
}

function withCredentialMetadata(previous, refreshed) {
  const next = { ...refreshed }
  const email = emailFromAccessToken(next.access) ?? previous.email
  if (email !== undefined) next.email = email
  const accountId = accountIdFromAccessToken(next.access) ?? previous.accountId
  if (accountId !== undefined) next.accountId = accountId
  return next
}

async function resolveVaultCredential(credentials, options, refresh) {
  const snapshot = await readActiveFromVault(credentials)
  if (snapshot === undefined) return undefined
  assertExpectedVaultAccount(options.expectedVaultAccountId, snapshot.accountId)
  if (!credentialNeedsRefresh(credentials, snapshot.credential, options.now)) return snapshot

  let outcome
  await withCredentialLock(credentials, () => credentials.modifyRecord(SUBSCRIPTION_VAULT_KEY, async (record) => {
    if (record === undefined) {
      outcome = undefined
      return undefined
    }
    // Re-decide against the record as it stands at lock acquisition. Another
    // plugin may have rotated the active account after our initial read.
    const payload = assertVaultPayload(record)
    const account = payload.accounts.find((candidate) => candidate.id === payload.activeId)
    assertExpectedVaultAccount(options.expectedVaultAccountId, account.id)
    const previous = clone(account.credential)
    if (!credentialNeedsRefresh(credentials, previous, options.now)) {
      outcome = { ...vaultSnapshot(payload), legacySync: undefined }
      return undefined
    }
    const refreshed = await refresh(previous)
    const nextCredential = withCredentialMetadata(previous, refreshed)
    const accounts = payload.accounts.map((candidate) => candidate.id === account.id
      ? { ...candidate, credential: nextCredential }
      : candidate)
    const legacyAccount = payload.legacyAccountId === account.id
    outcome = {
      ...vaultSnapshot(payload),
      credential: clone(nextCredential),
      legacySync: legacyAccount ? clone(nextCredential) : undefined,
    }
    return { kind: 'grant', payload: { ...payload, accounts } }
  }))

  if (outcome === undefined) return undefined
  const { legacySync, ...result } = outcome
  if (legacySync !== undefined) {
    try {
      // WSL043 keeps the legacy single-account ref as a rollback copy in sync
      // when the imported account rotates its refresh token.
      await credentials.set(SUBSCRIPTION_LEGACY_REFS[0], JSON.stringify(legacySync))
    } catch {
      // Best-effort sync: never fail a live request because the legacy ref is unwritable.
    }
  }
  return result
}

async function resolveVaultCredentialForAccount(credentials, accountId, options, refresh) {
  const record = await credentials.readRecord(SUBSCRIPTION_VAULT_KEY)
  if (record === undefined) return undefined
  const payload = assertVaultPayload(record)
  const snapshot = vaultSnapshotForAccount(payload, accountId)
  if (snapshot === undefined) return undefined
  if (!credentialNeedsRefresh(credentials, snapshot.credential, options.now)) return snapshot

  let outcome
  await withCredentialLock(credentials, () => credentials.modifyRecord(SUBSCRIPTION_VAULT_KEY, async (current) => {
    if (current === undefined) {
      outcome = undefined
      return undefined
    }
    const lockedPayload = assertVaultPayload(current)
    const account = lockedPayload.accounts.find((candidate) => candidate.id === accountId)
    if (account === undefined) {
      outcome = undefined
      return undefined
    }
    const previous = clone(account.credential)
    if (!credentialNeedsRefresh(credentials, previous, options.now)) {
      outcome = { ...vaultSnapshotForAccount(lockedPayload, accountId), legacySync: undefined }
      return undefined
    }
    const refreshed = await refresh(previous)
    const nextCredential = withCredentialMetadata(previous, refreshed)
    const accounts = lockedPayload.accounts.map((candidate) => candidate.id === accountId
      ? { ...candidate, credential: nextCredential }
      : candidate)
    const legacyAccount = lockedPayload.legacyAccountId === accountId
    outcome = {
      ...vaultSnapshotForAccount(lockedPayload, accountId),
      credential: clone(nextCredential),
      legacySync: legacyAccount ? clone(nextCredential) : undefined,
    }
    // Preserve the vault's global activeId: a fixed/pinned account refreshes
    // its own grant without changing the default account of other sessions.
    return { kind: 'grant', payload: { ...lockedPayload, accounts } }
  }))
  if (outcome === undefined) throw new Error('ChatGPT subscription account changed during request')
  const { legacySync, ...result } = outcome
  if (legacySync !== undefined) {
    try {
      await credentials.set(SUBSCRIPTION_LEGACY_REFS[0], JSON.stringify(legacySync))
    } catch {
      // Best-effort sync: never fail a live request because the legacy ref is unwritable.
    }
  }
  return result
}

async function resolveLegacyCredential(credentials, options, refresh) {
  const current = await readLegacyCredential(credentials)
  if (current === undefined) throw new Error('ChatGPT subscription is not signed in')
  if (!credentialNeedsRefresh(credentials, current.credential, options.now)) return current
  return withLegacyCredentialLock(async () => {
    const locked = await readLegacyCredential(credentials)
    if (locked === undefined) throw new Error('ChatGPT subscription is not signed in')
    if (!credentialNeedsRefresh(credentials, locked.credential, options.now)) return locked
    const refreshed = await refresh(locked.credential)
    const nextCredential = withCredentialMetadata(locked.credential, refreshed)
    // Compare-and-set: another writer may have rotated the legacy ref while the
    // refresh request was in flight; prefer its newer value and do not clobber it.
    const latest = await readLegacyCredential(credentials)
    if (latest === undefined) throw new Error('ChatGPT subscription is not signed in')
    if (latest.legacyRef !== locked.legacyRef || !sameStoredCredential(latest.credential, locked.credential)) {
      return latest
    }
    await credentials.set(locked.legacyRef, JSON.stringify(nextCredential))
    return {
      accountId: undefined,
      label: undefined,
      credential: nextCredential,
      source: 'legacy',
      legacyRef: locked.legacyRef,
    }
  })
}

export function resolveSubscriptionProxy(env = process.env) {
  let value
  if (Object.hasOwn(env, 'DSH_CODEX_SUBSCRIPTION_PROXY')) {
    value = typeof env.DSH_CODEX_SUBSCRIPTION_PROXY === 'string' ? env.DSH_CODEX_SUBSCRIPTION_PROXY.trim() : ''
    if (value.length === 0) throw new Error('No proxy available: DSH_CODEX_SUBSCRIPTION_PROXY is invalid')
  } else {
    const configured = typeof env.DSH_CODEX_SUBSCRIPTION_PROXY_FILE === 'string' && env.DSH_CODEX_SUBSCRIPTION_PROXY_FILE.trim().length > 0
      ? env.DSH_CODEX_SUBSCRIPTION_PROXY_FILE.trim()
      : join(env.DSH_HOME?.trim() || join(homedir(), '.dsh'), SUBSCRIPTION_PROXY_FILE)
    try {
      value = readFileSync(configured, 'utf8').trim()
    } catch (error) {
      throw new Error(`No proxy available: cannot read ${configured} (${error.code ?? error.message})`)
    }
    if (value.length === 0) throw new Error(`No proxy available: ${configured} is empty`)
  }
  const normalized = normalizeSubscriptionProxyUrl(value)
  if (normalized === undefined) throw new Error('No proxy available: invalid proxy URL')
  const parsed = new URL(normalized)
  if (parsed.protocol !== 'http:') throw new Error('No proxy available: only http proxies are supported')
  return parsed
}

const HEADER_NAME_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const HEADER_VALUE_CONTROL = /[\x00-\x1f\x7f]/
const MAX_RESPONSE_TEXT_BYTES = 64 * 1024 * 1024
const MAX_RESPONSE_HEADER_BYTES = 128 * 1024
const MAX_RESPONSE_CHUNK_BYTES = MAX_RESPONSE_TEXT_BYTES
const MAX_CHUNK_LINE_BYTES = 4096
const MAX_CONTENT_ENCODING_LAYERS = 8
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
const DEFAULT_RESPONSE_HEADERS_TIMEOUT_MS = 60_000
// Idle timeout between response body reads; matches the 120 s stream idle
// default while still bounding a stalled body after headers.
const DEFAULT_RESPONSE_BODY_TIMEOUT_MS = 120_000
const DEFAULT_REFRESH_TIMEOUT_MS = 60_000
const MAX_SUBSCRIPTION_TOKEN_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000

function timeoutMsOrDefault(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback
}

function bareHostname(hostname) {
  const value = String(hostname ?? '')
  return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value
}

export function tlsServernameFor(hostname) {
  let host = bareHostname(hostname).replace(/\.+$/, '')
  host = bareHostname(host)
  return isIP(host) === 0 && host.length > 0 ? host : undefined
}

function connectAuthority(hostname, port) {
  const host = bareHostname(hostname)
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
}

function validateHeader(name, value) {
  if (typeof name !== 'string' || !HEADER_NAME_TOKEN.test(name)) {
    throw new Error(`invalid HTTP header name: ${String(name).slice(0, 80)}`)
  }
  const text = String(value ?? '')
  if (HEADER_VALUE_CONTROL.test(text)) {
    throw new Error(`invalid HTTP header value for "${name}"`)
  }
  return text
}

function validateHeaderEntries(headers) {
  const seen = new Set()
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase()
    if (seen.has(lower)) throw new Error(`duplicate HTTP header "${name}"`)
    seen.add(lower)
    validateHeader(name, value)
  }
}

function openTunnel(proxy, target, signal, timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      return
    }
    const targetPort = target.port || (target.protocol === 'https:' ? 443 : 80)
    const targetAuthority = connectAuthority(target.hostname, targetPort)
    const headers = { Host: targetAuthority }
    if (proxy.username || proxy.password) {
      let credentials
      try {
        credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
      } catch {
        reject(new Error('invalid proxy credentials'))
        return
      }
      headers['Proxy-Authorization'] = `Basic ${Buffer.from(credentials).toString('base64')}`
    }
    validateHeaderEntries(headers)
    const request = http.request({
      hostname: bareHostname(proxy.hostname),
      port: Number(proxy.port || 80),
      method: 'CONNECT',
      path: targetAuthority,
      headers,
    })
    let settled = false
    let timer
    const onAbort = () => {
      const error = Object.assign(new Error('aborted'), { name: 'AbortError' })
      request.destroy(error)
      finish(error)
    }
    const finish = (error, socket) => {
      if (settled) {
        if (socket !== undefined) socket.destroy()
        return
      }
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(socket)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      const error = Object.assign(new Error('proxy CONNECT timed out'), { code: 'ETIMEDOUT' })
      request.destroy(error)
      finish(error)
    }, timeoutMsOrDefault(timeoutMs, DEFAULT_CONNECT_TIMEOUT_MS))
    timer.unref?.()
    request.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy()
        finish(new Error(`proxy CONNECT failed with status ${response.statusCode}`))
        return
      }
      if (head !== undefined && head.length > 0) {
        try { socket.unshift(head) } catch { /* best effort */ }
      }
      finish(undefined, socket)
    })
    request.once('error', (error) => finish(error))
    request.end()
  })
}

function createSocketReader(socket) {
  const queue = []
  let ended = false
  let failure
  let wake
  const notify = () => {
    const current = wake
    wake = undefined
    if (current !== undefined) current()
  }
  socket.on('data', (chunk) => {
    queue.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    notify()
  })
  socket.on('end', () => {
    ended = true
    notify()
  })
  socket.on('close', () => {
    ended = true
    notify()
  })
  socket.on('error', (error) => {
    failure = error
    ended = true
    notify()
  })
  return {
    async read() {
      while (queue.length === 0) {
        if (failure !== undefined) throw failure
        if (ended) return undefined
        await new Promise((resolve) => { wake = resolve })
      }
      return queue.shift()
    },
  }
}

function createTimedReader(reader, timeoutMs, onTimeout) {
  return {
    async read() {
      let timer
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = Object.assign(new Error('proxy response body timed out'), { code: 'ETIMEDOUT' })
          try { onTimeout?.(error) } catch { /* ignore */ }
          reject(error)
        }, timeoutMs)
        timer.unref?.()
      })
      try {
        return await Promise.race([reader.read(), deadline])
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

export async function readResponseHeaders(reader, signal, timeoutMs = DEFAULT_RESPONSE_HEADERS_TIMEOUT_MS) {
  let buffer = Buffer.alloc(0)
  let consumed = 0
  const readHeaders = async () => {
    while (true) {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      const marker = buffer.indexOf('\r\n\r\n')
      if (marker > MAX_RESPONSE_HEADER_BYTES - consumed) throw new Error('HTTP response headers exceed 128 KiB')
      if (marker >= 0) {
        const head = buffer.subarray(0, marker).toString('latin1')
        const rest = buffer.subarray(marker + 4)
        const lines = head.split('\r\n')
        const statusLine = lines.shift() ?? ''
        const match = /^HTTP\/1\.[01]\s+(\d{3})(?:\s+(.*))?$/.exec(statusLine)
        if (match === null) throw new Error(`invalid HTTP response status line: ${statusLine.slice(0, 80)}`)
        const status = Number(match[1])
        if (status >= 100 && status < 200) {
          // Skip interim responses (100 Continue, 103 Early Hints, ...).
          // Consumed interim bytes count toward the cumulative header limit.
          consumed += marker + 4
          buffer = rest
          continue
        }
        const headers = {}
        for (const line of lines) {
          const colon = line.indexOf(':')
          if (colon <= 0) continue
          const name = line.slice(0, colon).trim().toLowerCase()
          const value = line.slice(colon + 1).trim()
          headers[name] = headers[name] === undefined ? value : `${headers[name]}, ${value}`
        }
        return { status, statusText: match[2] ?? '', headers, rest }
      }
      if (consumed + buffer.length > MAX_RESPONSE_HEADER_BYTES) throw new Error('HTTP response headers exceed 128 KiB')
      const chunk = await reader.read()
      if (chunk === undefined) throw new Error('connection closed before HTTP response headers')
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
    }
  }
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error('proxy response headers timed out'), { code: 'ETIMEDOUT' }))
    }, timeoutMsOrDefault(timeoutMs, DEFAULT_RESPONSE_HEADERS_TIMEOUT_MS))
    timer.unref?.()
  })
  try {
    return await Promise.race([readHeaders(), deadline])
  } finally {
    clearTimeout(timer)
  }
}

async function* rawBodyGenerator(headers, initial, reader, status = 200, method = 'GET') {
  if (method === 'HEAD') return
  if (status === 204 || status === 304 || (status >= 100 && status < 200)) return
  let pending = initial
  const declaredLength = headers['content-length'] !== undefined
    ? (() => {
        const parts = String(headers['content-length']).split(',').map((value) => value.trim()).filter((value) => value.length > 0)
        if (parts.length !== 1 || !/^\d+$/.test(parts[0])) throw new Error('invalid HTTP Content-Length header')
        const value = Number(parts[0])
        if (!Number.isSafeInteger(value)) throw new Error('invalid HTTP Content-Length header')
        return value
      })()
    : undefined
  const chunked = /chunked/i.test(headers['transfer-encoding'] ?? '')
  if (!chunked && declaredLength === 0) return
  if (chunked) {
    let remaining = pending
    const readMore = async () => {
      const chunk = await reader.read()
      if (chunk === undefined) throw new Error('truncated HTTP chunked body')
      remaining = remaining.length === 0 ? chunk : Buffer.concat([remaining, chunk])
    }
    while (true) {
      let lineEnd = remaining.indexOf('\r\n')
      while (lineEnd < 0) {
        if (remaining.length > MAX_CHUNK_LINE_BYTES) throw new Error('invalid HTTP chunk size')
        await readMore()
        lineEnd = remaining.indexOf('\r\n')
      }
      if (lineEnd > MAX_CHUNK_LINE_BYTES) throw new Error('invalid HTTP chunk size')
      const sizeText = remaining.subarray(0, lineEnd).toString('latin1').split(';')[0].trim()
      if (!/^[0-9A-Fa-f]+$/.test(sizeText)) throw new Error('invalid HTTP chunk size')
      const size = Number.parseInt(sizeText, 16)
      if (!Number.isFinite(size) || !Number.isSafeInteger(size)) throw new Error('invalid HTTP chunk size')
      if (size > MAX_RESPONSE_CHUNK_BYTES) throw new Error('HTTP chunk size exceeds 64 MiB limit')
      remaining = remaining.subarray(lineEnd + 2)
      if (size === 0) return
      let remainingData = size
      while (remainingData > 0) {
        if (remaining.length === 0) {
          await readMore()
          continue
        }
        const take = Math.min(remaining.length, remainingData)
        yield remaining.subarray(0, take)
        remaining = remaining.subarray(take)
        remainingData -= take
      }
      while (remaining.length < 2) await readMore()
      if (remaining[0] !== 0x0d || remaining[1] !== 0x0a) {
        throw new Error('invalid HTTP chunk CRLF terminator')
      }
      remaining = remaining.subarray(2)
    }
  }
  let yielded = 0
  let current = pending
  while (true) {
    if (current !== undefined && current.length > 0) {
      if (declaredLength !== undefined && Number.isFinite(declaredLength)) {
        const remaining = declaredLength - yielded
        if (remaining <= 0) return
        const take = Math.min(current.length, remaining)
        yield current.subarray(0, take)
        yielded += take
        if (yielded >= declaredLength) return
      } else {
        yield current
      }
    }
    if (declaredLength !== undefined && Number.isFinite(declaredLength) && yielded >= declaredLength) return
    current = await reader.read()
    if (current === undefined) {
      if (declaredLength !== undefined && Number.isFinite(declaredLength) && yielded < declaredLength) {
        throw new Error('truncated HTTP response body: ended before Content-Length')
      }
      return
    }
  }
}

// Exported for unit tests; proxyFetch uses it to decode compressed bodies.
export function decodedBodyStream(headers, initial, reader, status = 200, method = 'GET') {
  const encodings = String(headers['content-encoding'] ?? '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value.length > 0 && value !== 'identity')
    .reverse()
  if (encodings.length > MAX_CONTENT_ENCODING_LAYERS) {
    throw new Error(`HTTP Content-Encoding exceeds ${MAX_CONTENT_ENCODING_LAYERS} layers`)
  }
  let stream = Readable.from(rawBodyGenerator(headers, initial, reader, status, method))
  const known = new Set(['zstd', 'gzip', 'x-gzip', 'deflate', 'br'])
  if (encodings.some((encoding) => !known.has(encoding))) return stream
  for (const encoding of encodings) {
    let decoder
    if (encoding === 'zstd') decoder = createZstdDecompress()
    else if (encoding === 'gzip' || encoding === 'x-gzip') decoder = createGunzip()
    else if (encoding === 'deflate') decoder = createInflate()
    else if (encoding === 'br') decoder = createBrotliDecompress()
    if (decoder === undefined) continue
    // pipeline wires error/close propagation in both directions. A socket reset
    // or abort that rejects rawBodyGenerator destroys the decoder with the
    // error instead of leaving the raw stream's 'error' event unhandled.
    pipeline(stream, decoder, () => {})
    stream = decoder
  }
  return stream
}

export function wrapResponse(status, statusText, headers, bodyStream, cleanup) {
  const headerMap = new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), String(value ?? '')]))
  let cleaned = false
  const done = () => {
    if (cleaned) return
    cleaned = true
    cleanup()
  }
  bodyStream.once('end', done)
  bodyStream.once('close', done)
  bodyStream.once('error', done)
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    headers: {
      get: (name) => headerMap.get(String(name).toLowerCase()) ?? null,
      has: (name) => headerMap.has(String(name).toLowerCase()),
      entries: () => headerMap.entries(),
    },
    body: Readable.toWeb(bodyStream),
    async text() {
      const reader = this.body.getReader()
      const chunks = []
      let total = 0
      try {
        while (true) {
          const { done: end, value } = await reader.read()
          if (end) break
          const chunk = typeof value === 'string' ? Buffer.from(value) : Buffer.from(value)
          chunks.push(chunk)
          total += chunk.length
          if (total > MAX_RESPONSE_TEXT_BYTES) {
            await reader.cancel().catch(() => {})
            done()
            throw new Error('response body exceeds 64 MiB text limit')
          }
        }
      } finally {
        try { reader.releaseLock() } catch { /* ignore */ }
      }
      return Buffer.concat(chunks).toString('utf8')
    },
    async json() {
      return JSON.parse(await this.text())
    },
  }
}

/**
 * Minimal fetch-compatible HTTPS request through an HTTP CONNECT proxy.
 * Returns a Response-like object whose body is a Web ReadableStream.
 * The client speaks HTTP/1.1 directly over the TLS tunnel so no external
 * proxy-agent dependency or global dispatcher is needed.
 */
export async function proxyFetch(url, init = {}, proxy = undefined, options = {}) {
  const target = new URL(String(url))
  if (target.protocol !== 'https:') throw new Error('subscription proxyFetch requires an https target URL')
  const proxyUrl = proxy instanceof URL ? proxy : new URL(String(proxy))
  if (proxyUrl.protocol !== 'http:') throw new Error('No proxy available: only http proxies are supported')
  const signal = init.signal
  if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
  const connectTimeoutMs = timeoutMsOrDefault(options?.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS)
  const headersTimeoutMs = timeoutMsOrDefault(options?.responseHeadersTimeoutMs, DEFAULT_RESPONSE_HEADERS_TIMEOUT_MS)
  const bodyTimeoutMs = timeoutMsOrDefault(options?.responseBodyTimeoutMs, DEFAULT_RESPONSE_BODY_TIMEOUT_MS)
  const headers = { ...(init.headers ?? {}) }
  validateHeaderEntries(headers)
  const lowerNames = new Set(Object.keys(headers).map((name) => name.toLowerCase()))
  if (!lowerNames.has('host')) headers.Host = target.host
  if (!lowerNames.has('connection')) headers.Connection = 'close'
  if (!lowerNames.has('accept-encoding')) headers['Accept-Encoding'] = 'identity'
  let body = init.body
  if (body !== undefined && body !== null) {
    if (typeof body === 'string') body = Buffer.from(body)
    else if (body instanceof Uint8Array) body = Buffer.from(body)
    else if (body instanceof ArrayBuffer) body = Buffer.from(new Uint8Array(body))
    else if (ArrayBuffer.isView(body)) body = Buffer.from(body.buffer, body.byteOffset, body.byteLength)
    else if (body instanceof URLSearchParams) {
      body = Buffer.from(body.toString(), 'utf8')
      if (!lowerNames.has('content-type')) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8'
        lowerNames.add('content-type')
      }
    }
    else throw new Error('subscription proxyFetch does not support this request body type')
    if (!lowerNames.has('content-length')) headers['Content-Length'] = String(body.length)
  }
  const method = init.method ?? (body === undefined ? 'GET' : 'POST')
  if (typeof method !== 'string' || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(method)) {
    throw new Error(`invalid HTTP method: ${String(method).slice(0, 40)}`)
  }
  validateHeaderEntries(headers)
  const requestText = `${method} ${target.pathname}${target.search} HTTP/1.1\r\n`
    + Object.entries(headers).map(([name, value]) => `${name}: ${validateHeader(name, value)}`).join('\r\n')
    + '\r\n\r\n'
  const connectStartedAt = Date.now()
  const rawSocket = await openTunnel(proxyUrl, target, signal, connectTimeoutMs)
  const serverName = tlsServernameFor(target.hostname)
  const tlsSocket = tls.connect({
    socket: rawSocket,
    host: bareHostname(target.hostname),
    ...(serverName === undefined ? {} : { servername: serverName }),
  })
  try {
    await new Promise((resolve, reject) => {
      let settled = false
      let timer
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        tlsSocket.removeListener('secureConnect', onSecure)
        tlsSocket.removeListener('error', onError)
      }
      const fail = (error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
      const onError = (error) => fail(error)
      const onAbort = () => {
        const error = Object.assign(new Error('aborted'), { name: 'AbortError' })
        tlsSocket.destroy()
        fail(error)
      }
      const onSecure = () => {
        if (settled) return
        settled = true
        cleanup()
        resolve()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      const remainingConnectMs = Math.max(1, connectTimeoutMs - (Date.now() - connectStartedAt))
      timer = setTimeout(() => {
        const error = Object.assign(new Error('proxy TLS handshake timed out'), { code: 'ETIMEDOUT' })
        tlsSocket.destroy()
        fail(error)
      }, remainingConnectMs)
      timer.unref?.()
      tlsSocket.once('secureConnect', onSecure)
      tlsSocket.once('error', onError)
    })
  } catch (error) {
    try { tlsSocket.destroy() } catch { /* ignore */ }
    rawSocket.destroy()
    throw error
  }
  const cleanup = () => {
    try { tlsSocket.destroy() } catch { /* ignore */ }
    try { rawSocket.destroy() } catch { /* ignore */ }
  }
  const reader = createSocketReader(tlsSocket)
  const onAbort = () => tlsSocket.destroy(Object.assign(new Error('aborted'), { name: 'AbortError' }))
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    tlsSocket.write(requestText)
    if (body !== undefined && body !== null) tlsSocket.write(body)
    const response = await readResponseHeaders(reader, signal, headersTimeoutMs)
    const timedReader = createTimedReader(reader, bodyTimeoutMs, (error) => {
      try { tlsSocket.destroy(error) } catch { /* ignore */ }
    })
    const stream = decodedBodyStream(response.headers, response.rest, timedReader, response.status, method)
    const wrapped = wrapResponse(response.status, response.statusText, response.headers, stream, () => {
      signal?.removeEventListener('abort', onAbort)
      cleanup()
    })
    return wrapped
  } catch (error) {
    signal?.removeEventListener('abort', onAbort)
    cleanup()
    throw error
  }
}

/**
 * Try HTTP proxy candidates in order only when a transport error occurs before
 * an HTTP response exists. Once any proxy returns a response (including HTTP
 * 4xx/5xx) the result is final. Aborts never retry.
 */
export async function proxyFetchWithCandidates(url, init = {}, candidates, {
  fetchProxy = proxyFetch,
  connectTimeoutMs,
  responseHeadersTimeoutMs,
  responseBodyTimeoutMs,
} = {}) {
  const list = []
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    if (typeof candidate !== 'string' || candidate.length === 0) continue
    let protocol
    try {
      protocol = new URL(candidate).protocol
    } catch {
      continue
    }
    if (protocol !== 'http:') continue
    if (!list.includes(candidate)) list.push(candidate)
  }
  if (list.length === 0) throw new Error('No proxy available: only http proxies are supported')
  let lastError
  const proxyOptions = {
    ...(connectTimeoutMs === undefined ? {} : { connectTimeoutMs }),
    ...(responseHeadersTimeoutMs === undefined ? {} : { responseHeadersTimeoutMs }),
    ...(responseBodyTimeoutMs === undefined ? {} : { responseBodyTimeoutMs }),
  }
  for (const proxy of list) {
    if (init?.signal?.aborted) {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    }
    try {
      return await fetchProxy(url, init, proxy, proxyOptions)
    } catch (error) {
      lastError = error
      if (init?.signal?.aborted || error?.name === 'AbortError') throw error
    }
  }
  throw lastError ?? new Error('No proxy available')
}

export function subscriptionEndpoint(config = {}) {
  if (typeof config.endpoint === 'string' && config.endpoint.length > 0) return config.endpoint
  const raw = String(config.baseURL || SUBSCRIPTION_DEFAULT_BASE_URL).replace(/\/+$/, '')
  try {
    const url = new URL(raw)
    const path = url.pathname.replace(/\/+$/, '')
    if (!path.endsWith('/codex/responses')) {
      url.pathname = path.endsWith('/codex') ? `${path}/responses` : `${path}/codex/responses`
    }
    return url.href
  } catch {
    if (raw.endsWith('/codex/responses')) return raw
    if (raw.endsWith('/codex')) return `${raw}/responses`
    return `${raw}/codex/responses`
  }
}

export function subscriptionHeaders(auth, options = {}, config = {}, context = {}) {
  const body = context?.body
  const cm = body?.client_metadata
  const originator = typeof cm?.originator === 'string' && cm.originator.length > 0
    ? cm.originator
    : (config.originator || 'codex_exec')
  const headers = {
    Authorization: `Bearer ${auth.access}`,
    'chatgpt-account-id': auth.accountId,
    accept: 'text/event-stream',
    'content-type': 'application/json',
    'User-Agent': mergeUserAgentAttribution(
      config.userAgent || codexUserAgent({ originator }),
      attributionUserAgentFor(config),
    ),
    'Accept-Encoding': CODEX_ACCEPT_ENCODING,
  }
  const auxiliary = options.purpose === 'session-title'
    || options.purpose === 'auto-review'
    || options.purpose === 'timeline-report'
    || options.purpose === 'translation'
  const responsesLite = typeof context?.responsesLite === 'boolean'
    ? context.responsesLite
    : !auxiliary
      && (config.responsesLite === true
        || (config.responsesLite !== false && requiresResponsesLite(options.model, {
          codexHome: config.codexHome,
          modelCatalogJson: config.modelCatalogJson,
          codexProfile: config.codexProfile,
        })))
  Object.assign(headers, buildCodexResponseHeaders({
    body,
    options,
    config,
    url: context?.url ?? subscriptionEndpoint(config),
    responsesLite,
    turnState: context?.turnState ?? options?.turnState ?? config.__turnState,
  }))
  const requestModel = typeof body?.model === 'string' && body.model.length > 0
    ? body.model
    : (typeof options?.model === 'string' && options.model.length > 0
      ? options.model
      : (typeof config.model === 'string' && config.model.length > 0 ? config.model : undefined))
  const rawServiceTier = typeof body?.service_tier === 'string'
    ? body.service_tier
    : (typeof context?.serviceTier === 'string' ? context.serviceTier : undefined)
  const serviceTier = rawServiceTier === undefined || rawServiceTier.length === 0 || rawServiceTier === 'default'
    ? undefined
    : rawServiceTier
  const routingHint = buildCodexRoutingHintHeader({ model: requestModel, serviceTier })
  if (routingHint !== undefined) headers[CODEX_ROUTING_HINT_HEADER] = routingHint
  if (auth.fedramp === true) headers['x-openai-fedramp'] = 'true'
  validateHeaderEntries(headers)
  return headers
}

async function refreshAccessToken(current, options) {
  const { fetchImpl, signal, now, proxy } = options
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: current.refresh,
    client_id: SUBSCRIPTION_CLIENT_ID,
  }).toString()
  const request = fetchImpl ?? ((url, init) => proxyFetch(url, init, proxy))
  const timeoutMs = timeoutMsOrDefault(options?.refreshTimeoutMs, DEFAULT_REFRESH_TIMEOUT_MS)
  const timeoutController = new AbortController()
  let timer
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = Object.assign(new Error('OpenAI Codex token refresh timed out'), { code: 'ETIMEDOUT' })
      reject(error)
      timeoutController.abort(error)
    }, timeoutMs)
    timer.unref?.()
  })
  const requestSignal = signal === undefined
    ? timeoutController.signal
    : AbortSignal.any([signal, timeoutController.signal])
  const rethrowAbort = (error) => {
    if (error?.name === 'AbortError') throw error
    if (!signal?.aborted) return
    const reason = signal.reason
    if (reason instanceof Error && reason.name === 'AbortError') throw reason
    throw Object.assign(new Error('aborted'), {
      name: 'AbortError',
      ...(error instanceof Error ? { cause: error } : {}),
    })
  }
  try {
    const response = await Promise.race([
      request(SUBSCRIPTION_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form,
        signal: requestSignal,
      }),
      timeoutPromise,
    ])
    if (!response.ok) {
      let text = ''
      try {
        text = await Promise.race([response.text(), timeoutPromise])
      } catch (error) {
        if (error?.code === 'ETIMEDOUT') throw error
        rethrowAbort(error)
        /* ignore unreadable error bodies */
      }
      throw new Error(`OpenAI Codex token refresh failed (${response.status}): ${redactSecrets(text).slice(0, 300)}`)
    }
    let json
    try {
      json = await Promise.race([response.json(), timeoutPromise])
    } catch (error) {
      if (error?.code === 'ETIMEDOUT') throw error
      rethrowAbort(error)
      throw new Error(`OpenAI Codex token refresh returned invalid JSON: ${sanitizeJsonParseErrorMessage(error)}`)
    }
    if (typeof json?.access_token !== 'string' || json.access_token.length === 0
      || typeof json?.refresh_token !== 'string' || json.refresh_token.length === 0) {
      throw new Error('OpenAI Codex token refresh response is missing required fields')
    }
    if (typeof json?.expires_in !== 'number' || !Number.isFinite(json.expires_in) || json.expires_in <= 0) {
      throw new Error('OpenAI Codex token refresh response has an invalid expires_in')
    }
    const lifetimeMs = Math.min(json.expires_in * 1000, MAX_SUBSCRIPTION_TOKEN_LIFETIME_MS)
    const expires = now + lifetimeMs
    if (!Number.isFinite(expires) || expires <= now) {
      throw new Error('OpenAI Codex token refresh response has an invalid expires_in')
    }
    const refreshed = {
      type: 'oauth',
      access: json.access_token,
      refresh: json.refresh_token,
      expires,
      issuedAt: now,
      lifetimeMs,
    }
    const email = emailFromAccessToken(refreshed.access) ?? current.email
    if (email !== undefined) refreshed.email = email
    const accountId = accountIdFromAccessToken(refreshed.access) ?? current.accountId
    if (accountId !== undefined) refreshed.accountId = accountId
    return refreshed
  } finally {
    clearTimeout(timer)
  }
}

function credentialLockKey(credentials) {
  let current = credentials
  for (let depth = 0; depth < 4; depth += 1) {
    if (current === null || (typeof current !== 'object' && typeof current !== 'function')) return current
    let original
    try {
      original = current[CORDIS_ORIGINAL]
    } catch {
      break
    }
    if (original === undefined || original === null || original === current) break
    if (typeof original !== 'object' && typeof original !== 'function') break
    current = original
  }
  return current
}

function withCredentialLock(credentials, operation) {
  const key = credentialLockKey(credentials)
  if (key === null || (typeof key !== 'object' && typeof key !== 'function')) {
    return operation()
  }
  const previous = credentialLocks.get(key) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(operation)
  credentialLocks.set(key, current.catch(() => undefined))
  return current
}

function withLegacyCredentialLock(operation) {
  const previous = legacyCredentialTail
  const current = previous.catch(() => undefined).then(operation)
  legacyCredentialTail = current.catch(() => undefined)
  return current
}

/**
 * Resolve a non-expired subscription credential, refreshing and persisting it
 * when it is within the expiry skew. `options` supports dependency injection
 * for tests: env, now, fetchImpl, proxy, signal.
 */
export async function resolveSubscriptionAuthWithCredentials(credentials, options = {}) {
  if (credentials === undefined || credentials === null) throw new Error('ChatGPT subscription requires the DSH credentials service')
  const env = options.env ?? process.env
  const now = typeof options.now === 'function' ? options.now() : (typeof options.now === 'number' ? options.now : Date.now())
  const signal = options.signal
  const proxyCandidates = Array.isArray(options.proxyCandidates) && options.proxyCandidates.length > 0
    ? options.proxyCandidates
    : undefined
  let proxy = options.proxy ?? (proxyCandidates !== undefined ? proxyCandidates[0] : undefined)
  const hasInjectedFetch = options.fetchImpl !== undefined && options.fetchImpl !== null
  if (!hasInjectedFetch && proxy === undefined) proxy = resolveSubscriptionProxy(env)
  const fetchProxy = options.proxyFetch
  const fetchImpl = options.fetchImpl ?? ((url, init) => (
    proxyCandidates !== undefined
      ? proxyFetchWithCandidates(url, init, proxyCandidates, fetchProxy === undefined ? undefined : { fetchProxy })
      : proxyFetch(url, init, proxy)
  ))
  const refresh = (credential) => refreshAccessToken(credential, {
    fetchImpl,
    signal,
    now,
    proxy,
    ...(options.refreshTimeoutMs === undefined ? {} : { refreshTimeoutMs: options.refreshTimeoutMs }),
  })
  const expectedVaultAccountId = options.expectedVaultAccountId
  const fixedVaultAccountId = typeof options.vaultAccountId === 'string' && options.vaultAccountId.length > 0
    ? options.vaultAccountId
    : undefined
  let resolved
  if (fixedVaultAccountId !== undefined) {
    resolved = await resolveVaultCredentialForAccount(credentials, fixedVaultAccountId, { now }, refresh)
    if (resolved === undefined) throw new Error('ChatGPT subscription account changed during request')
  } else {
    resolved = await resolveVaultCredential(credentials, { now, expectedVaultAccountId }, refresh)
    if (resolved === undefined) {
      assertExpectedVaultAccount(expectedVaultAccountId, undefined)
      resolved = await resolveLegacyCredential(credentials, { now }, refresh)
    }
  }
  const credential = resolved.credential
  const accountId = credential.accountId ?? accountIdFromAccessToken(credential.access)
  if (typeof accountId !== 'string' || accountId.length === 0) {
    throw new Error('ChatGPT subscription token does not contain an account id')
  }
  return {
    access: credential.access,
    accountId,
    ...(resolved.source === 'vault' && typeof resolved.accountId === 'string'
      ? { vaultAccountId: resolved.accountId }
      : {}),
    email: credential.email ?? emailFromAccessToken(credential.access),
    expires: credential.expires,
    fedramp: isFedrampAccessToken(credential.access),
    source: resolved.source,
  }
}

export async function resolveSubscriptionAuth(ctx, config = {}) {
  if (typeof ctx?.get !== 'function') throw new Error('ChatGPT subscription requires a DSH plugin context')
  const credentials = ctx.get('credentials')
  if (credentials === undefined || credentials === null) throw new Error('ChatGPT subscription requires the DSH credentials service')
  const env = config.env ?? process.env
  const proxyCandidates = Array.isArray(config.__proxyCandidates) && config.__proxyCandidates.length > 0
    ? config.__proxyCandidates
    : undefined
  let proxy = config.__proxy ?? (proxyCandidates !== undefined ? proxyCandidates[0] : undefined)
  const hasInjectedFetch = config.__fetch !== undefined && config.__fetch !== null
  if (!hasInjectedFetch && proxy === undefined) proxy = resolveSubscriptionProxy(env)
  const fetchProxy = typeof config.__proxyFetch === 'function' ? config.__proxyFetch : undefined
  const fetchImpl = config.__fetch ?? ((url, init) => (
    proxyCandidates !== undefined
      ? proxyFetchWithCandidates(url, init, proxyCandidates, fetchProxy === undefined ? undefined : { fetchProxy })
      : proxyFetch(url, init, proxy)
  ))
  return resolveSubscriptionAuthWithCredentials(credentials, {
    env,
    now: config.__now,
    fetchImpl,
    proxy,
    ...(proxyCandidates === undefined ? {} : { proxyCandidates }),
    ...(fetchProxy === undefined ? {} : { proxyFetch }),
    signal: config.__signal,
    expectedVaultAccountId: config.__expectedVaultAccountId,
    ...(typeof config.__vaultAccountId === 'string' && config.__vaultAccountId.length > 0
      ? { vaultAccountId: config.__vaultAccountId }
      : {}),
    ...(config.refreshTimeoutMs === undefined ? {} : { refreshTimeoutMs: config.refreshTimeoutMs }),
  })
}

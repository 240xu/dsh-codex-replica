// Read non-secret source provider profiles from the composed DSH profile.
//
// Settings uses this metadata to derive bridge defaults, and the API-key
// Responses transport uses it to relay static provider headers (such as
// gateway routing or client-identification headers) at request time.

const PI_AI_PROVIDER_ROW = '@deepseek-ai/dsh-llm-pi-ai/provider'
const PI_AI_PLUGIN = '@deepseek-ai/dsh-llm-pi-ai'

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Whether an `api` protocol name belongs to the OpenAI Responses family.
 * DSH pi-ai classifies azure-openai-responses and openai-codex-responses with
 * openai-responses; bridge settings must keep all of them on Responses shaping.
 */
export function isResponsesProtocol(api) {
  return api === 'openai-responses' || (typeof api === 'string' && api.endsWith('-responses'))
}

function collectProfilesFromValue(value, out, depth = 0, fromProviderRow = false, includeProvidersMap = true) {
  if (depth > 4 || !isPlainObject(value)) return
  if (includeProvidersMap && isPlainObject(value.providers)) {
    for (const [id, profile] of Object.entries(value.providers)) {
      if (!isPlainObject(profile)) continue
      out.set(id, { ...(out.get(id) ?? {}), ...profile })
    }
  }
  // A pi-ai provider row writes its route key and profile fields flat. Only
  // rows whose plugin entry is the pi-ai provider row may contribute this
  // shape; unrelated rows carrying "provider" fields must not shadow routes.
  if (typeof value.provider === 'string' && value.provider.trim().length > 0 && fromProviderRow) {
    const { provider, ...profile } = value
    out.set(provider.trim(), { ...(out.get(provider.trim()) ?? {}), ...profile })
  }
}

export function collectProviderProfiles(rows) {
  const profiles = new Map()
  for (const row of Array.isArray(rows) ? rows : []) {
    try {
      if (row?.entry?.disabled === true) continue
    } catch {
      // A broken disabled expression on an unrelated row must not break settings.
      continue
    }
    const rowName = row?.entry?.options?.name
    const fromProviderRow = rowName === PI_AI_PROVIDER_ROW
    // Only known provider rows (or unnamed profile-layer fixtures) may
    // contribute a `providers` map; unrelated plugin rows must not shadow
    // real LLM routes and their headers.
    const includeProvidersMap = rowName === undefined || rowName === PI_AI_PLUGIN || rowName === PI_AI_PROVIDER_ROW
    const rowProfiles = new Map()
    collectProfilesFromValue(row?.inherited, rowProfiles, 0, fromProviderRow, includeProvidersMap)
    collectProfilesFromValue(row?.override, rowProfiles, 0, fromProviderRow, includeProvidersMap)
    collectProfilesFromValue(row?.entry?.options?.config, rowProfiles, 0, fromProviderRow, includeProvidersMap)
    // A later declaration of the same route replaces the earlier profile.
    for (const [id, profile] of rowProfiles) profiles.set(id, profile)
  }
  return profiles
}

export function providerProfiles(ctx) {
  let editor
  try {
    editor = ctx?.get?.('configEditor')
  } catch {
    editor = undefined
  }
  if (editor === undefined || editor === null || typeof editor.configuration !== 'function') return new Map()
  let rows
  try {
    rows = editor.configuration()
  } catch {
    rows = []
  }
  return collectProviderProfiles(rows)
}

export function resolveSourceProfile(ctx, sourceId) {
  if (typeof sourceId !== 'string' || sourceId.length === 0) return undefined
  const profile = providerProfiles(ctx).get(sourceId)
  return isPlainObject(profile) ? profile : undefined
}

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const BRIDGE_CONTROLLED_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'content-type',
  'accept',
  'accept-encoding',
  'user-agent',
  'originator',
  'session-id',
  'thread-id',
  'x-client-request-id',
  'cookie',
  'set-cookie',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'proxy-authorization',
])
const AUTH_HEADERS = new Set(['authorization', 'x-api-key', 'api-key'])

function isReservedSourceHeader(name) {
  const lower = name.toLowerCase()
  return BRIDGE_CONTROLLED_HEADERS.has(lower)
    || lower.startsWith('x-codex-')
    || lower.startsWith('x-openai-')
    || lower.startsWith('x-dsh-')
}

function isValidHeaderValue(name, value) {
  if (typeof name !== 'string' || !HEADER_NAME.test(name)) return false
  if (typeof value !== 'string') return false
  try {
    new Headers([[name, value]])
  } catch {
    return false
  }
  return true
}

/**
 * Build the additional request headers from a binding's source provider.
 * Header values never leave this call: callers merge them into the outbound
 * request only and must not log, capture, or return them from settings.
 */
export function sourceRequestHeaderEntries(profile, credentialMode = 'bearer') {
  if (!isPlainObject(profile?.headers)) return []
  const entries = new Map()
  for (const [name, value] of Object.entries(profile.headers)) {
    if (typeof name !== 'string' || name.length === 0) continue
    const lower = name.toLowerCase()
    if (isReservedSourceHeader(name)) continue
    if (credentialMode !== 'source-headers' && AUTH_HEADERS.has(lower)) continue
    if (!isValidHeaderValue(name, value)) continue
    entries.set(lower, [name, value])
  }
  return [...entries.values()]
}

export function sourceHeaderNames(profile, { includeAuth = true } = {}) {
  if (!isPlainObject(profile?.headers)) return []
  return Object.entries(profile.headers)
    .filter(([name, value]) => {
      if (typeof name !== 'string' || name.length === 0) return false
      if (!isValidHeaderValue(name, value)) return false
      const lower = name.toLowerCase()
      if (isReservedSourceHeader(name)) return false
      if (!includeAuth && AUTH_HEADERS.has(lower)) return false
      return true
    })
    .map(([name]) => name)
    .sort()
}

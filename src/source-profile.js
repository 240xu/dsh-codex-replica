// Read non-secret source provider profiles from the composed DSH profile.
//
// Settings uses this metadata to derive bridge defaults, and the API-key
// Responses transport uses it to relay static provider headers (such as
// gateway routing or client-identification headers) at request time.

const PI_AI_PROVIDER_ROW = '@deepseek-ai/dsh-llm-pi-ai/provider'
const FLAT_PROFILE_FIELDS = [
  'api',
  'baseURL',
  'apiKeyEnv',
  'displayName',
  'models',
  'modelOverrides',
  'compat',
  'headers',
  'reasoningEfforts',
  'retryPolicy',
]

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

function collectProfilesFromValue(value, out, depth = 0, fromProviderRow = false) {
  if (depth > 4 || !isPlainObject(value)) return
  if (isPlainObject(value.providers)) {
    for (const [id, profile] of Object.entries(value.providers)) {
      if (!isPlainObject(profile)) continue
      out.set(id, { ...(out.get(id) ?? {}), ...profile })
    }
  }
  // A pi-ai provider row writes its route key and profile fields flat. Match
  // both identified provider rows (even headers-only ones) and generic flat
  // configs that carry any known profile field.
  if (typeof value.provider === 'string' && value.provider.trim().length > 0
    && (fromProviderRow || FLAT_PROFILE_FIELDS.some((key) => Object.hasOwn(value, key)))) {
    const { provider, ...profile } = value
    out.set(provider.trim(), { ...(out.get(provider.trim()) ?? {}), ...profile })
  }
}

export function collectProviderProfiles(rows) {
  const profiles = new Map()
  for (const row of Array.isArray(rows) ? rows : []) {
    const fromProviderRow = row?.entry?.options?.name === PI_AI_PROVIDER_ROW
    collectProfilesFromValue(row?.inherited, profiles, 0, fromProviderRow)
    collectProfilesFromValue(row?.override, profiles, 0, fromProviderRow)
    collectProfilesFromValue(row?.entry?.options?.config, profiles, 0, fromProviderRow)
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
])
const AUTH_HEADERS = new Set(['authorization', 'x-api-key', 'api-key'])

function validateHeader(name, value) {
  if (!HEADER_NAME.test(name)) {
    throw new Error(`codex-replica: source header name "${name.slice(0, 80)}" is invalid`)
  }
  if (typeof value !== 'string' || /[\r\n\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`codex-replica: source header "${name}" contains an invalid value`)
  }
  return value
}

/**
 * Build the additional request headers from a binding's source provider.
 * Header values never leave this call: callers merge them into the outbound
 * request only and must not log, capture, or return them from settings.
 */
export function sourceRequestHeaderEntries(profile, credentialMode = 'bearer') {
  if (!isPlainObject(profile?.headers)) return []
  const entries = []
  for (const [name, value] of Object.entries(profile.headers)) {
    if (typeof name !== 'string' || name.length === 0) continue
    const lower = name.toLowerCase()
    if (BRIDGE_CONTROLLED_HEADERS.has(lower)) continue
    if (credentialMode !== 'source-headers' && AUTH_HEADERS.has(lower)) continue
    entries.push([name, validateHeader(name, value)])
  }
  return entries
}

export function sourceHeaderNames(profile) {
  if (!isPlainObject(profile?.headers)) return []
  return Object.keys(profile.headers)
    .filter((name) => typeof name === 'string' && name.length > 0)
    .sort()
}

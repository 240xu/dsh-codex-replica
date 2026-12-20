// Normalization and validation for Codex Replica provider bridge bindings.
//
// A binding mirrors one DSH provider (model catalog + credentials) under a new
// provider id and sends its requests through the Codex Responses transport.

export const SHAPING_DEFAULTS = Object.freeze({
  freeformApplyPatch: true,
  namespaces: true,
  toolSearch: true,
  toolSearchCall: true,
  toolSearchOutput: true,
  goalObjectiveContext: true,
  hostedWebSearch: true,
  toolsContext: true,
  skillsInstructions: true,
  deferTools: true,
})

export const PROTECTED_PROVIDER_IDS = new Set(['openai-codex'])
export const MAX_BRIDGE_BINDINGS = 32
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const DEFAULT_SUBSCRIPTION_BASE_URL = 'https://chatgpt.com/backend-api'
const DEFAULT_WB_BASE_URL = 'https://workbuddy.sepic.space/v1'

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function requireProviderId(value, label, index) {
  const id = text(value)
  if (!PROVIDER_ID.test(id)) {
    throw new Error(`bindings[${index}].${label} must be a provider id matching ${PROVIDER_ID}`)
  }
  return id
}

function requireBaseURL(value, label, index, { httpsOnly = false } = {}) {
  const url = text(value)
  if (url.length === 0) throw new Error(`bindings[${index}].${label} is required`)
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`bindings[${index}].${label} must be an absolute URL`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`bindings[${index}].${label} must be an http(s) URL`)
  }
  if (httpsOnly && parsed.protocol !== 'https:') {
    throw new Error(`bindings[${index}].${label} must be an https URL for subscription auth`)
  }
  return url.replace(/\/+$/, '')
}

/**
 * Validate and normalize one bridge binding. Unknown fields are preserved so
 * transport options such as captureFile remain usable.
 */
export function normalizeBinding(input, index = 0) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error(`bindings[${index}] must be an object`)
  }
  const {
    id: _legacyId,
    sourceProvider: _legacySourceProvider,
    source: _legacySource,
    apiKeyEnv: rawApiKeyEnv,
    endpoint: rawEndpoint,
    ...rest
  } = input
  const provider = requireProviderId(input.provider ?? input.id, 'provider', index)
  if (PROTECTED_PROVIDER_IDS.has(provider)) {
    throw new Error(`bindings[${index}].provider "${provider}" is owned by another provider plugin; choose an alias provider id`)
  }
  const upstreamProvider = requireProviderId(input.upstreamProvider ?? input.sourceProvider ?? input.source, 'upstreamProvider', index)
  if (upstreamProvider === provider) {
    throw new Error(`bindings[${index}].provider must differ from upstreamProvider`)
  }
  const auth = text(input.auth) || 'api-key'
  if (auth !== 'api-key' && auth !== 'subscription') {
    throw new Error(`bindings[${index}].auth must be "api-key" or "subscription"`)
  }
  const transport = text(input.transport) || 'responses'
  if (transport !== 'responses' && transport !== 'chat-completions' && transport !== 'forward') {
    throw new Error(`bindings[${index}].transport must be "responses", "chat-completions", or "forward"`)
  }
  let baseURL = text(input.baseURL)
  if (baseURL.length === 0) {
    baseURL = auth === 'subscription'
      ? DEFAULT_SUBSCRIPTION_BASE_URL
      : upstreamProvider === 'wbcn' ? DEFAULT_WB_BASE_URL : ''
  }
  if (baseURL.length === 0) throw new Error(`bindings[${index}].baseURL is required`)
  baseURL = requireBaseURL(baseURL, 'baseURL', index, { httpsOnly: auth === 'subscription' })
  let apiKeyEnv = text(rawApiKeyEnv)
  if (auth === 'api-key') {
    if (apiKeyEnv.length === 0 && upstreamProvider === 'wbcn') apiKeyEnv = 'WBCN_API_KEY'
    if (apiKeyEnv.length === 0) throw new Error(`bindings[${index}].apiKeyEnv is required for api-key auth`)
  }
  const displayName = text(input.displayName) || provider
  const shaping = {}
  for (const [key, fallback] of Object.entries(SHAPING_DEFAULTS)) {
    if (input[key] === undefined) {
      shaping[key] = fallback
      continue
    }
    if (typeof input[key] !== 'boolean') {
      throw new Error(`bindings[${index}].${key} must be a boolean`)
    }
    shaping[key] = input[key]
  }
  let enabled = true
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') {
      throw new Error(`bindings[${index}].enabled must be a boolean`)
    }
    enabled = input.enabled
  }
  const endpoint = text(rawEndpoint)
  if (endpoint.length > 0) requireBaseURL(endpoint, 'endpoint', index, { httpsOnly: auth === 'subscription' })
  return {
    ...rest,
    provider,
    upstreamProvider,
    displayName,
    transport,
    auth,
    baseURL,
    ...(auth === 'api-key' ? { apiKeyEnv } : {}),
    ...shaping,
    enabled,
    ...(endpoint.length > 0 ? { endpoint } : {}),
  }
}

/**
 * Read either the new `bindings` array or a legacy single-provider config.
 * @returns {Array<ReturnType<typeof normalizeBinding>>}
 */
const LEGACY_SINGLE_KEYS = ['provider', 'id', 'upstreamProvider', 'sourceProvider', 'source']

export function normalizeBindings(config) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('bridge config must be an object')
  }
  if (config.bindings !== undefined && !Array.isArray(config.bindings)) {
    throw new Error('bridge config bindings must be an array')
  }
  const legacy = config.bindings === undefined
    && LEGACY_SINGLE_KEYS.some((key) => config[key] !== undefined)
  const raw = Array.isArray(config.bindings) ? config.bindings : legacy ? [config] : []
  if (raw.length > MAX_BRIDGE_BINDINGS) throw new Error(`at most ${MAX_BRIDGE_BINDINGS} bridge bindings are allowed`)
  const seen = new Set()
  return raw.map((binding, index) => {
    const input = legacy
      && binding !== null && typeof binding === 'object' && !Array.isArray(binding)
      && binding.provider === undefined && binding.id === undefined
      ? { ...binding, provider: 'codex-replica' }
      : binding
    const normalized = normalizeBinding(input, index)
    if (seen.has(normalized.provider)) {
      throw new Error(`duplicate bridge provider id "${normalized.provider}"`)
    }
    seen.add(normalized.provider)
    return normalized
  })
}

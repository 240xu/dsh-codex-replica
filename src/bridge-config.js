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
const SENSITIVE_BINDING_KEY = /^(api[-_]?key|secret|token|access[-_]?token|refresh[-_]?token|password|authorization|headers)$/i
const CREDENTIAL_MODES = new Set(['bearer', 'source-headers', 'none'])

function sanitizeBindingValue(value, seen = new WeakSet(), depth = 0) {
  if (depth > 20 || value === null || typeof value !== 'object') return value
  if (seen.has(value)) return undefined
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value
        .map((entry) => sanitizeBindingValue(entry, seen, depth + 1))
        .filter((entry) => entry !== undefined)
    }
    const output = {}
    for (const [key, entry] of Object.entries(value)) {
      if (key.startsWith('__') || SENSITIVE_BINDING_KEY.test(key)) continue
      const clean = sanitizeBindingValue(entry, seen, depth + 1)
      if (clean !== undefined || entry === undefined) output[key] = clean
    }
    return output
  } finally {
    seen.delete(value)
  }
}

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

function optionalModels(value, index) {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error(`bindings[${index}].models must be an array`)
  const models = []
  const seen = new Set()
  for (const raw of value) {
    const id = text(raw)
    if (id.length === 0) throw new Error(`bindings[${index}].models entries must be non-empty strings`)
    if (seen.has(id)) continue
    seen.add(id)
    models.push(id)
  }
  return models
}

/** Whether a binding exposes the given model. An omitted allowlist means all models. */
export function bindingModelAllowed(binding, model) {
  if (!Array.isArray(binding?.models)) return true
  return binding.models.includes(String(model ?? ''))
}

/**
 * Preserve public transport extensions such as captureFile. Double-underscore
 * fields belong to the live transport, never to a persisted binding.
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
    models: rawModels,
    ...rest
  } = input
  // Inline secrets must never enter the persisted binding or the settings
  // response; credentials are referenced by name through apiKeyEnv instead.
  const sanitizedRest = sanitizeBindingValue(rest)
  for (const key of Object.keys(rest)) delete rest[key]
  Object.assign(rest, sanitizedRest)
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
  if (auth === 'subscription' && transport !== 'responses') {
    throw new Error(`bindings[${index}] with auth "subscription" requires transport "responses"`)
  }
  let baseURL = text(input.baseURL)
  if (baseURL.length === 0) {
    baseURL = auth === 'subscription'
      ? DEFAULT_SUBSCRIPTION_BASE_URL
      : ''
  }
  if (baseURL.length === 0) throw new Error(`bindings[${index}].baseURL is required`)
  baseURL = requireBaseURL(baseURL, 'baseURL', index, { httpsOnly: auth === 'subscription' })
  let apiKeyEnv = text(rawApiKeyEnv)
  let credentialMode
  if (auth === 'api-key') {
    const rawMode = text(input.credentialMode)
    credentialMode = rawMode || 'bearer'
    if (!CREDENTIAL_MODES.has(credentialMode)) {
      throw new Error(`bindings[${index}].credentialMode must be "bearer", "source-headers", or "none"`)
    }
    if (credentialMode === 'bearer' && apiKeyEnv.length === 0) {
      throw new Error(`bindings[${index}].apiKeyEnv is required for api-key auth`)
    }
  }
  let officialModelProfiles
  if (input.officialModelProfiles !== undefined) {
    if (typeof input.officialModelProfiles !== 'boolean') {
      throw new Error(`bindings[${index}].officialModelProfiles must be a boolean`)
    }
    officialModelProfiles = input.officialModelProfiles
  }
  let sendMaxOutputTokens
  if (input.sendMaxOutputTokens !== undefined) {
    if (typeof input.sendMaxOutputTokens !== 'boolean') {
      throw new Error(`bindings[${index}].sendMaxOutputTokens must be a boolean`)
    }
    sendMaxOutputTokens = input.sendMaxOutputTokens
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
  const normalizedEndpoint = endpoint.length > 0
    ? requireBaseURL(endpoint, 'endpoint', index, { httpsOnly: auth === 'subscription' })
    : ''
  const models = optionalModels(rawModels, index)
  return {
    ...rest,
    provider,
    upstreamProvider,
    displayName,
    transport,
    auth,
    baseURL,
    ...(auth === 'api-key' ? { credentialMode, ...(apiKeyEnv.length > 0 ? { apiKeyEnv } : {}) } : {}),
    ...(officialModelProfiles === undefined ? {} : { officialModelProfiles }),
    ...(sendMaxOutputTokens === undefined ? {} : { sendMaxOutputTokens }),
    ...shaping,
    enabled,
    ...(models === undefined ? {} : { models }),
    ...(normalizedEndpoint.length > 0 ? { endpoint: normalizedEndpoint } : {}),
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

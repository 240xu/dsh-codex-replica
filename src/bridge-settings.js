// Host HTTP surface for the Codex Replica bridge settings page.
// All route requests sit behind the host's connection admission (including
// BrowserAuth); this module deliberately adds no Host/Origin fence.

import { createHash } from 'node:crypto'
import {
  MAX_BRIDGE_BINDINGS,
  hasRedactedPlaceholder,
  isSensitiveKey,
  normalizeBindings,
  redactBindingForResponse,
  redactSensitiveUrl,
  restoreRedactedBinding,
} from './bridge-config.js'
import * as bridgeCompatModule from './bridge-compat.js'
// Optional for hot reload: an older cached bridge-compat.js may not export
// these helpers yet.
const SETTINGS_BLOCKED_ENV_KEYS = bridgeCompatModule.SETTINGS_BLOCKED_ENV_KEYS instanceof Set
  ? bridgeCompatModule.SETTINGS_BLOCKED_ENV_KEYS
  : new Set(['NODE_OPTIONS', 'CODEX_HOME', 'NODE_PATH', 'NODE_REPL_EXTERNAL_MODULE', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'BASH_ENV', 'ENV', 'PERL5OPT', 'RUBYOPT', 'JAVA_TOOL_OPTIONS', 'PYTHONSTARTUP'])
const isBlockedExtraToolName = typeof bridgeCompatModule.isBlockedExtraToolName === 'function'
  ? bridgeCompatModule.isBlockedExtraToolName
  : (name) => typeof name === 'string' && ['subagent','subagent_fork','subagent_claude_code','subagent_codex','plugin_manager','bash','pwsh','workflow','read','write','edit','glob','grep','todo_write','skill','ask_user_question'].includes(name.trim().toLowerCase())
const isForbiddenRuntimeBindingKey = typeof bridgeCompatModule.isForbiddenRuntimeBindingKey === 'function'
  ? bridgeCompatModule.isForbiddenRuntimeBindingKey
  : (key) => ['sessionflagstoml','sessionflags','hookstates','hookmodel','hookoutputdir','hooksenabled','hooksbypasstrust','hookstrustproject','hooksenvmode','hooks','features','modelprofile','modelmessages','mcptools','enableexectool','enableupdateplan','updateplanenabled','codemodealltoolsschema','hostskillsread','pathlesshostskills','multitenantconfig','multiagentconfig','multiagentenabled','multiagentversion','collabenabled','agentsenabled','agents','tokenbudget','websearch','includeauth','autocompactfallbackprompt','autocompactfallbackbuffertokens','streamidletimeoutms','maxwaittimeoutms','minwaittimeoutms','defaultwaittimeoutms','imagegeneration','imagegenerationanimation','skill','skills'].includes(String(key).toLowerCase().replace(/[^a-z0-9]/g, ''))
import { SUBSCRIPTION_LEGACY_REFS, accountIdFromAccessToken, assertOAuthCredential, validateSubscriptionVaultRecord } from './subscription-auth.js'
import {
  collectProviderProfiles,
  isPlainObject,
  isResponsesProtocol,
  sourceHeaderNames,
} from './source-profile.js'

export const BRIDGE_SETTINGS_PATH = '/api/codex-replica/bridge'
const MAX_BODY_BYTES = 4 * 1024 * 1024
const MAX_BODY_LABEL = '4 MiB'
const DEFAULT_SUBSCRIPTION_BASE_URL = 'https://chatgpt.com/backend-api'
const MODEL_LIST_TIMEOUT_MS = 2000
const BRIDGE_MANAGED_PROVIDER_IDS = new Set(['codex-replica', 'codex-replica-subscription'])

function canonicalRevisionString(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalRevisionString).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalRevisionString(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function bindingRevision(bindings) {
  return createHash('sha256').update(canonicalRevisionString(bindings)).digest('hex').slice(0, 32)
}

function bindingRowId(index) {
  return `row-${index}`
}

function sendJson(res, status, payload, options = {}) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('content-length', String(Buffer.byteLength(body)))
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  if (options.closeConnection === true) {
    res.setHeader('connection', 'close')
    if (res.shouldKeepAlive !== undefined) res.shouldKeepAlive = false
  }
  if (options.head === true) res.end()
  else res.end(body)
}

async function readJsonBody(req) {
  const raw = req.headers?.['content-type']
  const mediaType = typeof raw === 'string' ? raw.split(';', 1)[0].trim().toLowerCase() : ''
  if (mediaType !== 'application/json') {
    throw Object.assign(new Error('content-type must be application/json'), { status: 400 })
  }
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error(`request body exceeds ${MAX_BODY_LABEL}`), { status: 413 })
    chunks.push(buffer)
  }
  if (size === 0) throw Object.assign(new Error('request body is empty'), { status: 400 })
  let parsed
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(new Error('request body is not valid JSON'), { status: 400 })
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('request body must be a JSON object'), { status: 400 })
  }
  return parsed
}

function normalizeModelEntries(entries) {
  const models = []
  const seen = new Set()
  for (const entry of Array.isArray(entries) ? entries : []) {
    const id = typeof entry?.id === 'string'
      ? entry.id.trim()
      : (typeof entry === 'string' ? entry.trim() : '')
    if (id.length === 0 || seen.has(id)) continue
    seen.add(id)
    const name = typeof entry?.name === 'string' && entry.name.trim().length > 0
      ? entry.name.trim()
      : id
    models.push({ id, name })
  }
  return models
}

async function listSourceModels(ctx, id, profile) {
  let listed = []
  try {
    const llm = ctx.get?.('llm')
    if (typeof llm?.listModels === 'function') {
      let timer
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve([]), MODEL_LIST_TIMEOUT_MS)
      })
      try {
        listed = await Promise.race([Promise.resolve(llm.listModels(id)).catch(() => []), timeout])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }
  } catch {
    listed = []
  }
  const models = normalizeModelEntries(listed)
  return models.length > 0 ? models : normalizeModelEntries(profile?.models)
}

function sourceMetadata(id, provider, profile) {
  const subscription = id === 'openai-codex' || profile?.auth === 'subscription'
  const auth = subscription ? 'subscription' : 'api-key'
  let profileBaseURL = typeof profile?.baseURL === 'string' && profile.baseURL.trim().length > 0
    ? profile.baseURL.trim().replace(/\/+$/, '')
    : undefined
  if (profileBaseURL !== undefined) {
    try {
      const parsed = new URL(profileBaseURL)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        profileBaseURL = undefined
      } else {
        if (parsed.username.length > 0 || parsed.password.length > 0) {
          parsed.username = ''
          parsed.password = ''
        }
        profileBaseURL = parsed.toString().replace(/\/+$/, '')
      }
    } catch {
      profileBaseURL = undefined
    }
  }
  if (profileBaseURL !== undefined) profileBaseURL = redactSensitiveUrl(profileBaseURL)
  const baseURL = subscription ? (profileBaseURL ?? DEFAULT_SUBSCRIPTION_BASE_URL) : profileBaseURL
  const apiKeyEnv = !subscription && typeof profile?.apiKeyEnv === 'string' && profile.apiKeyEnv.trim().length > 0
    ? profile.apiKeyEnv.trim()
    : undefined
  const api = typeof profile?.api === 'string' && profile.api.trim().length > 0
    ? profile.api.trim()
    : undefined
  // OpenAI Responses gateways keep Codex-shaped shaping; every other wire
  // protocol (openai-completions, anthropic-messages, google-generative-ai)
  // must forward through the registered upstream DSH adapter instead of
  // posting a Responses body to an endpoint that does not speak it.
  const transport = subscription
    ? 'responses'
    : api === undefined || !isResponsesProtocol(api)
      ? 'chat-completions'
      : 'responses'
  // Forwarded routes never relay source headers or credentialMode, so do not
  // advertise header names that the binding UI would hide anyway.
  const headerNames = transport === 'responses'
    ? sourceHeaderNames(profile, { includeAuth: apiKeyEnv === undefined })
    : []
  const keylessMode = !subscription && transport === 'responses' && baseURL !== undefined && apiKeyEnv === undefined
    ? (headerNames.length > 0 ? 'source-headers' : 'none')
    : undefined
  return {
    id: provider.id,
    name: typeof provider.name === 'string' && provider.name.length > 0 ? provider.name : provider.id,
    auth,
    ...(api === undefined ? {} : { api }),
    transport,
    ...(headerNames.length > 0 ? { hasHeaders: true, headerNames } : {}),
    ...(keylessMode === undefined ? {} : { credentialMode: keylessMode }),
    ...(baseURL === undefined ? {} : { baseURL }),
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
    auto: subscription || transport === 'chat-completions'
      ? true
      : baseURL !== undefined && (apiKeyEnv !== undefined || keylessMode !== undefined),
  }
}

async function listSources(ctx, excludeIds = new Set()) {
  try {
    const llm = ctx.get?.('llm')
    const providers = typeof llm?.listProviders === 'function' ? llm.listProviders() : []
    if (!Array.isArray(providers)) return []
    const profiles = trustedProviderProfiles(ctx)
    const sources = providers
      .filter((provider) => provider && typeof provider.id === 'string' && !excludeIds.has(provider.id))
      .map((provider) => {
        const profile = profiles.get(provider.id)
        return {
          ...sourceMetadata(provider.id, provider, profile),
          profileModels: profile?.models,
        }
      })
      .sort((left, right) => left.id.localeCompare(right.id))
    return await Promise.all(sources.map(async ({ profileModels, ...source }) => ({
      ...source,
      models: await listSourceModels(ctx, source.id, { models: profileModels }),
    })))
  } catch {
    return []
  }
}

function trustedProviderProfiles(ctx) {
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
    return new Map()
  }
  if (!Array.isArray(rows)) return new Map()
  // Unnamed profile override rows are not trusted to contribute providers
  // metadata/headers to bridge settings sources. Synthetic profile-layer
  // fixtures (no row id) keep the source-profile compatibility allowance.
  const named = rows.filter((row) => {
    const name = row?.entry?.options?.name
    if (typeof name === 'string' && name.length > 0) return true
    return row?.id === undefined && row?.entry?.id === undefined
  })
  return collectProviderProfiles(named)
}

async function subscriptionAccount(ctx) {
  try {
    const credentials = ctx.get?.('credentials')
    if (credentials === undefined || credentials === null) return { signedIn: false }
    if (typeof credentials.readRecord === 'function') {
      const record = await credentials.readRecord('codex-subscription/accounts')
      if (record !== undefined && record !== null) {
        let payload
        try {
          payload = validateSubscriptionVaultRecord(record)
        } catch {
          return { signedIn: false }
        }
        const account = payload.accounts.find((candidate) => candidate?.id === payload.activeId)
        if (!account?.credential) return { signedIn: false }
        return {
          signedIn: true,
          email: typeof account.credential.email === 'string' ? account.credential.email : undefined,
          expiresAt: account.credential.expires,
          accountId: account.id,
        }
      }
    }
    // Vault missing: fall back to the legacy single-account credential refs.
    if (typeof credentials.resolve !== 'function') return { signedIn: false }
    for (const ref of SUBSCRIPTION_LEGACY_REFS) {
      let hit
      try {
        hit = await credentials.resolve(ref)
      } catch {
        continue
      }
      if (hit?.value === undefined || hit.value === '') continue
      let credential
      try {
        credential = assertOAuthCredential(JSON.parse(hit.value))
      } catch {
        return { signedIn: false }
      }
      const accountId = credential.accountId ?? accountIdFromAccessToken(credential.access)
      return {
        signedIn: true,
        email: typeof credential.email === 'string' ? credential.email : undefined,
        expiresAt: credential.expires,
        ...(typeof accountId === 'string' && accountId.length > 0 ? { accountId } : {}),
      }
    }
    return { signedIn: false }
  } catch {
    return { signedIn: false }
  }
}

function currentBindingConfig(deps) {
  const config = deps.getConfig?.()
  return config !== null && typeof config === 'object' ? config : {}
}

function writableEditor(deps) {
  const editor = deps.ctx?.get?.('configEditor')
  const entry = deps.getEntry?.()
  if (!editor || typeof editor.edit !== 'function' || !entry) return undefined
  return { editor, entry }
}

async function describe(deps) {
  let bindings
  try {
    bindings = normalizeBindings(currentBindingConfig(deps))
  } catch (error) {
    return { ok: false, writable: false, error: String(error?.message ?? error) }
  }
  return {
    ok: true,
    writable: writableEditor(deps) !== undefined,
    bindings: bindings.map((binding, index) => ({
      ...redactBindingForResponse(binding),
      rowId: bindingRowId(index),
    })),
    revision: bindingRevision(bindings),
    sources: await listSources(deps.ctx, new Set(bindings.map((binding) => binding.provider))),
    account: await subscriptionAccount(deps.ctx),
  }
}

async function write(req, res, deps) {
  let body
  try {
    body = await readJsonBody(req)
  } catch (error) {
    const closeConnection = (error.status ?? 400) === 413
    if (closeConnection) {
      if (req.shouldKeepAlive !== undefined) req.shouldKeepAlive = false
      if (res.shouldKeepAlive !== undefined) res.shouldKeepAlive = false
    }
    sendJson(res, error.status ?? 400, { ok: false, error: error.message }, { closeConnection })
    return
  }
  if (!Array.isArray(body.bindings)) {
    sendJson(res, 400, { ok: false, error: 'bindings must be an array' })
    return
  }
  if (body.bindings.length > MAX_BRIDGE_BINDINGS) {
    sendJson(res, 400, { ok: false, error: `at most ${MAX_BRIDGE_BINDINGS} bindings are allowed` })
    return
  }
  for (let index = 0; index < body.bindings.length; index += 1) {
    const entry = body.bindings[index]
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    for (const key of Object.keys(entry)) {
      if (key !== 'rowId' && isForbiddenRuntimeBindingKey(key)) {
        sendJson(res, 400, {
          ok: false,
          error: `bindings[${index}].${key} is not a supported bridge binding field`,
        })
        return
      }
    }
    if (Array.isArray(entry.extraTools)) {
      const blocked = entry.extraTools.find((name) => typeof name === 'string' && isBlockedExtraToolName(name))
      if (blocked !== undefined) {
        sendJson(res, 400, {
          ok: false,
          error: `bindings[${index}].extraTools must not include blocked tool "${blocked}"`,
        })
        return
      }
    }
    if (entry.env !== null && typeof entry.env === 'object' && !Array.isArray(entry.env)) {
      for (const envKey of Object.keys(entry.env)) {
        if (SETTINGS_BLOCKED_ENV_KEYS.has(envKey.toUpperCase())) {
          sendJson(res, 400, {
            ok: false,
            error: `bindings[${index}].env must not set ${envKey.toUpperCase()}`,
          })
          return
        }
      }
    }
  }
  const incomingRowIds = body.bindings.map((entry) => (
    entry !== null && typeof entry === 'object' && !Array.isArray(entry) && typeof entry.rowId === 'string'
      ? entry.rowId
      : undefined
  ))
  const incomingBindings = body.bindings.map((entry) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry
    if (!Object.hasOwn(entry, 'rowId')) return entry
    const { rowId: _rowId, ...rest } = entry
    return rest
  })
  let bindings
  try {
    bindings = normalizeBindings({ bindings: incomingBindings })
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error.message })
    return
  }
  let currentBindings = []
  try {
    currentBindings = normalizeBindings(currentBindingConfig(deps))
  } catch {
    currentBindings = []
  }
  for (let index = 0; index < bindings.length; index += 1) {
    const binding = bindings[index]
    if (binding.enabled !== false && Array.isArray(binding.models) && binding.models.length === 0) {
      // Grandfather an unchanged legacy empty allowlist so an unrelated edit can
      // still be saved; the UI offers an action to clear the allowlist.
      const previous = currentBindings.find((candidate) => candidate.provider === binding.provider)
      const legacyEmpty = previous !== undefined
        && previous.enabled !== false
        && Array.isArray(previous.models)
        && previous.models.length === 0
      if (!legacyEmpty) {
        sendJson(res, 400, { ok: false, error: `bindings[${index}].models must not be empty when enabled` })
        return
      }
    }
  }
  // Provider ids already owned by a live non-bridge DSH route cannot be taken
  // over by a binding; reject before touching configEditor instead of letting
  // adapter registration fail with a generic 500 later.
  const ownedProviderIds = new Set(currentBindings.map((binding) => binding.provider))
  let liveProviders = []
  try {
    const listed = deps.ctx?.get?.('llm')?.listProviders?.()
    if (Array.isArray(listed)) liveProviders = listed
  } catch {
    liveProviders = []
  }
  const liveProviderIds = new Set(
    liveProviders
      .map((provider) => provider?.id)
      .filter((id) => typeof id === 'string' && id.length > 0),
  )
  for (let index = 0; index < bindings.length; index += 1) {
    const provider = bindings[index].provider
    // Only the bridge's exact managed route ids may be claimed while the live
    // provider list still advertises them before the bindings table is saved.
    if (liveProviderIds.has(provider) && !ownedProviderIds.has(provider) && !BRIDGE_MANAGED_PROVIDER_IDS.has(provider)) {
      sendJson(res, 400, {
        ok: false,
        error: `bindings[${index}].provider "${provider}" is owned by another provider plugin; choose an alias provider id`,
      })
      return
    }
  }
  const headerIfMatch = req.headers?.['if-match']
  const ifMatch = typeof headerIfMatch === 'string'
    ? headerIfMatch.trim().replace(/^W\//, '').replace(/^"(.*)"$/, '$1')
    : ''
  const expectedRevision = typeof body.expectedRevision === 'string' && body.expectedRevision.length > 0
    ? body.expectedRevision
    : (ifMatch.length > 0 && ifMatch !== '*' ? ifMatch : undefined)
  const target = writableEditor(deps)
  if (target === undefined) {
    sendJson(res, 503, { ok: false, error: 'bridge settings are not writable in this profile' })
    return
  }
  let savedBindings = bindings
  try {
    await target.editor.edit(target.entry, (current) => {
      let currentBindings = []
      try {
        currentBindings = normalizeBindings(current)
      } catch {
        currentBindings = []
      }
      if (expectedRevision !== undefined) {
        const currentRevision = bindingRevision(currentBindings)
        if (expectedRevision !== currentRevision) {
          const conflict = new Error('bridge configuration changed since it was loaded; reload and try again')
          conflict.status = 409
          conflict.code = 'CONFLICT'
          conflict.currentRevision = currentRevision
          throw conflict
        }
      }
      const restored = bindings.map((binding, index) => {
        const rowId = incomingRowIds[index]
        const matching = rowId === undefined
          ? undefined
          : currentBindings.find((candidate, candidateIndex) => (
              bindingRowId(candidateIndex) === rowId && candidate.provider === binding.provider
            ))
        return restoreRedactedBinding(binding, matching)
      })
      for (let index = 0; index < restored.length; index += 1) {
        if (hasRedactedPlaceholder(restored[index])) {
          const invalid = new Error(
            `bindings[${index}] contains a redacted credential placeholder; re-enter the value or leave it unchanged`,
          )
          invalid.status = 400
          throw invalid
        }
      }
      savedBindings = restored
      const next = { ...current, bindings: restored }
      // Drop legacy single-provider fields (and any stale inline secrets) once
      // the normalized bindings table owns the configuration.
      for (const key of Object.keys(next)) {
        if (isLegacyTopLevelBindingField(key)) delete next[key]
      }
      return next
    })
  } catch (error) {
    const message = String(error?.message ?? error)
    const duplicateAdapter = /an adapter for provider .* is already registered|DUPLICATE_ADAPTER/.test(message)
    const status = duplicateAdapter
      ? 409
      : Number.isInteger(error?.status)
        ? error.status
        : /override|overridden|higher layer/i.test(message)
          ? 409
          : 500
    sendJson(res, status, {
      ok: false,
      error: message.slice(0, 500),
      ...(duplicateAdapter
        ? { code: 'DUPLICATE_ADAPTER' }
        : typeof error?.code === 'string' ? { code: error.code } : {}),
      ...(typeof error?.currentRevision === 'string' ? { revision: error.currentRevision } : {}),
    })
    return
  }
  sendJson(res, 200, {
    ok: true,
    saved: true,
    bindings: savedBindings.map((binding, index) => ({
      ...redactBindingForResponse(binding),
      rowId: bindingRowId(index),
    })),
    revision: bindingRevision(savedBindings),
  })
}

const LEGACY_TOP_LEVEL_BINDING_FIELDS = new Set([
  'id',
  'provider',
  'upstreamProvider',
  'sourceProvider',
  'source',
  'auth',
  'transport',
  'baseURL',
  'apiKeyEnv',
  'endpoint',
  'models',
  'displayName',
  'credentialMode',
  'officialModelProfiles',
  'sendMaxOutputTokens',
  'enabled',
  'freeformApplyPatch',
  'namespaces',
  'toolSearch',
  'toolSearchCall',
  'toolSearchOutput',
  'goalObjectiveContext',
  'hostedWebSearch',
  'toolsContext',
  'skillsInstructions',
  'deferTools',
  'captureFile',
  'env',
  'extraTools',
  'webFetch',
  'includeDshSkills',
  'requirementsLayers',
  'requirementsPath',
  'catalogPath',
  'codexProfile',
  'modelCatalogJson',
  'reviewModel',
  'review_model',
  'environmentTimezone',
  'environment_timezone',
  'apiKey',
  'api_key',
  'apiKeyValue',
  'clientSecret',
  'client_secret',
  'authToken',
  'accessToken',
  'access_token',
  'refreshToken',
  'refresh_token',
  'password',
  'authorization',
  'headers',
  'sourceHeaders',
  'source_headers',
  'cookie',
  'secret',
  'token',
])

const LEGACY_TOP_LEVEL_NORMALIZED_FIELDS = new Set([
  ...[...LEGACY_TOP_LEVEL_BINDING_FIELDS].map((key) => normalizeLegacyBindingKey(key)),
  'sourceheader',
])

function normalizeLegacyBindingKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, '')
}

function isLegacyTopLevelBindingField(key) {
  if (LEGACY_TOP_LEVEL_BINDING_FIELDS.has(key)) return true
  const normalized = normalizeLegacyBindingKey(key)
  if (LEGACY_TOP_LEVEL_NORMALIZED_FIELDS.has(normalized)) return true
  if (LEGACY_TOP_LEVEL_NORMALIZED_FIELDS.has(normalized.replace(/[0-9]+$/, ''))) return true
  return isSensitiveKey(key)
}

/**
 * @param {{ register?: Function }} ws late-mounted webServer
 * @param {{ ctx: object, getConfig: () => object, getEntry: () => object | undefined }} deps
 */
export function registerBridgeSettingsRoutes(ws, deps) {
  if (!ws || typeof ws.register !== 'function') return []
  const dispose = ws.register({
    kind: 'exact',
    path: BRIDGE_SETTINGS_PATH,
    handler: (req, res) => {
      const handle = async () => {
        const url = new URL(String(req.url ?? '/'), 'http://localhost')
        if (url.pathname !== BRIDGE_SETTINGS_PATH) {
          sendJson(res, 404, { ok: false, error: 'not found' })
          return
        }
        if (req.method === 'GET' || req.method === 'HEAD') {
          const payload = await describe(deps)
          sendJson(res, payload.ok ? 200 : 503, payload, { head: req.method === 'HEAD' })
          return
        }
        if (req.method === 'POST') {
          await write(req, res, deps)
          return
        }
        res.setHeader('allow', 'GET, HEAD, POST')
        sendJson(res, 405, { ok: false, error: 'method not allowed' })
      }
      Promise.resolve().then(handle).catch((error) => {
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: String(error?.message ?? error).slice(0, 500) })
        else res.end()
      })
    },
  })
  return typeof dispose === 'function' ? [dispose] : []
}

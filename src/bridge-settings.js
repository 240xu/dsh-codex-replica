// Host HTTP surface for the Codex Replica bridge settings page.
// All route requests sit behind the host's connection admission (including
// BrowserAuth); this module deliberately adds no Host/Origin fence.

import { MAX_BRIDGE_BINDINGS, normalizeBindings } from './bridge-config.js'
import { SUBSCRIPTION_LEGACY_REFS, accountIdFromAccessToken, assertOAuthCredential } from './subscription-auth.js'

export const BRIDGE_SETTINGS_PATH = '/api/codex-replica/bridge'
const MAX_BODY_BYTES = 64 * 1024
const DEFAULT_SUBSCRIPTION_BASE_URL = 'https://chatgpt.com/backend-api'
const MODEL_LIST_TIMEOUT_MS = 2000

function sendJson(res, status, payload, options = {}) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('content-length', String(Buffer.byteLength(body)))
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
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
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('request body exceeds 64 KiB'), { status: 413 })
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

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function collectProviderProfiles(value, out, depth = 0) {
  if (depth > 4 || !isPlainObject(value)) return
  if (isPlainObject(value.providers)) {
    for (const [id, profile] of Object.entries(value.providers)) {
      if (!isPlainObject(profile)) continue
      out.set(id, { ...(out.get(id) ?? {}), ...profile })
    }
  }
  // A pi-ai provider row writes its route key and profile fields flat.
  if (typeof value.provider === 'string' && value.provider.trim().length > 0
    && ['api', 'baseURL', 'apiKeyEnv', 'displayName', 'models', 'modelOverrides', 'compat'].some((key) => Object.hasOwn(value, key))) {
    const { provider, ...profile } = value
    out.set(provider.trim(), { ...(out.get(provider.trim()) ?? {}), ...profile })
  }
}

/** Read non-secret provider route settings from the composed DSH profile. */
function providerProfiles(ctx) {
  const profiles = new Map()
  let editor
  try {
    editor = ctx.get?.('configEditor')
  } catch {
    editor = undefined
  }
  if (editor === undefined || editor === null || typeof editor.configuration !== 'function') return profiles
  let rows
  try {
    rows = editor.configuration()
  } catch {
    rows = []
  }
  for (const row of Array.isArray(rows) ? rows : []) {
    collectProviderProfiles(row?.inherited, profiles)
    collectProviderProfiles(row?.override, profiles)
    collectProviderProfiles(row?.entry?.options?.config, profiles)
  }
  return profiles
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
  const profileBaseURL = typeof profile?.baseURL === 'string' && profile.baseURL.trim().length > 0
    ? profile.baseURL.trim().replace(/\/+$/, '')
    : undefined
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
    : api !== undefined && api !== 'openai-responses'
      ? 'chat-completions'
      : 'responses'
  return {
    id: provider.id,
    name: typeof provider.name === 'string' && provider.name.length > 0 ? provider.name : provider.id,
    auth,
    ...(api === undefined ? {} : { api }),
    transport,
    ...(baseURL === undefined ? {} : { baseURL }),
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
    auto: subscription || (baseURL !== undefined && apiKeyEnv !== undefined),
  }
}

async function listSources(ctx, excludeIds = new Set()) {
  try {
    const llm = ctx.get?.('llm')
    const providers = typeof llm?.listProviders === 'function' ? llm.listProviders() : []
    if (!Array.isArray(providers)) return []
    const profiles = providerProfiles(ctx)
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

async function subscriptionAccount(ctx) {
  try {
    const credentials = ctx.get?.('credentials')
    if (credentials === undefined || credentials === null) return { signedIn: false }
    if (typeof credentials.readRecord === 'function') {
      const record = await credentials.readRecord('codex-subscription/accounts')
      if (record !== undefined && record !== null) {
        const payload = record?.payload
        if (record.kind !== 'grant' || !payload || !Array.isArray(payload.accounts)) return { signedIn: false }
        const account = payload.accounts.find((candidate) => candidate?.id === payload.activeId)
        if (!account?.credential || typeof account.credential.expires !== 'number') return { signedIn: false }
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
    bindings,
    sources: await listSources(deps.ctx, new Set(bindings.map((binding) => binding.provider))),
    account: await subscriptionAccount(deps.ctx),
  }
}

async function write(req, res, deps) {
  let body
  try {
    body = await readJsonBody(req)
  } catch (error) {
    sendJson(res, error.status ?? 400, { ok: false, error: error.message })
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
  let bindings
  try {
    bindings = normalizeBindings({ bindings: body.bindings })
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error.message })
    return
  }
  const target = writableEditor(deps)
  if (target === undefined) {
    sendJson(res, 503, { ok: false, error: 'bridge settings are not writable in this profile' })
    return
  }
  try {
    await target.editor.edit(target.entry, (current) => ({ ...current, bindings }))
  } catch (error) {
    const message = String(error?.message ?? error)
    const status = /override|overridden|higher layer|active|configuration|row/i.test(message) ? 409 : 500
    sendJson(res, status, { ok: false, error: message.slice(0, 500) })
    return
  }
  sendJson(res, 200, { ok: true, saved: true, bindings })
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

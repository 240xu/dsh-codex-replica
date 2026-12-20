// Host HTTP surface for the Codex Replica bridge settings page.
// All route requests sit behind the host's connection admission (including
// BrowserAuth); this module deliberately adds no Host/Origin fence.

import { MAX_BRIDGE_BINDINGS, normalizeBindings } from './bridge-config.js'
import { SUBSCRIPTION_LEGACY_REFS, accountIdFromAccessToken, assertOAuthCredential } from './subscription-auth.js'

export const BRIDGE_SETTINGS_PATH = '/api/codex-replica/bridge'
const MAX_BODY_BYTES = 64 * 1024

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

function listSources(ctx, excludeIds = new Set()) {
  try {
    const llm = ctx.get?.('llm')
    const providers = typeof llm?.listProviders === 'function' ? llm.listProviders() : []
    if (!Array.isArray(providers)) return []
    return providers
      .filter((provider) => provider && typeof provider.id === 'string' && !excludeIds.has(provider.id))
      .map((provider) => ({ id: provider.id, name: typeof provider.name === 'string' ? provider.name : provider.id }))
      .sort((left, right) => left.id.localeCompare(right.id))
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
    sources: listSources(deps.ctx, new Set(bindings.map((binding) => binding.provider))),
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

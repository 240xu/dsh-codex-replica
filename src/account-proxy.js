// Resolve the subscription account's proxy plan for Codex Replica sessions.
// Reads the native dsh-codex-subscription account-proxy store first, with the
// legacy dedicated-proxy env/file contract kept as a fallback so existing
// deployments keep working without a profile change.

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export function normalizeSubscriptionProxyUrl(raw) {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 512 || /[\s\p{Cc}]/u.test(trimmed)) return undefined
  if (/[?#]/.test(trimmed)) return undefined
  const withScheme = trimmed.includes('://') ? trimmed : `http://${trimmed}`
  try {
    const url = new URL(withScheme)
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) return undefined
    if ((url.pathname && url.pathname !== '/') || url.search || url.hash) return undefined
    // The CONNECT client decodes userinfo. Reject malformed encodings here,
    // during whole-store validation, even for an inactive account.
    if (url.username) decodeURIComponent(url.username)
    if (url.password) decodeURIComponent(url.password)
    return url.toString()
  } catch {
    return undefined
  }
}

export function dshHomeDir(env = process.env) {
  const configured = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  return configured.length > 0 ? configured : join(homedir(), '.dsh')
}

function profileDirFromContext(ctx) {
  try {
    const dir = ctx?.get?.('profileContext')?.dir
    if (typeof dir === 'string' && dir.length > 0) return dir
  } catch {
    // Fall through to the settings document location and DSH_HOME state roots.
  }
  try {
    const documentPath = ctx?.get?.('settings')?.documentPath ?? ctx?.settings?.documentPath
    if (typeof documentPath === 'string' && documentPath.length > 0) {
      const dir = dirname(documentPath)
      if (dir.length > 0) return dir
    }
  } catch {
    // Fall through to the DSH_HOME state locations below.
  }
  return undefined
}

export function subscriptionStateRoots({ env = process.env, profileDir, ctx } = {}) {
  const resolvedProfileDir = profileDir ?? profileDirFromContext(ctx)
  if (typeof resolvedProfileDir === 'string' && resolvedProfileDir.length > 0) {
    return [join(resolvedProfileDir, 'state', 'codex-subscription')]
  }
  const home = dshHomeDir(env)
  return [
    join(home, 'profiles', 'web', 'state', 'codex-subscription'),
    join(home, 'state', 'codex-subscription'),
  ]
}

export function accountProxyStatePaths(options = {}) {
  return subscriptionStateRoots(options).map((root) => join(root, 'account-proxies.json'))
}

function readAccountProxyState(paths) {
  for (const path of paths) {
    let raw
    try {
      raw = readFileSync(path, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      return {
        error: new Error(`No proxy available: account-proxy state at ${path} is unreadable: ${error?.message ?? error}`),
      }
    }
    try {
      const parsed = JSON.parse(raw)
      const normalized = normalizeAccountProxyState(parsed)
      if (normalized.error !== undefined) {
        return {
          error: new Error(`No proxy available: account-proxy state at ${path} is invalid: ${normalized.error.message}`),
        }
      }
      return { state: normalized.state }
    } catch (error) {
      return {
        error: new Error(`No proxy available: account-proxy state at ${path} is not valid JSON: ${error?.message ?? error}`),
      }
    }
  }
  return {}
}

function accountProxyStateError(message) {
  return { error: new Error(`No proxy available: account-proxy state ${message}`) }
}

function normalizeOptionalStateProxyUrl(raw) {
  if (raw === undefined || raw === null) return { value: undefined }
  if (typeof raw !== 'string') return accountProxyStateError('contains a non-string proxy URL')
  const trimmed = raw.trim()
  if (trimmed.length === 0) return { value: undefined }
  const normalized = normalizeSubscriptionProxyUrl(trimmed)
  if (normalized === undefined) return accountProxyStateError('contains an invalid proxy URL')
  return { value: normalized }
}

// Mirror the subscription plugin's parseState() contract for the native
// 3.6.2 account-proxy store: require version 1, validate every account entry
// and the default proxy, and canonicalize optional/empty slots.
function normalizeAccountProxyState(parsed) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return accountProxyStateError('must be a JSON object')
  }
  if (parsed.version !== 1) {
    return accountProxyStateError('has an unsupported version (expected 1)')
  }
  let defaultProxy
  if (parsed.defaultProxy !== undefined && parsed.defaultProxy !== null) {
    const normalized = normalizeOptionalStateProxyUrl(parsed.defaultProxy)
    if (normalized.error !== undefined) {
      return accountProxyStateError('contains an invalid defaultProxy URL')
    }
    defaultProxy = normalized.value
  }
  const accounts = Object.create(null)
  if (parsed.accounts !== undefined) {
    if (parsed.accounts === null || typeof parsed.accounts !== 'object' || Array.isArray(parsed.accounts)) {
      return accountProxyStateError('has an invalid accounts map')
    }
    const entries = Object.entries(parsed.accounts)
    if (entries.length > 64) return accountProxyStateError('exceeds 64 accounts')
    for (const [id, entry] of entries) {
      if (typeof id !== 'string' || id.length === 0 || id.length > 128
        || entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        return accountProxyStateError('contains a malformed account entry')
      }
      const primary = normalizeOptionalStateProxyUrl(entry.primary)
      const backup = normalizeOptionalStateProxyUrl(entry.backup)
      if (primary.error !== undefined || backup.error !== undefined) {
        return accountProxyStateError(`contains an invalid proxy URL for account ${id}`)
      }
      let primaryValue = primary.value
      let backupValue = backup.value
      if (backupValue !== undefined && backupValue === primaryValue) backupValue = undefined
      if (primaryValue === undefined && backupValue !== undefined) {
        primaryValue = backupValue
        backupValue = undefined
      }
      if (primaryValue === undefined) {
        return accountProxyStateError(`contains an empty account entry for ${id}`)
      }
      accounts[id] = { primary: primaryValue, ...(backupValue === undefined ? {} : { backup: backupValue }) }
    }
  }
  return { state: { defaultProxy, accounts } }
}

function legacyProxyFilePath(env = process.env) {
  const configured = typeof env.DSH_CODEX_SUBSCRIPTION_PROXY_FILE === 'string'
    ? env.DSH_CODEX_SUBSCRIPTION_PROXY_FILE.trim()
    : ''
  return configured.length > 0 ? configured : join(dshHomeDir(env), 'codex-subscription.proxy')
}

/**
 * Candidate order matches the patched subscription plugin: explicit env
 * override, the account's primary/backup proxies, the plugin default proxy,
 * then the legacy dedicated proxy file.
 */
export function resolveAccountProxyCandidates({ env = process.env, profileDir, ctx, accountId, state } = {}) {
  const envRaw = env.DSH_CODEX_SUBSCRIPTION_PROXY
  if (Object.hasOwn(env, 'DSH_CODEX_SUBSCRIPTION_PROXY')) {
    const normalized = normalizeSubscriptionProxyUrl(envRaw)
    if (normalized === undefined) {
      return {
        source: 'env',
        candidates: [],
        error: new Error('No proxy available: DSH_CODEX_SUBSCRIPTION_PROXY is invalid'),
      }
    }
    return { source: 'env', candidates: [normalized] }
  }
  let stateValue
  if (state === undefined) {
    const loaded = readAccountProxyState(accountProxyStatePaths({ env, profileDir, ctx }))
    if (loaded.error !== undefined) {
      return { source: 'account-proxy-error', candidates: [], error: loaded.error }
    }
    stateValue = loaded.state
  } else {
    const normalized = normalizeAccountProxyState(state)
    if (normalized.error !== undefined) {
      return { source: 'account-proxy-error', candidates: [], error: normalized.error }
    }
    stateValue = normalized.state
  }
  if (typeof accountId === 'string' && accountId.length > 0) {
    const entry = stateValue?.accounts?.[accountId]
    if (entry !== undefined) {
      const candidates = [entry.primary, ...(entry.backup === undefined ? [] : [entry.backup])]
      return { source: 'account-proxy', candidates, accountId }
    }
  }
  if (stateValue?.defaultProxy !== undefined) {
    return { source: 'plugin-proxy', candidates: [stateValue.defaultProxy] }
  }
  let legacyRaw
  try {
    legacyRaw = readFileSync(legacyProxyFilePath(env), 'utf8').trim()
  } catch {
    legacyRaw = undefined
  }
  if (typeof legacyRaw === 'string' && legacyRaw.length > 0) {
    const normalized = normalizeSubscriptionProxyUrl(legacyRaw)
    if (normalized === undefined) {
      return {
        source: 'legacy-file',
        candidates: [],
        error: new Error(`No proxy available: ${legacyProxyFilePath(env)} does not contain a valid proxy URL`),
      }
    }
    return { source: 'legacy-file', candidates: [normalized] }
  }
  return { source: 'none', candidates: [] }
}

export async function resolveActiveSubscriptionAccountId(ctx) {
  let credentials
  try {
    credentials = ctx?.get?.('credentials')
  } catch {
    // Missing credentials service must not break host-timezone fallback.
    return undefined
  }
  if (credentials === undefined || credentials === null || typeof credentials.readRecord !== 'function') return undefined
  // Read errors must surface (fail closed) rather than silently selecting the
  // default proxy while the active account is unknown.
  const record = await credentials.readRecord('codex-subscription/accounts')
  const payload = record?.payload
  if (typeof payload?.activeId === 'string' && payload.activeId.length > 0) return payload.activeId
  return undefined
}

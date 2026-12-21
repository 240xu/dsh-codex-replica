// Resolve the subscription account's proxy plan for Codex Replica sessions.
// Reads the native dsh-codex-subscription account-proxy store first, with the
// legacy dedicated-proxy env/file contract kept as a fallback so existing
// deployments keep working without a profile change.

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function normalizeSubscriptionProxyUrl(raw) {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  const withScheme = trimmed.includes('://') ? trimmed : `http://${trimmed}`
  try {
    const url = new URL(withScheme)
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) return undefined
    if ((url.pathname && url.pathname !== '/') || url.search || url.hash) return undefined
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
    // Fall through to the DSH_HOME state locations below.
  }
  return undefined
}

export function accountProxyStatePaths({ env = process.env, profileDir, ctx } = {}) {
  const resolvedProfileDir = profileDir ?? profileDirFromContext(ctx)
  if (typeof resolvedProfileDir === 'string' && resolvedProfileDir.length > 0) {
    return [join(resolvedProfileDir, 'state', 'codex-subscription', 'account-proxies.json')]
  }
  const home = dshHomeDir(env)
  return [
    join(home, 'profiles', 'web', 'state', 'codex-subscription', 'account-proxies.json'),
    join(home, 'state', 'codex-subscription', 'account-proxies.json'),
  ]
}

function readAccountProxyState(paths) {
  for (const path of paths) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (parsed !== null && typeof parsed === 'object') return parsed
    } catch {
      // Missing/invalid state files fall through to the next location/fallback.
    }
  }
  return undefined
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
  if (typeof envRaw === 'string' && envRaw.trim().length > 0) {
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
  const stateValue = state ?? readAccountProxyState(accountProxyStatePaths({ env, profileDir, ctx }))
  if (typeof accountId === 'string' && accountId.length > 0) {
    const entry = stateValue?.accounts?.[accountId]
    const candidates = []
    for (const raw of [entry?.primary, entry?.backup]) {
      const normalized = normalizeSubscriptionProxyUrl(raw)
      if (normalized !== undefined) candidates.push(normalized)
    }
    if (candidates.length > 0) return { source: 'account-proxy', candidates, accountId }
  }
  const defaultProxy = normalizeSubscriptionProxyUrl(stateValue?.defaultProxy)
  if (defaultProxy !== undefined) return { source: 'plugin-proxy', candidates: [defaultProxy] }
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
  try {
    const credentials = ctx?.get?.('credentials')
    if (credentials === undefined || credentials === null || typeof credentials.readRecord !== 'function') return undefined
    const record = await credentials.readRecord('codex-subscription/accounts')
    const payload = record?.payload
    if (typeof payload?.activeId === 'string' && payload.activeId.length > 0) return payload.activeId
  } catch {
    // Missing credentials must not break host-timezone fallback.
  }
  return undefined
}

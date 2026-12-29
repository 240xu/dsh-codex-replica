// Choose the subscription proxy for a root or subagent session and remember
// which account last resolved a session.

import {
  resolveAccountProxyCandidates,
  resolveActiveSubscriptionAccountId,
} from './account-proxy.js'
import { resolvePinnedSubscriptionAccount } from './inference-account.js'
import {
  inferredSubagentProxyIndex,
  subagentProxyIndexForSession,
} from './subagent-proxy.js'

const sessionAccounts = new Map()
const MAX_SESSION_ACCOUNTS = 4096

export function rememberSessionSubscriptionAccount(sessionId, accountId) {
  if (sessionId === undefined || sessionId === null || typeof accountId !== 'string' || accountId.length === 0) return
  const key = String(sessionId)
  sessionAccounts.delete(key)
  sessionAccounts.set(key, accountId)
  while (sessionAccounts.size > MAX_SESSION_ACCOUNTS) sessionAccounts.delete(sessionAccounts.keys().next().value)
}

export function sessionSubscriptionAccountId(sessionId) {
  if (sessionId === undefined || sessionId === null) return undefined
  return sessionAccounts.get(String(sessionId))
}

export function resetSessionSubscriptionAccountsForTest() {
  sessionAccounts.clear()
}

export function selectProxyForSession(candidates, { sessionId, isSubagent = false } = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return undefined
  if (!isSubagent) return candidates[0]
  const recorded = subagentProxyIndexForSession(sessionId)
  const index = recorded ?? inferredSubagentProxyIndex(sessionId)
  return candidates[index % candidates.length]
}

/**
 * Ordered HTTP proxies to attempt for one planned request: the selected proxy
 * first (preserving subagent rotation), then the remaining account backups.
 */
export function proxyAttemptOrder(plan) {
  const ordered = []
  const raw = [plan?.proxy, ...(Array.isArray(plan?.candidates) ? plan.candidates : [])]
  for (const candidate of raw) {
    if (typeof candidate !== 'string' || candidate.length === 0) continue
    let protocol
    try {
      protocol = new URL(candidate).protocol
    } catch {
      continue
    }
    if (protocol !== 'http:') continue
    if (!ordered.includes(candidate)) ordered.push(candidate)
  }
  return ordered
}

export function isSubagentHeader(header) {
  return header?.origin === 'subagent'
    || (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0)
}

export function sessionLooksLikeSubagent(ctx, sessionId) {
  if (subagentProxyIndexForSession(sessionId) !== undefined) return true
  try {
    const session = ctx?.get?.('sessions')?.get?.(sessionId)
    return isSubagentHeader(session?.header)
  } catch {
    return false
  }
}

export async function resolveSubscriptionProxyPlan(ctx, {
  sessionId,
  isSubagent,
  native = false,
  accountId,
  env = process.env,
  profileDir,
  header,
} = {}) {
  let sessionHeader
  try {
    const session = ctx?.get?.('sessions')?.get?.(sessionId)
    sessionHeader = header ?? session?.header ?? session?.meta
  } catch {
    sessionHeader = header
  }
  let resolvedAccount
  let pinnedAccountId
  if (accountId !== undefined) {
    resolvedAccount = typeof accountId === 'string' && accountId.length > 0 ? accountId : null
  } else {
    const pinned = resolvePinnedSubscriptionAccount(ctx, {
      sessionId,
      header: sessionHeader,
      env,
      profileDir,
      sessionAccountOf: (id) => sessionSubscriptionAccountId(id),
    })
    if (typeof pinned === 'string' && pinned.length > 0) {
      resolvedAccount = pinned
      pinnedAccountId = pinned
    } else {
      const activeAccount = await resolveActiveSubscriptionAccountId(ctx)
      resolvedAccount = activeAccount ?? sessionSubscriptionAccountId(sessionId) ?? null
    }
  }
  const plan = resolveAccountProxyCandidates({
    env,
    profileDir,
    ctx,
    accountId: resolvedAccount ?? undefined,
  })
  const subagent = isSubagent ?? (sessionLooksLikeSubagent(ctx, sessionId) || isSubagentHeader(sessionHeader))
  const proxy = selectProxyForSession(plan.candidates, { sessionId, isSubagent: subagent })
  // Native state can contain HTTPS proxies. Only the bridge's selected route
  // has to be usable by our HTTP CONNECT client; never silently change exits.
  if (!native && proxy !== undefined && !proxy.startsWith('http://')) {
    return {
      ...plan, accountId: resolvedAccount, ...(pinnedAccountId === undefined ? {} : { pinnedAccountId }), isSubagent: subagent, candidates: [],
      error: new Error('No proxy available: only http proxies are supported'),
    }
  }
  return {
    ...plan,
    accountId: resolvedAccount,
    ...(pinnedAccountId === undefined ? {} : { pinnedAccountId }),
    isSubagent: subagent,
    proxy,
  }
}

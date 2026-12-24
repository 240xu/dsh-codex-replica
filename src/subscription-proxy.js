// Choose the subscription proxy for a root or subagent session and remember
// which account last resolved a session.

import {
  resolveAccountProxyCandidates,
  resolveActiveSubscriptionAccountId,
} from './account-proxy.js'
import {
  inferredSubagentProxyIndex,
  subagentProxyIndexForSession,
} from './subagent-proxy.js'

const sessionAccounts = new Map()

export function rememberSessionSubscriptionAccount(sessionId, accountId) {
  if (sessionId === undefined || sessionId === null || typeof accountId !== 'string' || accountId.length === 0) return
  sessionAccounts.set(String(sessionId), accountId)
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

export function isSubagentHeader(header) {
  return header?.origin === 'subagent'
    || typeof header?.parentSession === 'string'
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
} = {}) {
  const activeAccount = await resolveActiveSubscriptionAccountId(ctx)
  const resolvedAccount = accountId !== undefined
    ? (typeof accountId === 'string' && accountId.length > 0 ? accountId : null)
    : (activeAccount ?? sessionSubscriptionAccountId(sessionId) ?? null)
  const plan = resolveAccountProxyCandidates({
    env,
    profileDir,
    ctx,
    accountId: resolvedAccount ?? undefined,
  })
  const subagent = isSubagent ?? sessionLooksLikeSubagent(ctx, sessionId)
  const proxy = selectProxyForSession(plan.candidates, { sessionId, isSubagent: subagent })
  // Native state can contain HTTPS proxies. Only the bridge's selected route
  // has to be usable by our HTTP CONNECT client; never silently change exits.
  if (!native && proxy !== undefined && !proxy.startsWith('http://')) {
    return {
      ...plan, accountId: resolvedAccount, isSubagent: subagent, candidates: [],
      error: new Error('No proxy available: only http proxies are supported'),
    }
  }
  return {
    ...plan,
    accountId: resolvedAccount,
    isSubagent: subagent,
    proxy,
  }
}

// Conversation-pinned ChatGPT inference account resolution for dsh-codex-subscription 3.6.x.
//
// The subscription plugin persists per-session account choices as JSON
// sidecars under `state/codex-subscription/inference-accounts/`, keyed by
// `sha256(JSON.stringify([sessionId, header.createdAt]))`, and keeps a
// `children.json` default for subagents. Codex Replica's subscription route
// serves the same account vault and proxy plan, so it must honor those
// choices instead of always using the vault's global active account.

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { subscriptionStateRoots } from './account-proxy.js'

const MAX_INHERIT_DEPTH = 4
// Native 3.6.5 only applies the subagent default to sessions created after the
// owning plugin started; historical children keep their previous account.
const STARTED_AT = Date.now()

function sessionHeaderOf(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
  try {
    const session = ctx?.get?.('sessions')?.get?.(sessionId)
    return session?.header ?? session?.meta
  } catch {
    return undefined
  }
}

function looksLikeSubagent(header) {
  return header?.origin === 'subagent'
    || (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0)
}

function parsePreferenceFile(raw, path) {
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`Invalid Codex inference account preference at ${path}: ${error?.message ?? error}`)
  }
  if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1 || typeof parsed.account !== 'string') {
    throw new Error(`Invalid Codex inference account preference at ${path}`)
  }
  return parsed.account
}

function readPreferenceFile(file) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { found: false }
    throw error
  }
  return { found: true, account: parsePreferenceFile(raw, file) }
}

export function inferenceAccountKey(sessionId, createdAt) {
  return createHash('sha256')
    .update(JSON.stringify([String(sessionId), createdAt]))
    .digest('hex')
}

function preferenceRoots({ env, profileDir, ctx }) {
  return subscriptionStateRoots({ env, profileDir, ctx }).map((root) => join(root, 'inference-accounts'))
}

function readSessionSidecar({ sessionId, createdAt, env, profileDir, ctx }) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    return { found: false }
  }
  const key = inferenceAccountKey(sessionId, createdAt)
  for (const root of preferenceRoots({ env, profileDir, ctx })) {
    const read = readPreferenceFile(join(root, `${key}.json`))
    if (read.found) return read
  }
  return { found: false }
}

function readChildrenDefault({ env, profileDir, ctx }) {
  for (const root of preferenceRoots({ env, profileDir, ctx })) {
    const read = readPreferenceFile(join(root, 'children.json'))
    if (read.found) return read
  }
  return { found: false }
}

/**
 * Resolve the vault account id pinned to a session, if any.
 * @param {any} ctx Cordis context for session and profile lookups.
 * @param {object} options session identity, optional header, env/profileDir overrides, and recursion depth.
 * @returns {string|undefined} pinned vault account id, or undefined when the session follows the global active account.
 */
export function resolvePinnedSubscriptionAccount(ctx, {
  sessionId,
  header,
  env = process.env,
  profileDir,
  depth = 0,
  sessionAccountOf,
} = {}) {
  const sessionHeader = header ?? sessionHeaderOf(ctx, sessionId)
  const createdAt = sessionHeader?.createdAt
  const sidecar = readSessionSidecar({ sessionId, createdAt, env, profileDir, ctx })
  if (sidecar.found) {
    if (sidecar.account === '' || sidecar.account === 'global' || sidecar.account === 'inherit') return undefined
    return sidecar.account
  }
  if (depth >= MAX_INHERIT_DEPTH || !looksLikeSubagent(sessionHeader)) return undefined
  if (typeof sessionHeader?.createdAt === 'number' && sessionHeader.createdAt < STARTED_AT) return undefined
  const children = readChildrenDefault({ env, profileDir, ctx })
  if (!children.found) return undefined
  if (children.account === '' || children.account === 'global') return undefined
  if (children.account === 'inherit') {
    const parentSession = sessionHeader?.parentSession
    if (typeof parentSession !== 'string' || parentSession.length === 0) return undefined
    const parentHeader = sessionHeaderOf(ctx, parentSession)
    const inherited = resolvePinnedSubscriptionAccount(ctx, {
      sessionId: parentSession,
      header: parentHeader,
      env,
      profileDir,
      depth: depth + 1,
      sessionAccountOf,
    })
    if (inherited !== undefined) return inherited
    return typeof sessionAccountOf === 'function' ? sessionAccountOf(parentSession) : undefined
  }
  return children.account
}

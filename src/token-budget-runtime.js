// Runtime state and session helpers for Codex 0.179.0's experimental token
// budget feature. The pure prompt/config helpers live in token-budget.js;
// this module bridges them to DSH's token meter, durable session events, and
// process-local one-shot claims shared by the context, tool, and transport
// plugins.

import { readFileSync } from 'node:fs'
import { evaluateTokenBudgetStatus, hasTokenBudgetConfigSource, resolveTokenBudgetConfigForModel } from './token-budget.js'
import { normalizeCompactionPolicyConfig, resolveModelCompactionProfile } from './compaction-policy.js'
import { getModelProfile, tokenBudgetDefaultsFor } from './model-profiles.js'
import { deterministicUuidV7 } from './protocol-ids.js'

export const TOKEN_BUDGET_SOURCE_KINDS = Object.freeze({
  contextWindow: 'codex-token-budget',
  reminder: 'codex-token-budget-reminder',
  fallback: 'codex-token-budget-fallback',
})

let runtimeTokenBudgetConfig
let runtimeTokenBudgetRawConfig
let runtimeCompactionPolicy = normalizeCompactionPolicyConfig({})
const sessionStates = new Map()
const MAX_SESSION_STATES = 4096
// A bounded second generation keeps recently evicted window claims available
// so an active session is not reset merely because >4096 other sessions were
// created between its turns. Accessing a retained session restores it.
const retainedSessionStates = new Map()
const MAX_RETAINED_SESSION_STATES = 1024

const TOKEN_BUDGET_DEFAULTS_URL = new URL('../assets/token-budget-defaults.json', import.meta.url)
let tokenBudgetAssetDefaults
function loadTokenBudgetAssetDefaults() {
  if (tokenBudgetAssetDefaults !== undefined) return tokenBudgetAssetDefaults
  try {
    const parsed = JSON.parse(readFileSync(TOKEN_BUDGET_DEFAULTS_URL, 'utf8'))
    tokenBudgetAssetDefaults = parsed?.defaults !== null && typeof parsed?.defaults === 'object'
      ? parsed.defaults
      : null
  } catch {
    tokenBudgetAssetDefaults = null
  }
  return tokenBudgetAssetDefaults
}

const CATALOG_OPTION_KEYS = ['modelCatalogJson', 'catalogPath', 'codexHome', 'codexProfile', 'env']

function catalogOptionsForConfig(config) {
  if (config === null || typeof config !== 'object') return undefined
  const out = {}
  for (const key of CATALOG_OPTION_KEYS) {
    if (config[key] !== undefined) out[key] = config[key]
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function tokenBudgetModelDefaultsFor(model, catalogOptions) {
  if (typeof model !== 'string' || model.length === 0) return undefined
  if (catalogOptions === undefined || catalogOptions === null) return tokenBudgetDefaultsFor(model)
  const profile = getModelProfile(model, catalogOptions)
  const custom = profile !== null && profile !== undefined && Object.hasOwn(profile, 'tokenBudget')
    ? profile.tokenBudget
    : undefined
  if (custom === undefined) return tokenBudgetDefaultsFor(model, catalogOptions)
  if (custom === null) return undefined
  const base = tokenBudgetDefaultsFor(model)
  if (base !== undefined) return { ...base, ...custom }
  const defaults = loadTokenBudgetAssetDefaults()
  return defaults === null
    ? { ...custom }
    : { ...defaults, enabled: false, use_history_notes_extension: false, ...custom }
}

export function uuidFrom(seed) {
  return deterministicUuidV7(seed)
}

export function contextWindowIdsFor(sessionId, windowNumber) {
  const number = Number.isInteger(windowNumber) && windowNumber > 0 ? windowNumber : 0
  const id = (index) => uuidFrom(`${String(sessionId ?? '')}:${index}`)
  const firstWindowId = id(0)
  const currentWindowId = id(number)
  return {
    firstWindowId,
    currentWindowId,
    ...(number > 0 ? { previousWindowId: id(number - 1) } : {}),
  }
}

export function completedWindowCount(events) {
  let count = 0
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type === 'compaction/end' && event?.data?.error === undefined) count += 1
  }
  return count
}

export function setTokenBudgetRuntimeConfig(config) {
  runtimeTokenBudgetConfig = config
}

export function getTokenBudgetRuntimeConfig() {
  return runtimeTokenBudgetConfig
}

export function setTokenBudgetRuntimeRawConfig(config) {
  runtimeTokenBudgetRawConfig = config
}

export function getTokenBudgetRuntimeRawConfig() {
  return runtimeTokenBudgetRawConfig
}

/**
 * Resolve the effective token-budget config for a model from explicit plugin
 * config (or the runtime raw preset config) plus model-owned models.json
 * defaults.
 * @param {string | undefined} model
 * @param {{ config?: Record<string, any>, modelDefaults?: Record<string, any> }} [options]
 */
export function resolveTokenBudgetForModel(model, options = {}) {
  const provided = options.config
  const config = provided !== undefined && hasTokenBudgetConfigSource(provided)
    ? provided
    : getTokenBudgetRuntimeRawConfig()
  const catalogOptions = options.catalogOptions !== undefined
    ? options.catalogOptions
    : (catalogOptionsForConfig(options.rawConfig)
      ?? catalogOptionsForConfig(provided)
      ?? catalogOptionsForConfig(getTokenBudgetRuntimeRawConfig()))
  const modelDefaults = options.modelDefaults !== undefined
    ? options.modelDefaults
    : tokenBudgetModelDefaultsFor(model, catalogOptions)
  return resolveTokenBudgetConfigForModel({ config, modelDefaults })
}

export function setTokenBudgetRuntimePolicy(policy) {
  runtimeCompactionPolicy = policy ?? normalizeCompactionPolicyConfig({})
}

export function getTokenBudgetRuntimePolicy() {
  return runtimeCompactionPolicy
}

export function resetTokenBudgetRuntime() {
  runtimeTokenBudgetConfig = undefined
  runtimeTokenBudgetRawConfig = undefined
  runtimeCompactionPolicy = normalizeCompactionPolicyConfig({})
  sessionStates.clear()
  retainedSessionStates.clear()
}

export function tokenBudgetSessionState(sessionId) {
  const key = String(sessionId ?? '')
  const existing = sessionStates.get(key)
  if (existing !== undefined) {
    sessionStates.delete(key)
    sessionStates.set(key, existing)
    return existing
  }
  let state = retainedSessionStates.get(key)
  if (state !== undefined) {
    retainedSessionStates.delete(key)
  } else {
    state = {
      windowNumber: 0,
      reminderClaimed: false,
      fallbackClaimed: false,
      newContextRequested: false,
    }
  }
  while (sessionStates.size >= MAX_SESSION_STATES) {
    const oldestKey = sessionStates.keys().next().value
    if (oldestKey === undefined) break
    const oldestState = sessionStates.get(oldestKey)
    sessionStates.delete(oldestKey)
    retainedSessionStates.delete(oldestKey)
    retainedSessionStates.set(oldestKey, oldestState)
    while (retainedSessionStates.size > MAX_RETAINED_SESSION_STATES) {
      const retainedOldest = retainedSessionStates.keys().next().value
      if (retainedOldest === undefined) break
      retainedSessionStates.delete(retainedOldest)
    }
  }
  sessionStates.set(key, state)
  return state
}

export function syncTokenBudgetWindowState(sessionId, windowNumber) {
  const state = tokenBudgetSessionState(sessionId)
  const next = Number.isInteger(windowNumber) && windowNumber > 0 ? windowNumber : 0
  if (state.windowNumber !== next) {
    state.windowNumber = next
    state.reminderClaimed = false
    state.fallbackClaimed = false
    state.newContextRequested = false
  }
  return state
}

export function requestNewContextWindow(sessionId) {
  tokenBudgetSessionState(sessionId).newContextRequested = true
}

export function takeNewContextWindowRequest(sessionId) {
  const state = tokenBudgetSessionState(sessionId)
  const requested = state.newContextRequested
  state.newContextRequested = false
  return requested
}

export function resetTokenBudgetWindowClaims(sessionId, windowNumber) {
  const state = tokenBudgetSessionState(sessionId)
  state.windowNumber = Number.isInteger(windowNumber) && windowNumber > 0 ? windowNumber : 0
  state.reminderClaimed = false
  state.fallbackClaimed = false
  state.newContextRequested = false
  return state
}

function meterFor(ctx) {
  try {
    const fromGet = ctx?.get?.('tokenMeter')
    if (fromGet !== undefined) return fromGet
  } catch {
    // Fall through to direct property access.
  }
  try {
    return ctx?.tokenMeter
  } catch {
    return undefined
  }
}

function eventsFor(agent) {
  try {
    return agent?.session?.snapshotEvents?.() ?? []
  } catch {
    return []
  }
}

function lastAssistantUsageTotal(events) {
  let start = 0
  for (let index = 0; index < events.length; index += 1) {
    if (events[index]?.type === 'compaction/end' && events[index]?.data?.error === undefined) start = index + 1
  }
  for (let index = events.length - 1; index >= start; index -= 1) {
    const event = events[index]
    if (event?.type !== 'assistant/message') continue
    const usage = event?.data?.usage
    if (usage === undefined || usage === null) continue
    if (typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)) return usage.totalTokens
    const input = Number(usage.inputTokens ?? 0) + Number(usage.cacheReadTokens ?? 0) + Number(usage.cacheWriteTokens ?? 0)
    const output = Number(usage.outputTokens ?? 0)
    if (Number.isFinite(input) && Number.isFinite(output)) return input + output
  }
  return undefined
}

export function readActiveTokens(ctx, agent) {
  const meter = meterFor(ctx)
  if (typeof meter?.measure !== 'function' || agent?.session === undefined) return undefined
  try {
    const measurement = meter.measure(agent.session)
    const tokens = measurement?.totalTokens
    if (typeof tokens !== 'number' || !Number.isFinite(tokens)) return undefined
    const lastUsage = lastAssistantUsageTotal(eventsFor(agent))
    if (lastUsage === undefined) {
      // Codex's recompute_token_usage after a fresh window reset estimates the
      // retained history plus base instructions; it does not price the tool
      // schema. DSH's surfaceTokens matches that history-only estimate.
      const surfaceTokens = measurement?.surfaceTokens
      return typeof surfaceTokens === 'number' && Number.isFinite(surfaceTokens)
        ? Math.max(0, surfaceTokens)
        : tokens
    }
    const baselineTokens = typeof measurement?.baseline?.tokens === 'number' && Number.isFinite(measurement.baseline.tokens)
      ? measurement.baseline.tokens
      : undefined
    const delta = typeof measurement?.surfaceDeltaTokens === 'number' && Number.isFinite(measurement.surfaceDeltaTokens)
      ? measurement.surfaceDeltaTokens
      : (baselineTokens === undefined ? 0 : tokens - baselineTokens)
    return Math.max(0, lastUsage + (Number.isFinite(delta) ? delta : 0))
  } catch {
    return undefined
  }
}

// Official body_after_prefix scope counts active tokens after the window's
// initial prefill. The prefill is the first request's server-reported prompt
// size for the window; before any server usage it falls back to active tokens
// (scope 0). On cold resume Codex estimates prefill from restored history.
export function windowPrefillTokens(ctx, agent, activeTokens) {
  const events = eventsFor(agent)
  if (events.some((event) => event?.type === 'session/end-seed')) {
    try {
      const measurement = meterFor(ctx)?.measure?.(agent.session)
      const surfaceTokens = measurement?.surfaceTokens
      if (typeof surfaceTokens === 'number' && Number.isFinite(surfaceTokens)) return surfaceTokens
    } catch {
      // Fall through to the window-usage estimate.
    }
  }
  let lastCompactionIndex = -1
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (event?.type === 'compaction/end' && event?.data?.error === undefined) lastCompactionIndex = index
  }
  for (let index = lastCompactionIndex + 1; index < events.length; index += 1) {
    const event = events[index]
    if (event?.type !== 'assistant/message') continue
    const usage = event?.data?.usage
    if (usage === undefined || usage === null) continue
    const input = Number(usage.inputTokens)
    if (!Number.isFinite(input)) continue
    const cacheRead = Number(usage.cacheReadTokens ?? 0)
    const cacheWrite = Number(usage.cacheWriteTokens ?? 0)
    return input + (Number.isFinite(cacheRead) ? cacheRead : 0) + (Number.isFinite(cacheWrite) ? cacheWrite : 0)
  }
  return activeTokens
}

export function scopeTokensFor(ctx, agent, activeTokens, policy) {
  if (policy?.autoCompactTokenLimitScope !== 'body_after_prefix') return activeTokens
  const baseline = windowPrefillTokens(ctx, agent, activeTokens)
  return Math.max(0, activeTokens - baseline)
}

export function resolveTokenBudgetSessionStatus(input = {}) {
  const { ctx, agent, model, tokenBudgetConfig, policy } = input
  const activeTokens = readActiveTokens(ctx, agent)
  if (activeTokens === undefined) return undefined
  const effectivePolicy = policy ?? normalizeCompactionPolicyConfig({})
  const profile = input.profile ?? resolveModelCompactionProfile(model, effectivePolicy, input.catalogOptions)
  const scopeTokens = scopeTokensFor(ctx, agent, activeTokens, effectivePolicy)
  const status = evaluateTokenBudgetStatus({
    activeTokens,
    autoCompactScopeTokens: scopeTokens,
    profile,
    tokenBudgetConfig,
  })
  return {
    ...status,
    model,
    profile,
    prefillTokens: status.autoCompactScopeTokens === activeTokens
      ? undefined
      : windowPrefillTokens(ctx, agent, activeTokens),
  }
}

export function tokenBudgetContextAvailable(profile) {
  return profile?.contextWindow !== undefined && profile?.contextWindow !== null
}

export function hasAssistantResponseInCurrentWindow(events) {
  let start = 0
  for (let index = 0; index < events.length; index += 1) {
    if (events[index]?.type === 'compaction/end' && events[index]?.data?.error === undefined) start = index + 1
  }
  for (let index = start; index < events.length; index += 1) {
    if (events[index]?.type === 'assistant/message') return true
  }
  return false
}

export function sessionEventsFor(agent) {
  return eventsFor(agent)
}

export function sessionIdFor(agent) {
  return String(agent?.session?.id ?? agent?.id ?? '')
}

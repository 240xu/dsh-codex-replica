// Official Codex 0.179.0 local auto-compaction trigger policy.
//
// Codex derives its threshold from the model catalog's context window and
// comp_hash (rust-v0.179.0 core/src/session/context_window.rs and
// core/src/session/turn.rs). DSH's compaction-basic uses independent ratio
// thresholds, so this module ports the upstream decisions used by the bundle's
// compaction wrapper:
// - auto_compact_token_limit = min(config override, 90% context window)
// - full usable context window = context window * effective percent (95%)
// - pre-turn model switches: comp_hash changes compact unconditionally, and
//   downshifts compact when active tokens exceed the new model's limit
// - post-turn compaction runs only when the configured percent is non-zero and
//   active tokens reach that percentage of the usable window (or the limit)
// - token budget / body_after_prefix features remain upstream-gated residuals

import { getModelProfile } from './model-profiles.js'

export const DEFAULT_EFFECTIVE_CONTEXT_WINDOW_PERCENT = 95
export const AUTO_COMPACT_LIMIT_PERCENT = 90
export const DEFAULT_POST_TURN_COMPACT_THRESHOLD_PERCENT = 0

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined) return value
  }
  return undefined
}

function parseNonNegativeInteger(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new Error(`compaction policy: ${name} must be a non-negative integer`)
  }
  return value
}

function parsePositiveInteger(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new Error(`compaction policy: ${name} must be a positive integer`)
  }
  return value
}

function parsePercent(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
    throw new Error(`compaction policy: ${name} must be between 0 and 100`)
  }
  return value
}

function parseScope(value) {
  if (value === undefined || value === null || value === '') return 'total'
  const normalized = String(value).trim()
  if (normalized === 'total' || normalized === 'body_after_prefix') return normalized
  if (normalized === 'bodyAfterPrefix') return 'body_after_prefix'
  throw new Error(`compaction policy: model_auto_compact_token_limit_scope must be "total" or "body_after_prefix" (got ${JSON.stringify(value)})`)
}

/**
 * Normalize bundle compaction policy config. Both Codex's snake_case TOML
 * names and camelCase plugin config names are accepted.
 * @param {Record<string, any>} [config]
 */
export function normalizeCompactionPolicyConfig(config = {}) {
  const source = config ?? {}
  const catalogOptions = {}
  for (const key of ['modelCatalogJson', 'catalogPath', 'codexHome', 'codexProfile', 'env']) {
    if (source[key] !== undefined) catalogOptions[key] = source[key]
  }
  const autoRaw = firstDefined(
    source.modelAutoCompactTokenLimit,
    source.autoCompactTokenLimit,
    source.model_auto_compact_token_limit,
  )
  const contextRaw = firstDefined(
    source.modelContextWindow,
    source.model_context_window,
  )
  const postRaw = firstDefined(
    source.modelPostTurnCompactThresholdPercent,
    source.postTurnCompactThresholdPercent,
    source.model_post_turn_compact_threshold_percent,
  )
  const effectiveRaw = firstDefined(
    source.effectiveContextWindowPercent,
    source.effective_context_window_percent,
  )
  const compHashRaw = firstDefined(source.compHash, source.comp_hash)
  return {
    modelAutoCompactTokenLimit: autoRaw === undefined || autoRaw === null
      ? undefined
      : parseNonNegativeInteger(autoRaw, 'model_auto_compact_token_limit'),
    modelContextWindow: contextRaw === undefined || contextRaw === null
      ? undefined
      : parsePositiveInteger(contextRaw, 'model_context_window'),
    modelPostTurnCompactThresholdPercent: postRaw === undefined || postRaw === null
      ? DEFAULT_POST_TURN_COMPACT_THRESHOLD_PERCENT
      : parsePercent(postRaw, 'model_post_turn_compact_threshold_percent'),
    autoCompactTokenLimitScope: parseScope(firstDefined(
      source.modelAutoCompactTokenLimitScope,
      source.autoCompactTokenLimitScope,
      source.model_auto_compact_token_limit_scope,
    )),
    effectiveContextWindowPercent: effectiveRaw === undefined || effectiveRaw === null
      ? DEFAULT_EFFECTIVE_CONTEXT_WINDOW_PERCENT
      : parsePercent(effectiveRaw, 'effective_context_window_percent'),
    compHash: typeof compHashRaw === 'string' ? compHashRaw : undefined,
    modelProfiles: source.modelProfiles !== null && typeof source.modelProfiles === 'object'
      ? source.modelProfiles
      : undefined,
    catalogOptions: Object.keys(catalogOptions).length > 0 ? catalogOptions : undefined,
  }
}

/**
 * Resolve the official model profile values relevant to auto compaction.
 * Explicit plugin/config overrides mirror Codex's `model_context_window` and
 * `model_auto_compact_token_limit` config values.
 * @param {string} model
 * @param {ReturnType<typeof normalizeCompactionPolicyConfig>} [policy]
 * @param {Record<string, any>} [catalogOptions]
 */
export function resolveModelCompactionProfile(model, policy = normalizeCompactionPolicyConfig({}), catalogOptions = undefined) {
  const effectiveCatalogOptions = catalogOptions === undefined ? policy?.catalogOptions : catalogOptions
  const asset = typeof model === 'string' && model.length > 0
    ? getModelProfile(model, effectiveCatalogOptions ?? {})
    : null
  const override = typeof model === 'string' && policy?.modelProfiles !== undefined
    ? (policy.modelProfiles[model] ?? {})
    : {}
  const explicitContext = firstDefined(
    override.modelContextWindow,
    override.model_context_window,
    override.contextWindow,
    override.context_window,
  )
  const configContext = policy?.modelContextWindow
  const maxContextWindow = firstDefined(
    override.maxContextWindow,
    override.max_context_window,
    asset?.maxContextWindow,
  )
  let contextWindow = firstDefined(
    explicitContext,
    configContext,
    asset?.contextWindow,
    asset?.maxContextWindow,
  )
  if (contextWindow !== undefined && (explicitContext !== undefined || configContext !== undefined)
    && maxContextWindow !== undefined) {
    contextWindow = Math.min(contextWindow, maxContextWindow)
  }
  const effectiveContextWindowPercent = firstDefined(
    override.effectiveContextWindowPercent,
    override.effective_context_window_percent,
    policy?.effectiveContextWindowPercent,
    asset?.effectiveContextWindowPercent,
    DEFAULT_EFFECTIVE_CONTEXT_WINDOW_PERCENT,
  )
  const usableContextWindow = contextWindow === undefined
    ? undefined
    : Math.floor(contextWindow * effectiveContextWindowPercent / 100)
  const autoLimitRaw = firstDefined(
    override.modelAutoCompactTokenLimit,
    override.autoCompactTokenLimit,
    override.model_auto_compact_token_limit,
    policy?.modelAutoCompactTokenLimit,
    asset?.autoCompactTokenLimit,
  )
  let autoCompactTokenLimit
  if (contextWindow !== undefined) {
    const cap = Math.floor(contextWindow * AUTO_COMPACT_LIMIT_PERCENT / 100)
    autoCompactTokenLimit = autoLimitRaw === undefined || autoLimitRaw === null
      ? cap
      : Math.min(autoLimitRaw, cap)
  } else {
    autoCompactTokenLimit = autoLimitRaw === undefined || autoLimitRaw === null
      ? undefined
      : autoLimitRaw
  }
  const compHash = firstDefined(
    override.compHash,
    override.comp_hash,
    policy?.compHash,
    asset?.compHash,
  )
  const hasExplicit = explicitContext !== undefined
    || configContext !== undefined
    || autoLimitRaw !== undefined
    || override.compHash !== undefined
    || override.comp_hash !== undefined
    || policy?.compHash !== undefined
  return {
    model,
    known: asset !== null || hasExplicit,
    contextWindow,
    usableContextWindow,
    effectiveContextWindowPercent,
    fullContextWindowLimit: usableContextWindow,
    autoCompactTokenLimit,
    compHash,
  }
}

/**
 * Compute Codex's active-context token status.
 *
 * `autoCompactScopeTokens` defaults to activeTokens (`total` scope); callers
 * using `body_after_prefix` pass active tokens minus the window prefill
 * baseline, matching upstream context_window.rs.
 * @param {number} activeTokens
 * @param {ReturnType<typeof resolveModelCompactionProfile>} profile
 * @param {ReturnType<typeof normalizeCompactionPolicyConfig>} [policy]
 * @param {{ autoCompactScopeTokens?: number }} [options]
 */
export function evaluateCompactionTokenStatus(activeTokens, profile, policy = normalizeCompactionPolicyConfig({}), options = {}) {
  const tokens = Math.max(0, Number(activeTokens) || 0)
  const scopeTokens = options?.autoCompactScopeTokens === undefined
    ? tokens
    : Math.max(0, Number(options.autoCompactScopeTokens) || 0)
  const autoCompactScopeLimit = profile?.autoCompactTokenLimit
  const hasAutoCompactLimit = typeof autoCompactScopeLimit === 'number'
  const fullContextWindowLimit = profile?.fullContextWindowLimit ?? profile?.usableContextWindow
  const hasFullContextWindowLimit = typeof fullContextWindowLimit === 'number'
  const fullContextWindowLimitReached = hasFullContextWindowLimit && tokens >= fullContextWindowLimit
  const tokenLimitReached = (hasAutoCompactLimit && scopeTokens >= autoCompactScopeLimit)
    || fullContextWindowLimitReached
  const postTurnPercent = policy?.modelPostTurnCompactThresholdPercent ?? DEFAULT_POST_TURN_COMPACT_THRESHOLD_PERCENT
  const turnEndCompactionThresholdReached = postTurnPercent > 0
    && (tokenLimitReached
      || (hasFullContextWindowLimit && tokens * 100 >= fullContextWindowLimit * postTurnPercent))
  return {
    activeTokens: tokens,
    autoCompactScopeTokens: scopeTokens,
    autoCompactScopeLimit,
    fullContextWindowLimit,
    fullContextWindowLimitReached,
    tokenLimitReached,
    turnEndCompactionThresholdReached,
  }
}

/**
 * Port of `maybe_run_previous_model_inline_compact`'s trigger decision.
 * @param {{
 *   previousModel?: string,
 *   previousProfile?: ReturnType<typeof resolveModelCompactionProfile>,
 *   currentModel?: string,
 *   currentProfile?: ReturnType<typeof resolveModelCompactionProfile>,
 *   activeTokens: number,
 *   policy?: ReturnType<typeof normalizeCompactionPolicyConfig>,
 * }} input
 * @returns {'comp_hash_changed' | 'model_downshift' | undefined}
 */
export function compactionModelSwitchReason(input) {
  const {
    previousModel,
    previousProfile,
    currentModel,
    currentProfile,
    activeTokens,
    policy = normalizeCompactionPolicyConfig({}),
  } = input ?? {}
  if (typeof previousModel !== 'string' || previousModel.length === 0) return undefined
  if (typeof currentModel !== 'string' || currentModel.length === 0) return undefined
  const previousHash = previousProfile?.compHash
  const currentHash = currentProfile?.compHash
  if (typeof previousHash === 'string' && previousHash.length > 0
    && typeof currentHash === 'string' && currentHash.length > 0
    && previousHash !== currentHash) {
    return 'comp_hash_changed'
  }
  if (previousModel === currentModel) return undefined
  const oldContextWindow = previousProfile?.usableContextWindow ?? previousProfile?.contextWindow
  const newContextWindow = currentProfile?.usableContextWindow ?? currentProfile?.contextWindow
  if (oldContextWindow === undefined || newContextWindow === undefined) return undefined
  const tokens = Math.max(0, Number(activeTokens) || 0)
  const newAutoLimit = currentProfile?.autoCompactTokenLimit
  const previousModelLimitReached = policy?.autoCompactTokenLimitScope === 'body_after_prefix'
    ? tokens >= newContextWindow
    : ((typeof newAutoLimit === 'number' && tokens > newAutoLimit) || tokens >= newContextWindow)
  if (!previousModelLimitReached || oldContextWindow <= newContextWindow) return undefined
  return 'model_downshift'
}

/**
 * Infer the compaction phase for an open-turn pre-step. A step already opened
 * in the current turn means a mid-turn continuation; a fresh turn (including
 * the first step after resume) is pre-turn.
 * @param {readonly any[]} events
 * @returns {'pre_turn' | 'mid_turn'}
 */
export function compactionPhaseForSessionEvents(events) {
  let sawStep = false
  for (let index = (events?.length ?? 0) - 1; index >= 0; index -= 1) {
    const type = events[index]?.type
    if (type === 'turn/start') return sawStep ? 'mid_turn' : 'pre_turn'
    if (type === 'turn/end') return 'pre_turn'
    if (type === 'step/start') sawStep = true
  }
  return 'pre_turn'
}

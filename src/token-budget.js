// Deterministic pieces of Codex 0.179.0's experimental token-budget feature.
//
// The full feature also adds live context-window tools/reset transactions that
// depend on the host turn loop. The pure config parsing, prompt rendering, and
// one-shot reminder/fallback decisions live here so the bundle can reuse and
// test the exact official wording independently.

export const DEFAULT_REMINDER_MESSAGE_TEMPLATE = 'Your context window is nearly exhausted (only {n_remaining} tokens remaining) and will be automatically reset for you soon. Once reset, message items in current context window will be cleared in the new window, but notes and history items will be persistent across windows.'

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined) return value
  }
  return undefined
}

function positiveInteger(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new Error(`token budget: ${name} must be a positive integer`)
  }
  return value
}

function nonEmptyString(value, name) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`token budget: ${name} must be a non-empty string`)
  }
  return value
}

const ACTIVATION_ONLY_KEYS = new Set([
  'enabled',
  'useHistoryNotesExtension',
  'use_history_notes_extension',
  'contextWindowAsToolOutput',
  'context_window_as_tool_output',
])

const MODEL_DEFAULTS_MAX_STRING_LENGTH = 2000

function nonNegativeInteger(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new Error(`token budget: ${name} must be a non-negative integer`)
  }
  return value
}

function boundedModelDefaultString(value, name) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MODEL_DEFAULTS_MAX_STRING_LENGTH) {
    throw new Error(`token budget: ${name} must be a non-empty string of at most ${MODEL_DEFAULTS_MAX_STRING_LENGTH} characters`)
  }
  return value
}

function rawTokenBudgetSources(config) {
  const sources = []
  if (config === null || typeof config !== 'object') return sources
  const direct = firstDefined(config.tokenBudget, config.token_budget)
  if (direct !== undefined && direct !== null) sources.push(direct)
  const feature = config.features?.token_budget ?? config.features?.tokenBudget
  if (feature !== undefined && feature !== null) sources.push(feature)
  return sources
}

/**
 * Inspect the raw token-budget config shape, mirroring Codex's
 * `has_explicit_settings`: `enabled`, `use_history_notes_extension`, and
 * `context_window_as_tool_output` are activation-only; any other key counts
 * as an explicit setting that overrides model-owned defaults.
 * @param {Record<string, any>} [config]
 */
export function tokenBudgetConfigInfo(config = {}) {
  const sources = rawTokenBudgetSources(config)
  if (sources.length === 0) {
    return {
      present: false,
      enabled: false,
      explicitSettings: false,
      contextWindowAsToolOutput: false,
      useHistoryNotesExtension: false,
      configured: undefined,
    }
  }
  let disabled = false
  let explicitSettings = false
  let contextWindowAsToolOutput = false
  let useHistoryNotesExtension = false
  const merged = {}
  for (const source of sources) {
    if (source === false) {
      disabled = true
      continue
    }
    if (source === true) continue
    if (source === null || typeof source !== 'object' || Array.isArray(source)) continue
    if (firstDefined(source.enabled, true) === false) {
      disabled = true
      continue
    }
    Object.assign(merged, source)
    for (const key of Object.keys(source)) {
      if (!ACTIVATION_ONLY_KEYS.has(key)) explicitSettings = true
    }
    if (firstDefined(source.contextWindowAsToolOutput, source.context_window_as_tool_output) === true) {
      contextWindowAsToolOutput = true
    }
    if (firstDefined(source.useHistoryNotesExtension, source.use_history_notes_extension) === true) {
      useHistoryNotesExtension = true
    }
  }
  if (disabled) {
    return {
      present: true,
      enabled: false,
      explicitSettings,
      contextWindowAsToolOutput,
      useHistoryNotesExtension,
      configured: undefined,
    }
  }
  const configured = normalizeTokenBudgetConfig({ ...merged, enabled: true })
  return {
    present: true,
    enabled: configured !== undefined,
    explicitSettings,
    contextWindowAsToolOutput,
    useHistoryNotesExtension,
    configured,
  }
}

export function hasTokenBudgetConfigSource(config = {}) {
  return rawTokenBudgetSources(config).length > 0
}

function modelDefaultsTokenBudgetConfig(defaults, overrides = {}) {
  if (defaults === null || typeof defaults !== 'object') return undefined
  try {
    const reminderThreshold = positiveInteger(
      firstDefined(defaults.reminderThresholdTokens, defaults.reminder_threshold_tokens),
      'reminder_threshold_tokens',
    )
    const reminderMessageTemplate = boundedModelDefaultString(
      firstDefined(defaults.reminderMessageTemplate, defaults.reminder_message_template),
      'reminder_message_template',
    )
    const guidanceMessage = boundedModelDefaultString(
      firstDefined(defaults.guidanceMessage, defaults.guidance_message),
      'guidance_message',
    )
    const autoCompactFallbackPrompt = boundedModelDefaultString(
      firstDefined(defaults.autoCompactFallbackPrompt, defaults.auto_compact_fallback_prompt),
      'auto_compact_fallback_prompt',
    )
    const autoCompactFallbackBufferTokens = nonNegativeInteger(
      firstDefined(defaults.autoCompactFallbackBufferTokens, defaults.auto_compact_fallback_buffer_tokens),
      'auto_compact_fallback_buffer_tokens',
    )
    return {
      enabled: true,
      contextWindowAsToolOutput: overrides.contextWindowAsToolOutput === true,
      useHistoryNotesExtension: overrides.useHistoryNotesExtension === true,
      reminderThresholdTokens: reminderThreshold,
      reminderMessageTemplate,
      guidanceMessage,
      autoCompactFallbackPrompt,
      autoCompactFallbackBufferTokens,
    }
  } catch {
    return undefined
  }
}

/**
 * Resolve the effective token-budget config for a model, mirroring Codex's
 * `apply_model_defaults` + `resolve_token_budget`:
 * - no config at all + model defaults `enabled: true` auto-enables the feature;
 * - explicit activation-only settings inherit model-owned defaults;
 * - any explicit prompt/threshold/buffer setting disables model defaults;
 * - invalid model defaults are ignored and fall back to configured settings.
 * @param {{ config?: Record<string, any>, modelDefaults?: Record<string, any> }} input
 */
export function resolveTokenBudgetConfigForModel(input = {}) {
  const info = tokenBudgetConfigInfo(input.config ?? {})
  const modelDefaults = input.modelDefaults
  if (!info.present) {
    if (modelDefaults?.enabled === true) {
      return modelDefaultsTokenBudgetConfig(modelDefaults, {
        contextWindowAsToolOutput: false,
        useHistoryNotesExtension: modelDefaults.use_history_notes_extension === true
          || modelDefaults.useHistoryNotesExtension === true,
      })
    }
    return undefined
  }
  if (!info.enabled) return undefined
  if (!info.explicitSettings && modelDefaults !== undefined && modelDefaults !== null) {
    const resolved = modelDefaultsTokenBudgetConfig(modelDefaults, {
      contextWindowAsToolOutput: info.contextWindowAsToolOutput,
      useHistoryNotesExtension: info.useHistoryNotesExtension,
    })
    if (resolved !== undefined) return resolved
  }
  return info.configured
}

/**
 * Normalize an experimental token-budget config. Accepts the official
 * snake_case TokenBudgetConfigToml names, camelCase bundle names, and the
 * `features.token_budget` shape (boolean or object).
 * @param {Record<string, any> | boolean | undefined} raw
 */
export function normalizeTokenBudgetConfig(raw) {
  if (raw === undefined || raw === null || raw === false) return undefined
  const source = raw === true ? { enabled: true } : (typeof raw === 'object' ? raw : {})
  const enabled = firstDefined(source.enabled, true)
  if (enabled !== true) return undefined
  const reminderThresholdRaw = firstDefined(
    source.reminderThresholdTokens,
    source.reminder_threshold_tokens,
  )
  const reminderTemplateRaw = firstDefined(
    source.reminderMessageTemplate,
    source.reminder_message_template,
  )
  const guidanceRaw = firstDefined(source.guidanceMessage, source.guidance_message)
  const fallbackPromptRaw = firstDefined(
    source.autoCompactFallbackPrompt,
    source.auto_compact_fallback_prompt,
  )
  const fallbackBufferRaw = firstDefined(
    source.autoCompactFallbackBufferTokens,
    source.auto_compact_fallback_buffer_tokens,
  )
  const config = {
    enabled: true,
    contextWindowAsToolOutput: firstDefined(
      source.contextWindowAsToolOutput,
      source.context_window_as_tool_output,
    ) === true,
    useHistoryNotesExtension: firstDefined(
      source.useHistoryNotesExtension,
      source.use_history_notes_extension,
    ) === true,
    ...(reminderThresholdRaw === undefined || reminderThresholdRaw === null
      ? {}
      : { reminderThresholdTokens: positiveInteger(reminderThresholdRaw, 'reminder_threshold_tokens') }),
    reminderMessageTemplate: reminderTemplateRaw === undefined || reminderTemplateRaw === null
      ? DEFAULT_REMINDER_MESSAGE_TEMPLATE
      : nonEmptyString(reminderTemplateRaw, 'reminder_message_template'),
    ...(guidanceRaw === undefined || guidanceRaw === null
      ? {}
      : { guidanceMessage: nonEmptyString(guidanceRaw, 'guidance_message') }),
    ...(fallbackPromptRaw === undefined || fallbackPromptRaw === null
      ? {}
      : { autoCompactFallbackPrompt: nonEmptyString(fallbackPromptRaw, 'auto_compact_fallback_prompt') }),
    ...(fallbackBufferRaw === undefined || fallbackBufferRaw === null
      ? {}
      : { autoCompactFallbackBufferTokens: positiveInteger(fallbackBufferRaw, 'auto_compact_fallback_buffer_tokens') }),
  }
  if (config.autoCompactFallbackPrompt !== undefined && config.autoCompactFallbackBufferTokens === undefined) {
    throw new Error('token budget: auto_compact_fallback_buffer_tokens is required when auto_compact_fallback_prompt is set')
  }
  return config
}

/**
 * Resolve token-budget config from a preset/feature config shape.
 * @param {Record<string, any>} [config]
 */
export function tokenBudgetFromConfig(config = {}) {
  const info = tokenBudgetConfigInfo(config)
  return info.enabled ? info.configured : undefined
}

/**
 * Render the official `<context_window>` developer content blocks.
 * @param {{ agentPath?: string, firstWindowId: string, currentWindowId: string, previousWindowId?: string }} input
 * @returns {string[]}
 */
export function renderContextWindowBlocks(input) {
  const lines = [
    `Agent name: ${input.agentPath ?? '/root'}`,
    `First context window id: ${input.firstWindowId}`,
    `Current context window id: ${input.currentWindowId}`,
  ]
  if (typeof input.previousWindowId === 'string' && input.previousWindowId.length > 0) {
    lines.push(`Previous context window id: ${input.previousWindowId}`)
  }
  const body = `\n${lines.join('\n')}\n`
  if (input.contextWindowAsToolOutput === true) return [lines.join('\n')]
  return ['<context_window>', body, '</context_window>']
}

/**
 * Render the official context-window guidance developer content.
 * @param {string} message
 * @returns {string}
 */
export function renderContextWindowGuidance(message) {
  return `<context_window_guidance>\n${message}\n</context_window_guidance>`
}

/**
 * Render the one-shot token-budget reminder from its template.
 * @param {string} template
 * @param {number} remainingTokens
 * @returns {string}
 */
export function renderTokenBudgetReminder(template, remainingTokens) {
  return String(template).replaceAll('{n_remaining}', String(Math.max(0, Math.trunc(remainingTokens))))
}

/**
 * Render the auto-compact fallback prompt (literal).
 * @param {string} prompt
 * @returns {string}
 */
export function renderAutoCompactFallbackPrompt(prompt) {
  return String(prompt)
}

/**
 * Render the get_context_remaining tool result text.
 * @param {number | null | undefined} tokensLeft
 * @returns {string}
 */
export function renderContextRemainingText(tokensLeft) {
  if (typeof tokensLeft === 'number' && Number.isFinite(tokensLeft)) {
    return `You have ${Math.max(0, Math.trunc(tokensLeft))} tokens left in this context window.`
  }
  return 'You have unknown tokens left in this context window.'
}

/**
 * Decide whether the one-shot token-budget reminder is due.
 * @param {{ remainingTokens: number, thresholdTokens?: number, claimed: boolean }} state
 */
export function tokenBudgetReminderDecision(state) {
  if (state.claimed === true) return { emit: false, claim: false }
  if (typeof state.thresholdTokens !== 'number') return { emit: false, claim: false }
  if (state.remainingTokens <= state.thresholdTokens) return { emit: true, claim: true }
  return { emit: false, claim: false }
}

/**
 * Decide whether the one-shot auto-compact fallback prompt is due.
 * @param {{ remainingTokens: number, allowFallback: boolean, prompt?: string, claimed: boolean }} state
 */
export function tokenBudgetFallbackDecision(state) {
  if (state.claimed === true) return { emit: false, claim: false }
  if (state.allowFallback !== true) return { emit: false, claim: false }
  if (typeof state.prompt !== 'string' || state.prompt.length === 0) return { emit: false, claim: false }
  if (state.remainingTokens !== 0) return { emit: false, claim: false }
  return { emit: true, claim: true }
}

/**
 * Official buffered auto-compact limit when token budget fallback is active.
 * @param {{ scopeLimit?: number, fallbackBufferTokens?: number }} input
 */
export function bufferedAutoCompactLimit(input) {
  if (typeof input.scopeLimit !== 'number') return undefined
  const buffer = typeof input.fallbackBufferTokens === 'number' ? input.fallbackBufferTokens : 0
  return input.scopeLimit + buffer
}

/**
 * Compute the official token-budget status used by live reminder/fallback
 * injection and get_context_remaining. Mirrors context_window.rs:
 * - remaining tokens are reported against the unbuffered scope/full limits;
 * - only a configured fallback prompt reserves the fallback buffer;
 * - the full context window remains a hard cap regardless of scope.
 */
export function evaluateTokenBudgetStatus(input = {}) {
  const activeTokens = Math.max(0, Number(input.activeTokens) || 0)
  const autoCompactScopeTokens = input.autoCompactScopeTokens === undefined
    ? activeTokens
    : Math.max(0, Number(input.autoCompactScopeTokens) || 0)
  const profile = input.profile ?? {}
  const autoCompactScopeLimit = typeof profile.autoCompactTokenLimit === 'number'
    ? profile.autoCompactTokenLimit
    : undefined
  const fullContextWindowLimit = typeof profile.fullContextWindowLimit === 'number'
    ? profile.fullContextWindowLimit
    : (typeof profile.usableContextWindow === 'number' ? profile.usableContextWindow : undefined)
  const remainingFor = (limit, used) => (typeof limit === 'number'
    ? Math.max(0, limit - used)
    : undefined)
  const candidates = [
    remainingFor(autoCompactScopeLimit, autoCompactScopeTokens),
    remainingFor(fullContextWindowLimit, activeTokens),
  ].filter((value) => value !== undefined)
  const baseWindowTokensRemaining = candidates.length === 0 ? undefined : Math.min(...candidates)
  const fallbackBufferTokens = input.tokenBudgetConfig?.autoCompactFallbackPrompt !== undefined
    ? Math.max(0, Number(input.tokenBudgetConfig?.autoCompactFallbackBufferTokens ?? 0) || 0)
    : 0
  const bufferedAutoCompactLimit = typeof autoCompactScopeLimit === 'number'
    ? autoCompactScopeLimit + fallbackBufferTokens
    : undefined
  const fullContextWindowLimitReached = typeof fullContextWindowLimit === 'number'
    && activeTokens >= fullContextWindowLimit
  const tokenLimitReached = (typeof bufferedAutoCompactLimit === 'number'
      && autoCompactScopeTokens >= bufferedAutoCompactLimit)
    || fullContextWindowLimitReached
  return {
    activeTokens,
    autoCompactScopeTokens,
    autoCompactScopeLimit,
    fullContextWindowLimit,
    baseWindowTokensRemaining,
    bufferedAutoCompactLimit,
    fullContextWindowLimitReached,
    tokenLimitReached,
  }
}

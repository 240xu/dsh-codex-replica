// Bundle-side compaction wrapper for the isolated game/compaction group.
//
// DSH's compaction-basic emits compaction/start and compaction/end as
// synchronous session events with no blocking hook seam, and its range
// selection is module-private. This plugin wraps the live CompactionEngine
// instance (public methods only; no @deepseek-ai imports) so Codex's
// PreCompact/PostCompact command hooks can run before/after the summary
// transaction and abort the pending turn when a hook stops compaction.
//
// The automatic pre-step path in compaction-basic catches summarizer errors
// and continues the turn; for a hook stop we record a one-shot session abort
// flag and reject the turn from our own agent/pre-step listener, which runs
// after compaction-basic's listener in this preset.

import { randomUUID } from 'node:crypto'
import { newUuidV7 } from './protocol-ids.js'
import {
  performTokenBudgetReset,
  persistPostCompactionContext,
  resolveEnvironmentTimezoneForReset,
} from './context.js'
import {
  effectiveCatalogOptions,
  effectiveHooksConfig,
  getBridgeCatalogOptions,
  resolveAgentProvider,
  shadowRequirementsForConfig,
} from './preset-config.js'
import { snapshotModelCatalog } from './model-catalog.js'
import { getTokenBudgetRuntimeConfig, getTokenBudgetRuntimeRawConfig, resolveTokenBudgetForModel, setTokenBudgetRuntimePolicy } from './token-budget-runtime.js'
import {
  clearCompactionHooksHandledForSession,
  discardQueuedSessionStartSource,
  markCompactionHooksHandled,
  markCompactionHooksHandledForSession,
  queueSessionStartSource,
  runCompactionHook,
} from './hooks.js'
import {
  bindStandaloneCompactionTurnId,
  clearStandaloneCompactionTurnId,
} from './hook-rollout.js'
import {
  clearCompactionEffort,
  clearCompactionTriggerMetadata,
  clearCompactionTurnModel,
  computeCompactionCarryover,
  loadPersistedFingerprint,
  savePersistedFingerprint,
  setCompactionCarryover,
  setCompactionEffort,
  setCompactionTriggerMetadata,
  setCompactionTurnModel,
} from './compaction-state.js'
import {
  compactionModelSwitchReason,
  compactionPhaseForSessionEvents,
  evaluateCompactionTokenStatus,
  normalizeCompactionPolicyConfig,
  resolveModelCompactionProfile,
} from './compaction-policy.js'
import { defaultReasoningLevelFor, supportedReasoningLevelsFor } from './model-profiles.js'

export const name = 'dsh-codex-replica-compaction'
export const inject = ['compaction']

function agentKey(agent) {
  return String(agent?.session?.id ?? agent?.id ?? '')
}

function fullPrefixRange(agent, start, end) {
  const nodes = agent?.session?.surface?.nodes
  if (!Array.isArray(nodes) || nodes.length === 0) return undefined
  let firstIdx = 0
  try {
    if (agent.session.eventAt?.(nodes[0])?.type === 'system/message') firstIdx = 1
  } catch {
    firstIdx = 0
  }
  if (firstIdx >= nodes.length) return undefined
  const expandedStart = nodes[firstIdx]
  const expandedEnd = nodes[nodes.length - 1]
  if (expandedStart === start && expandedEnd === end) return undefined
  return { start: expandedStart, end: expandedEnd }
}

function isRangeValidationError(error) {
  const message = String(error?.message ?? '')
  return /not a balanced boundary|not found in surface|includes the protected initial system message/.test(message)
}

function currentCarryover(agent) {
  try {
    return computeCompactionCarryover(agent?.session?.snapshotEvents?.() ?? [])
  } catch {
    return []
  }
}

const SUMMARY_OPEN_TAG = '<compacted-summary>'
const SUMMARY_CLOSE_TAG = '</compacted-summary>'
const CHECKPOINT_PREAMBLE = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.'

function frameSummary(summary) {
  return [
    { type: 'text', text: `${CHECKPOINT_PREAMBLE}\n\n${SUMMARY_OPEN_TAG}` },
    ...(Array.isArray(summary) ? summary : []),
    { type: 'text', text: SUMMARY_CLOSE_TAG },
  ]
}

function eventDelta(event) {
  if (event?.type === 'assistant/message') {
    return (event.data?.message?.content ?? []).filter((block) => block?.type === 'tool-call').length
  }
  if (event?.type === 'tool/result') return -1
  return 0
}

function surfaceBalance(session) {
  const nodes = session?.surface?.nodes ?? []
  let inProgress = 0
  const cuts = [true]
  for (const seq of nodes) {
    const event = session.eventAt?.(seq)
    if (event === undefined) throw new Error(`tool-pairing balance: surface seq ${seq} has no matching session event`)
    inProgress += eventDelta(event)
    if (inProgress < 0) throw new Error(`tool-pairing balance: tool/result at surface seq ${seq} has no matching tool-call`)
    cuts.push(inProgress === 0)
  }
  return cuts
}

function fullPrefixSelection(session) {
  const nodes = session?.surface?.nodes ?? []
  if (nodes.length === 0) return null
  let firstIdx = session.eventAt?.(nodes[0])?.type === 'system/message' ? 1 : 0
  const cuts = surfaceBalance(session)
  if (firstIdx >= nodes.length || cuts[firstIdx] !== true) return null
  let endIdx = nodes.length - 1
  while (endIdx >= firstIdx && cuts[endIdx + 1] !== true) endIdx -= 1
  if (endIdx < firstIdx) return null
  return {
    start: nodes[firstIdx],
    end: nodes[endIdx],
    startIdx: firstIdx,
    endIdx,
    shadowedSeqs: nodes.slice(firstIdx, endIdx + 1),
  }
}

function compactionEntryState(session) {
  const events = session?.snapshotEvents?.() ?? []
  let openTurn = null
  let openKnown = false
  let unmatchedStart
  let compactionKnown = false
  let latestEndSeedSeq
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (latestEndSeedSeq === undefined && event?.type === 'session/end-seed') latestEndSeedSeq = event.seq
    if (!compactionKnown) {
      if (event?.type === 'compaction/start') {
        unmatchedStart = event
        compactionKnown = true
      } else if (event?.type === 'compaction/end') {
        compactionKnown = true
      }
    }
    if (!openKnown) {
      if (event?.type === 'turn/start') {
        openTurn = event
        openKnown = true
      } else if (event?.type === 'turn/end') {
        openKnown = true
      }
    }
    if (openKnown && compactionKnown && latestEndSeedSeq !== undefined) break
  }
  return {
    openTurn,
    unmatchedStart: latestEndSeedSeq !== undefined && unmatchedStart !== undefined && latestEndSeedSeq > unmatchedStart.seq
      ? undefined
      : unmatchedStart,
  }
}

function toolsOrEmpty(value) {
  return Array.isArray(value) ? value : []
}

function estimateTokensFallback(value) {
  try {
    return Math.ceil(Buffer.byteLength(JSON.stringify(value ?? ''), 'utf8') / 4) + 4
  } catch {
    return 4
  }
}

function buildSummarizationInput(session, shadowedSeqs, meter, measurement) {
  const header = session.requestHeader?.()
  const nodes = session.surface?.nodes ?? []
  const head = nodes.length > 0 ? session.eventAt?.(nodes[0]) : undefined
  const system = head?.type === 'system/message' ? session.deriveEventMessage?.(head) : null
  const regionMessages = shadowedSeqs
    .map((seq) => session.deriveEventMessage?.(session.eventAt?.(seq)))
    .filter((message) => message !== undefined && message !== null)
  const messages = system === null || system === undefined ? regionMessages : [system, ...regionMessages]
  const tools = header?.tools === undefined || (Array.isArray(toolsOrEmpty(header.tools)) && toolsOrEmpty(header.tools).length === 0)
    ? undefined
    : header.tools
  // DSH >=0.3.0-rc.4 fits summary maxTokens from input.inputTokens; omitting it
  // makes fittedOutputCap produce NaN and rejects compaction/summary appends.
  const estimateMessage = (message) => {
    if (typeof meter?.estimateMessage === 'function') {
      try {
        const estimated = meter.estimateMessage(message)
        if (Number.isFinite(estimated)) return Math.max(0, estimated)
      } catch {
        // Fall through to the byte-based estimate below.
      }
    }
    return estimateTokensFallback(message?.content ?? message)
  }
  const toolsTokens = tools === undefined ? 0 : estimateTokensFallback(tools)
  const measuredNodes = Array.isArray(measurement?.nodes) ? measurement.nodes : []
  const selectedSet = new Set(shadowedSeqs)
  const selectedMeasured = measuredNodes.filter((node) => selectedSet.has(node?.seq))
  let rawInputTokens
  if (selectedMeasured.length > 0) {
    // Match DSH prepareCompaction: route-calibrated selected node tokens plus
    // fixed system/tools cost, scaled by totalTokens / (toolsTokens + surfaceTokens).
    const selectedRouteTokens = selectedMeasured.reduce((total, node) => {
      const tokens = node?.tokens ?? node?.heuristicTokens
      return total + (Number.isFinite(tokens) ? Math.max(0, tokens) : 0)
    }, 0)
    let systemTokens = 0
    if (system !== null && system !== undefined) {
      const headMeasured = measuredNodes.find((node) => node?.seq === nodes[0])
      const measuredHead = headMeasured?.tokens ?? headMeasured?.heuristicTokens
      systemTokens = Number.isFinite(measuredHead) ? Math.max(0, measuredHead) : estimateMessage(system)
    }
    const fixedTokens = toolsTokens + systemTokens
    const surfaceTokens = measurement?.surfaceTokens
    const totalTokens = measurement?.totalTokens
    const inputScale = Number.isFinite(surfaceTokens) && surfaceTokens > 0
      && Number.isFinite(totalTokens) && totalTokens > 0
      ? Math.max(1, totalTokens / (toolsTokens + surfaceTokens))
      : 1
    rawInputTokens = inputScale * (fixedTokens + selectedRouteTokens)
  } else {
    rawInputTokens = messages.reduce((total, message) => total + estimateMessage(message), 0) + toolsTokens
  }
  const inputTokens = Number.isFinite(rawInputTokens) ? Math.max(0, Math.ceil(rawInputTokens)) : estimateTokensFallback(messages)
  return {
    ...(tools === undefined ? {} : { tools }),
    messages,
    inputTokens,
  }
}

function summaryCallRecord(result) {
  if (result?.llmStreamCall === true) return { rawOutput: result.rawOutput, llmStreamCall: true }
  if (result?.rawOutput !== undefined) return { rawOutput: result.rawOutput }
  return {}
}

function manualBusyError(message, cause) {
  const error = new Error(message)
  error.code = 'busy'
  if (cause !== undefined) error.cause = cause
  return error
}

function stopReason(outcome) {
  if (outcome === undefined) return undefined
  if (outcome.stop || outcome.decision === 'deny') {
    return outcome.reason ?? 'compaction hook stopped compaction'
  }
  return undefined
}

export function apply(ctx, config = {}) {
  const engine = ctx.compaction ?? ctx.get?.('compaction')
  if (engine === undefined || engine === null) return
  const policy = normalizeCompactionPolicyConfig(config)
  const initialHooks = effectiveHooksConfig(config)
  const policyCatalogOptions = effectiveCatalogOptions(initialHooks)
  if (Object.keys(policyCatalogOptions).length > 0) policy.catalogOptions = policyCatalogOptions
  setTokenBudgetRuntimePolicy(policy)
  const catalogOptionsFor = (agent, hooks = effectiveHooksConfig(config)) => {
    let provider
    try {
      provider = resolveAgentProvider(agent)
    } catch {
      provider = undefined
    }
    const binding = provider === undefined ? undefined : getBridgeCatalogOptions(provider)
    const options = effectiveCatalogOptions(binding !== undefined ? binding : hooks)
    try {
      return { ...options, modelCatalogJson: snapshotModelCatalog(options) }
    } catch {
      return options
    }
  }
  const original = {
    compactIfNeeded: engine.compactIfNeeded,
    compactPressure: engine.compactPressure,
    compactRegion: engine.compactRegion,
    compactNow: engine.compactNow,
  }
  const pendingAbort = new Map()
  const sessionFingerprints = new Map()
  const resolveService = (serviceName) => {
    try {
      const fromGet = ctx.get?.(serviceName)
      if (fromGet !== undefined) return fromGet
    } catch {
      // Fall through to direct property access.
    }
    for (const candidate of [engine.ctx, ctx]) {
      try {
        const value = candidate?.[serviceName]
        if (value !== undefined) return value
      } catch {
        // Property access can throw on contexts without the service injected.
      }
    }
    return undefined
  }
  const meterFor = () => resolveService('tokenMeter')
  const eventsFor = (session) => {
    try {
      return session?.snapshotEvents?.() ?? []
    } catch {
      return []
    }
  }
  const previousModelFor = (agent) => {
    try {
      const model = agent?.session?.requestHeader?.()?.config?.model
      return typeof model === 'string' && model.length > 0 ? model : undefined
    } catch {
      return undefined
    }
  }
  const currentSelectionFor = (agent) => {
    try {
      const selection = agent?.model?.current?.()
      if (selection !== undefined && selection !== null) return selection
    } catch {
      // Fall through to the session header or agent options.
    }
    const header = previousModelFor(agent)
    if (header !== undefined) return { model: header }
    const optionModel = agent?.options?.model
    return typeof optionModel === 'string' && optionModel.length > 0 ? { model: optionModel } : undefined
  }
  const currentModelFor = (agent) => {
    const selection = currentSelectionFor(agent)
    return typeof selection?.model === 'string' && selection.model.length > 0
      ? selection.model
      : previousModelFor(agent)
  }
  const selectedEffortFrom = (selection) => (
    typeof selection?.reasoningEffort === 'string' && selection.reasoningEffort.length > 0
      ? selection.reasoningEffort
      : undefined
  )
  const currentCompactionEffortFor = (agent, selectionOverride) => {
    const selected = selectedEffortFrom(selectionOverride ?? currentSelectionFor(agent))
    if (selected !== undefined) return selected
    try {
      const header = agent?.session?.requestHeader?.()
      const effort = header?.config?.reasoningEffort
      if (typeof effort === 'string' && effort.length > 0 && header?.adapterDefaults?.reasoningEffort !== true) {
        return effort
      }
    } catch {
      // Fall through to the route/model default.
    }
    return undefined
  }
  // Codex's previous_model_turn_context = current turn.with_model(previous):
  // keep the selected effort when the previous model supports it, otherwise
  // use the previous model's middle supported level (its default when empty).
  const previousModelAdjustedEffort = (previousModel, selectedEffort, catalogOptions) => {
    const levels = supportedReasoningLevelsFor(previousModel, catalogOptions)
    if (typeof selectedEffort === 'string' && levels.includes(selectedEffort)) return selectedEffort
    if (levels.length > 0) return levels[Math.floor((levels.length - 1) / 2)]
    return defaultReasoningLevelFor(previousModel, catalogOptions)
  }
  const rememberedProfile = (agent, model, catalogOptions = catalogOptionsFor(agent)) => {
    const profile = resolveModelCompactionProfile(model, policy, catalogOptions)
    const key = agentKey(agent)
    let stored = sessionFingerprints.get(key)
    if ((stored === undefined || stored.model !== model) && key.length > 0) {
      const persisted = loadPersistedFingerprint(key)
      if (persisted !== undefined && persisted.model === model) {
        stored = persisted
        sessionFingerprints.set(key, stored)
      }
    }
    if (stored !== undefined && stored.model === model && typeof stored.compHash === 'string') {
      return { ...profile, compHash: stored.compHash }
    }
    return profile
  }
  const rememberFingerprint = (agent, model) => {
    if (typeof model !== 'string' || model.length === 0) return
    const key = agentKey(agent)
    if (key.length === 0) return
    const profile = resolveModelCompactionProfile(model, policy, catalogOptionsFor(agent))
    const next = {
      model,
      ...(typeof profile.compHash === 'string' ? { compHash: profile.compHash } : {}),
    }
    const previous = sessionFingerprints.get(key)
    if (previous !== undefined
      && previous.model === next.model
      && previous.compHash === next.compHash) {
      return
    }
    sessionFingerprints.set(key, next)
    savePersistedFingerprint(key, next)
  }
  const readActiveTokens = (agent) => {
    const meter = meterFor()
    if (typeof meter?.measure !== 'function' || agent?.session === undefined) return undefined
    try {
      const measurement = meter.measure(agent.session)
      const tokens = measurement?.totalTokens
      return typeof tokens === 'number' && Number.isFinite(tokens) ? tokens : undefined
    } catch {
      return undefined
    }
  }
  // Official body_after_prefix scope counts active tokens after the window's
  // initial prefill. The prefill is the first request's server-reported prompt
  // size for the window; before any server usage it falls back to active
  // tokens (scope 0), matching Codex's `unwrap_or(active_context_tokens)`.
  const windowPrefillTokens = (agent, activeTokens) => {
    const events = eventsFor(agent?.session)
    // On cold resume Codex estimates the prefill from the restored history and
    // base instructions instead of reusing the previous process's server
    // prefill. A resumed session log carries the inherited seed marker.
    if (events.some((event) => event?.type === 'session/end-seed')) {
      try {
        const measurement = meterFor()?.measure?.(agent.session)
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
  const scopeTokensFor = (agent, activeTokens) => {
    if (policy.autoCompactTokenLimitScope !== 'body_after_prefix') return activeTokens
    const baseline = windowPrefillTokens(agent, activeTokens)
    return Math.max(0, activeTokens - baseline)
  }
  const decidePressureCompaction = (agent) => {
    const session = agent?.session
    if (session === undefined || typeof meterFor()?.measure !== 'function') return undefined
    const currentModel = currentModelFor(agent)
    if (currentModel === undefined) return undefined
    const catalogOptions = catalogOptionsFor(agent)
    const currentProfile = resolveModelCompactionProfile(currentModel, policy, catalogOptions)
    if (!currentProfile.known) return undefined
    const activeTokens = readActiveTokens(agent)
    if (activeTokens === undefined) return undefined
    const phase = compactionPhaseForSessionEvents(eventsFor(session))
    const previousModel = previousModelFor(agent)
    if (phase === 'pre_turn' && previousModel !== undefined) {
      const previousProfile = rememberedProfile(agent, previousModel, catalogOptions)
      const reason = compactionModelSwitchReason({
        previousModel,
        previousProfile,
        currentModel,
        currentProfile,
        activeTokens,
        policy,
      })
      if (reason !== undefined) {
        const selectedEffort = selectedEffortFrom(currentSelectionFor(agent))
        return {
          reason,
          phase: 'pre_turn',
          effort: previousModelAdjustedEffort(previousModel, selectedEffort, catalogOptions),
        }
      }
    }
    const status = evaluateCompactionTokenStatus(activeTokens, currentProfile, policy, {
      autoCompactScopeTokens: scopeTokensFor(agent, activeTokens),
    })
    if (status.tokenLimitReached) {
      return { reason: 'context_limit', phase, effort: currentCompactionEffortFor(agent) }
    }
    return null
  }
  const decideModelSwitchCompaction = (agent, header) => {
    if (typeof meterFor()?.measure !== 'function') return undefined
    const previousModel = previousModelFor(agent)
    if (previousModel === undefined) return null
    const headerModel = header?.config?.model
    const currentModel = typeof headerModel === 'string' && headerModel.length > 0
      ? headerModel
      : currentModelFor(agent)
    if (currentModel === undefined) return null
    const catalogOptions = catalogOptionsFor(agent)
    const previousProfileBase = resolveModelCompactionProfile(previousModel, policy, catalogOptions)
    const currentProfile = resolveModelCompactionProfile(currentModel, policy, catalogOptions)
    if (!previousProfileBase.known || !currentProfile.known) return undefined
    const activeTokens = readActiveTokens(agent)
    if (activeTokens === undefined) return undefined
    const previousProfile = rememberedProfile(agent, previousModel, catalogOptions)
    const reason = compactionModelSwitchReason({
      previousModel,
      previousProfile,
      currentModel,
      currentProfile,
      activeTokens,
      policy,
    })
    const headerEffort = typeof header?.config?.reasoningEffort === 'string'
      ? header.config.reasoningEffort
      : undefined
    const selectedEffort = headerEffort ?? selectedEffortFrom(currentSelectionFor(agent))
    if (reason !== undefined) {
      return {
        reason,
        phase: 'pre_turn',
        turnModel: currentModel,
        effort: previousModelAdjustedEffort(previousModel, selectedEffort, catalogOptions),
      }
    }
    // Codex runs the normal context-limit check with the new model after
    // deciding not to compact against the previous model.
    const status = evaluateCompactionTokenStatus(activeTokens, currentProfile, policy, {
      autoCompactScopeTokens: scopeTokensFor(agent, activeTokens),
    })
    if (status.tokenLimitReached) {
      return {
        reason: 'context_limit',
        phase: 'pre_turn',
        turnModel: currentModel,
        effort: headerEffort ?? currentCompactionEffortFor(agent),
      }
    }
    return null
  }
  const runOfficialCompaction = async (agent, decision, signal) => {
    const session = agent?.session
    if (session === undefined) return null
    const selection = fullPrefixSelection(session)
    if (selection === null) return null
    const key = agentKey(agent)
    setCompactionTriggerMetadata(key, {
      trigger: 'auto',
      reason: decision.reason,
      implementation: 'responses',
      phase: decision.phase,
      strategy: 'memento',
    })
    setCompactionTurnModel(key, decision.turnModel ?? currentModelFor(agent) ?? previousModelFor(agent))
    setCompactionEffort(
      key,
      Object.hasOwn(decision, 'effort') ? decision.effort : currentCompactionEffortFor(agent),
    )
    const previousTrigger = currentTrigger
    currentTrigger = 'auto'
    try {
      return await engine.compactRegion(selection.start, selection.end, agent, signal)
    } finally {
      currentTrigger = previousTrigger
      clearCompactionTriggerMetadata(key)
      clearCompactionTurnModel(key)
      clearCompactionEffort(key)
    }
  }
  const hookOptionsFor = (agent, hooks = effectiveHooksConfig(config)) => ({
    enabled: hooks.enabled,
    model: hooks.model ?? config.hookModel ?? 'gpt-5.5',
    trustProject: hooks.trustProject,
    bypassHookTrust: hooks.bypassHookTrust,
    hookStates: hooks.hookStates,
    hookOutputDir: hooks.hookOutputDir,
    codexProfile: hooks.codexProfile,
    codexHome: hooks.codexHome,
    modelCatalogJson: hooks.modelCatalogJson,
    env: hooks.env,
    rawConfig: hooks.rawConfig,
    transportConfig: hooks.transportConfig,
    sessionFlagsToml: hooks.sessionFlagsToml,
    requirementsLayers: hooks.requirementsLayers,
    requirementsPath: hooks.requirementsPath,
    shadowRequirements: shadowRequirementsForConfig(
      hooks.transportConfig ?? hooks.rawConfig ?? {},
      resolveAgentProvider(agent),
    ),
    ctx,
  })
  const compactionHook = async (agent, event, trigger, options, extra = {}) => {
    if (!options.enabled) return undefined
    return runCompactionHook(agent, event, trigger, {
      ...options,
      ...extra,
    })
  }
  const cwdFor = (agent) => agent?.session?.header?.cwd ?? process.cwd()

  let currentTrigger
  let wrapped = true

  const recordAutoAbort = (agent, reason) => {
    const key = agentKey(agent)
    pendingAbort.set(key, { reason, expiresAt: Date.now() + 1000 })
  }

  if (typeof ctx.on === 'function') {
    ctx.on('agent/pre-step', async (payload, next) => {
      const selectedModel = payload?.modelSelection?.model
      if (typeof selectedModel === 'string' && selectedModel.length > 0) {
        rememberFingerprint(payload?.agent, selectedModel)
      }
      const key = agentKey(payload?.agent)
      const abort = pendingAbort.get(key)
      if (abort !== undefined) {
        pendingAbort.delete(key)
        if (abort.expiresAt >= Date.now()) return { kind: 'reject', reason: abort.reason }
      }
      return typeof next === 'function' ? next() : undefined
    })
  }

  if (typeof original.compactIfNeeded === 'function') {
    engine.compactIfNeeded = async function compactIfNeeded(agent, trigger, signal) {
      if (trigger === 'pressure' && getTokenBudgetRuntimeConfig() !== undefined) return null
      if (trigger === 'pressure') {
        const decision = decidePressureCompaction(agent)
        if (decision === null) return null
        if (decision !== undefined) return runOfficialCompaction(agent, decision, signal)
      }
      const key = agentKey(agent)
      const previous = currentTrigger
      currentTrigger = 'auto'
      setCompactionEffort(key, currentCompactionEffortFor(agent))
      try {
        return await original.compactIfNeeded.call(this, agent, trigger, signal)
      } finally {
        currentTrigger = previous
        clearCompactionEffort(key)
      }
    }
  }

  if (typeof original.compactPressure === 'function') {
    engine.compactPressure = async function compactPressure(agent, header, signal, requireBelowThreshold) {
      if (getTokenBudgetRuntimeConfig() !== undefined) return null
      const decision = decideModelSwitchCompaction(agent, header)
      if (decision === null) return null
      if (decision !== undefined) return runOfficialCompaction(agent, decision, signal)
      const key = agentKey(agent)
      const headerEffort = typeof header?.config?.reasoningEffort === 'string'
        ? header.config.reasoningEffort
        : undefined
      setCompactionEffort(key, headerEffort ?? currentCompactionEffortFor(agent))
      try {
        return await original.compactPressure.call(this, agent, header, signal, requireBelowThreshold)
      } finally {
        clearCompactionEffort(key)
      }
    }
  }

  if (typeof ctx.on === 'function') {
    ctx.on('agent/turn-stopping', async ({ agent, signal } = {}) => {
      try {
        if (getTokenBudgetRuntimeConfig() !== undefined) return
        if (!(policy.modelPostTurnCompactThresholdPercent > 0)) return
        if (signal?.aborted === true) return
        if (typeof meterFor()?.measure !== 'function') return
        const session = agent?.session
        if (session === undefined) return
        const model = currentModelFor(agent) ?? previousModelFor(agent)
        if (model === undefined) return
        const profile = resolveModelCompactionProfile(model, policy, catalogOptionsFor(agent))
        if (!profile.known) return
        const activeTokens = readActiveTokens(agent)
        if (activeTokens === undefined) return
        const status = evaluateCompactionTokenStatus(activeTokens, profile, policy, {
          autoCompactScopeTokens: scopeTokensFor(agent, activeTokens),
        })
        if (!status.turnEndCompactionThresholdReached) return
        await runOfficialCompaction(agent, { reason: 'context_limit', phase: 'post_turn' }, signal)
      } catch (error) {
        // Official post-turn compaction failures preserve the completed turn.
        // Do not leak a PreCompact auto-stop rejection into the next turn.
        pendingAbort.delete(agentKey(agent))
        try {
          ctx.logger?.warn?.(`post-turn compaction failed: ${error?.message ?? error}; preserving completed turn`)
        } catch {
          // Logging is best effort.
        }
      }
    })
  }

  if (typeof original.compactRegion === 'function') {
    engine.compactRegion = async function compactRegion(start, end, agent, signal) {
      const trigger = currentTrigger ?? 'auto'
      const cwd = cwdFor(agent)
      const compactSessionId = String(agent?.session?.id ?? agent?.id ?? '')
      const hookOptions = hookOptionsFor(agent)
      const pre = await compactionHook(agent, 'PreCompact', trigger, hookOptions, {
        cwd,
        signal,
      })
      const preStop = stopReason(pre)
      if (preStop !== undefined) {
        if (trigger === 'auto') recordAutoAbort(agent, preStop)
        throw new Error(preStop)
      }
      const carryover = currentCarryover(agent)
      const expanded = fullPrefixRange(agent, start, end)
      const directSessionId = String(agent?.session?.id ?? agent?.id ?? '')
      const callOriginalCompactRegion = async (rangeStart, rangeEnd) => {
        markCompactionHooksHandledForSession(directSessionId)
        try {
          return await original.compactRegion.call(this, rangeStart, rangeEnd, agent, signal)
        } catch (error) {
          clearCompactionHooksHandledForSession(directSessionId)
          throw error
        }
      }
      let result
      if (expanded !== undefined) {
        try {
          result = await callOriginalCompactRegion(expanded.start, expanded.end)
        } catch (error) {
          if (!isRangeValidationError(error)) throw error
          result = await callOriginalCompactRegion(start, end)
        }
      } else {
        result = await callOriginalCompactRegion(start, end)
      }
      if (result !== null && result !== undefined) {
        if (compactSessionId.length > 0) queueSessionStartSource(compactSessionId, 'compact')
        setCompactionCarryover(agentKey(agent), carryover)
      } else {
        setCompactionCarryover(agentKey(agent), carryover)
      }
      let post
      try {
        post = await compactionHook(agent, 'PostCompact', trigger, hookOptions, {
          cwd,
          signal,
        })
      } catch (error) {
        if (result !== null && result !== undefined) discardQueuedSessionStartSource(compactSessionId, 'compact')
        throw error
      }
      const postStop = stopReason(post)
      if (postStop !== undefined) {
        if (result !== null && result !== undefined) discardQueuedSessionStartSource(compactSessionId, 'compact')
        if (trigger === 'auto') recordAutoAbort(agent, postStop)
        throw new Error(postStop)
      }
      if (result !== null && result !== undefined) {
        await persistPostCompactionContext(agent, ctx, { ...hookOptions, signal, postCompactionStep: true })
      }
      return result
    }
  }

  if (typeof original.compactNow === 'function') {
    engine.compactNow = async function compactNow(agent, signal, sourceCommandId) {
      const cwd = cwdFor(agent)
      const hookOptions = hookOptionsFor(agent)
      if (getTokenBudgetRuntimeConfig() !== undefined) {
        let task
        const budgetModel = currentModelFor(agent) ?? previousModelFor(agent)
        const effectiveTokenBudget = resolveTokenBudgetForModel(budgetModel, {
          config: getTokenBudgetRuntimeRawConfig(),
          catalogOptions: catalogOptionsFor(agent),
        }) ?? getTokenBudgetRuntimeConfig()
        let resetEnvironmentTimezone
        try {
          resetEnvironmentTimezone = await resolveEnvironmentTimezoneForReset(agent, ctx, {})
        } catch {
          resetEnvironmentTimezone = undefined
        }
        const timezoneOption = resetEnvironmentTimezone === undefined
          ? {}
          : { environmentTimezone: resetEnvironmentTimezone }
        try {
          const reset = () => performTokenBudgetReset(agent, ctx, {
            trigger: 'manual',
            sourceCommandId,
            signal,
            tokenBudget: effectiveTokenBudget,
            hookOptions,
            model: budgetModel,
            catalogOptions: catalogOptionsFor(agent),
            flush: true,
            ...timezoneOption,
          })
          if (typeof agent?.runMaintenance === 'function') {
            task = agent.runMaintenance(async (agentSignal) => {
              const operationSignal = AbortSignal.any([agentSignal, signal])
              try {
                operationSignal.throwIfAborted()
                return await performTokenBudgetReset(agent, ctx, {
                  trigger: 'manual',
                  sourceCommandId,
                  signal: operationSignal,
                  tokenBudget: effectiveTokenBudget,
                  hookOptions,
                  model: budgetModel,
                  catalogOptions: catalogOptionsFor(agent),
                  flush: true,
                  ...timezoneOption,
                })
              } catch (error) {
                if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) {
                  const cancelled = new Error('manual compaction was cancelled')
                  cancelled.code = 'cancelled'
                  cancelled.cause = error
                  throw cancelled
                }
                operationSignal.throwIfAborted()
                throw error
              }
            })
          } else {
            task = reset()
          }
        } catch (error) {
          throw manualBusyError('manual compaction requires an idle agent with no waking queued work', error)
        }
        return await task
      }
      const manualSessionId = String(agent?.session?.id ?? agent?.id ?? '')
      const manualCompactionTurnId = newUuidV7()
      bindStandaloneCompactionTurnId(manualSessionId, manualCompactionTurnId)
      try {
        const pre = await compactionHook(agent, 'PreCompact', 'manual', hookOptions, {
          cwd,
          signal,
          turnId: manualCompactionTurnId,
        })
        const preStop = stopReason(pre)
        if (preStop !== undefined) throw new Error(preStop)
        const carryover = currentCarryover(agent)
        const manualKey = agentKey(agent)
        setCompactionEffort(manualKey, currentCompactionEffortFor(agent))
        let result
        const meter = resolveService('tokenMeter')
        const canCustom = typeof engine.summarize === 'function'
          && meter !== undefined
          && typeof agent?.runMaintenance === 'function'
          && typeof agent?.session?.append === 'function'
          && typeof agent?.session?.surface === 'object'
        if (!canCustom) {
          try {
            result = await original.compactNow.call(this, agent, signal, sourceCommandId)
          } finally {
            clearCompactionEffort(manualKey)
          }
        } else {
          const session = agent.session
          let task
          try {
            task = agent.runMaintenance(async (agentSignal) => {
              const operationSignal = AbortSignal.any([agentSignal, signal])
              try {
                operationSignal.throwIfAborted()
                const state = compactionEntryState(session)
                if (state.openTurn !== null || state.unmatchedStart !== undefined) {
                  throw manualBusyError('manual compaction requires an idle agent with no active compaction')
                }
                const selection = fullPrefixSelection(session)
                if (selection === null) return null
                const measurement = meter.measure(session)
                const selectedNodes = measurement?.nodes === undefined
                  ? []
                  : measurement.nodes.filter((node) => selection.shadowedSeqs.includes(node.seq))
                const shadowedTokenCount = selectedNodes.reduce((total, node) => total + (node.heuristicTokens ?? node.tokens ?? 0), 0)
                const shadowedRouteTokenCount = selectedNodes.reduce((total, node) => total + (node.tokens ?? node.heuristicTokens ?? 0), 0)
                const compactionId = randomUUID()
                markCompactionHooksHandled(compactionId)
                const lifecycle = {
                  compactionId,
                  ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
                  turn: null,
                }
                const startEvent = session.append('compaction/start', lifecycle)
                let closing = false
                let closed = false
                let failure
                let flushFailure
                let committed
                try {
                  const summaryResult = await engine.summarize(buildSummarizationInput(session, selection.shadowedSeqs, meter, measurement), agent, operationSignal)
                  operationSignal.throwIfAborted()
                  const checkpointMessage = {
                    id: randomUUID(),
                    role: 'user',
                    source: {
                      kind: 'compact-checkpoint',
                      compactionId,
                      ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
                    },
                    content: frameSummary(summaryResult?.summary),
                  }
                  const framedSummaryTokenCount = meter.estimateMessage?.(checkpointMessage) ?? 0
                  if (framedSummaryTokenCount >= shadowedRouteTokenCount) {
                    throw new Error(`summary is not smaller than the shadowed content (${framedSummaryTokenCount} estimated framed tokens >= ${shadowedRouteTokenCount})`)
                  }
                  const summaryEvent = session.append('compaction/summary', {
                    compactionId,
                    ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
                    summary: summaryResult?.summary,
                    ...summaryCallRecord(summaryResult),
                    shadowedRange: { start: selection.start, end: selection.end },
                    shadowedSeqs: [...selection.shadowedSeqs],
                    shadowedTokenCount,
                    provider: summaryResult?.provider,
                    model: summaryResult?.model,
                    ...(Number.isFinite(summaryResult?.maxTokens) ? { maxTokens: summaryResult.maxTokens } : {}),
                    ...(summaryResult?.usage === undefined ? {} : { usage: summaryResult.usage }),
                  })
                  closing = true
                  session.append('user/message', checkpointMessage, {
                    surfaceOp: { op: 'replace', startSeq: selection.start, endSeq: selection.end },
                    sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...selection.shadowedSeqs],
                  })
                  const endEvent = session.append('compaction/end', lifecycle)
                  closed = true
                  queueSessionStartSource(manualSessionId, 'compact')
                  committed = {
                    compactionId,
                    ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
                    startSeq: startEvent.seq,
                    summarySeq: summaryEvent.seq,
                    endSeq: endEvent.seq,
                    summary: summaryResult?.summary,
                    shadowedRange: { start: selection.start, end: selection.end },
                    shadowedSeqs: [...selection.shadowedSeqs],
                    shadowedTokenCount,
                  }
                } catch (error) {
                  failure = error
                  if (!closing) {
                    closing = true
                    try {
                      session.append('compaction/end', {
                        ...lifecycle,
                        error: String(error?.message ?? error),
                      })
                      closed = true
                    } catch (closeError) {
                      failure = closeError
                    }
                  }
                }
                if (closed) {
                  try {
                    const sessions = resolveService('sessions')
                    if (typeof sessions?.flush === 'function') await sessions.flush(session)
                  } catch (error) {
                    flushFailure = error
                  }
                }
                operationSignal.throwIfAborted()
                if (failure !== undefined) throw failure
                if (flushFailure !== undefined) throw flushFailure
                result = committed
                return result
              } catch (error) {
                if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) {
                  const cancelled = new Error('manual compaction was cancelled')
                  cancelled.code = 'cancelled'
                  cancelled.cause = error
                  throw cancelled
                }
                operationSignal.throwIfAborted()
                throw error
              }
            })
          } catch (error) {
            clearCompactionEffort(manualKey)
            throw manualBusyError('manual compaction requires an idle agent with no waking queued work', error)
          }
          try {
            result = await task
          } finally {
            clearCompactionEffort(manualKey)
          }
        }
        if (result === null || result === undefined) return result
        queueSessionStartSource(String(manualSessionId), 'compact')
        setCompactionCarryover(agentKey(agent), carryover)
        let post
        try {
          post = await compactionHook(agent, 'PostCompact', 'manual', hookOptions, {
            cwd,
            signal,
            turnId: manualCompactionTurnId,
          })
        } catch (error) {
          discardQueuedSessionStartSource(String(manualSessionId), 'compact')
          throw error
        }
        const postStop = stopReason(post)
        if (postStop !== undefined) {
          discardQueuedSessionStartSource(String(manualSessionId), 'compact')
          throw new Error(postStop)
        }
        await persistPostCompactionContext(agent, ctx, { ...hookOptions, signal, postCompactionStep: true })
        return result
      } finally {
        clearStandaloneCompactionTurnId(manualSessionId)
      }
    }
  }

  const restore = () => {
    if (!wrapped) return
    wrapped = false
    pendingAbort.clear()
    if (original.compactIfNeeded !== undefined) engine.compactIfNeeded = original.compactIfNeeded
    if (original.compactPressure !== undefined) engine.compactPressure = original.compactPressure
    if (original.compactRegion !== undefined) engine.compactRegion = original.compactRegion
    if (original.compactNow !== undefined) engine.compactNow = original.compactNow
    sessionFingerprints.clear()
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => restore, 'codex-replica compaction hooks')
  }
}

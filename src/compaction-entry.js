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
import { runCompactionHook } from './hooks.js'
import {
  clearCompactionTriggerMetadata,
  clearCompactionTurnModel,
  computeCompactionCarryover,
  setCompactionCarryover,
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

function buildSummarizationInput(session, shadowedSeqs) {
  const header = session.requestHeader?.()
  const nodes = session.surface?.nodes ?? []
  const head = nodes.length > 0 ? session.eventAt?.(nodes[0]) : undefined
  const system = head?.type === 'system/message' ? session.deriveEventMessage?.(head) : null
  const regionMessages = shadowedSeqs
    .map((seq) => session.deriveEventMessage?.(session.eventAt?.(seq)))
    .filter((message) => message !== undefined && message !== null)
  return {
    ...(header?.tools === undefined ? {} : { tools: header.tools }),
    messages: system === null || system === undefined ? regionMessages : [system, ...regionMessages],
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
  const rememberedProfile = (agent, model) => {
    const profile = resolveModelCompactionProfile(model, policy)
    const stored = sessionFingerprints.get(agentKey(agent))
    if (stored !== undefined && stored.model === model && typeof stored.compHash === 'string') {
      return { ...profile, compHash: stored.compHash }
    }
    return profile
  }
  const rememberFingerprint = (agent, model) => {
    if (typeof model !== 'string' || model.length === 0) return
    const key = agentKey(agent)
    if (key.length === 0) return
    const profile = resolveModelCompactionProfile(model, policy)
    sessionFingerprints.set(key, {
      model,
      ...(typeof profile.compHash === 'string' ? { compHash: profile.compHash } : {}),
    })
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
  const decidePressureCompaction = (agent) => {
    if (policy.autoCompactTokenLimitScope !== 'total') return undefined
    const session = agent?.session
    if (session === undefined || typeof meterFor()?.measure !== 'function') return undefined
    const currentModel = currentModelFor(agent)
    if (currentModel === undefined) return undefined
    const currentProfile = resolveModelCompactionProfile(currentModel, policy)
    if (!currentProfile.known) return undefined
    const activeTokens = readActiveTokens(agent)
    if (activeTokens === undefined) return undefined
    const phase = compactionPhaseForSessionEvents(eventsFor(session))
    const previousModel = previousModelFor(agent)
    if (phase === 'pre_turn' && previousModel !== undefined) {
      const previousProfile = rememberedProfile(agent, previousModel)
      const reason = compactionModelSwitchReason({
        previousModel,
        previousProfile,
        currentModel,
        currentProfile,
        activeTokens,
        policy,
      })
      if (reason !== undefined) return { reason, phase: 'pre_turn' }
    }
    const status = evaluateCompactionTokenStatus(activeTokens, currentProfile, policy)
    if (status.tokenLimitReached) return { reason: 'context_limit', phase }
    return null
  }
  const decideModelSwitchCompaction = (agent, header) => {
    if (policy.autoCompactTokenLimitScope !== 'total') return undefined
    if (typeof meterFor()?.measure !== 'function') return undefined
    const previousModel = previousModelFor(agent)
    if (previousModel === undefined) return null
    const headerModel = header?.config?.model
    const currentModel = typeof headerModel === 'string' && headerModel.length > 0
      ? headerModel
      : currentModelFor(agent)
    if (currentModel === undefined) return null
    const previousProfileBase = resolveModelCompactionProfile(previousModel, policy)
    const currentProfile = resolveModelCompactionProfile(currentModel, policy)
    if (!previousProfileBase.known || !currentProfile.known) return undefined
    const activeTokens = readActiveTokens(agent)
    if (activeTokens === undefined) return undefined
    const previousProfile = rememberedProfile(agent, previousModel)
    const reason = compactionModelSwitchReason({
      previousModel,
      previousProfile,
      currentModel,
      currentProfile,
      activeTokens,
      policy,
    })
    if (reason !== undefined) return { reason, phase: 'pre_turn', turnModel: currentModel }
    // Codex runs the normal context-limit check with the new model after
    // deciding not to compact against the previous model.
    const status = evaluateCompactionTokenStatus(activeTokens, currentProfile, policy)
    if (status.tokenLimitReached) {
      return { reason: 'context_limit', phase: 'pre_turn', turnModel: currentModel }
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
    const previousTrigger = currentTrigger
    currentTrigger = 'auto'
    try {
      return await engine.compactRegion(selection.start, selection.end, agent, signal)
    } finally {
      currentTrigger = previousTrigger
      clearCompactionTriggerMetadata(key)
      clearCompactionTurnModel(key)
    }
  }
  const hookOptions = {
    model: config.hookModel ?? 'gpt-5.5',
    trustProject: config.hooksTrustProject === true,
    bypassHookTrust: config.hooksBypassTrust,
    hookStates: config.hookStates,
    hookOutputDir: config.hookOutputDir,
    ctx,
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
      if (trigger === 'pressure') {
        const decision = decidePressureCompaction(agent)
        if (decision === null) return null
        if (decision !== undefined) return runOfficialCompaction(agent, decision, signal)
      }
      const previous = currentTrigger
      currentTrigger = 'auto'
      try {
        return await original.compactIfNeeded.call(this, agent, trigger, signal)
      } finally {
        currentTrigger = previous
      }
    }
  }

  if (typeof original.compactPressure === 'function') {
    engine.compactPressure = async function compactPressure(agent, header, signal, requireBelowThreshold) {
      const decision = decideModelSwitchCompaction(agent, header)
      if (decision === null) return null
      if (decision !== undefined) return runOfficialCompaction(agent, decision, signal)
      return original.compactPressure.call(this, agent, header, signal, requireBelowThreshold)
    }
  }

  if (typeof ctx.on === 'function') {
    ctx.on('agent/turn-stopping', async ({ agent, signal } = {}) => {
      try {
        if (policy.autoCompactTokenLimitScope !== 'total') return
        if (!(policy.modelPostTurnCompactThresholdPercent > 0)) return
        if (signal?.aborted === true) return
        if (typeof meterFor()?.measure !== 'function') return
        const session = agent?.session
        if (session === undefined) return
        const model = currentModelFor(agent) ?? previousModelFor(agent)
        if (model === undefined) return
        const profile = resolveModelCompactionProfile(model, policy)
        if (!profile.known) return
        const activeTokens = readActiveTokens(agent)
        if (activeTokens === undefined) return
        const status = evaluateCompactionTokenStatus(activeTokens, profile, policy)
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
      const pre = await runCompactionHook(agent, 'PreCompact', trigger, {
        ...hookOptions,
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
      let result
      if (expanded !== undefined) {
        try {
          result = await original.compactRegion.call(this, expanded.start, expanded.end, agent, signal)
        } catch (error) {
          if (!isRangeValidationError(error)) throw error
          result = await original.compactRegion.call(this, start, end, agent, signal)
        }
      } else {
        result = await original.compactRegion.call(this, start, end, agent, signal)
      }
      setCompactionCarryover(agentKey(agent), carryover)
      const post = await runCompactionHook(agent, 'PostCompact', trigger, {
        ...hookOptions,
        cwd,
        signal,
      })
      const postStop = stopReason(post)
      if (postStop !== undefined) {
        if (trigger === 'auto') recordAutoAbort(agent, postStop)
        throw new Error(postStop)
      }
      return result
    }
  }

  if (typeof original.compactNow === 'function') {
    engine.compactNow = async function compactNow(agent, signal, sourceCommandId) {
      const cwd = cwdFor(agent)
      const pre = await runCompactionHook(agent, 'PreCompact', 'manual', {
        ...hookOptions,
        cwd,
        signal,
      })
      const preStop = stopReason(pre)
      if (preStop !== undefined) throw new Error(preStop)
      const carryover = currentCarryover(agent)
      let result
      const meter = resolveService('tokenMeter')
      const canCustom = typeof engine.summarize === 'function'
        && meter !== undefined
        && typeof agent?.runMaintenance === 'function'
        && typeof agent?.session?.append === 'function'
        && typeof agent?.session?.surface === 'object'
      if (!canCustom) {
        result = await original.compactNow.call(this, agent, signal, sourceCommandId)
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
                const summaryResult = await engine.summarize(buildSummarizationInput(session, selection.shadowedSeqs), agent, operationSignal)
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
                  ...(summaryResult?.maxTokens === undefined ? {} : { maxTokens: summaryResult.maxTokens }),
                  ...(summaryResult?.usage === undefined ? {} : { usage: summaryResult.usage }),
                })
                closing = true
                session.append('user/message', checkpointMessage, {
                  surfaceOp: { op: 'replace', startSeq: selection.start, endSeq: selection.end },
                  sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...selection.shadowedSeqs],
                })
                const endEvent = session.append('compaction/end', lifecycle)
                closed = true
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
          throw manualBusyError('manual compaction requires an idle agent with no waking queued work', error)
        }
        result = await task
      }
      if (result === null || result === undefined) return result
      setCompactionCarryover(agentKey(agent), carryover)
      const post = await runCompactionHook(agent, 'PostCompact', 'manual', {
        ...hookOptions,
        cwd,
        signal,
      })
      const postStop = stopReason(post)
      if (postStop !== undefined) throw new Error(postStop)
      return result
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

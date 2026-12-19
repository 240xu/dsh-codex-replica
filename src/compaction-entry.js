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

import { runCompactionHook } from './hooks.js'
import { computeCompactionCarryover, setCompactionCarryover } from './compaction-state.js'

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
  const original = {
    compactIfNeeded: engine.compactIfNeeded,
    compactRegion: engine.compactRegion,
    compactNow: engine.compactNow,
  }
  const pendingAbort = new Map()
  const hookOptions = {
    model: config.hookModel ?? 'gpt-5.5',
    trustProject: config.hooksTrustProject === true,
    hookOutputDir: config.hookOutputDir,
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
      const previous = currentTrigger
      currentTrigger = 'auto'
      try {
        return await original.compactIfNeeded.call(this, agent, trigger, signal)
      } finally {
        currentTrigger = previous
      }
    }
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
      const result = await original.compactNow.call(this, agent, signal, sourceCommandId)
      if (result === null) return result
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
    if (original.compactRegion !== undefined) engine.compactRegion = original.compactRegion
    if (original.compactNow !== undefined) engine.compactNow = original.compactNow
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => restore, 'codex-replica compaction hooks')
  }
}

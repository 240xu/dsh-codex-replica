// Codex-compatible hook transcript shadow files and turn-id UUIDs.
//
// Official Codex exposes a plain rollout JSONL at `transcript_path` and a
// per-turn UUID as `turn_id` on every hook payload. DSH persists sessions in
// its own compressed format and numbers turns numerically, so this module:
//   1. derives a stable UUID per (session, turn) and shares it with the
//      Responses transport so model-request hooks and tool/lifecycle hooks see
//      the same `turn_id`; and
//   2. materializes a private, official-shaped rollout JSONL shadow file for
//      hook consumers, rebuilt from DSH's live session events (plus the
//      just-completed assistant response at PostModelRequest time).

import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildCompactedRecord, buildInitialShadowContext } from './shadow-context.js'

const DEFAULT_HOOK_OUTPUT_DIR = join(tmpdir(), 'hook_outputs')
const MAX_SHADOW_STATES = 500
const RESULT_DELIVERY_GUIDANCE = 'Your final answer is delivered automatically if your parent is still online. Include the result and relevant evidence in that answer; the parent does not receive your full transcript, tool output, or reasoning. If your last action is a message to your parent, the completion notice omits your final answer; include the result and relevant evidence in that message.'
const turnIdOverrides = new Map()
const standaloneCompactionTurnIds = new Map()
const shadowStates = new Map()

function safeComponent(value) {
  let cleaned = String(value ?? 'hook')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 80)
  if (cleaned.length === 0) cleaned = 'hook'
  if (cleaned.startsWith('.')) cleaned = `_${cleaned}`
  return cleaned
}

function hookOutputRoot(options = {}) {
  return typeof options.hookOutputDir === 'string' && options.hookOutputDir.length > 0
    ? options.hookOutputDir
    : DEFAULT_HOOK_OUTPUT_DIR
}

function formatUuid(bytes) {
  const hex = Buffer.from(bytes).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** Stable Codex-shaped turn UUID for one DSH session turn. */
export function hookTurnUuid(sessionId, turnNumber) {
  const turn = Number.isFinite(Number(turnNumber)) ? Math.max(1, Math.trunc(Number(turnNumber))) : 1
  const digest = createHash('sha256')
    .update(`codex-hook-turn\0${String(sessionId ?? '')}\0${turn}`)
    .digest()
  const bytes = Buffer.from(digest.subarray(0, 16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  return formatUuid(bytes)
}

export function currentTurnNumber(session) {
  try {
    const events = session?.snapshotEvents?.() ?? []
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type !== 'turn/start') continue
      const turn = Number(event?.data?.turn)
      if (Number.isFinite(turn)) return Math.max(1, Math.trunc(turn))
    }
  } catch {
    // Best effort; fall back to turn 1.
  }
  return 1
}

export function hookTurnIdForSession(sessionId, turnNumber) {
  const id = String(sessionId ?? '')
  const turn = Number.isFinite(Number(turnNumber)) ? Math.max(1, Math.trunc(Number(turnNumber))) : 1
  const override = turnIdOverrides.get(id)?.get(turn)
  return override ?? hookTurnUuid(id, turn)
}

/**
 * Bind a transport-generated turn UUID (for example a standalone manual
 * compaction turn with no DSH turn/start event) to the session turn.
 */
export function bindHookTurnId(sessionId, turnNumber, turnId) {
  const id = String(sessionId ?? '')
  if (id.length === 0 || typeof turnId !== 'string' || turnId.length === 0) return turnId
  const turn = Number.isFinite(Number(turnNumber)) ? Math.max(1, Math.trunc(Number(turnNumber))) : 1
  let byTurn = turnIdOverrides.get(id)
  if (byTurn === undefined) {
    byTurn = new Map()
    turnIdOverrides.set(id, byTurn)
  }
  byTurn.set(turn, turnId)
  return turnId
}

export function clearHookTurnOverrides(sessionId) {
  if (sessionId === undefined || sessionId === null) {
    turnIdOverrides.clear()
    standaloneCompactionTurnIds.clear()
  } else {
    turnIdOverrides.delete(String(sessionId))
    standaloneCompactionTurnIds.delete(String(sessionId))
  }
}

/** Bind the fresh turn UUID allocated for a standalone manual compaction. */
export function bindStandaloneCompactionTurnId(sessionId, turnId) {
  const id = String(sessionId ?? '')
  if (id.length === 0 || typeof turnId !== 'string' || turnId.length === 0) return turnId
  standaloneCompactionTurnIds.set(id, turnId)
  return turnId
}

export function standaloneCompactionTurnIdFor(sessionId) {
  return standaloneCompactionTurnIds.get(String(sessionId ?? ''))
}

export function clearStandaloneCompactionTurnId(sessionId) {
  if (sessionId === undefined || sessionId === null) standaloneCompactionTurnIds.clear()
  else standaloneCompactionTurnIds.delete(String(sessionId))
}

function iso(timestampMs) {
  const value = Number.isFinite(Number(timestampMs)) ? Number(timestampMs) : Date.now()
  return new Date(value).toISOString()
}

function textParts(content) {
  if (typeof content === 'string') return content.length > 0 ? [content] : []
  if (!Array.isArray(content)) return []
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .filter((text) => text.length > 0)
}

function contentBlocks(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  return Array.isArray(content) ? content : []
}

function sessionModel(session, fallback) {
  try {
    const current = session?.requestContext?.()?.model
    if (typeof current === 'string' && current.length > 0) return current
  } catch {
    // best effort
  }
  try {
    const model = session?.requestHeader?.()?.config?.model
    if (typeof model === 'string' && model.length > 0) return model
  } catch {
    // best effort
  }
  return typeof fallback === 'string' && fallback.length > 0 ? fallback : 'gpt-5.5'
}

function sessionProvider(session) {
  try {
    const provider = session?.requestContext?.()?.provider
    if (typeof provider === 'string' && provider.length > 0) return provider
  } catch {
    // best effort
  }
  return 'codex-replica'
}

function sessionEffort(session) {
  try {
    const effort = session?.requestHeader?.()?.config?.reasoningEffort
    if (typeof effort === 'string' && effort.length > 0) return effort
  } catch {
    // best effort
  }
  return 'medium'
}

function rolloutPath(root, sessionId, createdAt) {
  const date = new Date(createdAt)
  const pad = (part, width = 2) => String(part).padStart(width, '0')
  const yyyy = String(date.getFullYear())
  const mm = pad(date.getMonth() + 1)
  const dd = pad(date.getDate())
  const hh = pad(date.getHours())
  const mi = pad(date.getMinutes())
  const ss = pad(date.getSeconds())
  const safeId = safeComponent(sessionId)
  return join(
    root,
    safeId,
    'sessions',
    yyyy,
    mm,
    dd,
    `rollout-${yyyy}-${mm}-${dd}T${hh}-${mi}-${ss}-${safeId}.jsonl`,
  )
}

function usageObject(usage) {
  if (usage === null || usage === undefined || typeof usage !== 'object') return undefined
  const input = Number(usage.inputTokens ?? 0) || 0
  const cached = Number(usage.cacheReadTokens ?? 0) || 0
  const cacheWrite = Number(usage.cacheWriteTokens ?? 0) || 0
  const output = Number(usage.outputTokens ?? 0) || 0
  const reasoning = Number(usage.reasoningTokens ?? 0) || 0
  const total = Number.isFinite(Number(usage.totalTokens)) ? Number(usage.totalTokens) : input + output
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    cache_write_input_tokens: cacheWrite,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: total,
  }
}

function addUsage(target, usage) {
  for (const key of [
    'input_tokens', 'cached_input_tokens', 'cache_write_input_tokens',
    'output_tokens', 'reasoning_output_tokens', 'total_tokens',
  ]) {
    target[key] = (target[key] ?? 0) + (usage[key] ?? 0)
  }
}

function extractPatchInput(argumentsText) {
  try {
    const parsed = JSON.parse(argumentsText)
    if (parsed !== null && typeof parsed === 'object' && typeof parsed.input === 'string') return parsed.input
  } catch {
    // Fall through to the raw text.
  }
  return String(argumentsText ?? '')
}

function isApplyPatch(name) {
  return name === 'apply_patch' || name === 'functions.apply_patch'
}

function isToolSearch(name) {
  return name === 'tool_search' || name === 'functions.tool_search' || name === 'tool_search_call'
}

function parsedToolSearchArguments(argumentsText) {
  try {
    const parsed = JSON.parse(String(argumentsText ?? ''))
    if (parsed !== null && typeof parsed === 'object') return parsed
  } catch {
    // Fall through to an empty object; Codex tool_search arguments are JSON.
  }
  return {}
}

/**
 * DSH delivers inter-agent messages with an `Agent <name> sent a message:`
 * prefix and trailing delivery guidance. Codex rollouts record the user
 * payload itself; unwrap the DSH envelope for the shadow transcript.
 */
function unwrapAgentMessageContent(message) {
  const source = message?.source
  if (source?.kind !== 'agent-message' && source?.form !== 'relay') return message?.content
  const blocks = contentBlocks(message?.content)
  const texts = blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
  if (texts.length === 0) return message?.content
  const prefix = /^Agent (\S+) sent a message: ?/.exec(texts[0])
  if (prefix === null) return message?.content
  const rest = [texts[0].slice(prefix[0].length), ...texts.slice(1)]
    .filter((text) => text.length > 0)
  while (rest.length > 0 && rest[rest.length - 1].trim() === RESULT_DELIVERY_GUIDANCE) rest.pop()
  return rest.length > 0 ? rest.join('\n') : [{ type: 'text', text: '' }]
}

function mapAssistantBlock(block, baseId, index) {
  if (block?.type === 'reasoning') {
    return {
      type: 'reasoning',
      id: `${baseId}_reasoning_${index}`,
      summary: [{ type: 'summary_text', text: String(block.text ?? '') }],
      content: null,
    }
  }
  if (block?.type === 'tool-call') {
    const callId = String(block.id ?? `${baseId}_call_${index}`)
    const name = String(block.name ?? '')
    if (isToolSearch(name)) {
      return {
        type: 'tool_search_call',
        status: 'completed',
        id: callId,
        call_id: callId,
        execution: 'client',
        arguments: parsedToolSearchArguments(block.arguments),
      }
    }
    if (isApplyPatch(name)) {
      return {
        type: 'custom_tool_call',
        id: callId,
        status: 'completed',
        call_id: callId,
        name: 'apply_patch',
        input: extractPatchInput(block.arguments),
      }
    }
    return {
      type: 'function_call',
      status: 'completed',
      id: callId,
      name,
      arguments: String(block.arguments ?? ''),
      call_id: callId,
    }
  }
  return undefined
}

function mapPendingResponseItem(item) {
  if (item === null || typeof item !== 'object') return undefined
  switch (item.type) {
    case 'reasoning':
      return {
        type: 'reasoning',
        ...(typeof item.id === 'string' ? { id: item.id } : {}),
        summary: Array.isArray(item.summary) ? item.summary : [],
        content: item.content ?? null,
        ...(typeof item.encrypted_content === 'string' ? { encrypted_content: item.encrypted_content } : {}),
      }
    case 'message':
      return {
        type: 'message',
        status: item.status ?? 'completed',
        ...(typeof item.id === 'string' ? { id: item.id } : {}),
        role: item.role ?? 'assistant',
        content: Array.isArray(item.content) ? item.content : [],
      }
    case 'function_call':
      return {
        type: 'function_call',
        status: item.status ?? 'completed',
        ...(typeof item.id === 'string' ? { id: item.id } : {}),
        name: item.name,
        arguments: item.arguments ?? '',
        call_id: item.call_id,
      }
    case 'custom_tool_call':
      return {
        type: 'custom_tool_call',
        status: item.status ?? 'completed',
        ...(typeof item.id === 'string' ? { id: item.id } : {}),
        name: item.name,
        input: item.input ?? '',
        call_id: item.call_id,
      }
    case 'tool_search_call':
      return {
        type: 'tool_search_call',
        status: item.status ?? 'completed',
        ...(typeof item.id === 'string' ? { id: item.id } : {}),
        ...(typeof item.call_id === 'string' ? { call_id: item.call_id } : {}),
        execution: item.execution ?? 'client',
        arguments: item.arguments ?? {},
      }
    default:
      return undefined
  }
}

function buildRolloutEntries(session, options = {}) {
  const sessionId = String(session?.id ?? session?.header?.id ?? options.sessionId ?? 'hook-session')
  const events = (() => {
    try {
      const value = session?.snapshotEvents?.()
      return Array.isArray(value) ? value : []
    } catch {
      return []
    }
  })()
  const now = Date.now()
  const createdAt = Number.isFinite(Number(events[0]?.time)) ? Number(events[0].time) : now
  const cwd = typeof options.cwd === 'string' && options.cwd.length > 0
    ? options.cwd
    : (typeof session?.header?.cwd === 'string' && session.header.cwd.length > 0 ? session.header.cwd : process.cwd())
  const model = sessionModel(session, options.model)
  const provider = sessionProvider(session)
  const effort = sessionEffort(session)
  const isSubagent = options.isSubagent === true
    || session?.header?.origin === 'subagent'
    || (typeof session?.header?.delegationDepth === 'number' && session.header.delegationDepth > 0)
  const initialContext = buildInitialShadowContext({
    sessionId,
    cwd,
    model,
    policy: options.policy,
    events,
    codexHome: options.codexHome,
    isSubagent,
    isReview: options.isReview === true,
    dshSkills: options.dshSkills,
    pathlessHostSkills: options.pathlessHostSkills,
  })
  const entries = []
  let ordinal = 0
  const push = (timestampMs, type, payload) => {
    entries.push({
      timestamp: iso(timestampMs ?? createdAt),
      ordinal: ordinal++,
      type,
      payload,
    })
  }
  let systemText = ''
  for (const event of events) {
    if (event?.type !== 'system/message') continue
    const text = textParts(event?.data?.message?.content).join('\n')
    if (text.length > 0) {
      systemText = text
      break
    }
  }
  const turnStartEvents = events.filter((event) => event?.type === 'turn/start')
  const initialTurn = turnStartEvents.length > 0
    ? Number(turnStartEvents[0]?.data?.turn) || 1
    : 1
  const initialTurnId = hookTurnIdForSession(sessionId, initialTurn)
  push(createdAt, 'session_meta', {
    account_scoped: true,
    session_id: sessionId,
    id: sessionId,
    timestamp: iso(createdAt),
    cwd,
    runtime_workspace_roots: [cwd],
    originator: 'codex_exec',
    cli_version: '0.179.0',
    source: 'exec',
    thread_source: 'user',
    model_provider: provider,
    base_instructions: { text: systemText },
  })
  let currentTurn = initialTurn
  let currentTurnId = initialTurnId
  let sawTurnStart = false
  let initialContextEmitted = false
  const compactionTurnIds = options.compactionTurnIds !== undefined
    ? (Array.isArray(options.compactionTurnIds) ? options.compactionTurnIds.filter((id) => typeof id === 'string' && id.length > 0) : [])
    : (typeof options.compactionTurnId === 'string' && options.compactionTurnId.length > 0 ? [options.compactionTurnId] : [])
  const emittedCompactionTurnIds = new Set()
  let compactionStartIndex = 0
  const pushCompactionTurnContext = (compactionTurnId, timestampMs) => {
    if (compactionTurnId === undefined || emittedCompactionTurnIds.has(compactionTurnId)) return
    emittedCompactionTurnIds.add(compactionTurnId)
    push(timestampMs, 'turn_context', {
      turn_id: compactionTurnId,
      root_turn_id: compactionTurnId,
      cwd,
      approval_policy: options.permissionMode === 'bypassPermissions' ? 'never' : 'on-request',
      model,
      effort,
    })
  }
  const pushInitialContext = (timestampMs) => {
    if (initialContextEmitted) return
    initialContextEmitted = true
    if (initialContext.developerMessage !== undefined) {
      push(timestampMs, 'response_item', initialContext.developerMessage)
    }
    push(timestampMs, 'response_item', initialContext.envContextUserMessage)
    push(timestampMs, 'world_state', initialContext.worldState)
  }
  const pushTurnStarted = (turn, turnId, timestampMs, initial = false) => {
    push(timestampMs, 'event_msg', {
      type: 'task_started',
      turn_id: turnId,
      root_turn_id: turnId,
      started_at: Math.floor((Number(timestampMs) || Date.now()) / 1000),
      collaboration_mode_kind: 'default',
    })
    if (initial) pushInitialContext(timestampMs)
    push(timestampMs, 'turn_context', {
      turn_id: turnId,
      root_turn_id: turnId,
      cwd,
      approval_policy: options.permissionMode === 'bypassPermissions' ? 'never' : 'on-request',
      model,
      effort,
    })
    push(timestampMs, 'event_msg', {
      type: 'thread_settings_applied',
      thread_id: sessionId,
      thread_settings: { model, model_provider_id: provider, cwd, reasoning_effort: effort },
    })
  }
  let skippedInitialEnvMessage = false
  let compactionSummaryText = undefined
  let compactionCheckpointText = undefined
  let lastTokenUsageRecord = undefined
  let lastAssistantText = null
  let lastEventTime = createdAt
  const callKinds = new Map()
  const emittedCalls = new Set()
  const turnUsage = new Map()
  const responseUsageIndex = new Map()
  const threadUsage = {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
  }

  const emitToolCall = (block, timestampMs, baseId, index) => {
    const mapped = mapAssistantBlock(block, baseId, index)
    if (mapped === undefined) return
    const callId = mapped.call_id
    if (typeof callId === 'string' && emittedCalls.has(callId)) return
    if (typeof callId === 'string') emittedCalls.add(callId)
    if (block?.type === 'tool-call') {
      const kind = isApplyPatch(block.name)
        ? 'apply_patch'
        : isToolSearch(block.name) ? 'tool_search' : String(block.name ?? '')
      callKinds.set(String(block.id ?? ''), kind)
      if (isToolSearch(block.name)) callKinds.set(String(mapped.call_id ?? ''), 'tool_search')
    }
    push(timestampMs, 'response_item', mapped)
  }

  if (turnStartEvents.length === 0) {
    pushTurnStarted(currentTurn, currentTurnId, createdAt, true)
  }
  for (let eventIndex = 0; eventIndex < events.length; eventIndex += 1) {
    const event = events[eventIndex]
    const timestampMs = Number.isFinite(Number(event?.time)) ? Number(event.time) : lastEventTime
    lastEventTime = timestampMs
    if (event?.type === 'system/message' || event?.type === 'developer/message') {
      if (event.type === 'developer/message') {
        const text = textParts(event?.data?.message?.content).join('\n')
        if (text.length > 0) {
          push(timestampMs, 'response_item', {
            type: 'message',
            id: String(event?.data?.message?.id ?? `dev_${event.seq ?? eventIndex}`),
            role: 'developer',
            content: textParts(event?.data?.message?.content).map((part) => ({ type: 'input_text', text: part })),
          })
        }
      }
      continue
    }
    if (event?.type === 'turn/start') {
      const turn = Number(event?.data?.turn) || currentTurn + 1
      currentTurn = turn
      currentTurnId = hookTurnIdForSession(sessionId, turn)
      sawTurnStart = true
      pushTurnStarted(turn, currentTurnId, timestampMs, !initialContextEmitted)
      continue
    }
    if (event?.type === 'user/message') {
      const message = event?.data ?? {}
      const sourceKind = message?.source?.kind
      if (sourceKind === 'codex-skills') continue
      if (sourceKind === 'compact-checkpoint') {
        const text = textParts(message.content).join('\n')
        if (text.length > 0) compactionCheckpointText = text
        continue
      }
      if (sourceKind === 'codex-context' && !skippedInitialEnvMessage) {
        const rawText = textParts(message.content).join('\n')
        if (rawText.startsWith('<environment_context>')) {
          skippedInitialEnvMessage = true
          continue
        }
      }
      const normalizedContent = unwrapAgentMessageContent(message)
      const texts = textParts(normalizedContent)
      const images = contentBlocks(normalizedContent)
        .filter((block) => block?.type === 'image')
        .map(() => ({ type: 'input_image', image_url: '' }))
      if (texts.length === 0 && images.length === 0) continue
      push(timestampMs, 'response_item', {
        type: 'message',
        id: String(message.id ?? `user_${event.seq ?? eventIndex}`),
        role: 'user',
        content: [
          ...texts.map((text) => ({ type: 'input_text', text })),
          ...images,
        ],
      })
      continue
    }
    if (event?.type === 'assistant/message') {
      const message = event?.data?.message ?? {}
      const blocks = contentBlocks(message.content)
      const baseId = String(message.id ?? `assistant_${event.seq ?? eventIndex}`)
      const texts = blocks.filter((block) => block?.type === 'text').map((block) => String(block.text ?? ''))
      let emittedText = false
      for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
        const block = blocks[blockIndex]
        if (block?.type === 'text') {
          if (emittedText) continue
          emittedText = true
          if (texts.length > 0) {
            push(timestampMs, 'response_item', {
              type: 'message',
              status: 'completed',
              id: baseId,
              role: 'assistant',
              content: texts.map((text) => ({ type: 'output_text', text, annotations: [] })),
            })
            lastAssistantText = texts.join('')
          }
          continue
        }
        if (block?.type === 'reasoning') {
          push(timestampMs, 'response_item', mapAssistantBlock(block, baseId, blockIndex))
          continue
        }
        if (block?.type === 'tool-call') {
          emitToolCall(block, timestampMs, baseId, blockIndex)
        }
      }
      const usage = usageObject(event?.data?.usage)
      if (usage !== undefined) {
        const turn = Number(event?.data?.turn) || currentTurn
        const turnId = hookTurnIdForSession(sessionId, turn)
        const responseIds = options.responseIdsByTurn?.get(turn)
        const usageIndex = responseUsageIndex.get(turn) ?? 0
        responseUsageIndex.set(turn, usageIndex + 1)
        const responseId = options.responseId
          ?? (Array.isArray(responseIds)
            ? (responseIds[usageIndex] ?? responseIds.at(-1))
            : undefined)
          ?? null
        const turnTotal = turnUsage.get(turn) ?? {
          input_tokens: 0,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
          total_tokens: 0,
        }
        addUsage(turnTotal, usage)
        addUsage(threadUsage, usage)
        turnUsage.set(turn, turnTotal)
        lastTokenUsageRecord = {
          thread_id: sessionId,
          turn_id: turnId,
          session_id: sessionId,
          root_turn_id: turnId,
          response_id: responseId,
          model,
          usage,
          turn_token_usage: { ...turnTotal },
          thread_token_usage: { ...threadUsage },
        }
        push(timestampMs, 'token_usage_record', lastTokenUsageRecord)
        push(timestampMs, 'event_msg', {
          type: 'token_count',
          info: {
            total_token_usage: { ...threadUsage },
            last_token_usage: usage,
            last_usage_includes_reasoning: false,
          },
          rate_limits: null,
        })
      }
      continue
    }
    if (event?.type === 'tool/call') {
      const callId = String(event?.data?.callId ?? '')
      if (callId.length === 0 || emittedCalls.has(callId)) continue
      const name = String(event?.data?.name ?? '')
      const argumentsText = String(event?.data?.arguments ?? '')
      const pseudoBlock = {
        type: 'tool-call',
        id: callId,
        name,
        arguments: argumentsText,
      }
      emitToolCall(pseudoBlock, timestampMs, `tool_${event.seq ?? eventIndex}`, 0)
      continue
    }
    if (event?.type === 'tool/result') {
      const message = event?.data?.message ?? {}
      const callId = String(message.toolCallId ?? '')
      const output = textParts(message.content).join('\n')
      const kind = callKinds.get(callId)
      if (kind === 'tool_search') {
        push(timestampMs, 'response_item', {
          type: 'tool_search_output',
          id: `out_${event.seq ?? eventIndex}`,
          call_id: callId,
          status: 'completed',
          execution: 'client',
          tools: [],
        })
        continue
      }
      push(timestampMs, 'response_item', {
        type: kind === 'apply_patch' ? 'custom_tool_call_output' : 'function_call_output',
        id: `out_${event.seq ?? eventIndex}`,
        call_id: callId,
        output,
      })
      continue
    }
    if (event?.type === 'turn/end') {
      const turn = Number(event?.data?.turn) || currentTurn
      const turnId = hookTurnIdForSession(sessionId, turn)
      const reason = event?.data?.reason
      const last = event?.data?.lastAgentMessage ?? lastAssistantText
      push(timestampMs, 'event_msg', {
        type: 'task_complete',
        root_turn_id: turnId,
        turn_id: turnId,
        last_agent_message: last ?? null,
        ...(reason?.kind === 'aborted' ? { abort_reason: reason?.reason?.kind ?? 'user' } : {}),
      })
      continue
    }
    if (event?.type === 'compaction/summary') {
      const summary = textParts(event?.data?.summary).join('\n')
      if (summary.length > 0) compactionSummaryText = summary
      continue
    }
    if (event?.type === 'compaction/start') {
      const compactionTurnId = compactionTurnIds[compactionStartIndex] ?? compactionTurnIds.at(-1)
      compactionStartIndex += 1
      pushCompactionTurnContext(compactionTurnId, timestampMs)
      continue
    }
    if (event?.type === 'compaction/end') {
      if (event?.data?.error === undefined) {
        push(timestampMs, 'compacted', buildCompactedRecord({
          message: compactionCheckpointText ?? compactionSummaryText ?? '',
          latestTokenUsageRecord: lastTokenUsageRecord,
        }))
      }
      compactionSummaryText = undefined
      compactionCheckpointText = undefined
      continue
    }
  }
  for (const compactionTurnId of compactionTurnIds) {
    // PreCompact snapshots happen before DSH appends compaction/start.
    pushCompactionTurnContext(compactionTurnId, now)
  }
  const pendingItems = Array.isArray(options.pendingResponseItems) ? options.pendingResponseItems : []
  for (const item of pendingItems) {
    const mapped = mapPendingResponseItem(item)
    if (mapped === undefined) continue
    if (mapped.type === 'function_call' || mapped.type === 'custom_tool_call') {
      const callId = String(mapped.call_id ?? '')
      if (callId.length > 0) {
        if (emittedCalls.has(callId)) continue
        emittedCalls.add(callId)
        callKinds.set(callId, mapped.name === 'apply_patch' ? 'apply_patch' : String(mapped.name ?? ''))
      }
    }
    push(now, 'response_item', mapped)
  }
  // Re-number ordinals after inserting synthetic environment context.
  for (let index = 0; index < entries.length; index += 1) entries[index].ordinal = index
  return entries
}

/**
 * Materialize/update a private official-shaped rollout JSONL shadow file for
 * a DSH session and return its absolute path.
 */
export function ensureShadowTranscript(session, options = {}) {
  const sessionId = String(session?.id ?? session?.header?.id ?? options.sessionId ?? 'hook-session')
  const root = hookOutputRoot(options)
  const key = `${root}|${sessionId}`
  let state = shadowStates.get(key)
  if (state === undefined) {
    let createdAt = Date.now()
    try {
      const events = session?.snapshotEvents?.() ?? []
      if (Number.isFinite(Number(events[0]?.time))) createdAt = Number(events[0].time)
    } catch {
      // use now
    }
    state = { path: rolloutPath(root, sessionId, createdAt), createdAt, responseIdsByTurn: new Map() }
    shadowStates.set(key, state)
    while (shadowStates.size > MAX_SHADOW_STATES) {
      const oldest = shadowStates.keys().next().value
      if (oldest === undefined) break
      shadowStates.delete(oldest)
    }
  }
  if (typeof options.compactionTurnId === 'string' && options.compactionTurnId.length > 0) {
    if (state.compactionTurnIds === undefined) state.compactionTurnIds = []
    if (state.compactionTurnIds.at(-1) !== options.compactionTurnId) {
      state.compactionTurnIds.push(options.compactionTurnId)
    }
  }
  if (typeof options.responseId === 'string' && options.responseId.length > 0) {
    const turn = currentTurnNumber(session)
    let list = state.responseIdsByTurn.get(turn)
    if (list === undefined) {
      list = []
      state.responseIdsByTurn.set(turn, list)
    }
    if (list.at(-1) !== options.responseId) list.push(options.responseId)
  }
  const entries = buildRolloutEntries(session, {
    ...options,
    ...(state.compactionTurnIds === undefined ? {} : { compactionTurnIds: state.compactionTurnIds }),
    responseIdsByTurn: state.responseIdsByTurn,
  })
  const content = `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`
  try {
    mkdirSync(dirname(state.path), { recursive: true, mode: 0o700 })
    writeFileSync(state.path, content, { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(state.path, 0o600) } catch { /* best effort */ }
  } catch {
    // The hook still gets a path; if creation failed, remove the stale entry.
    if (!existsSync(state.path)) {
      shadowStates.delete(key)
      return state.path
    }
  }
  return state.path
}

export function forgetShadowTranscript(sessionId, options = {}) {
  const id = String(sessionId ?? '')
  if (options && Object.keys(options).length > 0) {
    const key = `${hookOutputRoot(options)}|${id}`
    shadowStates.delete(key)
    return
  }
  for (const key of [...shadowStates.keys()]) {
    if (key.endsWith(`|${id}`)) shadowStates.delete(key)
  }
}

export function disposeShadowTranscripts() {
  for (const state of shadowStates.values()) {
    try { rmSync(state.path, { force: true }) } catch { /* best effort */ }
  }
  shadowStates.clear()
  turnIdOverrides.clear()
  standaloneCompactionTurnIds.clear()
}

export function shadowTranscriptPathFor(session, options = {}) {
  const sessionId = String(session?.id ?? session?.header?.id ?? options.sessionId ?? 'hook-session')
  const root = hookOutputRoot(options)
  const key = `${root}|${sessionId}`
  const state = shadowStates.get(key)
  if (state !== undefined) return state.path
  let createdAt = Date.now()
  try {
    const events = session?.snapshotEvents?.() ?? []
    if (Number.isFinite(Number(events[0]?.time))) createdAt = Number(events[0].time)
  } catch {
    // use now
  }
  return rolloutPath(root, sessionId, createdAt)
}

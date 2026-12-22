// Canonicalization for differential Codex request-body and header comparisons.
//
// Only opaque identifiers, timestamps, runtime tool-output values, and
// multi-agent opaque JSON fields are normalized. Identifier shapes and derived
// window relationships are validated before substitution, and placeholder
// state (session/thread IDs and generated item IDs) is shared across every
// request in one scenario side so cross-request identity cannot be lost.

const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const UUID_RE = new RegExp(`^${UUID_PATTERN}$`, 'i')
const SESSION_ID_RE = new RegExp(`^(?:codex-)?${UUID_PATTERN}$`, 'i')
const SESSION_WINDOW_RE = new RegExp(`^(?:codex-)?${UUID_PATTERN}:\\d+$`, 'i')
const GENERATED_ITEM_ID_RE = new RegExp(`^(msg|at|fc|fco|ctc|ctco|tsc|tso|amsg)_(${UUID_PATTERN})$`, 'i')
const TOOL_OUTPUT_ITEM_TYPES = new Set(['function_call_output', 'custom_tool_call_output'])
const GOAL_TOOL_NAMES = new Set(['get_goal', 'create_goal', 'update_goal'])
const MULTI_AGENT_TOOL_NAMES = new Set([
  'spawn_agent', 'send_input', 'wait_agent', 'close_agent', 'resume_agent',
  'send_message', 'followup_task', 'interrupt_agent', 'list_agents',
])

function failCanonicalize(side, message) {
  throw new Error(`canonicalize${side ? ` (${side})` : ''}: ${message}`)
}

function assertOptionalString(value, regex, label, side) {
  if (value === undefined) return
  if (typeof value !== 'string' || !regex.test(value)) {
    failCanonicalize(side, `${label} has invalid shape: ${JSON.stringify(value)}`)
  }
}

export function createCanonicalState() {
  return {
    placeholders: new Map(),
    itemIds: new Map(),
    sessions: new Map(),
  }
}

function asState(input) {
  if (input instanceof Map) return { placeholders: input, itemIds: new Map(), sessions: new Map() }
  if (input && input.placeholders instanceof Map) {
    if (!(input.itemIds instanceof Map)) input.itemIds = new Map()
    if (!(input.sessions instanceof Map)) input.sessions = new Map()
    return input
  }
  return createCanonicalState()
}

export function placeholderFor(value, placeholders) {
  if (!(placeholders instanceof Map)) {
    throw new Error('placeholderFor requires a Map')
  }
  if (typeof value !== 'string') {
    throw new Error(`placeholderFor expects a string, got ${JSON.stringify(value)}`)
  }
  if (!placeholders.has(value)) placeholders.set(value, `<id:${placeholders.size + 1}>`)
  return placeholders.get(value)
}

function validateWindowId(meta, side) {
  if (meta.window_number !== undefined && (!Number.isInteger(meta.window_number) || meta.window_number < 0)) {
    failCanonicalize(side, `client_metadata.x-codex-turn-metadata.window_number must be a non-negative integer: ${JSON.stringify(meta.window_number)}`)
  }
  if (meta.window_id === undefined) return
  if (typeof meta.window_id !== 'string' || !SESSION_WINDOW_RE.test(meta.window_id)) {
    failCanonicalize(side, `client_metadata.x-codex-turn-metadata.window_id has invalid shape: ${JSON.stringify(meta.window_id)}`)
  }
  if (typeof meta.thread_id === 'string') {
    const prefix = `${meta.thread_id}:`
    if (!meta.window_id.startsWith(prefix)) {
      failCanonicalize(side, `window_id ${JSON.stringify(meta.window_id)} must be derived from thread_id ${JSON.stringify(meta.thread_id)}`)
    }
    const suffix = meta.window_id.slice(prefix.length)
    if (!/^\d+$/.test(suffix)) {
      failCanonicalize(side, `window_id suffix must be a non-negative integer: ${JSON.stringify(meta.window_id)}`)
    }
    if (meta.window_number !== undefined && Number(suffix) !== meta.window_number) {
      failCanonicalize(side, `window_id ${JSON.stringify(meta.window_id)} does not match window_number ${meta.window_number}`)
    }
  }
}

function validateMeta(meta, side) {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) {
    failCanonicalize(side, 'client_metadata.x-codex-turn-metadata must be a JSON object')
  }
  assertOptionalString(meta.installation_id, UUID_RE, 'client_metadata.x-codex-turn-metadata.installation_id', side)
  assertOptionalString(meta.session_id, SESSION_ID_RE, 'client_metadata.x-codex-turn-metadata.session_id', side)
  assertOptionalString(meta.thread_id, SESSION_ID_RE, 'client_metadata.x-codex-turn-metadata.thread_id', side)
  assertOptionalString(meta.turn_id, UUID_RE, 'client_metadata.x-codex-turn-metadata.turn_id', side)
  assertOptionalString(meta.root_turn_id, UUID_RE, 'client_metadata.x-codex-turn-metadata.root_turn_id', side)
  assertOptionalString(meta.context_window_id, UUID_RE, 'client_metadata.x-codex-turn-metadata.context_window_id', side)
  assertOptionalString(meta.parent_thread_id, SESSION_ID_RE, 'client_metadata.x-codex-turn-metadata.parent_thread_id', side)
  assertOptionalString(meta.parent_turn_id, UUID_RE, 'client_metadata.x-codex-turn-metadata.parent_turn_id', side)
  validateWindowId(meta, side)
  if (meta.turn_started_at_unix_ms !== undefined) {
    if (typeof meta.turn_started_at_unix_ms !== 'number' || !Number.isFinite(meta.turn_started_at_unix_ms)) {
      failCanonicalize(side, `client_metadata.x-codex-turn-metadata.turn_started_at_unix_ms must be a finite number: ${JSON.stringify(meta.turn_started_at_unix_ms)}`)
    }
  }
}

export function canonicalizeTurnMetadata(meta, stateInput, options = {}) {
  const side = typeof options.side === 'string' ? options.side : undefined
  const state = asState(stateInput)
  validateMeta(meta, side)
  for (const key of ['session_id', 'thread_id', 'turn_id', 'window_id', 'context_window_id', 'root_turn_id', 'parent_thread_id', 'parent_turn_id']) {
    if (typeof meta[key] === 'string') meta[key] = placeholderFor(meta[key], state.placeholders)
  }
  if (meta.turn_started_at_unix_ms !== undefined) meta.turn_started_at_unix_ms = '<ms>'
  if (typeof options.historyInitialization === 'function' && typeof meta.history_initialization === 'string') {
    const mapped = options.historyInitialization(meta.history_initialization)
    if (mapped !== undefined) meta.history_initialization = mapped
  }
  return meta
}

export function normalizeMultiAgentJson(value, state, options = {}) {
  const placeholders = state.placeholders
  if (Array.isArray(value)) return value.map((entry) => normalizeMultiAgentJson(entry, state, options))
  if (value === null || typeof value !== 'object') return value
  const out = {}
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'agent_id' && typeof entry === 'string') {
      out[key] = placeholderFor(entry, placeholders)
      continue
    }
    if (key === 'agent_path' && typeof entry === 'string') {
      out[key] = placeholderFor(entry, placeholders)
      continue
    }
    if (key === 'nickname' && typeof entry === 'string') {
      out[key] = options.preserveNickname === true ? entry : '<nickname>'
      continue
    }
    if (key === 'submission_id' && typeof entry === 'string') {
      out[key] = '<submission_id>'
      continue
    }
    if (key === 'targets' && Array.isArray(entry)) {
      out[key] = entry.map((target) => typeof target === 'string' ? placeholderFor(target, placeholders) : target)
      continue
    }
    if (options.agentTargets === true && (key === 'target' || key === 'id') && typeof entry === 'string') {
      out[key] = placeholderFor(entry, placeholders)
      continue
    }
    if (key === 'status' && entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
      const status = {}
      for (const [id, statusValue] of Object.entries(entry)) {
        status[placeholderFor(id, placeholders)] = normalizeMultiAgentJson(statusValue, state, options)
      }
      out[key] = status
      continue
    }
    out[key] = normalizeMultiAgentJson(entry, state, options)
  }
  return out
}

export function normalizeGoalOutput(output, state) {
  if (typeof output !== 'string') return output
  try {
    const parsed = JSON.parse(output)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return output
    const goal = parsed.goal
    if (goal !== null && typeof goal === 'object' && !Array.isArray(goal)) {
      if (typeof goal.threadId === 'string') goal.threadId = placeholderFor(goal.threadId, state.placeholders)
      if (typeof goal.createdAt === 'number') goal.createdAt = '<seconds>'
      if (typeof goal.updatedAt === 'number') goal.updatedAt = '<seconds>'
    }
    return JSON.stringify(parsed)
  } catch {
    return output
  }
}

export function normalizeMultiAgentOutput(output, state, options = {}) {
  if (typeof output !== 'string') return output
  const notification = /^<subagent_notification>\n([\s\S]*)\n<\/subagent_notification>$/.exec(output)
  if (notification !== null) {
    try {
      const parsed = JSON.parse(notification[1])
      return `<subagent_notification>\n${JSON.stringify(normalizeMultiAgentJson(parsed, state, options))}\n</subagent_notification>`
    } catch { /* leave malformed */ }
  }
  const trimmed = output.trimStart()
  if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && output.length < 200000) {
    try {
      const parsed = JSON.parse(output)
      return JSON.stringify(normalizeMultiAgentJson(parsed, state, options))
    } catch { /* plain text output */ }
  }
  return output
}

function mapGeneratedItemId(value, state, side, opaque = false) {
  const match = GENERATED_ITEM_ID_RE.exec(value)
  if (match === null) return value
  const prefix = match[1]
  if (opaque) return `${prefix}_<id>`
  const key = `${prefix.toLowerCase()}:${match[2].toLowerCase()}`
  if (!state.itemIds.has(key)) {
    state.itemIds.set(key, `${prefix}_<id:${state.itemIds.size + 1}>`)
  }
  return state.itemIds.get(key)
}

function normalizeCommandSessionsText(value, sessionMap) {
  const sessionToken = (digits) => {
    const id = Number(digits)
    return sessionMap.has(id) ? sessionMap.get(id) : digits
  }
  return value.replace(/<command_sessions>([\s\S]*?)<\/command_sessions>/g, (_match, body) => {
    const parts = body.split(' | ').map((segment) => {
      // Preserve the omitted-session count so count regressions remain visible.
      if (/^\d+ omitted$/.test(segment) || segment === 'none') return segment
      for (const prefix of ['running ', 'exited; poll to collect ']) {
        if (!segment.startsWith(prefix)) continue
        const tokens = segment.slice(prefix.length).split(' ').filter(Boolean).map((token) => /^\d+$/.test(token) ? sessionToken(token) : token)
        // Numeric session ordering is nondeterministic across runs because the
        // official IDs are random; assertRuntimeFormats verifies numeric
        // ascending order on raw bodies, and canonical comparison sorts tokens.
        tokens.sort()
        return `${prefix}${tokens.join(' ')}`
      }
      return segment
    })
    return `<command_sessions>${parts.join(' | ')}</command_sessions>`
  })
}

function normalizeRuntimeText(value, sessionMap, placeholders) {
  let normalized = value
    .replace(/Chunk ID: [0-9a-f]+/g, 'Chunk ID: <chunk>')
    .replace(/Wall time: [0-9.]+ seconds/g, 'Wall time: <seconds> seconds')
    .replace(/Wall time [0-9.]+ seconds/g, 'Wall time <seconds> seconds')
    .replace(/aborted by user after [0-9.]+s/g, 'aborted by user after <seconds>s')
    .replace(/CODEX_THREAD_ID=([^\s|"\\]+)/g, (_match, id) => `CODEX_THREAD_ID=${placeholders.get(id) ?? id}`)
    .replace(/CODEX_SESSION_ID=([^\s|"\\]+)/g, (_match, id) => `CODEX_SESSION_ID=${placeholders.get(id) ?? id}`)
    .replace(/Process running with session ID (\d+)/g, (_match, id) => {
      const numeric = Number(id)
      return `Process running with session ID ${sessionMap.has(numeric) ? sessionMap.get(numeric) : id}`
    })
    .replace(/write_stdin failed: Unknown process id (\d+)/g, (match, id) => (
      sessionMap.has(Number(id)) ? `write_stdin failed: Unknown process id ${sessionMap.get(Number(id))}` : match
    ))
  normalized = normalizeCommandSessionsText(normalized, sessionMap)
  // Official session/thread ids are 36-char UUIDs while DSH uses its own
  // session-id shape, so a probe that prints them can legitimately report a
  // different raw token count. Only relax the count when those ids appear.
  if (/CODEX_(?:THREAD|SESSION)_ID=/.test(value)) {
    normalized = normalized.replace(/Original token count: \d+/g, 'Original token count: <tokens>')
  }
  return normalized
}

function normalizeContextWindowText(text, placeholders) {
  if (typeof text !== 'string') return text
  if (!text.includes('<context_window>') && !text.includes('First context window id:')
    && !text.includes('Current context window id:')) {
    return text
  }
  return text.replace(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
    (value) => placeholderFor(value, placeholders),
  )
}

function normalizeContent(content, sessionMap, placeholders) {
  if (!Array.isArray(content)) return
  for (const part of content) {
    if (part && typeof part.text === 'string') {
      let text = normalizeCommandSessionsText(part.text, sessionMap)
      text = normalizeContextWindowText(text, placeholders)
      if (text.includes('<environment_context>')) {
        // Both CLIs derive the prompt date from the wall clock; a long parity
        // run crossing midnight must not turn that runtime value into a diff.
        // Only the exact YYYY-MM-DD shape inside environment_context is
        // normalized; malformed or unexpected dates remain visible.
        text = text.replace(/<current_date>\d{4}-\d{2}-\d{2}<\/current_date>/g, '<current_date><date></date></current_date>')
      }
      part.text = text
    }
  }
}

export function canonicalize(body, options = {}, stateInput = undefined) {
  const side = typeof options.side === 'string' ? options.side : undefined
  const state = asState(options.state ?? stateInput)
  const placeholders = state.placeholders
  const sessionMap = state.sessions
  // Multi-agent child threads allocate fresh item ids per request and can
  // reuse opaque message ids across injected context; those scenarios retain
  // the legacy prefix-only opaque item-id normalization while still sharing
  // session/thread placeholders across requests.
  const opaqueItemIds = options.opaqueItemIds === true
  const multiAgentOptions = options.preserveNickname === true ? { preserveNickname: true } : {}
  const itemState = state
  const clone = JSON.parse(JSON.stringify(body))

  // IDs are opaque, but their references must correlate across requests in a
  // run (multi-agent parent/child/tool-result traffic shares thread ids).
  // installation_id is shared through the same CODEX_HOME and compared verbatim.
  if (typeof clone.prompt_cache_key === 'string') {
    assertOptionalString(clone.prompt_cache_key, SESSION_ID_RE, 'prompt_cache_key', side)
    clone.prompt_cache_key = placeholderFor(clone.prompt_cache_key, placeholders)
  }
  const cm = clone.client_metadata
  if (cm && typeof cm === 'object') {
    assertOptionalString(cm.session_id, SESSION_ID_RE, 'client_metadata.session_id', side)
    assertOptionalString(cm.thread_id, SESSION_ID_RE, 'client_metadata.thread_id', side)
    assertOptionalString(cm.turn_id, UUID_RE, 'client_metadata.turn_id', side)
    assertOptionalString(cm.root_turn_id, UUID_RE, 'client_metadata.root_turn_id', side)
    assertOptionalString(cm['x-codex-installation-id'], UUID_RE, 'client_metadata.x-codex-installation-id', side)
    assertOptionalString(cm['x-codex-window-id'], SESSION_WINDOW_RE, 'client_metadata.x-codex-window-id', side)
    assertOptionalString(cm['x-codex-parent-thread-id'], SESSION_ID_RE, 'client_metadata.x-codex-parent-thread-id', side)
    assertOptionalString(cm.parent_turn_id, UUID_RE, 'client_metadata.parent_turn_id', side)

    const metaText = cm['x-codex-turn-metadata']
    let meta
    if (typeof metaText === 'string') {
      try {
        meta = JSON.parse(metaText)
      } catch (error) {
        failCanonicalize(side, `client_metadata.x-codex-turn-metadata is not valid JSON: ${error?.message ?? error}`)
      }
      if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) {
        failCanonicalize(side, 'client_metadata.x-codex-turn-metadata must be a JSON object')
      }
      if (meta.window_id !== undefined && typeof cm['x-codex-window-id'] === 'string' && cm['x-codex-window-id'] !== meta.window_id) {
        failCanonicalize(side, `client_metadata.x-codex-window-id ${JSON.stringify(cm['x-codex-window-id'])} does not match turn metadata window_id ${JSON.stringify(meta.window_id)}`)
      }
    }
    for (const key of ['session_id', 'thread_id', 'x-codex-window-id', 'root_turn_id', 'turn_id', 'x-codex-parent-thread-id', 'parent_turn_id']) {
      if (typeof cm[key] === 'string') cm[key] = placeholderFor(cm[key], placeholders)
    }
    if (meta !== undefined) {
      cm['x-codex-turn-metadata'] = canonicalizeTurnMetadata(meta, state, { side, historyInitialization: options.historyInitialization })
    }
  }

  if (Array.isArray(clone.input)) {
    // Dynamic unified-exec session IDs are random per run; register them in
    // creation order from tool outputs before normalizing references/calls.
    for (const item of clone.input) {
      if (!item || typeof item !== 'object') continue
      const texts = []
      if (typeof item.output === 'string') texts.push(item.output)
      if (Array.isArray(item.output)) {
        for (const part of item.output) {
          if (part && typeof part.text === 'string') texts.push(part.text)
        }
      }
      if (Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part && typeof part.text === 'string') texts.push(part.text)
        }
      }
      for (const text of texts) {
        for (const match of text.matchAll(/Process running with session ID (\d+)/g)) {
          const id = Number(match[1])
          if (!sessionMap.has(id)) sessionMap.set(id, `<session:${sessionMap.size + 1}>`)
        }
      }
    }
    const callNames = new Map()
    for (const item of clone.input) {
      if (item && typeof item.id === 'string') item.id = mapGeneratedItemId(item.id, itemState, side, opaqueItemIds)
      if (item && (item.type === 'function_call' || item.type === 'custom_tool_call' || item.type === 'tool_search_call')) {
        const callName = typeof item.name === 'string' ? item.name : undefined
        if (typeof item.call_id === 'string' && callName !== undefined) callNames.set(item.call_id, callName)
        if (item.type === 'function_call' && typeof item.arguments === 'string' && callName !== undefined && MULTI_AGENT_TOOL_NAMES.has(callName)) {
          try {
            item.arguments = JSON.stringify(normalizeMultiAgentJson(JSON.parse(item.arguments), state, { agentTargets: true }))
          } catch { /* leave malformed arguments */ }
        }
      }
      if (item && typeof item.output === 'string') {
        const callName = typeof item.call_id === 'string' ? callNames.get(item.call_id) : undefined
        if (callName !== undefined && GOAL_TOOL_NAMES.has(callName)) {
          item.output = normalizeGoalOutput(item.output, state)
        } else if (callName !== undefined && MULTI_AGENT_TOOL_NAMES.has(callName)) {
          item.output = normalizeMultiAgentOutput(item.output, state, multiAgentOptions)
        } else if (TOOL_OUTPUT_ITEM_TYPES.has(item.type)) {
          item.output = normalizeRuntimeText(item.output, sessionMap, placeholders)
          if (item.output.includes('<subagent_notification>')) item.output = normalizeMultiAgentOutput(item.output, state, multiAgentOptions)
        } else if (item.output.includes('<subagent_notification>')) {
          item.output = normalizeMultiAgentOutput(item.output, state, multiAgentOptions)
        }
      }
      if (item && typeof item.output === 'string' && item.output.includes('First context window id:')) {
        item.output = normalizeContextWindowText(item.output, placeholders)
      }
      if (item && Array.isArray(item.output) && TOOL_OUTPUT_ITEM_TYPES.has(item.type)) {
        for (const part of item.output) {
          if (part && typeof part.text === 'string') part.text = normalizeRuntimeText(part.text, sessionMap, placeholders)
        }
      }
      if (item && item.content !== undefined) normalizeContent(item.content, sessionMap, placeholders)
      if (item && typeof item.arguments === 'string') {
        try {
          const parsed = JSON.parse(item.arguments)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            && typeof parsed.session_id === 'number' && sessionMap.has(parsed.session_id)) {
            parsed.session_id = sessionMap.get(parsed.session_id)
            item.arguments = JSON.stringify(parsed)
          }
        } catch {
          // Leave malformed or non-JSON arguments for the diff.
        }
      }
      if (item && item.role === 'user' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part && typeof part.text === 'string' && part.text.includes('<subagent_notification>')) {
            part.text = normalizeMultiAgentOutput(part.text, state, multiAgentOptions)
          }
        }
      }
    }
  }
  return clone
}

export function diffValues(a, b, path, out) {
  if (a === b) return
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    if (a !== b) out.push({ path, golden: a, actual: b })
    return
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) { out.push({ path, golden: a, actual: b }); return }
    if (a.length !== b.length) out.push({ path: `${path}.length`, golden: a.length, actual: b.length })
    const n = Math.max(a.length, b.length)
    for (let i = 0; i < n; i += 1) diffValues(a[i], b[i], `${path}[${i}]`, out)
    return
  }
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const key of keys) diffValues(a[key], b[key], path ? `${path}.${key}` : key, out)
}

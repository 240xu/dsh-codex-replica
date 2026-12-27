// Shared state for parallel tool-call batches.
//
// DSH runs an assistant step's concurrency-safe tool calls through a rolling
// pool: it dispatches every tool body concurrently, then commits results and
// runs `tools/post-execute` strictly in model order. The first PostToolUse hook
// therefore fires while sibling bodies may still be running, yet the shadow
// transcript expected by Codex already lists every completed item in the
// batch (without function_call_output rows until the durable results exist).
//
// The tool wrappers registered in tools.js record each successful result here
// as soon as its body settles. hooks.js waits (bounded) for the rest of the
// parallel group before materialising the PostToolUse snapshot. Any failure,
// cancellation, timeout, or unclassifiable group falls back to the single
// current result so hooks never deadlock.

export const DEFAULT_TOOL_BATCH_WAIT_TIMEOUT_MS = 30_000
const DEFAULT_BATCH_TTL_MS = 60_000
const DEFAULT_MAX_BATCH_STATES = 128

const coordinators = new WeakMap()

export function toolBatchCoordinatorFor(ctx, options = {}) {
  if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')) {
    return new ToolBatchCoordinator(options)
  }
  let coordinator = coordinators.get(ctx)
  if (coordinator === undefined) {
    coordinator = new ToolBatchCoordinator(options)
    coordinators.set(ctx, coordinator)
  }
  return coordinator
}

function parseArguments(raw) {
  if (raw === undefined || raw === null || raw === '') return {}
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

function textFromRenderedContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  return content
    .filter((part) => part?.type === 'text')
    .map((part) => String(part?.text ?? ''))
    .join('')
}

function outputTextFor(definitions, definition, args, value) {
  for (const candidate of [definition, ...definitions]) {
    const render = candidate?.output?.render
    if (typeof render !== 'function') continue
    try {
      const rendered = render(args, value)
      const text = textFromRenderedContent(rendered)
      if (text !== undefined) return text
    } catch {
      // Try the next candidate; callers fall back to a plain string value.
    }
  }
  return typeof value === 'string' ? value : JSON.stringify(value ?? null)
}

function assistantToolBlocks(event) {
  if (event?.type !== 'assistant/message') return undefined
  const content = event?.data?.message?.content
  if (!Array.isArray(content)) return []
  return content.filter((block) => block?.type === 'tool-call')
}

function batchEventKey(event, callIds) {
  if (typeof event?.seq === 'number') return `seq:${event.seq}`
  if (typeof event?.seq === 'string' && event.seq.length > 0) return `seq:${event.seq}`
  if (typeof event?.time === 'number') return `time:${event.time}`
  const turn = event?.data?.turn
  const step = event?.data?.step
  if (turn !== undefined || step !== undefined) return `step:${String(turn ?? '')}:${String(step ?? '')}`
  return `calls:${callIds.join(',')}`
}

export class ToolBatchCoordinator {
  constructor(options = {}) {
    this.waitTimeoutMs = Number.isFinite(Number(options.waitTimeoutMs))
      ? Math.max(0, Number(options.waitTimeoutMs))
      : DEFAULT_TOOL_BATCH_WAIT_TIMEOUT_MS
    this.batchTtlMs = Number.isFinite(Number(options.batchTtlMs))
      ? Math.max(0, Number(options.batchTtlMs))
      : DEFAULT_BATCH_TTL_MS
    this.maxBatchStates = Number.isFinite(Number(options.maxBatchStates))
      ? Math.max(1, Math.trunc(Number(options.maxBatchStates)))
      : DEFAULT_MAX_BATCH_STATES
    /** @type {Map<string, { original: any, wrapped: any }>} */
    this.definitions = new Map()
    /** @type {Map<string, any>} */
    this.batches = new Map()
    this.toolResolver = undefined
  }

  setToolResolver(resolver) {
    this.toolResolver = typeof resolver === 'function' ? resolver : undefined
  }

  registerDefinition(definition, wrapped = definition) {
    const name = definition?.name
    if (typeof name !== 'string' || name.length === 0) return
    this.definitions.set(name, { original: definition, wrapped })
  }

  dispose() {
    this.batches.clear()
  }

  prune(now = Date.now()) {
    for (const [key, state] of this.batches) {
      if (this.batchTtlMs <= 0 || now - state.lastUsed > this.batchTtlMs) {
        this.batches.delete(key)
      }
    }
    while (this.batches.size > this.maxBatchStates) {
      const oldest = this.batches.keys().next().value
      if (oldest === undefined) break
      this.batches.delete(oldest)
    }
  }

  visibleToolMap(exec) {
    if (this.toolResolver === undefined) return undefined
    try {
      const tools = this.toolResolver(exec?.agent)
      if (!Array.isArray(tools)) return undefined
      const map = new Map()
      for (const tool of tools) {
        if (typeof tool?.name === 'string' && tool.name.length > 0) map.set(tool.name, tool)
      }
      return map
    } catch {
      return undefined
    }
  }

  classifyBlock(block, visibleMap) {
    const name = typeof block?.name === 'string' ? block.name : ''
    const registration = this.definitions.get(name)
    if (visibleMap === undefined) {
      if (registration === undefined) return { known: false, wrapped: false, parallel: false }
      const parallel = typeof registration.original?.isConcurrencySafe === 'function'
        && (() => {
          try {
            return registration.original.isConcurrencySafe(parseArguments(block?.arguments)) === true
          } catch {
            return false
          }
        })()
      return { known: true, wrapped: true, parallel }
    }
    const visible = visibleMap.get(name)
    if (visible === undefined) return { known: false, wrapped: false, parallel: false }
    let parallel = false
    try {
      parallel = typeof visible.isConcurrencySafe === 'function'
        && visible.isConcurrencySafe(parseArguments(block?.arguments)) === true
    } catch {
      parallel = false
    }
    const wrapped = registration !== undefined
      && (visible === registration.wrapped || visible === registration.original)
    return { known: true, wrapped, parallel }
  }

  findGroup(exec) {
    const callId = exec?.callId === undefined || exec?.callId === null ? '' : String(exec.callId)
    if (callId.length === 0) return undefined
    const session = exec?.agent?.session
    if (session === undefined || typeof session.snapshotEvents !== 'function') return undefined
    let events
    try {
      events = session.snapshotEvents()
    } catch {
      return undefined
    }
    if (!Array.isArray(events)) return undefined
    let event
    let blocks
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const candidate = assistantToolBlocks(events[index])
      if (candidate === undefined) continue
      if (candidate.some((block) => String(block?.id ?? '') === callId)) {
        event = events[index]
        blocks = candidate
        break
      }
    }
    if (event === undefined || blocks === undefined) return undefined
    const currentIndex = blocks.findIndex((block) => String(block?.id ?? '') === callId)
    if (currentIndex < 0) return undefined
    const visibleMap = this.visibleToolMap(exec)
    const resolved = blocks.map((block) => this.classifyBlock(block, visibleMap))
    const current = resolved[currentIndex]
    if (!current.known || !current.parallel || !current.wrapped) return undefined
    let start = currentIndex
    let end = currentIndex
    while (start > 0 && resolved[start - 1].known && resolved[start - 1].parallel) start -= 1
    while (end + 1 < blocks.length && resolved[end + 1].known && resolved[end + 1].parallel) end += 1
    // Unknown adjacent calls may belong to DSH's larger parallel group; fail
    // closed instead of guessing whether they are exclusive.
    if (start > 0 && !resolved[start - 1].known) return undefined
    if (end + 1 < blocks.length && !resolved[end + 1].known) return undefined
    const group = blocks.slice(start, end + 1)
    const groupResolved = resolved.slice(start, end + 1)
    if (group.length <= 1) return undefined
    const callIds = []
    for (let index = 0; index < group.length; index += 1) {
      const entry = groupResolved[index]
      const id = String(group[index]?.id ?? '')
      if (!entry.known || !entry.parallel || !entry.wrapped || id.length === 0) return undefined
      if (callIds.includes(id)) return undefined
      callIds.push(id)
    }
    const sessionKey = String(session.id ?? session.header?.id ?? exec?.agent?.id ?? '')
    return {
      key: `${sessionKey}\0${batchEventKey(event, callIds)}\0${callIds.join('\0')}`,
      callIds,
    }
  }

  ensureBatch(group, now = Date.now()) {
    this.prune(now)
    let state = this.batches.get(group.key)
    if (state === undefined) {
      state = {
        key: group.key,
        callIds: [...group.callIds],
        started: new Set(),
        entries: new Map(),
        failed: new Set(),
        waiters: new Set(),
        createdAt: now,
        lastUsed: now,
      }
      this.batches.set(group.key, state)
    }
    return state
  }

  notify(state) {
    state.lastUsed = Date.now()
    const completed = state.callIds.every((id) => !state.started.has(id) || state.entries.has(id))
    if (!completed && state.failed.size === 0) return
    for (const wake of [...state.waiters]) {
      try { wake() } catch { /* waiter cleanup is best effort */ }
    }
  }

  beginExecution(definition, args, exec) {
    let group
    try {
      group = this.findGroup(exec)
    } catch {
      return undefined
    }
    if (group === undefined) return undefined
    const state = this.ensureBatch(group)
    const callId = String(exec?.callId ?? '')
    if (callId.length === 0) return undefined
    state.started.add(callId)
    let settled = false
    const complete = (value) => {
      if (settled) return
      settled = true
      try {
        const registration = this.definitions.get(definition?.name)
        const definitions = registration === undefined ? [] : [registration.original]
        const originalArgs = exec?.arguments ?? args
        const output = outputTextFor(definitions, definition, originalArgs, value)
        state.entries.set(callId, {
          callId,
          name: String(definition?.name ?? exec?.name ?? ''),
          arguments: originalArgs,
          output,
        })
        state.failed.delete(callId)
      } catch {
        state.failed.add(callId)
      }
      this.notify(state)
    }
    const fail = () => {
      if (settled) return
      settled = true
      state.entries.delete(callId)
      state.failed.add(callId)
      this.notify(state)
    }
    return { complete, fail }
  }

  orderedResults(state) {
    const results = []
    for (const callId of state.callIds) {
      if (!state.started.has(callId)) continue
      const entry = state.entries.get(callId)
      if (entry === undefined) return null
      results.push(entry)
    }
    return results
  }

  async collectPendingResults(exec, currentEntry, options = {}) {
    let group
    try {
      group = this.findGroup(exec)
    } catch {
      return null
    }
    if (group === undefined) return null
    const state = this.batches.get(group.key)
    if (state === undefined) return null
    state.lastUsed = Date.now()
    const currentCallId = String(currentEntry?.callId ?? exec?.callId ?? '')
    if (currentCallId.length > 0 && state.callIds.includes(currentCallId)) {
      state.started.add(currentCallId)
      state.entries.set(currentCallId, {
        callId: currentCallId,
        name: String(currentEntry?.name ?? ''),
        arguments: currentEntry?.arguments,
        output: String(currentEntry?.output ?? ''),
      })
      state.failed.delete(currentCallId)
    }
    const release = () => {
      try {
        const currentState = this.batches.get(group.key)
        if (currentState === undefined) return
        const startedCallIds = currentState.callIds.filter((id) => currentState.started.has(id))
        const allComplete = startedCallIds.every((id) => currentState.entries.has(id))
        const isLast = startedCallIds[startedCallIds.length - 1] === currentCallId
        if (currentState.failed.size > 0 || (allComplete && isLast)) {
          this.batches.delete(group.key)
        }
      } catch {
        // Best effort cleanup.
      }
    }
    const completed = () => state.callIds.every((id) => !state.started.has(id) || state.entries.has(id))
    if (state.failed.size > 0 || !completed()) {
      const signal = options.signal ?? exec?.signal
      if (state.failed.size === 0 && signal?.aborted !== true) {
        const timeoutMs = Number.isFinite(Number(options.timeoutMs))
          ? Math.max(0, Number(options.timeoutMs))
          : this.waitTimeoutMs
        await new Promise((resolve) => {
          let done = false
          let timer
          const cleanup = () => {
            if (timer !== undefined) clearTimeout(timer)
            try { signal?.removeEventListener?.('abort', onAbort) } catch { /* ignore */ }
            state.waiters.delete(wake)
          }
          const finish = () => {
            if (done) return
            done = true
            cleanup()
            resolve()
          }
          const wake = () => {
            if (state.failed.size > 0 || completed()) finish()
          }
          const onAbort = () => finish()
          state.waiters.add(wake)
          timer = setTimeout(finish, timeoutMs)
          try { signal?.addEventListener?.('abort', onAbort, { once: true }) } catch { /* ignore */ }
          if (state.failed.size > 0 || completed()) finish()
        })
      }
    }
    if (state.failed.size > 0) return { results: null, release }
    const results = this.orderedResults(state)
    if (results === null) return { results: null, release }
    return { results, release }
  }
}

// Codex `create_goal` accepts an optional positive `token_budget`, while DSH's
// `goals` service only tracks objective and round cap. Keep the requested
// budget and budget-limited marker in process-local state; on resume/restart,
// reconstruct the budget from the ordinary `create_goal` tool/call and
// `goal/change` session events instead of appending unknown non-ignorable
// plugin events (DSH refuses to load logs with unknown required event types).
//
// Codex accounts goal token usage as `input_tokens - cached_input_tokens +
// output_tokens` summed over the model calls after the goal was created
// (goal/accounting.rs). DSH records per-step `usage` on `assistant/message`
// events with `inputTokens` already excluding cache reads.

const budgets = new Map()
const budgetLimited = new Set()
const budgetsCleared = new Set()
const budgetLimitedCleared = new Set()
const goalOwners = new Map()
const MAX_GOAL_TRACKING = 4096

function touchBoundedSet(set, key) {
  set.delete(key)
  set.add(key)
  while (set.size > MAX_GOAL_TRACKING) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

function touchBoundedMap(map, key, value) {
  map.delete(key)
  map.set(key, value)
  while (map.size > MAX_GOAL_TRACKING) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function agentRootIds(agent) {
  if (!isAgentLike(agent)) return []
  const ids = []
  const sessionId = agent?.session?.id
  if (sessionId !== undefined && sessionId !== null && String(sessionId).length > 0) ids.push(String(sessionId))
  if (agent?.id !== undefined && agent?.id !== null && String(agent.id).length > 0 && !ids.includes(String(agent.id))) {
    ids.push(String(agent.id))
  }
  return ids
}

function rememberGoalOwner(agent, key) {
  const roots = agentRootIds(agent)
  if (roots.length === 0) return
  const owners = goalOwners.get(key) ?? new Set()
  for (const root of roots) owners.add(root)
  goalOwners.delete(key)
  goalOwners.set(key, owners)
  while (goalOwners.size > MAX_GOAL_TRACKING) {
    const oldest = goalOwners.keys().next().value
    if (oldest === undefined) break
    goalOwners.delete(oldest)
    // Keep the tracked maps/sets synchronized with the owner LRU so a goal
    // cannot stay in budgets/budgetLimited without an owner (which would
    // make disposal cleanup miss it after unrelated churn).
    budgets.delete(oldest)
    budgetLimited.delete(oldest)
    budgetsCleared.delete(oldest)
    budgetLimitedCleared.delete(oldest)
  }
}

function clearGoalOwnership(key) {
  const owners = goalOwners.get(key)
  if (owners === undefined) return
  goalOwners.delete(key)
}

function keyOf(goalId) {
  return goalId === undefined || goalId === null ? undefined : String(goalId)
}

function isAgentLike(value) {
  return value !== null && typeof value === 'object'
}

function splitAgentArgs(agentOrGoalId, goalIdOrValue, maybeValue) {
  if (isAgentLike(agentOrGoalId)) {
    return { agent: agentOrGoalId, goalId: goalIdOrValue, value: maybeValue }
  }
  return { agent: undefined, goalId: agentOrGoalId, value: goalIdOrValue }
}

function sessionEvents(agent) {
  try {
    return agent?.session?.snapshotEvents?.() ?? []
  } catch {
    return []
  }
}

function goalIdOfEvent(event) {
  const data = event?.data
  if (data?.operation === 'clear') {
    return keyOf(data?.cleared?.id ?? data?.ref?.id ?? data?.goalId)
  }
  return keyOf(data?.goal?.id ?? data?.ref?.id ?? data?.goalId)
}

function budgetFromSession(agent, goalId) {
  const key = keyOf(goalId)
  if (agent === undefined || key === undefined) return undefined
  const events = sessionEvents(agent)
  let createIndex = -1
  let cleared = false
  for (let index = 0; index < events.length; index++) {
    const event = events[index]
    if (event?.type !== 'goal/change') continue
    if (goalIdOfEvent(event) !== key) continue
    if (event.data?.operation === 'clear') {
      cleared = true
      createIndex = -1
    } else if (event.data?.operation === 'create') {
      cleared = false
      createIndex = index
    }
  }
  if (createIndex === -1) {
    // Older/synthetic logs may omit goal ids on goal/change; only use the
    // untagged create when no identified goal changes exist in the log.
    let sawIdentifiedGoalChange = false
    let untaggedCreateIndex = -1
    let untaggedCleared = false
    for (let index = 0; index < events.length; index++) {
      const event = events[index]
      if (event?.type !== 'goal/change') continue
      if (goalIdOfEvent(event) !== undefined) {
        sawIdentifiedGoalChange = true
        break
      }
      if (event.data?.operation === 'clear') {
        untaggedCleared = true
        untaggedCreateIndex = -1
      } else if (event.data?.operation === 'create') {
        untaggedCleared = false
        untaggedCreateIndex = index
      }
    }
    if (!sawIdentifiedGoalChange && untaggedCreateIndex !== -1 && !untaggedCleared) {
      createIndex = untaggedCreateIndex
      cleared = false
    }
  }
  if (createIndex === -1 || cleared) return undefined
  for (let index = createIndex - 1; index >= 0; index--) {
    const event = events[index]
    if (event?.type !== 'tool/call' || event?.data?.name !== 'create_goal') continue
    let args = event.data?.arguments
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args)
      } catch {
        continue
      }
    }
    const budget = Number(args?.token_budget)
    if (Number.isFinite(budget) && budget > 0) return budget
    // `[goals].max_goal_token_budget` supplies a default without adding
    // token_budget to the tool call. Recover it from the persisted create_goal
    // tool result when available.
    const callId = event.data?.callId ?? event.data?.toolCallId
    if (callId === undefined) return undefined
    for (let resultIndex = 0; resultIndex < events.length; resultIndex++) {
      const resultEvent = events[resultIndex]
      if (resultEvent?.type !== 'tool/result') continue
      const data = resultEvent.data
      const resultCallId = data?.message?.toolCallId ?? data?.callId ?? data?.toolCallId
      if (resultCallId === undefined || String(resultCallId) !== String(callId)) continue
      const content = data?.message?.content ?? data?.content
      let text
      if (typeof content === 'string') text = content
      else if (Array.isArray(content)) {
        text = content
          .filter((part) => part?.type === 'text' && typeof part.text === 'string')
          .map((part) => part.text)
          .join('')
      } else if (typeof data?.output === 'string') {
        text = data.output
      }
      if (typeof text !== 'string' || text.length === 0) return undefined
      try {
        const parsed = JSON.parse(text)
        const resultBudget = Number(parsed?.goal?.tokenBudget ?? parsed?.goal?.token_budget)
        if (Number.isFinite(resultBudget) && resultBudget > 0) return resultBudget
      } catch {
        // Non-JSON tool output cannot carry a budget.
      }
      return undefined
    }
    return undefined
  }
  return undefined
}

export function setGoalTokenBudget(agentOrGoalId, goalIdOrBudget, maybeBudget) {
  const { agent, goalId, value: budget } = splitAgentArgs(agentOrGoalId, goalIdOrBudget, maybeBudget)
  const key = keyOf(goalId)
  if (key === undefined) return
  if (budget === undefined || budget === null) {
    budgets.delete(key)
    touchBoundedSet(budgetsCleared, key)
    rememberGoalOwner(agent, key)
    if (agent !== undefined) {
      const cacheKey = goalCacheKey(agent, key)
      if (cacheKey !== undefined) persistedGoalTokenCache.delete(cacheKey)
    }
    return
  }
  budgetsCleared.delete(key)
  budgetLimitedCleared.delete(key)
  touchBoundedMap(budgets, key, budget)
  rememberGoalOwner(agent, key)
}

export function getGoalTokenBudget(agentOrGoalId, maybeGoalId) {
  const { agent, goalId } = splitAgentArgs(agentOrGoalId, maybeGoalId, undefined)
  const key = keyOf(goalId)
  if (key === undefined) return undefined
  if (budgetsCleared.has(key)) return undefined
  if (budgets.has(key)) return budgets.get(key)
  return budgetFromSession(agent, key)
}

export function clearGoalTokenBudget(agentOrGoalId, maybeGoalId) {
  const { agent, goalId } = splitAgentArgs(agentOrGoalId, maybeGoalId, undefined)
  const key = keyOf(goalId)
  if (key === undefined) return
  budgets.delete(key)
  touchBoundedSet(budgetsCleared, key)
  budgetLimited.delete(key)
  touchBoundedSet(budgetLimitedCleared, key)
  rememberGoalOwner(agent, key)
  if (agent !== undefined) {
    const cacheKey = goalCacheKey(agent, key)
    if (cacheKey !== undefined) persistedGoalTokenCache.delete(cacheKey)
  }
}

/** Codex marks a goal budget_limited once tokens_used reaches token_budget. */
export function markGoalBudgetLimited(agentOrGoalId, maybeGoalId) {
  const { agent, goalId } = splitAgentArgs(agentOrGoalId, maybeGoalId, undefined)
  const key = keyOf(goalId)
  if (key === undefined) return
  budgetLimitedCleared.delete(key)
  touchBoundedSet(budgetLimited, key)
  rememberGoalOwner(agent, key)
}

export function isGoalBudgetLimited(agentOrGoalId, maybeGoalId) {
  const { agent, goalId } = splitAgentArgs(agentOrGoalId, maybeGoalId, undefined)
  const key = keyOf(goalId)
  if (key === undefined) return false
  if (budgetLimited.has(key)) return true
  if (budgetsCleared.has(key) || budgetLimitedCleared.has(key)) return false
  if (agent === undefined) return false
  // DSH has no budget_limited goal phase; it pauses the goal to stop
  // automatic continuation. Reconstruct the budget-limited state from the
  // durable create_goal budget and active-interval token usage after a cold
  // restore or process restart.
  const budget = budgetFromSession(agent, key)
  if (budget === undefined) return false
  return goalTokensUsed(agent) >= budget
}

export function clearGoalBudgetLimited(agentOrGoalId, maybeGoalId) {
  const { agent, goalId } = splitAgentArgs(agentOrGoalId, maybeGoalId, undefined)
  const key = keyOf(goalId)
  if (key === undefined) return
  budgetLimited.delete(key)
  touchBoundedSet(budgetLimitedCleared, key)
  rememberGoalOwner(agent, key)
}

/**
 * Drop all process-local goal tracking associated with disposed agents or
 * sessions (budgets, budget-limited markers, cleared-cache entries and
 * persisted descendant token cache keys).
 */
export function clearGoalStateForSessions(ids) {
  const wanted = new Set(
    (Array.isArray(ids) ? ids : [ids])
      .filter((id) => id !== undefined && id !== null && String(id).length > 0)
      .map((id) => String(id)),
  )
  if (wanted.size === 0) return
  for (const [goalId, owners] of [...goalOwners]) {
    for (const owner of owners) {
      if (!wanted.has(owner)) continue
      budgets.delete(goalId)
      budgetLimited.delete(goalId)
      budgetsCleared.delete(goalId)
      budgetLimitedCleared.delete(goalId)
      clearGoalOwnership(goalId)
      break
    }
  }
  for (const cacheKey of [...persistedGoalTokenCache.keys()]) {
    const separator = cacheKey.indexOf(':')
    if (separator !== -1 && wanted.has(cacheKey.slice(0, separator))) persistedGoalTokenCache.delete(cacheKey)
  }
}

export function goalStateForTests() {
  return {
    budgets: budgets.size,
    budgetLimited: budgetLimited.size,
    budgetsCleared: budgetsCleared.size,
    budgetLimitedCleared: budgetLimitedCleared.size,
    persistedGoalTokenCache: persistedGoalTokenCache.size,
    goalOwners: goalOwners.size,
  }
}

/** Sequence of the most recent goal create operation, or -1. */
function goalCreateSeq(events) {
  let createSeq = -1
  for (let index = 0; index < events.length; index++) {
    const event = events[index]
    if (event?.type === 'goal/change' && event.data?.operation === 'create') {
      createSeq = event.seq ?? index
    }
  }
  return createSeq
}

/** Codex's `goal_token_delta_for_usage` over DSH usage records. */
function usageTokens(usage) {
  if (usage === undefined || usage === null) return 0
  const input = Math.max(0, Number(usage.inputTokens ?? 0))
  const output = Math.max(0, Number(usage.outputTokens ?? 0))
  return input + output
}

/**
 * Tokens consumed while the current goal is active (paused/blocked/complete
 * intervals are frozen), excluding turns spent in Codex Plan mode.
 */
function descendantEvents(ctx, agent) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.get !== 'function' || agent === undefined) return []
  const rootId = String(agent?.session?.id ?? agent?.id ?? '')
  if (rootId.length === 0) return []
  let agents = []
  try {
    agents = ctx.get('agents')?.list?.() ?? []
  } catch {
    return []
  }
  const sessions = ctx.get('sessions')
  const out = []
  for (const candidate of agents) {
    if (candidate === agent) continue
    const session = candidate?.session
    if (session === undefined) continue
    let parent = session.header?.parentSession
    let depth = 0
    while (parent !== undefined && depth < 64) {
      if (String(parent) === rootId) {
        out.push(session)
        break
      }
      let parentSession
      try {
        parentSession = sessions?.get?.(parent)
      } catch {
        parentSession = undefined
      }
      parent = parentSession?.header?.parentSession
      depth += 1
    }
  }
  return out
}

function goalActiveTimeIntervals(events) {
  const intervals = []
  let start
  let currentId
  for (const event of events) {
    if (event?.type !== 'goal/change') continue
    const operation = event.data?.operation
    const id = goalIdOfEvent(event)
    const time = typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : 0
    if (operation === 'create') {
      start = time
      currentId = id
      continue
    }
    if (id !== undefined && currentId !== undefined && id !== currentId) continue
    if (operation === 'resume') {
      if (start === undefined) start = time
    } else if (operation === 'pause' || operation === 'block' || operation === 'complete' || operation === 'clear') {
      if (start !== undefined) {
        intervals.push([start, time])
        start = undefined
      }
      if (operation === 'clear') currentId = undefined
    }
  }
  if (start !== undefined) intervals.push([start, Infinity])
  return intervals
}

const persistedGoalTokenCache = new Map()

function setPersistedGoalTokenCache(key, value) {
  if (key === undefined) return
  persistedGoalTokenCache.delete(key)
  persistedGoalTokenCache.set(key, value)
  while (persistedGoalTokenCache.size > MAX_GOAL_TRACKING) {
    const oldest = persistedGoalTokenCache.keys().next().value
    if (oldest === undefined) break
    persistedGoalTokenCache.delete(oldest)
  }
}

function goalCacheKey(agent, goalId) {
  const rootId = String(agent?.session?.id ?? agent?.id ?? '')
  if (rootId.length === 0) return undefined
  return `${rootId}:${goalId === undefined ? '' : String(goalId)}`
}

function currentGoalIdForCache(agent, ctx) {
  try {
    const id = ctx?.get?.('goals')?.get?.(agent)?.id
    if (id !== undefined) return id
  } catch {
    // Fall back to the durable goal/change events.
  }
  let id
  for (const event of sessionEvents(agent)) {
    if (event?.type !== 'goal/change') continue
    const operation = event.data?.operation
    const candidate = event.data?.goal?.id ?? event.data?.ref?.id ?? event.data?.id
    if (operation === 'clear') {
      id = undefined
      continue
    }
    if (candidate !== undefined) id = candidate
  }
  return id
}

/**
 * Synchronous goal token count that includes the last computed persisted
 * descendant contribution for the current goal. Used by the synchronous
 * goal/changed steering path, which cannot await sessionQuery.
 */
export function goalTokensUsedCached(agent, ctx, goalId = undefined) {
  const live = goalTokensUsed(agent, ctx)
  const id = goalId ?? currentGoalIdForCache(agent, ctx)
  const key = goalCacheKey(agent, id)
  const extra = key === undefined ? 0 : (persistedGoalTokenCache.get(key) ?? 0)
  return live + extra
}

function rootGoalTokensUsed(agent, events, options = {}) {
  let createIndex = -1
  let currentId
  let active = false
  let planActive = false
  let tokens = 0
  let lastGoalChangeIndex = -1
  let lastAssistantIndex = -1
  if (options.excludeInFlightAssistant === true) {
    for (let index = 0; index < events.length; index++) {
      if (events[index]?.type === 'goal/change') lastGoalChangeIndex = index
      else if (events[index]?.type === 'assistant/message') lastAssistantIndex = index
    }
  }
  const skipInFlight = options.excludeInFlightAssistant === true
    && lastAssistantIndex > lastGoalChangeIndex
  for (let index = 0; index < events.length; index++) {
    if (skipInFlight && index === lastAssistantIndex) continue
    const event = events[index]
    if (event?.type === 'goal/change') {
      const operation = event.data?.operation
      const id = goalIdOfEvent(event)
      if (operation === 'create') {
        createIndex = index
        currentId = id
        active = true
        tokens = 0
        continue
      }
      if (createIndex === -1) continue
      if (id !== undefined && currentId !== undefined && id !== currentId) continue
      if (operation === 'clear') {
        createIndex = -1
        currentId = undefined
        active = false
        continue
      }
      if (operation === 'pause' || operation === 'block' || operation === 'complete') {
        active = false
      } else if (operation === 'resume') {
        active = true
      } else if (operation === 'edit' && typeof event.data?.goal?.phase === 'string') {
        active = event.data.goal.phase === 'active'
      }
      continue
    }
    if (event?.type === 'plan/mode') {
      planActive = event.data?.active === true
      continue
    }
    if (event?.type === 'user/message' && event.data?.source?.kind === 'codex-mode') {
      const text = (event.data?.content ?? [])
        .filter((part) => part?.type === 'text')
        .map((part) => part.text)
        .join('')
      if (text.includes('# Plan Mode (Conversational)')) planActive = true
      else if (text.includes('<collaboration_mode>')) planActive = false
      continue
    }
    if (createIndex === -1 || !active || planActive) continue
    if (event?.type !== 'assistant/message') continue
    tokens += usageTokens(event.data?.usage)
  }
  return tokens
}

function descendantGoalTokensUsed(agent, events, descendants) {
  if (descendants.length === 0) return 0
  const intervals = goalActiveTimeIntervals(events)
  if (intervals.length === 0) return 0
  const rootId = String(agent?.session?.id ?? agent?.id ?? '')
  let tokens = 0
  for (const descendant of descendants) {
    if (descendant?.id !== undefined && String(descendant.id) === rootId) continue
    const childEvents = Array.isArray(descendant)
      ? descendant
      : (descendant?.snapshotEvents?.() ?? [])
    for (const childEvent of childEvents) {
      if (childEvent?.type !== 'assistant/message') continue
      const time = typeof childEvent.time === 'number' ? childEvent.time : 0
      if (!intervals.some(([start, end]) => time >= start && time <= end)) continue
      tokens += usageTokens(childEvent.data?.usage)
    }
  }
  return tokens
}

export function goalTokensUsed(agent, ctxOrOptions, options = {}) {
  const events = sessionEvents(agent)
  // Aggregate descendant subagent usage while the root goal is active.
  let descendants = []
  if (Array.isArray(ctxOrOptions)) {
    descendants = ctxOrOptions
  } else if (ctxOrOptions !== null && typeof ctxOrOptions === 'object') {
    // Cordis contexts throw on unknown property access; read the options-only
    // `descendants` field only when it is an own property of a plain object.
    const explicit = Object.prototype.hasOwnProperty.call(ctxOrOptions, 'descendants')
      ? ctxOrOptions.descendants
      : undefined
    if (Array.isArray(explicit)) descendants = explicit
    else descendants = descendantEvents(ctxOrOptions, agent)
  }
  return rootGoalTokensUsed(agent, events, options) + descendantGoalTokensUsed(agent, events, descendants)
}

export async function goalTokensUsedIncludingPersisted(agent, ctx, signal, options = {}) {
  const liveTokens = goalTokensUsed(agent, ctx, options)
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.get !== 'function') return liveTokens
  const rootId = String(agent?.session?.id ?? agent?.id ?? '')
  if (rootId.length === 0) return liveTokens
  let query
  try {
    query = ctx.get('sessionQuery')
  } catch {
    query = undefined
  }
  if (query === undefined || typeof query.listSessions !== 'function' || typeof query.readSession !== 'function') {
    return liveTokens
  }
  const cacheGoalId = currentGoalIdForCache(agent, ctx)
  let records
  try {
    records = await query.listSessions(signal)
  } catch {
    return liveTokens
  }
  if (!Array.isArray(records) || records.length === 0) {
    const noDescendantKey = goalCacheKey(agent, cacheGoalId)
    if (noDescendantKey !== undefined) setPersistedGoalTokenCache(noDescendantKey, 0)
    return liveTokens
  }
  const byId = new Map()
  for (const record of records) {
    const id = record?.header?.id
    if (id !== undefined) byId.set(String(id), record)
  }
  // Live descendants are already included in liveTokens; skip their persisted
  // copies so a live/cold session is never billed twice.
  const liveDescendantIds = new Set()
  for (const liveSession of descendantEvents(ctx, agent)) {
    if (liveSession?.id !== undefined) liveDescendantIds.add(String(liveSession.id))
  }
  const descendantIds = new Set()
  for (const record of records) {
    const header = record?.header
    if (header === undefined || header.id === undefined) continue
    const id = String(header.id)
    if (id === rootId || record.live === true || liveDescendantIds.has(id)) continue
    let parent = header.parentSession
    let depth = 0
    while (parent !== undefined && depth < 64) {
      if (String(parent) === rootId) {
        descendantIds.add(id)
        break
      }
      parent = byId.get(String(parent))?.header?.parentSession
      depth += 1
    }
  }
  if (descendantIds.size === 0) {
    const noDescendantKey = goalCacheKey(agent, cacheGoalId)
    if (noDescendantKey !== undefined) setPersistedGoalTokenCache(noDescendantKey, 0)
    return liveTokens
  }
  const persistedEvents = []
  for (const id of descendantIds) {
    try {
      const snapshot = await query.readSession(id)
      if (Array.isArray(snapshot?.events)) persistedEvents.push(snapshot.events)
    } catch {
      // Best-effort: unreadable cold sessions do not block goal accounting.
    }
  }
  const extraTokens = descendantGoalTokensUsed(agent, sessionEvents(agent), persistedEvents)
  const total = liveTokens + extraTokens
  const cacheKey = goalCacheKey(agent, cacheGoalId)
  if (cacheKey !== undefined) setPersistedGoalTokenCache(cacheKey, extraTokens)
  return total
}

function activeDurationMs(events, view) {
  const wantedId = keyOf(view?.id)
  let currentId
  let sawGoalChange = false
  let active = false
  let start
  let totalMs = 0
  let mutatedActive = false
  const closeAt = (time) => {
    if (active && start !== undefined && typeof time === 'number' && Number.isFinite(time)) {
      totalMs += Math.max(0, time - start)
    }
    active = false
    start = undefined
  }
  for (const event of events) {
    if (event?.type !== 'goal/change') continue
    const operation = event.data?.operation
    const id = goalIdOfEvent(event)
    if (operation === 'create') {
      if (wantedId !== undefined && id !== undefined && id !== wantedId) {
        closeAt(event.time)
        currentId = id
        continue
      }
      sawGoalChange = true
      closeAt(event.time)
      currentId = id ?? wantedId
      active = true
      start = typeof event.time === 'number' ? event.time : Number(view?.createdAt ?? 0) || undefined
      continue
    }
    if (!sawGoalChange) continue
    if (id !== undefined && currentId !== undefined && id !== currentId) continue
    if (wantedId !== undefined && currentId !== undefined && currentId !== wantedId) continue
    if (operation === 'resume') {
      if (!active) {
        active = true
        start = typeof event.time === 'number' ? event.time : start
      } else if (typeof event.time === 'number') {
        mutatedActive = true
      }
    } else if (operation === 'clear' || operation === 'pause' || operation === 'block' || operation === 'complete') {
      closeAt(event.time)
      if (operation === 'clear') currentId = undefined
    } else if (operation === 'edit' && typeof event.data?.goal?.phase === 'string') {
      if (event.data.goal.phase === 'active' && !active) {
        active = true
        start = typeof event.time === 'number' ? event.time : start
      } else if (event.data.goal.phase === 'active' && typeof event.time === 'number') {
        mutatedActive = true
      } else if (event.data.goal.phase !== 'active') {
        closeAt(event.time)
      }
    }
  }
  if (active && start !== undefined) {
    const updatedAt = Number(view?.updatedAt ?? 0)
    const end = view?.phase === 'active'
      ? (mutatedActive ? Math.max(Date.now(), start)
        : (updatedAt <= start ? Math.max(Date.now(), start) : updatedAt))
      : (updatedAt >= start ? updatedAt : start)
    totalMs += Math.max(0, end - start)
  }
  return { totalMs, sawGoalChange }
}

/** Elapsed wall-clock seconds since the current goal was created. */
export function goalTimeUsedSeconds(agentOrView, maybeView) {
  let agent
  let view
  if (isAgentLike(agentOrView) && (agentOrView.session !== undefined || maybeView !== undefined)) {
    agent = agentOrView
    view = maybeView
  } else {
    view = agentOrView
  }
  if (agent !== undefined) {
    const events = sessionEvents(agent)
    const { totalMs, sawGoalChange } = activeDurationMs(events, view)
    if (sawGoalChange) return Math.floor(totalMs / 1000)
  }
  const createdAt = Number(view?.createdAt ?? 0)
  const updatedAt = Number(view?.updatedAt ?? 0)
  if (createdAt <= 0) return 0
  if (view?.phase === 'active') return Math.floor((Math.max(Date.now(), createdAt) - createdAt) / 1000)
  if (updatedAt <= createdAt) return 0
  return Math.floor((updatedAt - createdAt) / 1000)
}

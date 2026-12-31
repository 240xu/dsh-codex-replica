import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  clearGoalBudgetLimited,
  clearGoalStateForSessions,
  clearGoalTokenBudget,
  goalStateForTests,
  goalTokensUsedIncludingPersisted,
  markGoalBudgetLimited,
  setGoalTokenBudget,
} from '../src/goal-state.js'
import {
  forgetSpawnedAgentSettings,
  rememberSpawnedAgentSettings,
  resetSpawnedAgentSettingsForTest,
  spawnedAgentSettings,
} from '../src/multi-agent-runtime.js'
import {
  clearCompactionStateForSessions,
  getCompactionCarryover,
  getCompactionEffort,
  getCompactionTriggerMetadata,
  getCompactionTurnModel,
  setCompactionCarryover,
  setCompactionEffort,
  setCompactionTriggerMetadata,
  setCompactionTurnModel,
  loadPersistedFingerprint,
  prunePersistedFingerprints,
  savePersistedFingerprint,
} from '../src/compaction-state.js'
import { clearContextStateForSessions, contextStateForTests, registerContext } from '../src/context.js'
import { apply as applyHostPlugin, resetAgentState } from '../index.js'
import {
  clearImageOriginalsMemory,
  pruneImageOriginalsSidecars,
  recallImageOriginal,
  rememberImageOriginal,
} from '../src/image-originals.js'
import {
  clearCodeModeNotifySession,
  pruneCodeModeNotifySidecars,
  recallCodeModeGoalObjective,
  recallCodeModeNotifications,
  rememberCodeModeGoalObjective,
  rememberCodeModeNotification,
  resetCodeModeNotifyForTests,
} from '../src/code-mode-notify.js'
import {
  requestNewContextWindow,
  resetTokenBudgetRuntime,
  takeNewContextWindowRequest,
  tokenBudgetSessionState,
} from '../src/token-budget-runtime.js'
import {
  captureChildForkSnapshot,
  childForkStoreDir,
  lookupChildFork,
  rememberRequestInput,
  resetForkHistoryForTests,
} from '../src/fork-history.js'

async function withFreshHome(fn) {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(process.env.TMPDIR ?? '/var/tmp', 'r9-state-'))
  process.env.DSH_HOME = home
  try {
    return await fn(home)
  } finally {
    process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
}

function sidecarName(value) {
  return `${createHash('sha256').update(value).digest('hex')}.json`
}

function failTargetAsDirectory(path) {
  mkdirSync(join(path, '..'), { recursive: true })
  mkdirSync(path)
}

test('resetAgentState clears goal notices and state for both agent and session ids', () => {
  const state = {
    startInjected: new Set(['agent-1', 'session-1', 'keep']),
    modes: new Map([['agent-1', 'plan'], ['session-1', 'plan'], ['keep', 'default']]),
    lastModes: new Map([['agent-1', 'plan'], ['session-1', 'plan']]),
    fingerprints: new Map([['agent-1', 'fp'], ['session-1', 'fp'], ['keep', 'fp']]),
    snapshots: new Map([['agent-1', 'snap'], ['session-1', 'snap']]),
    modelSnapshots: new Map([['agent-1', 'ms'], ['session-1', 'ms']]),
    persistentModes: new Map([['agent-1', 'pm'], ['session-1', 'pm']]),
    goalObjectives: new Map([
      ['agent-1:g1', 'one'],
      ['session-1:g2', 'two'],
      ['keep:g3', 'three'],
    ]),
    goalBudgetNotices: new Set(['agent-1:g1', 'session-1:g2', 'keep:g3']),
  }
  resetAgentState(state, 'agent-1', 'session-1')
  assert.deepEqual([...state.startInjected], ['keep'])
  assert.deepEqual([...state.modes.keys()], ['keep'])
  assert.equal(state.lastModes.size, 0)
  assert.deepEqual([...state.fingerprints.keys()], ['keep'])
  assert.equal(state.snapshots.size, 0)
  assert.equal(state.modelSnapshots.size, 0)
  assert.equal(state.persistentModes.size, 0)
  assert.deepEqual([...state.goalObjectives.keys()], ['keep:g3'])
  assert.deepEqual([...state.goalBudgetNotices], ['keep:g3'])
})

test('resetAgentState keeps its two-argument behavior for legacy callers', () => {
  const state = {
    modes: new Map([['a1', 'plan']]),
    goalObjectives: new Map([['a1:g1', 'one']]),
    goalBudgetNotices: new Set(['a1:g1']),
  }
  resetAgentState(state, 'a1')
  assert.equal(state.modes.size, 0)
  assert.equal(state.goalObjectives.size, 0)
  assert.equal(state.goalBudgetNotices.size, 0)
})

test('forgetSpawnedAgentSettings removes every alias of a disposed child', () => {
  resetSpawnedAgentSettingsForTest()
  rememberSpawnedAgentSettings(['child-1', 'child-1-alias-a', 'child-1-alias-b'], {
    serviceTier: 'priority',
    developerInstructions: 'child one',
  })
  rememberSpawnedAgentSettings(['child-2', 'child-2-alias'], {
    serviceTier: 'flex',
  })
  assert.equal(spawnedAgentSettings('child-1-alias-a')?.serviceTier, 'priority')
  forgetSpawnedAgentSettings(['child-1'])
  assert.equal(spawnedAgentSettings('child-1'), undefined)
  assert.equal(spawnedAgentSettings('child-1-alias-a'), undefined)
  assert.equal(spawnedAgentSettings('child-1-alias-b'), undefined)
  assert.equal(spawnedAgentSettings('child-2')?.serviceTier, 'flex')
  assert.equal(spawnedAgentSettings('child-2-alias')?.serviceTier, 'flex')
  resetSpawnedAgentSettingsForTest()
})

test('compaction session cleanup clears carryover, trigger metadata, turn model and effort', () => {
  for (const id of ['sess-compact-a', 'sess-compact-b']) {
    setCompactionCarryover(id, [{ text: `old-${id}` }])
    setCompactionTriggerMetadata(id, { trigger: 'auto' })
    setCompactionTurnModel(id, 'gpt-5')
    setCompactionEffort(id, 'high')
  }
  clearCompactionStateForSessions(['sess-compact-a', 'sess-compact-b'])
  assert.equal(getCompactionCarryover('sess-compact-a'), undefined)
  assert.equal(getCompactionTriggerMetadata('sess-compact-a'), undefined)
  assert.equal(getCompactionTurnModel('sess-compact-a'), undefined)
  assert.equal(getCompactionEffort('sess-compact-a'), undefined)
  assert.equal(getCompactionCarryover('sess-compact-b'), undefined)
  assert.equal(getCompactionTriggerMetadata('sess-compact-b'), undefined)
  assert.equal(getCompactionTurnModel('sess-compact-b'), undefined)
  assert.equal(getCompactionEffort('sess-compact-b'), undefined)
})

test('goal cleared caches are bounded and session cleanup drops owned goals and persisted cache', async () => {
  const agent = {
    id: 'goal-clean-agent',
    session: { id: 'goal-clean-session', snapshotEvents: () => [] },
  }
  const ctx = {
    get(name) {
      if (name === 'sessionQuery') {
        return { listSessions: async () => [], readSession: async () => ({ events: [] }) }
      }
      if (name === 'goals') return { get: () => ({ id: 'goal-clean-id' }) }
      return undefined
    },
  }
  setGoalTokenBudget(agent, 'goal-clean-id', 500)
  markGoalBudgetLimited(agent, 'goal-clean-id')
  await goalTokensUsedIncludingPersisted(agent, ctx)
  assert.equal(goalStateForTests().persistedGoalTokenCache >= 1, true)
  clearGoalTokenBudget(agent, 'goal-clean-id')
  assert.equal(goalStateForTests().persistedGoalTokenCache, 0)

  setGoalTokenBudget(agent, 'goal-clean-id', 500)
  markGoalBudgetLimited(agent, 'goal-clean-id')
  await goalTokensUsedIncludingPersisted(agent, ctx)
  clearGoalStateForSessions(['goal-clean-session'])
  assert.equal(goalStateForTests().budgets, 0)
  assert.equal(goalStateForTests().budgetLimited, 0)
  assert.equal(goalStateForTests().persistedGoalTokenCache, 0)
  assert.equal(goalStateForTests().budgetsCleared, 0)
  assert.equal(goalStateForTests().budgetLimitedCleared, 0)

  for (let index = 0; index < 5000; index += 1) {
    clearGoalTokenBudget(`goal-lru-${index}`)
    clearGoalBudgetLimited(`goal-lru-${index}`)
  }
  const sizes = goalStateForTests()
  assert.equal(sizes.budgetsCleared <= 4096, true)
  assert.equal(sizes.budgetLimitedCleared <= 4096, true)
})

test('context cleanup removes baseline keys, pending post-compaction steps and goal notices', async () => {
  const listeners = new Map()
  const fakeCtx = {
    on(name, fn) { listeners.set(name, fn) },
    get() { return undefined },
  }
  const state = {
    startInjected: new Set(),
    modes: new Map(),
    lastModes: new Map(),
    fingerprints: new Map(),
    snapshots: new Map(),
    goalObjectives: new Map(),
    goalBudgetNotices: new Set(['ctx-session:goal-1', 'other-session:goal-2']),
  }
  registerContext(fakeCtx, state)
  const preStep = listeners.get('agent/pre-step')
  assert.equal(typeof preStep, 'function')
  try {
    await preStep(
      {
        agent: { id: 'ctx-agent', session: { id: 'ctx-session', snapshotEvents: () => [], header: {} } },
        signal: new AbortController().signal,
      },
      async () => ({ kind: 'ok', messages: [] }),
    )
  } catch {
    // Later context setup needs a full host; baseline registration happens first.
  }
  const before = contextStateForTests()
  assert.equal(before.baselineKeys.includes('ctx-session'), true)
  assert.equal(before.baselineKeys.includes('ctx-agent'), true)

  // Mark a pending post-compaction step using the durable session key.
  fakeCtx.get = (name) => {
    if (name === 'goals') return undefined
    return undefined
  }
  const { persistPostCompactionContext } = await import('../src/context.js')
  await persistPostCompactionContext(
    {
      id: 'ctx-agent',
      session: {
        id: 'ctx-pending-session',
        header: {},
        snapshotEvents: () => [],
        append: () => {},
      },
    },
    fakeCtx,
    {
      bundle: { cwd: '/tmp', policy: {}, environmentTimezone: 'UTC', noEnvironment: true, agentsOptions: {}, subagents: [] },
      includeContext: false,
      includeSkills: false,
      postCompactionStep: true,
    },
  )
  assert.equal(contextStateForTests().pendingSteps.includes('ctx-pending-session'), true)

  clearContextStateForSessions(['ctx-agent', 'ctx-session', 'ctx-pending-session'])
  const after = contextStateForTests()
  assert.equal(after.baselineKeys.includes('ctx-agent'), false)
  assert.equal(after.baselineKeys.includes('ctx-session'), false)
  assert.equal(after.pendingSteps.includes('ctx-pending-session'), false)
  assert.deepEqual([...state.goalBudgetNotices], ['other-session:goal-2'])
})

test('image originals sidecar TTL removes expired entries and recall falls back to none', async () => {
  await withFreshHome(async (home) => {
    const ref = { attachmentId: 'img-ttl', width: 10, height: 10 }
    rememberImageOriginal(ref, Buffer.from('ttl-bytes'), 'image/png')
    clearImageOriginalsMemory()
    const file = join(home, 'cache', 'codex-replica-image-originals', sidecarName('img-ttl'))
    assert.equal(existsSync(file), true)
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    utimesSync(file, old, old)
    assert.equal(recallImageOriginal(ref), undefined)
    assert.equal(existsSync(file), false)
  })
})

test('image originals sidecars are capped and prune oldest files', async () => {
  await withFreshHome(async (home) => {
    for (let index = 0; index < 600; index += 1) {
      rememberImageOriginal({ attachmentId: `img-cap-${index}`, width: 10, height: 10 }, Buffer.from('x'), 'image/png')
    }
    const directory = join(home, 'cache', 'codex-replica-image-originals')
    const automatic = readdirSync(directory)
    assert.equal(automatic.length <= 512, true)
    assert.equal(automatic.length > 0, true)
    pruneImageOriginalsSidecars()
    const remaining = readdirSync(directory)
    assert.equal(remaining.length <= 512, true)
    assert.equal(remaining.length > 0, true)
  })
})

test('image originals atomic write cleans up temp files when rename fails', async () => {
  await withFreshHome(async (home) => {
    const directory = join(home, 'cache', 'codex-replica-image-originals')
    const file = join(directory, sidecarName('img-fail'))
    failTargetAsDirectory(file)
    rememberImageOriginal({ attachmentId: 'img-fail', width: 10, height: 10 }, Buffer.from('x'), 'image/png')
    const tempFiles = readdirSync(directory).filter((name) => name.endsWith('.tmp'))
    assert.deepEqual(tempFiles, [])
  })
})

test('image originals in-memory cache is bounded when no sidecar home is configured', () => {
  const previousDsh = process.env.DSH_HOME
  const previousCodex = process.env.CODEX_HOME
  delete process.env.DSH_HOME
  delete process.env.CODEX_HOME
  clearImageOriginalsMemory()
  try {
    for (let index = 0; index < 300; index += 1) {
      rememberImageOriginal({ attachmentId: `img-mem-${index}`, width: 10, height: 10 }, Buffer.from('x'), 'image/png')
    }
    assert.equal(recallImageOriginal({ attachmentId: 'img-mem-0', width: 10, height: 10 }), undefined)
    assert.equal(recallImageOriginal({ attachmentId: 'img-mem-299', width: 10, height: 10 })?.data.toString(), 'x')
  } finally {
    clearImageOriginalsMemory()
    if (previousDsh !== undefined) process.env.DSH_HOME = previousDsh
    if (previousCodex !== undefined) process.env.CODEX_HOME = previousCodex
  }
})

test('code-mode-notify sidecars expire by TTL and recall treats expired files as absent', async () => {
  await withFreshHome(async (home) => {
    resetCodeModeNotifyForTests()
    rememberCodeModeNotification('ttl-session', 'call-ttl', 'TTL-NOTIFY')
    rememberCodeModeGoalObjective('ttl-session', 'call-ttl', 'TTL-GOAL')
    clearCodeModeNotifySession('ttl-session')
    const name = sidecarName('ttl-session\u0000call-ttl')
    const notifyFile = join(home, 'cache', 'codex-replica-code-mode-notify', name)
    const goalFile = join(home, 'cache', 'codex-replica-code-mode-goal', name)
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    utimesSync(notifyFile, old, old)
    utimesSync(goalFile, old, old)
    assert.deepEqual(recallCodeModeNotifications('ttl-session', 'call-ttl'), [])
    assert.equal(recallCodeModeGoalObjective('ttl-session', 'call-ttl'), undefined)
  })
})

test('code-mode-notify sidecars are capped per directory and prune oldest files', async () => {
  await withFreshHome(async (home) => {
    resetCodeModeNotifyForTests()
    for (let index = 0; index < 600; index += 1) {
      rememberCodeModeNotification(`cap-session-${index}`, `call-${index}`, 'hello')
      rememberCodeModeGoalObjective(`cap-session-${index}`, `call-${index}`, 'goal')
    }
    const notifyDir = join(home, 'cache', 'codex-replica-code-mode-notify')
    const goalDir = join(home, 'cache', 'codex-replica-code-mode-goal')
    assert.equal(readdirSync(notifyDir).length <= 512, true)
    assert.equal(readdirSync(goalDir).length <= 512, true)
    pruneCodeModeNotifySidecars()
    assert.equal(readdirSync(notifyDir).length <= 512, true)
    assert.equal(readdirSync(goalDir).length <= 512, true)
    assert.equal(readdirSync(notifyDir).length > 0, true)
  })
})

test('code-mode-notify atomic writes clean up temp files when rename fails', async () => {
  await withFreshHome(async (home) => {
    resetCodeModeNotifyForTests()
    const notifyDir = join(home, 'cache', 'codex-replica-code-mode-notify')
    const goalDir = join(home, 'cache', 'codex-replica-code-mode-goal')
    const name = sidecarName('fail-session\u0000fail-call')
    failTargetAsDirectory(join(notifyDir, name))
    failTargetAsDirectory(join(goalDir, name))
    rememberCodeModeNotification('fail-session', 'fail-call', 'hello')
    rememberCodeModeGoalObjective('fail-session', 'fail-call', 'goal')
    assert.deepEqual(readdirSync(notifyDir).filter((entry) => entry.endsWith('.tmp')), [])
    assert.deepEqual(readdirSync(goalDir).filter((entry) => entry.endsWith('.tmp')), [])
  })
})

test('code-mode-notify session cleanup drops only the disposed session from memory', () => {
  const previousDsh = process.env.DSH_HOME
  const previousCodex = process.env.CODEX_HOME
  delete process.env.DSH_HOME
  delete process.env.CODEX_HOME
  resetCodeModeNotifyForTests()
  try {
    rememberCodeModeNotification('mem-a', 'call-a', 'A')
    rememberCodeModeNotification('mem-b', 'call-b', 'B')
    rememberCodeModeGoalObjective('mem-a', 'call-a', 'GA')
    rememberCodeModeGoalObjective('mem-b', 'call-b', 'GB')
    clearCodeModeNotifySession('mem-a')
    assert.deepEqual(recallCodeModeNotifications('mem-a', 'call-a'), [])
    assert.equal(recallCodeModeGoalObjective('mem-a', 'call-a'), undefined)
    assert.deepEqual(recallCodeModeNotifications('mem-b', 'call-b'), ['B'])
    assert.equal(recallCodeModeGoalObjective('mem-b', 'call-b'), 'GB')
  } finally {
    resetCodeModeNotifyForTests()
    if (previousDsh !== undefined) process.env.DSH_HOME = previousDsh
    if (previousCodex !== undefined) process.env.CODEX_HOME = previousCodex
  }
})

test('persisted compaction fingerprints validate version, expire by TTL and clean temp files', async () => {
  await withFreshHome(async (home) => {
    const directory = join(home, 'state', 'codex-replica-compaction', 'fingerprints')
    const versionPath = join(directory, sidecarName('sess-version'))
    mkdirSync(directory, { recursive: true })
    writeFileSync(versionPath, JSON.stringify({ version: 999, sessionId: 'sess-version', model: 'gpt-5' }))
    assert.equal(loadPersistedFingerprint('sess-version'), undefined)

    savePersistedFingerprint('sess-ttl', { model: 'gpt-5', compHash: 'abc' })
    const ttlPath = join(directory, sidecarName('sess-ttl'))
    assert.equal(loadPersistedFingerprint('sess-ttl')?.model, 'gpt-5')
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000)
    utimesSync(ttlPath, old, old)
    assert.equal(loadPersistedFingerprint('sess-ttl'), undefined)
    assert.equal(existsSync(ttlPath), false)

    const failPath = join(directory, sidecarName('sess-fail'))
    mkdirSync(failPath)
    savePersistedFingerprint('sess-fail', { model: 'gpt-5' })
    assert.deepEqual(readdirSync(directory).filter((entry) => entry.endsWith('.tmp')), [])
  })
})

test('persisted compaction fingerprints prune expired and excess files', async () => {
  await withFreshHome(async (home) => {
    const directory = join(home, 'state', 'codex-replica-compaction', 'fingerprints')
    mkdirSync(directory, { recursive: true })
    const now = Date.now()
    for (let index = 0; index < 1100; index += 1) {
      const file = join(directory, sidecarName(`sess-prune-${index}`))
      writeFileSync(file, JSON.stringify({ version: 1, sessionId: `sess-prune-${index}`, model: 'gpt-5' }))
      const time = new Date(now - (1100 - index) * 1000)
      utimesSync(file, time, time)
    }
    const expired = join(directory, sidecarName('sess-expired'))
    writeFileSync(expired, JSON.stringify({ version: 1, sessionId: 'sess-expired', model: 'gpt-5' }))
    const old = new Date(now - 31 * 24 * 60 * 60 * 1000)
    utimesSync(expired, old, old)
    prunePersistedFingerprints()
    const remaining = readdirSync(directory)
    assert.equal(remaining.length <= 1024, true)
    assert.equal(remaining.includes(sidecarName('sess-expired')), false)
  })
})

test('persisted compaction fingerprint saves enforce the file cap automatically', async () => {
  await withFreshHome(async (home) => {
    for (let index = 0; index < 1050; index += 1) {
      savePersistedFingerprint(`sess-auto-${index}`, { model: 'gpt-5' })
    }
    const directory = join(home, 'state', 'codex-replica-compaction', 'fingerprints')
    const remaining = readdirSync(directory)
    assert.equal(remaining.length <= 1024, true)
    assert.equal(remaining.length > 0, true)
  })
})

test('token budget runtime preserves active session claims across 4096 other sessions', () => {
  resetTokenBudgetRuntime()
  try {
    requestNewContextWindow('tb-active')
    for (let index = 0; index < 4096; index += 1) tokenBudgetSessionState(`tb-other-${index}`)
    const state = tokenBudgetSessionState('tb-active')
    assert.equal(state.newContextRequested, true)
    assert.equal(takeNewContextWindowRequest('tb-active'), true)
  } finally {
    resetTokenBudgetRuntime()
  }
})

test('token budget runtime retention stays bounded after both generations overflow', () => {
  resetTokenBudgetRuntime()
  try {
    requestNewContextWindow('tb-old-active')
    for (let index = 0; index < 5121; index += 1) tokenBudgetSessionState(`tb-flood-${index}`)
    assert.equal(tokenBudgetSessionState('tb-old-active').newContextRequested, false)
  } finally {
    resetTokenBudgetRuntime()
  }
})

test('fork history prunes expired snapshots on a lookup miss', async () => {
  await withFreshHome(async (home) => {
    resetForkHistoryForTests()
    captureChildForkSnapshot({
      childId: 'fork-prune-child',
      parentSessionId: 'fork-prune-parent',
      callId: 'call-1',
      taskName: 'worker',
      taskPath: '/root/worker',
      message: 'hello',
      authorPath: '/root',
      fork: true,
    })
    const file = join(childForkStoreDir(), 'snapshots', sidecarName('fork-prune-child'))
    assert.equal(existsSync(file), true)
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000)
    utimesSync(file, old, old)
    assert.equal(lookupChildFork('fork-prune-missing-child'), undefined)
    assert.equal(existsSync(file), false)
  })
})

test('fork history caps total in-memory request input bytes', () => {
  resetForkHistoryForTests()
  const payload = 'C'.repeat(200 * 1024)
  for (let index = 0; index < 64; index += 1) {
    rememberRequestInput(`fork-cap-parent-${index}`, [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: `${index}:${payload}` }] },
    ])
  }
  captureChildForkSnapshot({
    childId: 'fork-cap-oldest-child',
    parentSessionId: 'fork-cap-parent-0',
    callId: 'call-oldest',
    fork: true,
  })
  captureChildForkSnapshot({
    childId: 'fork-cap-newest-child',
    parentSessionId: 'fork-cap-parent-63',
    callId: 'call-newest',
    fork: true,
  })
  assert.equal(lookupChildFork('fork-cap-oldest-child')?.parentInput, undefined)
  assert.equal(lookupChildFork('fork-cap-newest-child')?.parentInput !== undefined, true)
  resetForkHistoryForTests()
})

test('agent/disposed wiring releases spawned, compaction and goal state', async () => {
  resetSpawnedAgentSettingsForTest()
  const listeners = new Map()
  const ctx = {
    tools: { register() { return () => {} }, getAll() { return [] } },
    effect(callback) { return callback() },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(handler)
      return () => {}
    },
    get() { return undefined },
    workingDirectory: { async ensure() { return process.cwd() }, host() { return undefined } },
  }
  await applyHostPlugin(ctx, {
    codexHome: process.env.CODEX_HOME,
    hooks: false,
    hooksEnabled: false,
    environmentTimezone: 'UTC',
    includeDshSkills: false,
  })
  const disposeHandlers = listeners.get('agent/disposed') ?? []
  assert.equal(disposeHandlers.length > 0, true)
  const agent = { id: 'disposed-agent', session: { id: 'disposed-session', header: {} } }
  rememberSpawnedAgentSettings(['disposed-agent', 'disposed-session'], { serviceTier: 'priority' })
  setCompactionCarryover('disposed-session', [{ text: 'old' }])
  setGoalTokenBudget(agent, 'goal-disposed', 1000)
  assert.equal(spawnedAgentSettings('disposed-session')?.serviceTier, 'priority')
  assert.equal(goalStateForTests().budgets, 1)
  for (const dispose of disposeHandlers) await dispose({ agent })
  assert.equal(spawnedAgentSettings('disposed-agent'), undefined)
  assert.equal(spawnedAgentSettings('disposed-session'), undefined)
  assert.equal(getCompactionCarryover('disposed-session'), undefined)
  assert.equal(goalStateForTests().budgets, 0)
})

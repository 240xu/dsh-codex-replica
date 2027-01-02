import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { apply as applyHostPlugin } from '../index.js'
import { registerContext, contextStateForTests } from '../src/context.js'
import {
  lookupSubagentPath,
  rememberSubagentPath,
  resetSubagentPaths,
} from '../src/subagent-paths.js'
import {
  rememberSpawnedAgentSettings,
  resetSpawnedAgentSettingsForTest,
  spawnedAgentSettings,
} from '../src/multi-agent-runtime.js'
import {
  getGoalTokenBudget,
  isGoalBudgetLimited,
  markGoalBudgetLimited,
  setGoalTokenBudget,
} from '../src/goal-state.js'
import {
  getCompactionCarryover,
  getCompactionEffort,
  getCompactionTriggerMetadata,
  getCompactionTurnModel,
  loadPersistedFingerprint,
  resetCompactionCarryoverForTests,
  resetCompactionTriggerMetadataForTests,
  savePersistedFingerprint,
  setCompactionCarryover,
  setCompactionEffort,
  setCompactionTriggerMetadata,
  setCompactionTurnModel,
} from '../src/compaction-state.js'
import {
  getMcpServerInstructions,
  replaceMcpServerInstructions,
  resetMcpServerInstructions,
} from '../src/mcp-state.js'
import {
  recallCodeModeGoalObjective,
  recallCodeModeNotifications,
  rememberCodeModeGoalObjective,
  rememberCodeModeNotification,
  resetCodeModeNotifyForTests,
} from '../src/code-mode-notify.js'
import {
  aliasChildFork,
  captureChildForkSnapshot,
  resetForkHistoryForTests,
  resetForkHistoryPersistenceForTests,
} from '../src/fork-history.js'
import {
  beginSubagentProxyAssignment,
  resetSubagentProxyAssignmentsForTest,
  subagentProxyIndexForSession,
} from '../src/subagent-proxy.js'

const PLUGIN_CONFIG = Object.freeze({
  codexHome: process.env.CODEX_HOME,
  hooks: false,
  hooksEnabled: false,
  environmentTimezone: 'UTC',
  includeDshSkills: false,
})

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function resetSessionModules() {
  resetSubagentPaths()
  resetSpawnedAgentSettingsForTest()
  resetMcpServerInstructions()
  resetCodeModeNotifyForTests()
  resetForkHistoryForTests()
  resetForkHistoryPersistenceForTests()
  resetSubagentProxyAssignmentsForTest()
  resetCompactionCarryoverForTests()
  resetCompactionTriggerMetadataForTests()
}

async function withFreshHome(fn) {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(process.env.TMPDIR ?? '/var/tmp', 'r15-delete-'))
  process.env.DSH_HOME = home
  resetSessionModules()
  try {
    return await fn(home)
  } finally {
    resetSessionModules()
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
}

function makeCtx(listeners, options = {}) {
  return {
    tools: {
      register() { return () => {} },
      getAll() { return [] },
      ...(options.setRoot === undefined ? {} : { setRoot(root) { return options.setRoot(root) } }),
    },
    effect(callback) {
      const dispose = callback()
      return () => { if (typeof dispose === 'function') dispose() }
    },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(handler)
      return () => {}
    },
    get(name) {
      if (name === 'credentials' && options.credentials !== undefined) return options.credentials
      return undefined
    },
    workingDirectory: {
      async ensure() { return process.cwd() },
      host() { return undefined },
    },
  }
}

async function emitEvent(listeners, event, payload) {
  const handlers = listeners.get(event) ?? []
  assert.ok(handlers.length > 0, `expected at least one ${event} listener`)
  for (const handler of handlers) await handler(payload)
}

async function seedContextBaseline(state, ids) {
  const preSteps = []
  const fakeCtx = {
    on(name, handler) {
      if (name === 'agent/pre-step') preSteps.push(handler)
    },
    get() { return undefined },
  }
  registerContext(fakeCtx, state)
  assert.equal(typeof preSteps[0], 'function')
  for (const id of ids) {
    try {
      await preSteps[0](
        {
          agent: { id, session: { id, header: {}, snapshotEvents: () => [] } },
          signal: new AbortController().signal,
        },
        async () => ({ kind: 'ok', messages: [] }),
      )
    } catch {
      // Baseline registration happens before optional host services are read.
    }
  }
}

test('workspace/session-deleted clears in-memory and durable state for deleted sessions only', async () => {
  await withFreshHome(async (home) => {
    const listeners = new Map()
    await applyHostPlugin(makeCtx(listeners), PLUGIN_CONFIG)
    assert.ok((listeners.get('workspace/session-deleted') ?? []).length > 0, 'plugin must subscribe to confirmed session deletion')
    assert.equal(listeners.has('api-session/removed'), false, 'api-session/removed is not proof of permanent deletion')

    const deletedRoot = 'r15-deleted-root'
    const deletedChild = 'r15-deleted-child'
    const deletedReserved = 'r15-deleted-child-reserved'
    const keepRoot = 'r15-keep-root'
    const keepChild = 'r15-keep-child'
    const keepReserved = 'r15-keep-child-reserved'

    // Context baseline state + goal budget notices.
    const contextState = {
      startInjected: new Set(),
      modes: new Map(),
      lastModes: new Map(),
      fingerprints: new Map(),
      snapshots: new Map(),
      goalObjectives: new Map(),
      goalBudgetNotices: new Set([`${deletedRoot}:goal-1`, `${keepRoot}:goal-1`]),
    }
    await seedContextBaseline(contextState, [deletedRoot, keepRoot])
    assert.equal(contextStateForTests().baselineKeys.includes(deletedRoot), true)
    assert.equal(contextStateForTests().baselineKeys.includes(keepRoot), true)

    // Goal tracking keyed by session/agent ids.
    const deletedAgent = { id: deletedRoot, session: { id: deletedRoot, snapshotEvents: () => [] } }
    const keepAgent = { id: keepRoot, session: { id: keepRoot, snapshotEvents: () => [] } }
    setGoalTokenBudget(deletedAgent, 'goal-deleted', 100)
    markGoalBudgetLimited(deletedAgent, 'goal-deleted')
    setGoalTokenBudget(keepAgent, 'goal-kept', 200)
    markGoalBudgetLimited(keepAgent, 'goal-kept')

    // Compaction memory + durable fingerprints.
    for (const id of [deletedRoot, keepRoot]) {
      setCompactionCarryover(id, [{ text: `carry-${id}` }])
      setCompactionTriggerMetadata(id, { trigger: 'auto' })
      setCompactionTurnModel(id, 'gpt-5.5')
      setCompactionEffort(id, 'high')
      savePersistedFingerprint(id, { model: 'gpt-5.5', compHash: `hash-${id}` })
    }
    const fingerprintDir = join(home, 'state', 'codex-replica-compaction', 'fingerprints')
    const deletedFingerprint = join(fingerprintDir, `${sha256(deletedRoot)}.json`)
    const keepFingerprint = join(fingerprintDir, `${sha256(keepRoot)}.json`)
    assert.equal(existsSync(deletedFingerprint), true)

    // MCP instructions keyed by session id.
    replaceMcpServerInstructions({ demo: 'deleted-mcp' }, deletedRoot)
    replaceMcpServerInstructions({ demo: 'keep-mcp' }, keepRoot)

    // Code Mode notify/objective memory (no writable sidecar path so memory is observable).
    const savedHome = process.env.DSH_HOME
    const savedCodexHome = process.env.CODEX_HOME
    delete process.env.DSH_HOME
    delete process.env.CODEX_HOME
    try {
      rememberCodeModeNotification(deletedRoot, 'call-1', 'DELETED-NOTIFY')
      rememberCodeModeGoalObjective(deletedRoot, 'call-1', 'DELETED-OBJECTIVE')
      rememberCodeModeNotification(keepRoot, 'call-1', 'KEPT-NOTIFY')
      rememberCodeModeGoalObjective(keepRoot, 'call-1', 'KEPT-OBJECTIVE')
    } finally {
      process.env.DSH_HOME = savedHome
      process.env.CODEX_HOME = savedCodexHome
    }

    // Subagent path registry (tree root + child aliases).
    rememberSubagentPath(deletedRoot, { taskName: 'root', taskPath: '/root', rootId: deletedRoot, name: 'root' })
    rememberSubagentPath(deletedChild, {
      taskName: 'worker', taskPath: '/root/worker', parentPath: '/root', rootId: deletedRoot, name: 'worker', reference: deletedChild,
    })
    rememberSubagentPath(deletedReserved, {
      taskName: 'worker', taskPath: '/root/worker', parentPath: '/root', rootId: deletedRoot, name: 'worker', reference: deletedChild,
    })
    rememberSubagentPath(keepRoot, { taskName: 'root', taskPath: '/root', rootId: keepRoot, name: 'root' })
    rememberSubagentPath(keepChild, {
      taskName: 'other', taskPath: '/root/other', parentPath: '/root', rootId: keepRoot, name: 'other', reference: keepChild,
    })

    // Spawned-agent settings grouped by aliases and rootId.
    rememberSpawnedAgentSettings([deletedReserved, deletedChild], { serviceTier: 'priority' }, { rootId: deletedRoot })
    rememberSpawnedAgentSettings([deletedRoot], { serviceTier: 'flex' }, { rootId: deletedRoot })
    rememberSpawnedAgentSettings([keepReserved, keepChild], { serviceTier: 'flex' }, { rootId: keepRoot })

    // Durable child fork snapshot + alias files.
    captureChildForkSnapshot({
      childId: deletedReserved,
      parentSessionId: deletedRoot,
      callId: 'call-deleted',
      taskName: 'worker',
      taskPath: '/root/worker',
      message: 'deleted',
      authorPath: '/root',
      fork: true,
    })
    aliasChildFork(deletedChild, deletedReserved)
    captureChildForkSnapshot({
      childId: keepReserved,
      parentSessionId: keepRoot,
      callId: 'call-kept',
      taskName: 'other',
      taskPath: '/root/other',
      message: 'kept',
      authorPath: '/root',
      fork: true,
    })
    aliasChildFork(keepChild, keepReserved)
    const forkDir = join(home, 'state', 'codex-replica', 'child-forks')
    const deletedSnapshot = join(forkDir, 'snapshots', `${sha256(deletedReserved)}.json`)
    const deletedAlias = join(forkDir, 'aliases', `${sha256(deletedChild)}.json`)
    const keepSnapshot = join(forkDir, 'snapshots', `${sha256(keepReserved)}.json`)
    const keepAlias = join(forkDir, 'aliases', `${sha256(keepChild)}.json`)
    assert.equal(existsSync(deletedSnapshot), true)
    assert.equal(existsSync(deletedAlias), true)

    // Subagent proxy assignments keyed by child aliases/root ids.
    beginSubagentProxyAssignment(deletedReserved, { rootId: deletedRoot })
    beginSubagentProxyAssignment(deletedChild, { rootId: deletedRoot })
    beginSubagentProxyAssignment(keepChild, { rootId: keepRoot })
    assert.notEqual(subagentProxyIndexForSession(deletedChild), undefined)
    assert.equal(subagentProxyIndexForSession(keepChild), 1)

    await emitEvent(listeners, 'workspace/session-deleted', { sessionIds: [deletedRoot, deletedChild] })

    // Context cleanup.
    assert.equal(contextStateForTests().baselineKeys.includes(deletedRoot), false)
    assert.equal(contextStateForTests().baselineKeys.includes(keepRoot), true)
    assert.deepEqual([...contextState.goalBudgetNotices], [`${keepRoot}:goal-1`])

    // Goal cleanup.
    assert.equal(getGoalTokenBudget(deletedAgent, 'goal-deleted'), undefined)
    assert.equal(isGoalBudgetLimited(deletedAgent, 'goal-deleted'), false)
    assert.equal(getGoalTokenBudget(keepAgent, 'goal-kept'), 200)
    assert.equal(isGoalBudgetLimited(keepAgent, 'goal-kept'), true)

    // Compaction cleanup.
    assert.equal(getCompactionCarryover(deletedRoot), undefined)
    assert.equal(getCompactionTriggerMetadata(deletedRoot), undefined)
    assert.equal(getCompactionTurnModel(deletedRoot), undefined)
    assert.equal(getCompactionEffort(deletedRoot), undefined)
    assert.equal(getCompactionCarryover(keepRoot) !== undefined, true)
    assert.equal(getCompactionTriggerMetadata(keepRoot) !== undefined, true)
    assert.equal(getCompactionTurnModel(keepRoot) !== undefined, true)
    assert.equal(getCompactionEffort(keepRoot) !== undefined, true)
    assert.equal(existsSync(deletedFingerprint), false)
    assert.equal(existsSync(keepFingerprint), true)
    assert.equal(loadPersistedFingerprint(keepRoot)?.compHash, `hash-${keepRoot}`)

    // MCP cleanup.
    assert.equal(getMcpServerInstructions('demo', [deletedRoot]), undefined)
    assert.equal(getMcpServerInstructions('demo', [keepRoot]), 'keep-mcp')

    // Code Mode notify cleanup.
    assert.deepEqual(recallCodeModeNotifications(deletedRoot, 'call-1'), [])
    assert.equal(recallCodeModeGoalObjective(deletedRoot, 'call-1'), undefined)
    assert.deepEqual(recallCodeModeNotifications(keepRoot, 'call-1'), ['KEPT-NOTIFY'])
    assert.equal(recallCodeModeGoalObjective(keepRoot, 'call-1'), 'KEPT-OBJECTIVE')

    // Subagent paths cleanup (memory + disk).
    for (const id of [deletedRoot, deletedChild, deletedReserved]) {
      assert.equal(lookupSubagentPath(id), undefined, `path entry ${id} must be removed`)
    }
    assert.equal(lookupSubagentPath(keepRoot)?.taskPath, '/root')
    assert.equal(lookupSubagentPath(keepChild)?.taskPath, '/root/other')
    const pathsDisk = JSON.parse(readFileSync(join(home, 'state', 'codex-replica', 'subagent-paths.json'), 'utf8'))
    assert.deepEqual(Object.keys(pathsDisk).sort(), [keepChild, keepRoot].sort())

    // Spawned-agent settings cleanup (memory + disk).
    for (const id of [deletedRoot, deletedChild, deletedReserved]) {
      assert.equal(spawnedAgentSettings(id), undefined, `spawned settings ${id} must be removed`)
    }
    assert.equal(spawnedAgentSettings(keepChild)?.serviceTier, 'flex')
    assert.equal(spawnedAgentSettings(keepReserved)?.serviceTier, 'flex')
    const settingsDisk = JSON.parse(readFileSync(join(home, 'state', 'codex-replica', 'subagent-settings.json'), 'utf8'))
    assert.deepEqual(Object.keys(settingsDisk.entries).sort(), [keepChild, keepReserved].sort())

    // Fork snapshot/alias file cleanup.
    assert.equal(existsSync(deletedSnapshot), false)
    assert.equal(existsSync(deletedAlias), false)
    assert.equal(existsSync(keepSnapshot), true)
    assert.equal(existsSync(keepAlias), true)

    // Subagent proxy assignments cleanup (disk + reloaded view).
    const proxiesDisk = JSON.parse(readFileSync(join(home, 'state', 'codex-replica', 'subagent-proxies.json'), 'utf8'))
    assert.equal(Object.hasOwn(proxiesDisk.assignments, deletedChild), false)
    assert.equal(Object.hasOwn(proxiesDisk.assignments, deletedReserved), false)
    assert.deepEqual(proxiesDisk.assignments, { [keepChild]: 1 })
    assert.equal(Object.hasOwn(proxiesDisk.nextByRoot, deletedRoot), false)
    assert.equal(proxiesDisk.nextByRoot[keepRoot], 2)
    assert.equal(subagentProxyIndexForSession(deletedChild), undefined)
    assert.equal(subagentProxyIndexForSession(deletedReserved), undefined)
    assert.equal(subagentProxyIndexForSession(keepChild), 1)
  })
})

test('workspace/session-deleted ignores malformed payloads and never follows unrelated sidecar links', async () => {
  await withFreshHome(async (home) => {
    const listeners = new Map()
    await applyHostPlugin(makeCtx(listeners), PLUGIN_CONFIG)

    rememberSubagentPath('r15-keep-session', { taskPath: '/root', rootId: 'r15-keep-session', name: 'root' })
    const keepTarget = join(home, 'r15-keep-target.json')
    writeFileSync(keepTarget, 'KEEP')
    const snapshotDir = join(home, 'state', 'codex-replica', 'child-forks', 'snapshots')
    mkdirSync(snapshotDir, { recursive: true })
    const linkPath = join(snapshotDir, `${sha256('r15-linked-session')}.json`)
    symlinkSync(keepTarget, linkPath)

    await emitEvent(listeners, 'workspace/session-deleted', { sessionIds: ['r15-linked-session'] })
    assert.equal(readFileSync(keepTarget, 'utf8'), 'KEEP', 'deleting a sidecar must not follow a symlink')
    assert.equal(existsSync(linkPath), false)

    await emitEvent(listeners, 'workspace/session-deleted', { sessionIds: ['r15-unknown', '', null, 7, {}] })
    assert.equal(lookupSubagentPath('r15-keep-session')?.taskPath, '/root')

    await emitEvent(listeners, 'workspace/session-deleted', {})
    await emitEvent(listeners, 'workspace/session-deleted', { sessionIds: 'r15-single-string' })

    const proxyFile = join(home, 'state', 'codex-replica', 'subagent-proxies.json')
    mkdirSync(dirname(proxyFile), { recursive: true })
    writeFileSync(proxyFile, '{not json')
    await emitEvent(listeners, 'workspace/session-deleted', { sessionIds: ['r15-malformed-proxy-session'] })
    assert.equal(readFileSync(proxyFile, 'utf8'), '{not json')
  })
})

test('workspace/session-deleted for one child session never purges a surviving root tree', async () => {
  await withFreshHome(async (home) => {
    const listeners = new Map()
    await applyHostPlugin(makeCtx(listeners), PLUGIN_CONFIG)
    const liveRoot = 'r15-live-root'
    const liveChild = 'r15-live-child'
    const deletedChild = 'r15-child-deleted-alone'

    rememberSubagentPath(liveRoot, { taskName: 'root', taskPath: '/root', rootId: liveRoot, name: 'root' })
    rememberSubagentPath(liveChild, {
      taskName: 'live', taskPath: '/root/live', parentPath: '/root', rootId: liveRoot, name: 'live', reference: liveChild,
    })
    rememberSubagentPath(deletedChild, {
      taskName: 'orphan', taskPath: '/root/orphan', parentPath: '/root', rootId: liveRoot, name: 'orphan', reference: deletedChild,
    })
    rememberSpawnedAgentSettings([liveChild], { serviceTier: 'flex' }, { rootId: liveRoot })
    rememberSpawnedAgentSettings([deletedChild], { serviceTier: 'priority' }, { rootId: liveRoot })
    beginSubagentProxyAssignment(deletedChild, { rootId: liveRoot })
    beginSubagentProxyAssignment(liveChild, { rootId: liveRoot })

    await emitEvent(listeners, 'workspace/session-deleted', { sessionIds: [deletedChild] })

    assert.equal(lookupSubagentPath(deletedChild), undefined)
    assert.equal(lookupSubagentPath(liveRoot)?.taskPath, '/root')
    assert.equal(lookupSubagentPath(liveChild)?.taskPath, '/root/live')
    assert.equal(spawnedAgentSettings(deletedChild), undefined)
    assert.equal(spawnedAgentSettings(liveChild)?.serviceTier, 'flex')
    const pathsDisk = JSON.parse(readFileSync(join(home, 'state', 'codex-replica', 'subagent-paths.json'), 'utf8'))
    assert.deepEqual(Object.keys(pathsDisk).sort(), [liveChild, liveRoot].sort())
    const settingsDisk = JSON.parse(readFileSync(join(home, 'state', 'codex-replica', 'subagent-settings.json'), 'utf8'))
    assert.deepEqual(Object.keys(settingsDisk.entries), [liveChild])
    const proxiesDisk = JSON.parse(readFileSync(join(home, 'state', 'codex-replica', 'subagent-proxies.json'), 'utf8'))
    assert.equal(Object.hasOwn(proxiesDisk.assignments, deletedChild), false)
    assert.equal(proxiesDisk.assignments[liveChild], 2)
    assert.equal(proxiesDisk.nextByRoot[liveRoot], 3)
  })
})

test('api-session/removed is not wired to durable cleanup for older hosts', async () => {
  await withFreshHome(async () => {
    const listeners = new Map()
    await applyHostPlugin(makeCtx(listeners), PLUGIN_CONFIG)
    assert.equal(listeners.has('api-session/removed'), false)
    rememberSubagentPath('r15-released-session', { taskPath: '/root', rootId: 'r15-released-session', name: 'root' })
    for (const handler of listeners.get('api-session/removed') ?? []) await handler('r15-released-session')
    assert.equal(lookupSubagentPath('r15-released-session')?.taskPath, '/root')
  })
})

test('workspace/session-deleted removes spawned settings written by another host process', async () => {
  await withFreshHome(async (home) => {
    rememberSpawnedAgentSettings(['r15-local-keep'], { serviceTier: 'flex' }, { rootId: 'r15-local-root' })
    const settingsFile = join(home, 'state', 'codex-replica', 'subagent-settings.json')
    const parsed = JSON.parse(readFileSync(settingsFile, 'utf8'))
    const updatedAt = Date.now()
    parsed.entries['r15-external-deleted'] = {
      groupId: 'r15-external-group-deleted',
      rootId: 'r15-external-root',
      updatedAt,
      settings: { serviceTier: 'priority' },
    }
    parsed.entries['r15-external-keep'] = {
      groupId: 'r15-external-group-keep',
      rootId: 'r15-external-root',
      updatedAt,
      settings: { serviceTier: 'flex' },
    }
    writeFileSync(settingsFile, JSON.stringify(parsed))

    const listeners = new Map()
    await applyHostPlugin(makeCtx(listeners), PLUGIN_CONFIG)
    await emitEvent(listeners, 'workspace/session-deleted', { sessionIds: ['r15-external-deleted'] })

    const after = JSON.parse(readFileSync(settingsFile, 'utf8'))
    assert.equal(Object.hasOwn(after.entries, 'r15-external-deleted'), false)
    assert.equal(Object.hasOwn(after.entries, 'r15-external-keep'), true)
    assert.equal(Object.hasOwn(after.entries, 'r15-local-keep'), true)
    assert.equal(spawnedAgentSettings('r15-external-deleted'), undefined)
    assert.equal(spawnedAgentSettings('r15-external-keep')?.serviceTier, 'flex')
  })
})

test('agent/disposed releases the image-plan refresh throttle for disposed sessions', async () => {
  await withFreshHome(async () => {
    let toolRoot
    const credentialCalls = []
    const listeners = new Map()
    const ctx = makeCtx(listeners, {
      setRoot(root) {
        toolRoot = root
        return () => { if (toolRoot === root) toolRoot = undefined }
      },
      credentials: {
        async readRecord() {
          credentialCalls.push(Date.now())
          return { payload: { accounts: [] } }
        },
      },
    })
    await applyHostPlugin(ctx, PLUGIN_CONFIG)
    assert.notEqual(toolRoot, undefined, 'filtered tool root should be installed')

    const agent = {
      id: 'r15-image-agent',
      model: { current: () => ({ provider: 'codex-replica-subscription', model: 'gpt-5.5' }) },
      session: { id: 'r15-image-session', header: {}, snapshotEvents: () => [] },
    }
    await emitEvent(listeners, 'agent/created', { agent, source: 'new' })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(credentialCalls.length, 1)

    toolRoot.get('image_gen__imagegen', agent)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(credentialCalls.length, 1, 'admission inside the 30s window should reuse the cached throttle')

    await emitEvent(listeners, 'agent/disposed', { agent })
    toolRoot.get('image_gen__imagegen', agent)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(credentialCalls.length, 2, 'disposal must clear the session refresh throttle entry')
  })
})

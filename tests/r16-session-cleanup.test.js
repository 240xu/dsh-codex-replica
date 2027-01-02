import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { apply as applyHostPlugin } from '../index.js'
import { resetSubagentPaths } from '../src/subagent-paths.js'
import { resetSpawnedAgentSettingsForTest } from '../src/multi-agent-runtime.js'
import { resetMcpServerInstructions } from '../src/mcp-state.js'
import { resetCodeModeNotifyForTests } from '../src/code-mode-notify.js'
import {
  aliasChildFork,
  captureChildForkSnapshot,
  forkHistoryCacheStatsForTests,
  lookupChildFork,
  lookupResponseToolItem,
  rememberRequestInput,
  rememberResponseToolItems,
  resetForkHistoryForTests,
  resetForkHistoryPersistenceForTests,
} from '../src/fork-history.js'
import * as forkHistory from '../src/fork-history.js'
import {
  beginSubagentProxyAssignment,
  resetSubagentProxyAssignmentsForTest,
  subagentProxyIndexForSession,
} from '../src/subagent-proxy.js'
import {
  resetCompactionCarryoverForTests,
  resetCompactionTriggerMetadataForTests,
} from '../src/compaction-state.js'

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
  const home = mkdtempSync(join(process.env.TMPDIR ?? '/var/tmp', 'r16-cleanup-'))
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

function makeCtx(listeners) {
  return {
    tools: {
      register() { return () => {} },
      getAll() { return [] },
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
    get() { return undefined },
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

test('workspace/session-deleted honors a fresh .steal guard and recovers a stale one before stealing a stale lock', async () => {
  await withFreshHome(async (home) => {
    const listeners = new Map()
    await applyHostPlugin(makeCtx(listeners), PLUGIN_CONFIG)
    beginSubagentProxyAssignment('r16-lock-deleted', { rootId: 'r16-lock-root' })
    beginSubagentProxyAssignment('r16-lock-keep', { rootId: 'r16-lock-root' })

    const proxyFile = join(home, 'state', 'codex-replica', 'subagent-proxies.json')
    const lockFile = `${proxyFile}.lock`
    const guardFile = `${lockFile}.steal`
    const oldTime = new Date(Date.now() - 10_000)
    writeFileSync(lockFile, JSON.stringify({ token: 'stale-lock-token', pid: 2147483647, createdAt: oldTime.getTime() }), { mode: 0o600 })
    utimesSync(lockFile, oldTime, oldTime)
    writeFileSync(guardFile, JSON.stringify({ token: 'fresh-guard-token', pid: process.pid, createdAt: Date.now() }), { mode: 0o600 })

    await emitEvent(listeners, 'workspace/session-deleted', { sessionIds: ['r16-lock-deleted'] })

    const blocked = JSON.parse(readFileSync(proxyFile, 'utf8'))
    assert.equal(Object.hasOwn(blocked.assignments, 'r16-lock-deleted'), true, 'a fresh steal guard must block stale-lock removal')
    assert.equal(existsSync(lockFile), true, 'the stale lock must remain while a live steal guard is held')
    assert.equal(existsSync(guardFile), true, 'cleanup must not remove a fresh guard it did not create')
    assert.equal(subagentProxyIndexForSession('r16-lock-deleted'), 1)

    // Abandoned guard: once it is stale, the next attempt reclaims it and
    // steals the stale lock so cleanup can proceed.
    utimesSync(guardFile, oldTime, oldTime)
    await emitEvent(listeners, 'workspace/session-deleted', { sessionIds: ['r16-lock-deleted'] })

    const cleaned = JSON.parse(readFileSync(proxyFile, 'utf8'))
    assert.equal(Object.hasOwn(cleaned.assignments, 'r16-lock-deleted'), false)
    assert.equal(cleaned.assignments['r16-lock-keep'], 2)
    assert.equal(existsSync(lockFile), false, 'the acquired lock must be released after cleanup')
    assert.equal(existsSync(guardFile), false, 'the stale steal guard must be removed')
    assert.equal(subagentProxyIndexForSession('r16-lock-deleted'), undefined)
  })
})

test('clearForkHistoryForSessions clears fork caches, aliases, and negative misses', async () => {
  await withFreshHome(async (home) => {
    const primary = 'r16-clear-primary'
    const alias = 'r16-clear-alias'
    captureChildForkSnapshot({
      childId: primary,
      parentSessionId: 'r16-clear-parent',
      callId: 'call-clear',
      taskName: 'worker',
      taskPath: '/root/worker',
      message: 'clear',
      authorPath: '/root',
      fork: true,
    })
    aliasChildFork(alias, primary)
    rememberRequestInput(primary, [{ role: 'user', content: 'PRIMARY-INPUT' }])
    rememberRequestInput(alias, [{ role: 'user', content: 'ALIAS-INPUT' }])
    rememberResponseToolItems(primary, [{ call_id: 'call-clear', output: 'PRIMARY-OUTPUT' }])
    rememberResponseToolItems(alias, [{ call_id: 'call-alias', output: 'ALIAS-OUTPUT' }])
    assert.equal(lookupChildFork(primary)?.message, 'clear')
    assert.equal(lookupChildFork(alias)?.message, 'clear')

    // Remove durable files so post-clear lookups cannot reload the snapshot.
    resetForkHistoryPersistenceForTests()
    assert.equal(lookupChildFork('r16-clear-miss'), undefined, 'prime a negative lookup miss')
    const snapshotDir = join(home, 'state', 'codex-replica', 'child-forks', 'snapshots')
    mkdirSync(snapshotDir, { recursive: true })
    writeFileSync(join(snapshotDir, `${sha256('r16-clear-miss')}.json`), JSON.stringify({
      version: 1,
      childId: 'r16-clear-miss',
      createdAt: Date.now(),
      snapshot: {
        parentSessionId: 'r16-clear-parent',
        callId: 'call-miss',
        taskName: 'miss',
        taskPath: '/root/miss',
        message: 'from-disk',
        authorPath: '/root',
        fork: true,
        messageFormat: 'encrypted',
      },
    }))
    assert.equal(lookupChildFork('r16-clear-miss'), undefined, 'the negative miss must still be cached before clearing')

    assert.equal(typeof forkHistory.clearForkHistoryForSessions, 'function')
    forkHistory.clearForkHistoryForSessions([alias])
    forkHistory.clearForkHistoryForSessions(['r16-clear-miss'])
    forkHistory.clearForkHistoryForSessions([])
    forkHistory.clearForkHistoryForSessions(undefined)

    assert.deepEqual(forkHistoryCacheStatsForTests(), { primaries: 0, keys: 0, bytes: 0 })
    assert.equal(lookupResponseToolItem(primary, 'call-clear'), undefined)
    assert.equal(lookupResponseToolItem(alias, 'call-alias'), undefined)

    captureChildForkSnapshot({
      childId: 'r16-clear-probe',
      parentSessionId: primary,
      callId: 'call-clear',
      taskName: 'probe',
      taskPath: '/root/probe',
      message: 'probe',
      authorPath: '/root',
      fork: true,
    })
    const probe = lookupChildFork('r16-clear-probe')
    assert.equal(probe?.parentInput, undefined, 'deleted primary request input must not remain cached')
    assert.equal(probe?.toolItem, undefined, 'deleted primary tool item must not remain cached')
    assert.equal(lookupChildFork('r16-clear-miss')?.message, 'from-disk', 'clearing the id must also clear its negative miss')
  })
})

test('clearForkHistoryForSessions releases bounded request and response byte totals', async () => {
  await withFreshHome(async () => {
    const big = 'x'.repeat(3 * 1024 * 1024)
    const deleted = 'r16-total-deleted'
    rememberRequestInput(deleted, [{ role: 'user', content: big }])
    rememberResponseToolItems(deleted, [{ call_id: 'call-total-deleted', payload: big }])
    assert.equal(typeof forkHistory.clearForkHistoryForSessions, 'function')
    forkHistory.clearForkHistoryForSessions([deleted])
    assert.equal(lookupResponseToolItem(deleted, 'call-total-deleted'), undefined)

    // Two 3 MiB entries fit within the 8 MiB total budget only when the
    // deleted entry's bytes were subtracted from the running totals.
    rememberRequestInput('r16-total-keep-a', [{ role: 'user', content: big }])
    rememberRequestInput('r16-total-keep-b', [{ role: 'user', content: big }])
    rememberResponseToolItems('r16-total-keep-a', [{ call_id: 'call-a', payload: big }])
    rememberResponseToolItems('r16-total-keep-b', [{ call_id: 'call-b', payload: big }])

    assert.notEqual(lookupResponseToolItem('r16-total-keep-a', 'call-a'), undefined)
    assert.notEqual(lookupResponseToolItem('r16-total-keep-b', 'call-b'), undefined)
    captureChildForkSnapshot({
      childId: 'r16-total-probe-a',
      parentSessionId: 'r16-total-keep-a',
      callId: 'call-a',
      taskName: 'probe-a',
      taskPath: '/root/probe-a',
      message: 'probe',
      authorPath: '/root',
      fork: true,
    })
    assert.ok(lookupChildFork('r16-total-probe-a')?.parentInput, 'kept request input must survive after deleted bytes are released')
  })
})

test('workspace/session-deleted clears fork-history memory and disk state for a deleted alias only', async () => {
  await withFreshHome(async (home) => {
    const listeners = new Map()
    await applyHostPlugin(makeCtx(listeners), PLUGIN_CONFIG)
    const deletedPrimary = 'r16-fork-deleted-primary'
    const deletedAlias = 'r16-fork-deleted-alias'
    const keepPrimary = 'r16-fork-keep-primary'
    const keepAlias = 'r16-fork-keep-alias'
    rememberRequestInput(deletedPrimary, [{ role: 'user', content: 'DELETED-PARENT' }])
    rememberResponseToolItems(deletedPrimary, [{ call_id: 'call-deleted', output: 'DELETED-TOOL' }])
    rememberRequestInput(keepPrimary, [{ role: 'user', content: 'KEPT-PARENT' }])
    rememberResponseToolItems(keepPrimary, [{ call_id: 'call-kept', output: 'KEPT-TOOL' }])
    captureChildForkSnapshot({
      childId: deletedPrimary,
      parentSessionId: deletedPrimary,
      callId: 'call-deleted',
      taskName: 'deleted',
      taskPath: '/root/deleted',
      message: 'deleted',
      authorPath: '/root',
      fork: true,
    })
    aliasChildFork(deletedAlias, deletedPrimary)
    captureChildForkSnapshot({
      childId: keepPrimary,
      parentSessionId: keepPrimary,
      callId: 'call-kept',
      taskName: 'kept',
      taskPath: '/root/kept',
      message: 'kept',
      authorPath: '/root',
      fork: true,
    })
    aliasChildFork(keepAlias, keepPrimary)
    assert.equal(lookupChildFork(deletedAlias)?.message, 'deleted')
    assert.equal(lookupResponseToolItem(deletedPrimary, 'call-deleted')?.output, 'DELETED-TOOL')

    const forkDir = join(home, 'state', 'codex-replica', 'child-forks')
    const deletedSnapshot = join(forkDir, 'snapshots', `${sha256(deletedPrimary)}.json`)
    const deletedAliasFile = join(forkDir, 'aliases', `${sha256(deletedAlias)}.json`)
    const keepSnapshot = join(forkDir, 'snapshots', `${sha256(keepPrimary)}.json`)
    const keepAliasFile = join(forkDir, 'aliases', `${sha256(keepAlias)}.json`)
    assert.equal(existsSync(deletedSnapshot), true)
    assert.equal(existsSync(deletedAliasFile), true)

    await emitEvent(listeners, 'workspace/session-deleted', { sessionIds: [deletedAlias] })

    assert.equal(lookupChildFork(deletedPrimary), undefined)
    assert.equal(lookupChildFork(deletedAlias), undefined)
    assert.equal(lookupResponseToolItem(deletedPrimary, 'call-deleted'), undefined)
    assert.equal(existsSync(deletedSnapshot), false)
    assert.equal(existsSync(deletedAliasFile), false)

    assert.equal(lookupChildFork(keepPrimary)?.message, 'kept')
    assert.equal(lookupChildFork(keepAlias)?.message, 'kept')
    assert.equal(lookupChildFork(keepPrimary)?.parentInput?.[0]?.content, 'KEPT-PARENT')
    assert.equal(lookupChildFork(keepPrimary)?.toolItem?.output, 'KEPT-TOOL')
    assert.equal(lookupResponseToolItem(keepPrimary, 'call-kept')?.output, 'KEPT-TOOL')
    assert.equal(existsSync(keepSnapshot), true)
    assert.equal(existsSync(keepAliasFile), true)

    captureChildForkSnapshot({
      childId: 'r16-fork-probe',
      parentSessionId: deletedPrimary,
      callId: 'call-deleted',
      taskName: 'probe',
      taskPath: '/root/probe',
      message: 'probe',
      authorPath: '/root',
      fork: true,
    })
    assert.equal(lookupChildFork('r16-fork-probe')?.parentInput, undefined)
    assert.equal(lookupChildFork('r16-fork-probe')?.toolItem, undefined)
  })
})

test('workspace/session-deleted clears a >64KiB subagent-proxies.json sidecar and preserves unknown fields', async () => {
  await withFreshHome(async (home) => {
    const listeners = new Map()
    await applyHostPlugin(makeCtx(listeners), PLUGIN_CONFIG)
    const proxyFile = join(home, 'state', 'codex-replica', 'subagent-proxies.json')
    mkdirSync(dirname(proxyFile), { recursive: true })
    const assignments = {}
    for (let index = 0; index < 1500; index += 1) {
      assignments[`r16-keep-session-${String(index).padStart(4, '0')}-${'x'.repeat(24)}`] = index
    }
    assignments['r16-large-deleted-a'] = 1
    assignments['r16-large-deleted-b'] = 2
    const nextByRoot = {
      'r16-large-deleted-root': 3,
      'r16-large-keep-root': 7,
    }
    const sidecar = {
      version: 1,
      assignments,
      nextByRoot,
      futureField: { nested: [1, 'two', { three: true }] },
      updatedBy: 'writer-v2',
    }
    writeFileSync(proxyFile, JSON.stringify(sidecar))
    assert.ok(statSync(proxyFile).size > 64 * 1024, 'fixture must exceed the legacy 64 KiB cap')

    await emitEvent(listeners, 'workspace/session-deleted', {
      sessionIds: ['r16-large-deleted-a', 'r16-large-deleted-b', 'r16-large-deleted-root'],
    })

    const after = JSON.parse(readFileSync(proxyFile, 'utf8'))
    assert.equal(after.version, 1)
    assert.equal(Object.hasOwn(after.assignments, 'r16-large-deleted-a'), false)
    assert.equal(Object.hasOwn(after.assignments, 'r16-large-deleted-b'), false)
    assert.equal(Object.hasOwn(after.nextByRoot, 'r16-large-deleted-root'), false)
    assert.equal(Object.keys(after.assignments).length, 1500)
    assert.equal(after.assignments['r16-keep-session-0000-xxxxxxxxxxxxxxxxxxxxxxxx'], 0)
    assert.equal(after.assignments['r16-keep-session-1499-xxxxxxxxxxxxxxxxxxxxxxxx'], 1499)
    assert.equal(after.nextByRoot['r16-large-keep-root'], 7)
    assert.deepEqual(after.futureField, sidecar.futureField)
    assert.equal(after.updatedBy, 'writer-v2')
    assert.deepEqual(
      readdirSync(dirname(proxyFile)).filter((name) => name.startsWith('subagent-proxies.json.')),
      [],
      'cleanup must release its lock and leave no temp or steal-guard files',
    )
  })
})

test('apply resolves when the host MCP bridge preload rejects', () => {
  const indexUrl = new URL('../index.js', import.meta.url).href
  const script = `
    import { registerHooks } from 'node:module'
    const indexUrl = ${JSON.stringify(indexUrl)}
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === './src/mcp-host-bridge.js' && context.parentURL === indexUrl) {
          return {
            url: 'data:text/javascript,' + encodeURIComponent('export async function getHostMcpBridge(){ throw new Error("preload boom") }'),
            shortCircuit: true,
          }
        }
        return nextResolve(specifier, context)
      },
    })
    const { apply } = await import(indexUrl)
    const ctx = {
      tools: { register() { return () => {} }, getAll() { return [] } },
      effect(callback) { const dispose = callback(); return () => { if (typeof dispose === 'function') dispose() } },
      on() { return () => {} },
      get() { return undefined },
      workingDirectory: { async ensure() { return process.cwd() } },
    }
    await apply(ctx, {
      codexHome: process.env.CODEX_HOME,
      hooks: false,
      hooksEnabled: false,
      environmentTimezone: 'UTC',
      includeDshSkills: false,
    })
    console.log('BRIDGE_APPLY_RESOLVED')
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(),
    env: process.env,
    encoding: 'utf8',
    timeout: 30_000,
  })
  assert.equal(result.status, 0, `child plugin apply failed: ${result.stderr}`)
  assert.match(result.stdout, /BRIDGE_APPLY_RESOLVED/)
})

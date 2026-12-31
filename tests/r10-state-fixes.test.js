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
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  clearImageOriginalsMemory,
  pruneImageOriginalsSidecars,
  recallImageOriginal,
  recallImageRecord,
  rememberImageOriginal,
} from '../src/image-originals.js'
import {
  pruneCodeModeNotifySidecars,
  recallCodeModeGoalObjective,
  recallCodeModeNotifications,
  rememberCodeModeGoalObjective,
  rememberCodeModeNotification,
  resetCodeModeNotifyForTests,
} from '../src/code-mode-notify.js'
import {
  captureChildForkSnapshot,
  forkHistoryCacheStatsForTests,
  lookupChildFork,
  rememberRequestInput,
  resetForkHistoryForTests,
} from '../src/fork-history.js'
import {
  clearGoalStateForSessions,
  clearGoalTokenBudget,
  getGoalTokenBudget,
  goalStateForTests,
  markGoalBudgetLimited,
  setGoalTokenBudget,
} from '../src/goal-state.js'

async function withFreshHome(fn) {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(process.env.TMPDIR ?? '/var/tmp', 'r10-state-'))
  process.env.DSH_HOME = home
  try {
    return await fn(home)
  } finally {
    process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
}

function directoryBytes(directory) {
  let total = 0
  for (const name of readdirSync(directory)) {
    try {
      total += statSync(join(directory, name)).size
    } catch {
      // Ignore files removed concurrently.
    }
  }
  return total
}

function sidecarName(value) {
  return `${createHash('sha256').update(value).digest('hex')}.json`
}

test('image originals sidecar directory failure does not throw and keeps memory fallback', async () => {
  await withFreshHome(async (home) => {
    writeFileSync(join(home, 'cache'), 'not a directory')
    clearImageOriginalsMemory()
    assert.doesNotThrow(() => {
      rememberImageOriginal({ attachmentId: 'blocked-image', width: 10, height: 10 }, Buffer.from('abc'), 'image/png')
    })
    assert.equal(recallImageOriginal({ attachmentId: 'blocked-image' })?.data.toString(), 'abc')
  })
  await withFreshHome(async (home) => {
    mkdirSync(join(home, 'cache'))
    writeFileSync(join(home, 'cache', 'codex-replica-image-originals'), 'not a directory')
    clearImageOriginalsMemory()
    assert.doesNotThrow(() => {
      rememberImageOriginal({ attachmentId: 'blocked-image-2', width: 10, height: 10 }, Buffer.from('def'), 'image/png')
    })
    assert.equal(recallImageRecord({ attachmentId: 'blocked-image-2' })?.data?.toString(), 'def')
  })
})

test('code-mode-notify sidecar directory failure does not throw and keeps memory fallback', async () => {
  await withFreshHome(async (home) => {
    writeFileSync(join(home, 'cache'), 'not a directory')
    resetCodeModeNotifyForTests()
    assert.doesNotThrow(() => rememberCodeModeNotification('blocked-session', 'call-1', 'NOTIFY'))
    assert.doesNotThrow(() => rememberCodeModeGoalObjective('blocked-session', 'call-1', 'OBJECTIVE'))
    assert.deepEqual(recallCodeModeNotifications('blocked-session', 'call-1'), ['NOTIFY'])
    assert.equal(recallCodeModeGoalObjective('blocked-session', 'call-1'), 'OBJECTIVE')
  })
})

test('image originals sidecar persists large preservable entries and enforces a byte budget', async () => {
  await withFreshHome(async (home) => {
    clearImageOriginalsMemory()
    const big = Buffer.alloc(12 * 1024 * 1024, 0x41)
    rememberImageOriginal({ attachmentId: 'oversized-image', width: 10, height: 10 }, big, 'image/png')
    const directory = join(home, 'cache', 'codex-replica-image-originals')
    assert.equal(existsSync(directory) ? readdirSync(directory).length : 0, 1)
    clearImageOriginalsMemory()
    assert.equal(recallImageOriginal({ attachmentId: 'oversized-image' })?.data.length, big.length)
    rmSync(join(directory, sidecarName('oversized-image')))

    for (let index = 0; index < 8; index += 1) {
      rememberImageOriginal({ attachmentId: `budget-image-${index}`, width: 10, height: 10 }, Buffer.alloc(300, 0x42 + index), 'image/png')
    }
    clearImageOriginalsMemory()
    const files = readdirSync(directory)
    assert.equal(files.length, 8)
    const now = Date.now()
    for (let index = 0; index < 8; index += 1) {
      const file = join(directory, sidecarName(`budget-image-${index}`))
      assert.equal(existsSync(file), true)
      const time = new Date(now - (8 - index) * 1000)
      utimesSync(file, time, time)
    }
    pruneImageOriginalsSidecars(now, 512, 1000)
    assert.ok(directoryBytes(directory) <= 1000)
    assert.equal(existsSync(join(directory, sidecarName('budget-image-0'))), false)
    assert.equal(existsSync(join(directory, sidecarName('budget-image-7'))), true)
    assert.equal(recallImageOriginal({ attachmentId: 'budget-image-7' })?.data.length, 300)
  })
})

test('code-mode-notify sidecars reject oversized entries and enforce a byte budget', async () => {
  await withFreshHome(async (home) => {
    resetCodeModeNotifyForTests()
    const big = 'X'.repeat(1024 * 1024 + 100)
    rememberCodeModeNotification('oversized-session', 'big-call', big)
    rememberCodeModeGoalObjective('oversized-session', 'big-call', big)
    const notifyDir = join(home, 'cache', 'codex-replica-code-mode-notify')
    const goalDir = join(home, 'cache', 'codex-replica-code-mode-goal')
    assert.equal(existsSync(notifyDir) ? readdirSync(notifyDir).length : 0, 0)
    assert.equal(existsSync(goalDir) ? readdirSync(goalDir).length : 0, 0)
    assert.deepEqual(recallCodeModeNotifications('oversized-session', 'big-call'), [big])
    assert.equal(recallCodeModeGoalObjective('oversized-session', 'big-call'), big)

    resetCodeModeNotifyForTests()
    for (let index = 0; index < 12; index += 1) {
      rememberCodeModeNotification(`budget-session-${index}`, `call-${index}`, 'hello')
      rememberCodeModeGoalObjective(`budget-session-${index}`, `call-${index}`, 'goal-objective-payload')
    }
    const now = Date.now()
    for (const directory of [notifyDir, goalDir]) {
      for (let index = 0; index < 12; index += 1) {
        const file = join(directory, sidecarName(`budget-session-${index}\u0000call-${index}`))
        assert.equal(existsSync(file), true)
        const time = new Date(now - (12 - index) * 1000)
        utimesSync(file, time, time)
      }
      assert.ok(directoryBytes(directory) > 100)
    }
    pruneCodeModeNotifySidecars(now, 512, 100)
    assert.ok(directoryBytes(notifyDir) <= 100)
    assert.ok(directoryBytes(goalDir) <= 100)
    resetCodeModeNotifyForTests()
    assert.deepEqual(recallCodeModeNotifications('budget-session-11', 'call-11'), ['hello'])
    assert.equal(recallCodeModeGoalObjective('budget-session-11', 'call-11'), 'goal-objective-payload')
    assert.deepEqual(recallCodeModeNotifications('budget-session-0', 'call-0'), [])
  })
})

test('fork snapshots share duplicate parent payloads and enforce a memory byte budget', async () => {
  await withFreshHome(async () => {
    resetForkHistoryForTests()
    try {
      const payload = 'P'.repeat(2 * 1024 * 1024)
      rememberRequestInput('shared-parent', [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: payload }] },
      ])
      for (let index = 0; index < 8; index += 1) {
        captureChildForkSnapshot({
          childId: `shared-child-${index}`,
          parentSessionId: 'shared-parent',
          callId: `call-${index}`,
          message: `shared-${index}`,
          fork: true,
        })
      }
      for (let index = 0; index < 8; index += 1) {
        assert.notEqual(lookupChildFork(`shared-child-${index}`)?.parentInput, undefined)
      }
      const shared = forkHistoryCacheStatsForTests()
      assert.equal(shared.primaries, 8)
      assert.equal(typeof shared.bytes, 'number')
      assert.ok(shared.bytes < 3 * 1024 * 1024, `duplicate parent payloads should count once, got ${shared.bytes}`)

      resetForkHistoryForTests()
      for (let index = 0; index < 10; index += 1) {
        rememberRequestInput(`distinct-parent-${index}`, [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: payload + index }] },
        ])
        captureChildForkSnapshot({
          childId: `distinct-child-${index}`,
          parentSessionId: `distinct-parent-${index}`,
          callId: `call-${index}`,
          message: `distinct-${index}`,
          fork: true,
        })
      }
      const oldest = lookupChildFork('distinct-child-0')
      assert.equal(oldest?.message, 'distinct-0')
      assert.equal(oldest?.parentInput, undefined)
      const newest = lookupChildFork('distinct-child-9')
      assert.equal(newest?.message, 'distinct-9')
      assert.notEqual(newest?.parentInput, undefined)
      assert.ok(forkHistoryCacheStatsForTests().bytes <= 8 * 1024 * 1024)
    } finally {
      resetForkHistoryForTests()
    }
  })
})

test('goal budgets, budget-limited markers and owners stay bounded for live sessions', () => {
  const agent = { id: 'lru-agent', session: { id: 'lru-session', snapshotEvents: () => [] } }
  for (let index = 0; index < 5000; index += 1) {
    setGoalTokenBudget(agent, `lru-budget-${index}`, 1000 + index)
    markGoalBudgetLimited(agent, `lru-budget-${index}`)
  }
  const active = goalStateForTests()
  assert.ok(active.budgets <= 4096, `budgets=${active.budgets}`)
  assert.ok(active.budgetLimited <= 4096, `budgetLimited=${active.budgetLimited}`)
  assert.ok(active.goalOwners <= 4096, `goalOwners=${active.goalOwners}`)

  for (let index = 0; index < 5000; index += 1) {
    clearGoalTokenBudget(agent, `lru-clear-${index}`)
  }
  const cleared = goalStateForTests()
  assert.ok(cleared.budgetsCleared <= 4096)
  assert.ok(cleared.budgetLimitedCleared <= 4096)
  assert.ok(cleared.goalOwners <= 4096, `goalOwners=${cleared.goalOwners}`)

  setGoalTokenBudget(agent, 'lru-cleanup-goal', 500)
  markGoalBudgetLimited(agent, 'lru-cleanup-goal')
  clearGoalStateForSessions(['lru-session'])
  assert.equal(getGoalTokenBudget(agent, 'lru-cleanup-goal'), undefined)
})

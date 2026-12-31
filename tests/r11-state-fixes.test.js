import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import * as imageOriginalsModule from '../src/image-originals.js'
import * as codeModeNotifyModule from '../src/code-mode-notify.js'
import {
  captureChildForkSnapshot,
  childForkStoreDir,
  forkHistoryCacheStatsForTests,
  lookupChildFork,
  rememberRequestInput,
  resetForkHistoryForTests,
  resetForkHistoryPersistenceForTests,
} from '../src/fork-history.js'

const {
  clearImageOriginalsMemory,
  recallImageOriginal,
  rememberImageOriginal,
} = imageOriginalsModule
const {
  recallCodeModeGoalObjective,
  recallCodeModeNotifications,
  rememberCodeModeGoalObjective,
  rememberCodeModeNotification,
  resetCodeModeNotifyForTests,
} = codeModeNotifyModule

async function withFreshHome(fn) {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(process.env.TMPDIR ?? '/var/tmp', 'r11-state-'))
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

// ---------------------------------------------------------------- F1

test('F1 image-originals enforces the sidecar byte budget immediately during writes', async () => {
  assert.equal(typeof imageOriginalsModule.setImageOriginalsSidecarLimitsForTests, 'function')
  await withFreshHome(async (home) => {
    imageOriginalsModule.setImageOriginalsSidecarLimitsForTests({ maxBytes: 2048 })
    clearImageOriginalsMemory()
    try {
      const directory = join(home, 'cache', 'codex-replica-image-originals')
      for (let index = 0; index < 6; index += 1) {
        rememberImageOriginal(
          { attachmentId: `byte-cap-${index}`, width: 10, height: 10 },
          Buffer.alloc(300, 0x41 + index),
          'image/png',
        )
        assert.ok(directoryBytes(directory) <= 2048, `sidecar bytes exceeded cap after write ${index}`)
      }
      const files = readdirSync(directory).filter((name) => name.endsWith('.json'))
      assert.ok(files.length > 0 && files.length < 6)
      clearImageOriginalsMemory()
      assert.equal(recallImageOriginal({ attachmentId: 'byte-cap-0' }), undefined)
      assert.equal(recallImageOriginal({ attachmentId: 'byte-cap-5' })?.data.length, 300)
    } finally {
      imageOriginalsModule.setImageOriginalsSidecarLimitsForTests()
      clearImageOriginalsMemory()
    }
  })
})

test('F1 image-originals keeps the sidecar file-count prune semantics with the byte budget', async () => {
  await withFreshHome(async (home) => {
    imageOriginalsModule.setImageOriginalsSidecarLimitsForTests({ maxFiles: 8 })
    clearImageOriginalsMemory()
    try {
      const directory = join(home, 'cache', 'codex-replica-image-originals')
      for (let index = 0; index < 25; index += 1) {
        rememberImageOriginal(
          { attachmentId: `file-cap-${index}`, width: 10, height: 10 },
          Buffer.from('x'),
          'image/png',
        )
      }
      const files = readdirSync(directory).filter((name) => name.endsWith('.json'))
      assert.ok(files.length <= 8, `files=${files.length}`)
      assert.ok(files.length > 0)
    } finally {
      imageOriginalsModule.setImageOriginalsSidecarLimitsForTests()
      clearImageOriginalsMemory()
    }
  })
})

test('F1 code-mode-notify enforces both sidecar byte budgets immediately during writes', async () => {
  assert.equal(typeof codeModeNotifyModule.setCodeModeNotifySidecarLimitsForTests, 'function')
  await withFreshHome(async (home) => {
    codeModeNotifyModule.setCodeModeNotifySidecarLimitsForTests({ maxBytes: 2048 })
    resetCodeModeNotifyForTests()
    try {
      const notifyDirectory = join(home, 'cache', 'codex-replica-code-mode-notify')
      const goalDirectory = join(home, 'cache', 'codex-replica-code-mode-goal')
      const payload = 'N'.repeat(500)
      for (let index = 0; index < 6; index += 1) {
        rememberCodeModeNotification('byte-session', `notify-call-${index}`, payload)
        rememberCodeModeGoalObjective('byte-session', `goal-call-${index}`, payload)
        assert.ok(directoryBytes(notifyDirectory) <= 2048, `notify bytes exceeded cap after write ${index}`)
        assert.ok(directoryBytes(goalDirectory) <= 2048, `goal bytes exceeded cap after write ${index}`)
      }
      resetCodeModeNotifyForTests()
      assert.deepEqual(recallCodeModeNotifications('byte-session', 'notify-call-0'), [])
      assert.deepEqual(recallCodeModeNotifications('byte-session', 'notify-call-5'), [payload])
      assert.equal(recallCodeModeGoalObjective('byte-session', 'goal-call-0'), undefined)
      assert.equal(recallCodeModeGoalObjective('byte-session', 'goal-call-5'), payload)
    } finally {
      codeModeNotifyModule.setCodeModeNotifySidecarLimitsForTests()
      resetCodeModeNotifyForTests()
    }
  })
})

// ---------------------------------------------------------------- F2

test('F2 image-originals persists a 12MiB preservable image and round-trips after memory clear', async () => {
  await withFreshHome(async (home) => {
    clearImageOriginalsMemory()
    const raw = Buffer.alloc(12 * 1024 * 1024, 0x42)
    const ref = { attachmentId: 'large-original', width: 4000, height: 3000 }
    try {
      rememberImageOriginal(ref, raw, 'image/png')
      const directory = join(home, 'cache', 'codex-replica-image-originals')
      const files = readdirSync(directory).filter((name) => name.endsWith('.json'))
      assert.equal(files.length, 1)
      clearImageOriginalsMemory()
      assert.equal(recallImageOriginal(ref)?.data.length, raw.length)
    } finally {
      clearImageOriginalsMemory()
    }
  })
})

test('F2 image-originals still skips entries larger than the configured per-entry cap', async () => {
  await withFreshHome(async (home) => {
    imageOriginalsModule.setImageOriginalsSidecarLimitsForTests({ entryBytes: 1024 })
    clearImageOriginalsMemory()
    const ref = { attachmentId: 'over-entry-cap', width: 10, height: 10 }
    try {
      const raw = Buffer.alloc(1024, 0x41)
      rememberImageOriginal(ref, raw, 'image/png')
      const directory = join(home, 'cache', 'codex-replica-image-originals')
      let files = []
      try {
        files = readdirSync(directory).filter((name) => name.endsWith('.json'))
      } catch {
        // No sidecar directory is created when every entry is rejected.
      }
      assert.equal(files.length, 0)
      assert.equal(recallImageOriginal(ref)?.data.length, raw.length)
    } finally {
      imageOriginalsModule.setImageOriginalsSidecarLimitsForTests()
      clearImageOriginalsMemory()
    }
  })
})

// ---------------------------------------------------------------- F3

function forkMessage(tag, bytes) {
  return [{ role: 'user', content: [{ type: 'input_text', text: tag + ':' + 'A'.repeat(bytes) }] }]
}

function captureFork(childId, parentSessionId) {
  captureChildForkSnapshot({
    childId,
    parentSessionId,
    callId: `call-${childId}`,
    taskName: 'worker',
    taskPath: `/root/${childId}`,
    message: `do ${childId}`,
    authorPath: '/root',
    fork: true,
    messageFormat: 'plaintext',
  })
}

test('F3 fork budget evicts persisted payloads first and hydrates them from disk on lookup', async () => {
  assert.equal(typeof forkHistoryCacheStatsForTests, 'function')
  await withFreshHome(async () => {
    resetForkHistoryForTests()
    resetForkHistoryPersistenceForTests()
    try {
      rememberRequestInput('small-parent', forkMessage('small', 4096))
      captureFork('small-child', 'small-parent')
      for (let index = 1; index <= 3; index += 1) {
        rememberRequestInput(`big-parent-${index}`, forkMessage(`big${index}`, 3 * 1024 * 1024))
        captureFork(`big-child-${index}`, `big-parent-${index}`)
      }
      assert.ok(forkHistoryCacheStatsForTests().bytes <= 8 * 1024 * 1024)
      const snapshotFiles = readdirSync(join(childForkStoreDir(), 'snapshots'))
        .filter((name) => sidecarName('small-child') === name)
      assert.equal(snapshotFiles.length, 1)
      // The persisted small fork is evicted from memory first, then restored on demand.
      assert.equal(Array.isArray(lookupChildFork('small-child')?.parentInput), true)
      assert.equal(lookupChildFork('big-child-1')?.parentInput, undefined)
      assert.equal(Array.isArray(lookupChildFork('big-child-3')?.parentInput), true)
      assert.ok(forkHistoryCacheStatsForTests().bytes <= 8 * 1024 * 1024)
    } finally {
      resetForkHistoryForTests()
      resetForkHistoryPersistenceForTests()
    }
  })
})

test('F3 fork budget keeps recently looked-up payloads over idle ones', async () => {
  await withFreshHome(async () => {
    resetForkHistoryForTests()
    resetForkHistoryPersistenceForTests()
    try {
      const size = 3 * 1024 * 1024
      for (const index of [0, 1]) {
        rememberRequestInput(`lru-parent-${index}`, forkMessage(`lru${index}`, size))
        captureFork(`lru-child-${index}`, `lru-parent-${index}`)
      }
      assert.equal(Array.isArray(lookupChildFork('lru-child-0')?.parentInput), true)
      rememberRequestInput('lru-parent-2', forkMessage('lru2', size))
      captureFork('lru-child-2', 'lru-parent-2')
      assert.equal(lookupChildFork('lru-child-1')?.parentInput, undefined)
      assert.equal(Array.isArray(lookupChildFork('lru-child-0')?.parentInput), true)
      assert.equal(Array.isArray(lookupChildFork('lru-child-2')?.parentInput), true)
      assert.ok(forkHistoryCacheStatsForTests().bytes <= 8 * 1024 * 1024)
    } finally {
      resetForkHistoryForTests()
      resetForkHistoryPersistenceForTests()
    }
  })
})

// ---------------------------------------------------------------- F4

test('F4 goalOwners eviction stays synchronized with budgets and disposal cleanup', async () => {
  const goal = await import(`../src/goal-state.js?r11-f4=${Date.now()}`)
  const agentA = { id: 'agent-A', session: { id: 'session-A', snapshotEvents: () => [] } }
  const agentB = { id: 'agent-B', session: { id: 'session-B', snapshotEvents: () => [] } }
  for (let index = 0; index < 4096; index += 1) {
    goal.setGoalTokenBudget(agentA, `a-${index}`, 1000 + index)
  }
  assert.equal(goal.goalStateForTests().budgets, 4096)
  assert.ok(goal.goalStateForTests().goalOwners <= 4096)

  // Unrelated clear churn evicts the oldest owners and their synchronized state.
  for (let index = 0; index < 4096; index += 1) {
    goal.clearGoalTokenBudget(agentB, `b-${index}`)
  }
  const churned = goal.goalStateForTests()
  assert.ok(churned.goalOwners <= 4096, `goalOwners=${churned.goalOwners}`)
  assert.equal(churned.budgets, 0)
  assert.equal(goal.getGoalTokenBudget(agentA, 'a-0'), undefined)

  // A live budget that survives churn is still released when its owner disposes.
  goal.setGoalTokenBudget(agentA, 'keep-0', 1234)
  goal.markGoalBudgetLimited(agentA, 'keep-0')
  for (let index = 0; index < 3900; index += 1) {
    goal.clearGoalTokenBudget(agentB, `c-${index}`)
  }
  assert.equal(goal.getGoalTokenBudget(agentA, 'keep-0'), 1234)
  assert.equal(goal.isGoalBudgetLimited(agentA, 'keep-0'), true)
  goal.clearGoalStateForSessions(['agent-A', 'session-A'])
  assert.equal(goal.getGoalTokenBudget(agentA, 'keep-0'), undefined)
  assert.equal(goal.isGoalBudgetLimited(agentA, 'keep-0'), false)
  const afterDispose = goal.goalStateForTests()
  assert.equal(afterDispose.budgets, 0)
  assert.equal(afterDispose.budgetLimited, 0)
  assert.ok(afterDispose.goalOwners <= 4096)
})

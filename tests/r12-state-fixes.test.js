import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { goalTimeUsedSeconds } from '../src/goal-state.js'
import {
  captureChildForkSnapshot,
  forkHistoryCacheStatsForTests,
  lookupChildFork,
  rememberRequestInput,
  rememberResponseToolItems,
  resetForkHistoryForTests,
  resetForkHistoryPersistenceForTests,
} from '../src/fork-history.js'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const moduleUrl = (relativePath) => pathToFileURL(join(repoRoot, relativePath)).href
const moduleUrlFresh = (relativePath, tag) => `${moduleUrl(relativePath)}?r12=${tag}-${Date.now()}-${Math.random().toString(16).slice(2)}`

function makeRoot(label) {
  return mkdtempSync(join(process.env.TMPDIR ?? '/var/tmp', `r12-${label}-`))
}

function makeHome(root, label = 'home') {
  const home = join(root, label)
  mkdirSync(join(home, 'state', 'codex-replica'), { recursive: true, mode: 0o700 })
  return home
}

function pathExists(path) {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

function runNode(source, env, timeout = 3000) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    timeout,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
}

function lastJsonLine(result) {
  const lines = String(result.stdout ?? '').trim().split('\n').filter((line) => line.trim().length > 0)
  assert.ok(lines.length > 0, `expected child JSON output; stdout=${result.stdout} stderr=${result.stderr} error=${result.error?.message}`)
  return JSON.parse(lines.at(-1))
}

async function withDshHome(home, fn) {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    return await fn()
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
}

// ------------------------------------------------------------------ B-STATE-1

const LOCK_MODULES = [
  {
    name: 'subagent-paths',
    lockName: 'subagent-paths.json.lock',
    stateName: 'subagent-paths.json',
    child: (url, tag) => `
      import { rememberSubagentPath, lookupSubagentPath } from ${JSON.stringify(url)};
      const t = Date.now();
      let error = null;
      try {
        rememberSubagentPath(${JSON.stringify(`child-${tag}`)}, { taskPath: '/root/${tag}', rootId: 'root-1', name: ${JSON.stringify(tag)} });
      } catch (caught) {
        error = String(caught?.message ?? caught);
      }
      console.log(JSON.stringify({ ok: error === null, error, ms: Date.now() - t, found: lookupSubagentPath(${JSON.stringify(`child-${tag}`)})?.taskPath ?? null }));
    `,
    assertState: (home, tag) => {
      const state = JSON.parse(readFileSync(join(home, 'state', 'codex-replica', 'subagent-paths.json'), 'utf8'))
      assert.equal(state[`child-${tag}`]?.taskPath, `/root/${tag}`)
    },
  },
  {
    name: 'subagent-proxy',
    lockName: 'subagent-proxies.json.lock',
    stateName: 'subagent-proxies.json',
    child: (url, tag) => `
      import { beginSubagentProxyAssignment, subagentProxyIndexForSession } from ${JSON.stringify(url)};
      const t = Date.now();
      let error = null;
      let index;
      try {
        index = beginSubagentProxyAssignment(${JSON.stringify(`session-${tag}`)}, { rootId: ${JSON.stringify(`root-${tag}`)} });
      } catch (caught) {
        error = String(caught?.message ?? caught);
      }
      console.log(JSON.stringify({ ok: error === null && index !== undefined, error, ms: Date.now() - t, index: index ?? null, stored: subagentProxyIndexForSession(${JSON.stringify(`session-${tag}`)}) ?? null }));
    `,
    assertState: (home, tag) => {
      const state = JSON.parse(readFileSync(join(home, 'state', 'codex-replica', 'subagent-proxies.json'), 'utf8'))
      assert.equal(state.assignments[`session-${tag}`], 1)
      assert.equal(state.nextByRoot[`root-${tag}`], 2)
    },
  },
  {
    name: 'proxy-timezone',
    lockName: 'proxy-timezones.json.lock',
    stateName: 'proxy-timezones.json',
    child: (url, tag) => `
      import { lookupProxyTimezone } from ${JSON.stringify(url)};
      const t = Date.now();
      let error = null;
      let timezone = null;
      try {
        timezone = await lookupProxyTimezone(${JSON.stringify(`http://127.0.0.1:${7890 + tag.length}/`)}, {
          env: { DSH_HOME: process.env.DSH_HOME },
          now: Date.now(),
          fetchImpl: async () => ({ ok: true, json: async () => ({ timezone: { id: 'Asia/Tokyo' }, ip: '127.0.0.1' }) }),
        });
      } catch (caught) {
        error = String(caught?.message ?? caught);
      }
      console.log(JSON.stringify({ ok: error === null && timezone === 'Asia/Tokyo', error, ms: Date.now() - t, timezone }));
    `,
    assertState: (home) => {
      const state = JSON.parse(readFileSync(join(home, 'state', 'codex-replica', 'proxy-timezones.json'), 'utf8'))
      assert.ok(Object.values(state).some((entry) => entry?.timezone === 'Asia/Tokyo'), 'timezone cache entry must be persisted')
    },
  },
]

test('r12 state locks: stale FIFO and symlink-to-FIFO lock entries never block state writes', { skip: process.platform === 'win32' }, () => {
  const root = makeRoot('state-fifo')
  try {
    for (const spec of LOCK_MODULES) {
      for (const mode of ['fifo', 'symlink-fifo']) {
        const tag = `${spec.name}-${mode}`
        const home = makeHome(root, `home-${tag}`)
        const lock = join(home, 'state', 'codex-replica', spec.lockName)
        let externalFifo
        if (mode === 'fifo') {
          assert.equal(spawnSync('mkfifo', [lock]).status, 0)
        } else {
          externalFifo = join(root, `external-${tag}`)
          assert.equal(spawnSync('mkfifo', [externalFifo]).status, 0)
          symlinkSync(externalFifo, lock)
        }
        const old = new Date(Date.now() - 10_000)
        utimesSync(mode === 'fifo' ? lock : externalFifo, old, old)
        const result = runNode(spec.child(moduleUrl(`src/${spec.name}.js`), tag), { DSH_HOME: home }, 3000)
        assert.equal(result.status, 0, `${tag}: child did not finish: signal=${result.signal} error=${result.error?.message} stdout=${result.stdout} stderr=${result.stderr}`)
        const parsed = lastJsonLine(result)
        assert.equal(parsed.ok, true, `${tag}: ${parsed.error}`)
        assert.ok(parsed.ms < 2000, `${tag}: took ${parsed.ms}ms`)
        assert.equal(pathExists(lock), false, `${tag}: lock entry must be cleared`)
        if (externalFifo !== undefined) {
          assert.equal(lstatSync(externalFifo).isFIFO(), true, `${tag}: external FIFO target must be preserved`)
        }
        spec.assertState(home, tag)
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('r12 state locks: empty directory lock recovers while non-empty directory lock is preserved', async () => {
  const root = makeRoot('state-dir-lock')
  try {
    for (const spec of LOCK_MODULES) {
      for (const mode of ['empty', 'non-empty']) {
        const tag = `${spec.name}-${mode}`
        const home = makeHome(root, `home-${tag}`)
        const stateDir = join(home, 'state', 'codex-replica')
        const lock = join(stateDir, spec.lockName)
        mkdirSync(lock)
        if (mode === 'non-empty') writeFileSync(join(lock, 'user-data.txt'), 'PRECIOUS')
        const old = new Date(Date.now() - 10_000)
        utimesSync(lock, old, old)
        const url = moduleUrlFresh(`src/${spec.name}.js`, tag)
        await withDshHome(home, async () => {
          if (spec.name === 'subagent-paths') {
            const mod = await import(url)
            mod.rememberSubagentPath(`child-${tag}`, { taskPath: `/root/${tag}`, rootId: 'root-dir', name: tag })
          } else if (spec.name === 'subagent-proxy') {
            const mod = await import(url)
            mod.beginSubagentProxyAssignment(`session-${tag}`, { rootId: 'root-dir' })
          } else {
            const mod = await import(url)
            const timezone = await mod.lookupProxyTimezone(`http://127.0.0.1:${7900 + tag.length}/`, {
              env: { DSH_HOME: home },
              now: Date.now(),
              fetchImpl: async () => ({ ok: true, json: async () => ({ timezone: { id: 'Asia/Tokyo' } }) }),
            })
            assert.equal(timezone, 'Asia/Tokyo')
          }
        })
        const stateFile = join(stateDir, spec.stateName)
        if (mode === 'empty') {
          assert.equal(pathExists(lock), false, `${tag}: empty directory lock must be removed`)
          assert.equal(existsSync(stateFile), true, `${tag}: empty directory lock must allow the write`)
        } else {
          assert.equal(lstatSync(lock).isDirectory(), true, `${tag}: non-empty directory lock must be preserved in place`)
          assert.equal(readFileSync(join(lock, 'user-data.txt'), 'utf8'), 'PRECIOUS', `${tag}: user data must be preserved`)
          assert.equal(existsSync(stateFile), false, `${tag}: non-empty directory lock must fail closed`)
        }
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('r12 state locks: oversized live-pid stale-mtime lock is not stolen', async () => {
  const root = makeRoot('state-live-pid')
  try {
    for (const spec of LOCK_MODULES) {
      const tag = `${spec.name}-live`
      const home = makeHome(root, `home-${tag}`)
      const stateDir = join(home, 'state', 'codex-replica')
      const lock = join(stateDir, spec.lockName)
      writeFileSync(lock, JSON.stringify({ token: 'live', pid: process.pid, createdAt: Date.now() - 60_000, pad: 'x'.repeat(5000) }))
      const old = new Date(Date.now() - 10_000)
      utimesSync(lock, old, old)
      const url = moduleUrlFresh(`src/${spec.name}.js`, tag)
      await withDshHome(home, async () => {
        if (spec.name === 'subagent-paths') {
          const mod = await import(url)
          mod.rememberSubagentPath(`child-${tag}`, { taskPath: `/root/${tag}`, rootId: 'root-live', name: tag })
        } else if (spec.name === 'subagent-proxy') {
          const mod = await import(url)
          const index = mod.beginSubagentProxyAssignment(`session-${tag}`, { rootId: 'root-live' })
          assert.equal(index, undefined, `${tag}: live-pid lock must fail closed`)
        } else {
          const mod = await import(url)
          await mod.lookupProxyTimezone(`http://127.0.0.1:${7950 + tag.length}/`, {
            env: { DSH_HOME: home },
            now: Date.now(),
            fetchImpl: async () => ({ ok: true, json: async () => ({ timezone: { id: 'Asia/Tokyo' } }) }),
          })
        }
      })
      assert.equal(pathExists(lock), true, `${tag}: live-pid lock must not be stolen`)
      assert.equal(readFileSync(lock, 'utf8').includes('"pad":"xxxx'), true, `${tag}: live-pid lock content must be intact`)
      assert.equal(existsSync(join(stateDir, spec.stateName)), false, `${tag}: must not write without the lock`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ------------------------------------------------------------------ B-STATE-2

async function withFreshForkHome(fn) {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(process.env.TMPDIR ?? '/var/tmp', 'r12-fork-'))
  process.env.DSH_HOME = home
  try {
    return await fn(home)
  } finally {
    process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
}

function forkInput(texts) {
  return texts.map((text) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }))
}

function captureFork(childId, parentSessionId, callId, texts) {
  rememberRequestInput(parentSessionId, forkInput(texts))
  rememberResponseToolItems(parentSessionId, [{ type: 'function_call', call_id: callId, name: 'spawn_agent', arguments: '{}' }])
  captureChildForkSnapshot({
    childId,
    parentSessionId,
    callId,
    taskName: childId,
    taskPath: `/root/${childId}`,
    message: `do ${childId}`,
    authorPath: '/root',
    fork: true,
    messageFormat: 'plaintext',
  })
}

test('r12 fork hydration: failed budget hydration retries once memory room frees', async () => {
  await withFreshForkHome(async () => {
    resetForkHistoryForTests()
    resetForkHistoryPersistenceForTests()
    try {
      const smallTexts = Array.from({ length: 10 }, (_, index) => `p${index}:` + 'p'.repeat(30_000))
      captureFork('p-child', 'parent-p', 'call-p', smallTexts)
      const initial = forkHistoryCacheStatsForTests()
      assert.equal(initial.primaries, 1)
      assert.ok(initial.bytes > 250_000 && initial.bytes < 512 * 1024, `expected persisted ~300KB payload, got ${initial.bytes}`)

      // Two non-persisted snapshots (single strings > 32K) fill most of the 8MiB budget.
      captureFork('big-1', 'parent-b1', 'call-b1', ['B'.repeat(4_150_000)])
      captureFork('big-2', 'parent-b2', 'call-b2', ['C'.repeat(4_150_000)])
      const trimmed = forkHistoryCacheStatsForTests()
      assert.ok(trimmed.bytes <= 8 * 1024 * 1024, `trimmed bytes ${trimmed.bytes} exceed budget`)
      assert.ok(trimmed.bytes + initial.bytes > 8 * 1024 * 1024, 'setup must leave no room to hydrate p-child')

      // Lookup #1 fails the budget decision; it must not permanently mark hydration checked.
      const first = lookupChildFork('p-child')
      assert.equal(first?.parentInput, undefined)
      assert.equal(first?.toolItem, undefined)
      assert.equal(forkHistoryCacheStatsForTests().bytes, trimmed.bytes)

      // Capture another non-persisted fork so trim evicts big-1 and frees room.
      captureFork('big-3', 'parent-b3', 'call-b3', ['D'.repeat(2_000_000)])
      const freed = forkHistoryCacheStatsForTests()
      assert.ok(freed.bytes + initial.bytes <= 8 * 1024 * 1024, 'setup must free enough room to hydrate p-child')

      const second = lookupChildFork('p-child')
      assert.equal(Array.isArray(second?.parentInput), true, 'second lookup must hydrate parentInput from the durable snapshot')
      assert.equal(second.parentInput.length, 10)
      assert.equal(second.toolItem?.call_id, 'call-p', 'second lookup must hydrate toolItem from the durable snapshot')
      assert.ok(forkHistoryCacheStatsForTests().bytes <= 8 * 1024 * 1024)

      // A fresh module instance (cold process equivalent) still loads the durable snapshot.
      const fresh = await import(moduleUrlFresh('src/fork-history.js', 'fresh-hydrate'))
      const loaded = fresh.lookupChildFork('p-child')
      assert.equal(Array.isArray(loaded?.parentInput), true)
      assert.equal(loaded.toolItem?.call_id, 'call-p')
    } finally {
      resetForkHistoryForTests()
      resetForkHistoryPersistenceForTests()
    }
  })
})

// ------------------------------------------------------------------ B-STATE-3

test('r12 goal time: active timeUsedSeconds advances after edit, resume rearm and fallback', () => {
  const realNow = Date.now
  let now = 1_800_000_000_000
  Date.now = () => now
  try {
    const makeAgent = (events) => ({ id: 'agent-time', session: { id: 'session-time', snapshotEvents: () => events } })
    const create = (goalId, time) => ({ seq: 1, time, type: 'goal/change', data: { operation: 'create', goal: { id: goalId, phase: 'active' } } })

    // /goal edit on an active goal advances updatedAt while phase stays active.
    const editCreatedAt = now - 60_000
    const editMutatedAt = now - 10_000
    const editEvents = [
      create('g-edit', editCreatedAt),
      { seq: 2, time: editMutatedAt, type: 'goal/change', data: { operation: 'edit', goal: { id: 'g-edit', phase: 'active' } } },
    ]
    const editView = { id: 'g-edit', phase: 'active', createdAt: editCreatedAt, updatedAt: editMutatedAt }
    assert.equal(goalTimeUsedSeconds(makeAgent(editEvents), editView), 60)
    now += 5000
    assert.equal(goalTimeUsedSeconds(makeAgent(editEvents), editView), 65)

    // /goal resume rearming an already-active (disarmed) goal.
    const resumeCreatedAt = now - 60_000
    const resumeMutatedAt = now - 10_000
    const resumeEvents = [
      create('g-resume', resumeCreatedAt),
      { seq: 2, time: resumeMutatedAt, type: 'goal/change', data: { operation: 'resume', goal: { id: 'g-resume', phase: 'active' } } },
    ]
    const resumeView = { id: 'g-resume', phase: 'active', createdAt: resumeCreatedAt, updatedAt: resumeMutatedAt }
    assert.equal(goalTimeUsedSeconds(makeAgent(resumeEvents), resumeView), 60)
    now += 5000
    assert.equal(goalTimeUsedSeconds(makeAgent(resumeEvents), resumeView), 65)

    // No-events fallback for an active view uses wall-clock now instead of updatedAt.
    const fallbackCreatedAt = now - 60_000
    const fallbackView = { phase: 'active', createdAt: fallbackCreatedAt, updatedAt: now - 10_000 }
    assert.equal(goalTimeUsedSeconds(fallbackView), 60)
    now += 5000
    assert.equal(goalTimeUsedSeconds(fallbackView), 65)

    // Untouched active goals continue to advance and terminal goals stay at their terminal timestamp.
    const activeCreatedAt = now - 60_000
    assert.equal(goalTimeUsedSeconds({ phase: 'active', createdAt: activeCreatedAt, updatedAt: activeCreatedAt }), 60)
    const completeEvents = [
      create('g-complete', now - 60_000),
      { seq: 2, time: now - 10_000, type: 'goal/change', data: { operation: 'complete', goal: { id: 'g-complete', phase: 'complete' } } },
    ]
    const completeView = { id: 'g-complete', phase: 'complete', createdAt: now - 60_000, updatedAt: now - 10_000 }
    assert.equal(goalTimeUsedSeconds(makeAgent(completeEvents), completeView), 50)
    now += 5000
    assert.equal(goalTimeUsedSeconds(makeAgent(completeEvents), completeView), 50)
  } finally {
    Date.now = realNow
  }
})

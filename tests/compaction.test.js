import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, access, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/compaction-entry.js'

function makeHarness(dir, engine) {
  const listeners = new Map()
  const cleanups = []
  const ctx = {
    compaction: engine,
    on(event, handler) { listeners.set(event, handler) },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    get(name) {
      if (name === 'compaction') return engine
      return undefined
    },
  }
  const events = []
  const agent = {
    id: 'sess-1',
    options: { model: 'gpt-5.5' },
    session: {
      id: 'sess-1',
      header: { id: 'sess-1', cwd: dir },
      append(type, data) { events.push({ type, data }) },
      snapshotEvents: () => [],
      requestHeader: () => undefined,
    },
  }
  apply(ctx, {})
  const preStep = (payload = { agent }) => listeners.get('agent/pre-step')(payload, async () => ({ kind: 'enter', messages: [] }))
  return { agent, events, preStep, cleanups }
}

test('PreCompact auto hook runs before compaction, blocks it, and rejects the pending pre-step', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-compact-case-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    const payloadFile = join(dir, 'pre.json')
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        PreCompact: [{ hooks: [{ type: 'command', command: `cat > "${payloadFile}"; printf '{"continue":false,"stopReason":"pre-stop"}'` }] }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    let originalCalls = 0
    const engine = {
      async compactIfNeeded(agent, trigger, signal) {
        return this.compactRegion('s1', 'e1', agent, signal)
      },
      async compactRegion() { originalCalls += 1; return { shadowedSeqs: ['s1'] } },
      async compactNow() { return null },
    }
    const { agent, preStep } = makeHarness(dir, engine)
    await assert.rejects(() => engine.compactIfNeeded(agent, 'pressure', new AbortController().signal), /pre-stop/)
    assert.equal(originalCalls, 0)
    const payload = JSON.parse(await readFile(payloadFile, 'utf8'))
    assert.equal(payload.hook_event_name, 'PreCompact')
    assert.equal(payload.trigger, 'auto')
    assert.equal(payload.session_id, 'sess-1')
    const rejected = await preStep()
    assert.deepEqual(rejected, { kind: 'reject', reason: 'pre-stop' })
    assert.deepEqual(await preStep(), { kind: 'enter', messages: [] })
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('PostCompact auto hook runs after success and rejects the turn when it stops', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-compact-post-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        PreCompact: [{ hooks: [{ type: 'command', command: `printf '{"continue":true}'` }] }],
        PostCompact: [{ hooks: [{ type: 'command', command: `printf '{"continue":false,"stopReason":"post-stop"}'` }] }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    let originalCalls = 0
    const engine = {
      async compactIfNeeded(agent, trigger, signal) {
        return this.compactRegion('s1', 'e1', agent, signal)
      },
      async compactRegion() { originalCalls += 1; return { shadowedSeqs: ['s1'] } },
      async compactNow() { return null },
    }
    const { agent, preStep } = makeHarness(dir, engine)
    await assert.rejects(() => engine.compactIfNeeded(agent, 'pressure', new AbortController().signal), /post-stop/)
    assert.equal(originalCalls, 1)
    assert.deepEqual(await preStep(), { kind: 'reject', reason: 'post-stop' })
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('PreCompact skips hooks when compaction does not run and manual compactNow uses trigger manual', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-compact-manual-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    const marker = join(dir, 'pre-ran')
    const payloadFile = join(dir, 'manual.json')
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        PreCompact: [{ hooks: [{ type: 'command', command: `printf x >> "${marker}"; cat > "${payloadFile}"; printf '{"continue":true}'` }] }],
        PostCompact: [{ hooks: [{ type: 'command', command: `printf '{"continue":true}'` }] }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const engine = {
      async compactIfNeeded() { return null },
      async compactRegion() { return { shadowedSeqs: [] } },
      async compactNow() { return { shadowedSeqs: [], shadowedTokenCount: 0, summarySeq: 2 } },
    }
    const { agent, events } = makeHarness(dir, engine)
    await engine.compactIfNeeded(agent, 'pressure', new AbortController().signal)
    await assert.rejects(access(marker))
    await engine.compactNow(agent, new AbortController().signal, 'cmd-1')
    const payload = JSON.parse(await readFile(payloadFile, 'utf8'))
    assert.equal(payload.hook_event_name, 'PreCompact')
    assert.equal(payload.trigger, 'manual')
    assert.equal(events.some((event) => event.type === 'hook/invoked' && event.data?.point === 'PreCompact'), true)
    assert.equal(events.some((event) => event.type === 'hook/invoked' && event.data?.point === 'PostCompact'), true)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

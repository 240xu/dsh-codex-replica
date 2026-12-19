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

test('compaction carryover selects newest real user text under the 20k budget and preserves order', async () => {
  const { computeCompactionCarryover, COMPACT_USER_MESSAGE_MAX_TOKENS } = await import('../src/compaction-state.js')
  assert.equal(COMPACT_USER_MESSAGE_MAX_TOKENS, 20_000)
  const events = [
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'oldest' }] } },
    { type: 'assistant/message', data: { content: [{ type: 'text', text: 'assistant' }] } },
    { type: 'user/message', data: { source: { kind: 'codex-context' }, content: [{ type: 'text', text: 'env' }] } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'newest' }] } },
  ]
  assert.deepEqual(computeCompactionCarryover(events, 20_000), [{ text: 'oldest' }, { text: 'newest' }])
  assert.deepEqual(computeCompactionCarryover(events, 2), [{ text: 'newest' }])
  const truncated = computeCompactionCarryover([
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'abcdefghij'.repeat(20) }] } },
  ], 10)
  assert.equal(truncated.length, 1)
  assert.match(truncated[0].text, /tokens truncated/)
  assert.ok(Buffer.byteLength(truncated[0].text, 'utf8') <= 40)
  const media = computeCompactionCarryover([
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'caption' }, { type: 'image', attachment: { name: 'x.png' } }] } },
  ], 20_000)
  assert.deepEqual(media, [{ text: 'caption' }])
})

test('Responses request places post-compaction context and carryover before the summary', async () => {
  const { buildResponsesRequest } = await import('../src/responses-transport.js')
  const { setCompactionCarryover, clearCompactionCarryover } = await import('../src/compaction-state.js')
  setCompactionCarryover('sess-carry', [{ text: 'old user' }])
  try {
    const body = buildResponsesRequest({
      model: 'gpt-5.5',
      messages: [
        { role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: '<compacted-summary>SUMMARY</compacted-summary>' }] },
        { role: 'user', source: { kind: 'codex-context' }, content: [{ type: 'text', text: '<environment_context>ENV</environment_context>' }] },
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'new user' }] },
      ],
    }, { __sessionHeader: { id: 'sess-carry' } })
    const texts = body.input.map((item) => item.content?.[0]?.text ?? '')
    assert.equal(texts.length, 4)
    assert.match(texts[0], /<environment_context>ENV<\/environment_context>/)
    assert.equal(texts[1], 'old user')
    assert.match(texts[2], /Another language model started to solve this problem/)
    assert.match(texts[2], /SUMMARY/)
    assert.equal(texts[3], 'new user')
  } finally {
    clearCompactionCarryover('sess-carry')
  }
})

test('compaction wrapper expands auto selection to the full prefix and records carryover with fallback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-compact-select-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: { PreCompact: [{ hooks: [{ type: 'command', command: `printf '{"continue":true}'` }] }] },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const calls = []
    let failExpanded = true
    const engine = {
      async compactIfNeeded(agent, trigger, signal) {
        return this.compactRegion('u1', 'u1', agent, signal)
      },
      async compactRegion(start, end) {
        calls.push([start, end])
        if (failExpanded && start === 'u1' && end === 'a1') throw new Error('compactRegion: end seq a1 is not a balanced boundary')
        return { shadowedSeqs: [start, end] }
      },
      async compactNow() { return null },
    }
    const { agent } = makeHarness(dir, engine)
    agent.session.surface = { nodes: ['sys', 'u1', 'a1'] }
    agent.session.eventAt = (seq) => (seq === 'sys' ? { type: 'system/message' } : { type: 'user/message' })
    agent.session.snapshotEvents = () => [
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'old user' }] } },
    ]
    const result = await engine.compactIfNeeded(agent, 'pressure', new AbortController().signal)
    assert.deepEqual(result, { shadowedSeqs: ['u1', 'u1'] })
    assert.deepEqual(calls, [['u1', 'a1'], ['u1', 'u1']])
    const { getCompactionCarryover, clearCompactionCarryover } = await import('../src/compaction-state.js')
    assert.deepEqual(getCompactionCarryover('sess-1'), [{ text: 'old user' }])
    clearCompactionCarryover('sess-1')
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

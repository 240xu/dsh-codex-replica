import './helpers/isolated-env.js'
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
  apply(ctx, { hooksBypassTrust: true })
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

test('manual compactNow uses the Codex full prefix and replaces the whole non-system surface', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-compact-manual-full-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    await writeFile(join(home, 'hooks.json'), JSON.stringify({ hooks: {} }), 'utf8')
    process.env.CODEX_HOME = home
    let nextSeq = 0
    const events = []
    const eventBySeq = new Map()
    const append = (type, data, options = {}) => {
      const event = { seq: nextSeq++, type, data, ...(options.surfaceOp === undefined ? {} : { surfaceOp: options.surfaceOp }), ...(options.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: options.sourceEventSeqs }) }
      events.push(event)
      eventBySeq.set(event.seq, event)
      return event
    }
    append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } })
    append('user/message', { source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text: 'old' }] })
    append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }] } })
    const session = {
      id: 'sess-manual',
      surface: { nodes: [0, 1, 2] },
      eventAt: (seq) => eventBySeq.get(seq),
      snapshotEvents: () => events,
      requestHeader: () => ({ config: { provider: 'codex-replica', model: 'm' }, tools: [{ name: 't' }] }),
      deriveEventMessage: (event) => ({ role: event.type === 'system/message' ? 'system' : event.type === 'assistant/message' ? 'assistant' : 'user', content: event.data?.message?.content ?? event.data?.content ?? [] }),
      append,
    }
    const captured = []
    const meter = {
      measure: () => ({ nodes: [{ seq: 0, tokens: 1, heuristicTokens: 1 }, { seq: 1, tokens: 5, heuristicTokens: 5 }, { seq: 2, tokens: 5, heuristicTokens: 5 }] }),
      estimateMessage: () => 1,
    }
    let originalCalled = 0
    const engine = {
      ctx: { tokenMeter: meter, sessions: { async flush() {} } },
      async compactIfNeeded() { return null },
      async compactRegion() { throw new Error('not used') },
      async compactNow() { originalCalled += 1; return null },
      async summarize(input) {
        captured.push(input)
        return { summary: [{ type: 'text', text: 'SUM' }], rawOutput: 'raw', llmStreamCall: true, provider: 'codex-replica', model: 'm', maxTokens: 100 }
      },
    }
    const agent = {
      id: 'sess-manual',
      options: { model: 'm' },
      session: {
        ...session,
        header: { id: 'sess-manual', cwd: dir },
        snapshotEvents: () => events,
      },
      async runMaintenance(task) { return task(new AbortController().signal) },
    }
    const { apply } = await import('../src/compaction-entry.js')
    const listeners = new Map()
    apply({
      compaction: engine,
      on(event, handler) { listeners.set(event, handler) },
      effect() {},
      get(name) { return name === 'compaction' ? engine : undefined },
    }, {})
    const result = await engine.compactNow(agent, new AbortController().signal, 'cmd-9')
    assert.equal(originalCalled, 0)
    assert.equal(captured.length, 1)
    assert.equal(captured[0].messages.length, 3)
    assert.equal(captured[0].messages[0].role, 'system')
    assert.equal(captured[0].messages[2].role, 'assistant')
    assert.deepEqual(result.shadowedSeqs, [1, 2])
    assert.equal(result.shadowedTokenCount, 10)
    assert.deepEqual(events.slice(-5).map((event) => event.type), ['compaction/start', 'compaction/summary', 'user/message', 'compaction/end', 'user/message'])
    const start = events.at(-5)
    assert.equal(start.data.sourceCommandId, 'cmd-9')
    assert.equal(start.data.turn, null)
    const checkpoint = events.at(-3)
    assert.equal(checkpoint.data.source.kind, 'compact-checkpoint')
    assert.deepEqual(checkpoint.surfaceOp, { op: 'replace', startSeq: 1, endSeq: 2 })
    const persistedContext = events.at(-1)
    assert.equal(persistedContext.data.source.kind, 'codex-context')
    assert.equal(persistedContext.surfaceOp, 'append')
    const { getCompactionCarryover, clearCompactionCarryover } = await import('../src/compaction-state.js')
    assert.deepEqual(getCompactionCarryover('sess-manual'), [{ text: 'old' }])
    clearCompactionCarryover('sess-manual')
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('manual standalone compaction shares one fresh turn UUID across PreCompact, PostCompact, and the shadow transcript', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-compact-manual-turn-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    process.env.CODEX_HOME = home
    const log = join(dir, 'compact-hooks.jsonl')
    const script = join(home, 'compact-hook.mjs')
    await writeFile(script, `import { appendFileSync, readFileSync } from 'node:fs'
const [logPath] = process.argv.slice(2)
const payload = JSON.parse(readFileSync(0, 'utf8'))
appendFileSync(logPath, JSON.stringify({ event: payload.hook_event_name, turn_id: payload.turn_id, trigger: payload.trigger, transcript_path: payload.transcript_path }) + String.fromCharCode(10))
process.stdout.write('{"continue":true}')
`, 'utf8')
    const command = `"${process.execPath}" "${script}" "${log}"`
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        PreCompact: [{ hooks: [{ type: 'command', command }] }],
        PostCompact: [{ hooks: [{ type: 'command', command }] }],
      },
    }), 'utf8')
    let nextSeq = 0
    const events = []
    const eventBySeq = new Map()
    const append = (type, data, options = {}) => {
      const event = { seq: nextSeq++, type, data, ...(options.surfaceOp === undefined ? {} : { surfaceOp: options.surfaceOp }), ...(options.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: options.sourceEventSeqs }) }
      events.push(event)
      eventBySeq.set(event.seq, event)
      return event
    }
    append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } })
    append('turn/start', { turn: 1 })
    append('user/message', { source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text: 'old' }] })
    append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }] } })
    append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const session = {
      id: 'sess-manual-turn',
      header: { id: 'sess-manual-turn', cwd: dir },
      surface: { nodes: [0, 2, 3] },
      eventAt: (seq) => eventBySeq.get(seq),
      snapshotEvents: () => events,
      requestHeader: () => ({ config: { provider: 'codex-replica', model: 'm' }, tools: [{ name: 't' }] }),
      deriveEventMessage: (event) => ({ role: event.type === 'system/message' ? 'system' : event.type === 'assistant/message' ? 'assistant' : 'user', content: event.data?.message?.content ?? event.data?.content ?? [] }),
      append,
    }
    const meter = {
      measure: () => ({ nodes: [{ seq: 0, tokens: 1, heuristicTokens: 1 }, { seq: 2, tokens: 5, heuristicTokens: 5 }, { seq: 3, tokens: 5, heuristicTokens: 5 }] }),
      estimateMessage: () => 1,
    }
    const engine = {
      ctx: { tokenMeter: meter, sessions: { async flush() {} } },
      async compactIfNeeded() { return null },
      async compactRegion() { throw new Error('not used') },
      async compactNow() { throw new Error('original compactNow should not run') },
      async summarize() {
        return { summary: [{ type: 'text', text: 'SUM' }], rawOutput: 'raw', llmStreamCall: true, provider: 'codex-replica', model: 'm', maxTokens: 100 }
      },
    }
    const agent = {
      id: 'sess-manual-turn',
      options: { model: 'm' },
      session,
      async runMaintenance(task) { return task(new AbortController().signal) },
    }
    apply({
      compaction: engine,
      on() {},
      effect() {},
      get(name) { return name === 'compaction' ? engine : undefined },
    }, { hooksBypassTrust: true })
    const result = await engine.compactNow(agent, new AbortController().signal, 'cmd-turn')
    assert.ok(result)
    const hooks = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.deepEqual(hooks.map((entry) => entry.event), ['PreCompact', 'PostCompact'])
    assert.equal(hooks[0].trigger, 'manual')
    assert.equal(hooks[1].trigger, 'manual')
    assert.match(hooks[0].turn_id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    assert.equal(hooks[1].turn_id, hooks[0].turn_id)
    const preEntries = (await readFile(hooks[0].transcript_path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    const postEntries = (await readFile(hooks[1].transcript_path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    const lastTurnContext = (entries) => entries.filter((entry) => entry.type === 'turn_context').at(-1)?.payload?.turn_id
    assert.equal(lastTurnContext(preEntries), hooks[0].turn_id)
    assert.equal(lastTurnContext(postEntries), hooks[0].turn_id)
    const compacted = postEntries.find((entry) => entry.type === 'compacted')
    assert.ok(compacted)
    assert.equal(compacted.payload.message.includes('SUM'), true)
    const { standaloneCompactionTurnIdFor } = await import('../src/hook-rollout.js')
    assert.equal(standaloneCompactionTurnIdFor('sess-manual-turn'), undefined)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('manual compact resolves tokenMeter/sessions through ctx.get when direct service access throws', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-compact-inject-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    await writeFile(join(home, 'hooks.json'), JSON.stringify({ hooks: {} }), 'utf8')
    process.env.CODEX_HOME = home
    let nextSeq = 0
    const events = []
    const eventBySeq = new Map()
    const append = (type, data, options = {}) => {
      const event = { seq: nextSeq++, type, data, ...(options.surfaceOp === undefined ? {} : { surfaceOp: options.surfaceOp }), ...(options.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: options.sourceEventSeqs }) }
      events.push(event)
      eventBySeq.set(event.seq, event)
      return event
    }
    append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } })
    append('user/message', { source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text: 'old' }] })
    append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }] } })
    const session = {
      id: 'sess-inject',
      surface: { nodes: [0, 1, 2] },
      eventAt: (seq) => eventBySeq.get(seq),
      snapshotEvents: () => events,
      requestHeader: () => undefined,
      deriveEventMessage: (event) => ({ role: event.type === 'system/message' ? 'system' : event.type === 'assistant/message' ? 'assistant' : 'user', content: event.data?.message?.content ?? event.data?.content ?? [] }),
      append,
    }
    const meter = {
      measure: () => ({ nodes: [{ seq: 0, tokens: 1, heuristicTokens: 1 }, { seq: 1, tokens: 5, heuristicTokens: 5 }, { seq: 2, tokens: 5, heuristicTokens: 5 }] }),
      estimateMessage: () => 1,
    }
    let flushed = 0
    const sessions = { async flush() { flushed += 1 } }
    const forbidden = new Proxy({}, { get() { throw new Error('cannot get property without inject') } })
    const engine = {
      ctx: forbidden,
      async compactIfNeeded() { return null },
      async compactRegion() { throw new Error('not used') },
      async compactNow() { throw new Error('original compactNow should not run') },
      async summarize() {
        return { summary: [{ type: 'text', text: 'SUM' }], rawOutput: 'raw', llmStreamCall: true, provider: 'codex-replica', model: 'm', maxTokens: 100 }
      },
    }
    const agent = {
      id: 'sess-inject',
      options: { model: 'm' },
      session: { ...session, header: { id: 'sess-inject', cwd: dir } },
      async runMaintenance(task) { return task(new AbortController().signal) },
    }
    const { apply } = await import('../src/compaction-entry.js')
    const baseCtx = {
      compaction: engine,
      on() {},
      effect() {},
      get(name) {
        if (name === 'compaction') return engine
        if (name === 'tokenMeter') return meter
        if (name === 'sessions') return sessions
        return undefined
      },
    }
    const ctx = new Proxy(baseCtx, {
      get(target, prop) {
        if (prop === 'tokenMeter' || prop === 'sessions') throw new Error(`cannot get property "${String(prop)}" without inject`)
        return target[prop]
      },
    })
    apply(ctx, {})
    const result = await engine.compactNow(agent, new AbortController().signal, 'cmd-inject')
    assert.deepEqual(result.shadowedSeqs, [1, 2])
    assert.equal(flushed, 1)
    assert.equal(events.some((event) => event.type === 'compaction/end' && event.data.error === undefined), true)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('token-budget window reset runs PreCompact/PostCompact hooks once with trigger metadata', async () => {
  const { performTokenBudgetReset } = await import('../src/context.js')
  const { normalizeTokenBudgetConfig } = await import('../src/token-budget.js')
  const { resetTokenBudgetRuntime } = await import('../src/token-budget-runtime.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-tb-hooks-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    const logFile = join(dir, 'hook-log.jsonl')
    const command = `node -e "const fs=require('node:fs');const p=JSON.parse(fs.readFileSync(0,'utf8'));fs.appendFileSync(process.argv[1],JSON.stringify(p)+'\\n');process.stdout.write(JSON.stringify({continue:true}))" "${logFile}"`
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        PreCompact: [{ hooks: [{ type: 'command', command }] }],
        PostCompact: [{ hooks: [{ type: 'command', command }] }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    resetTokenBudgetRuntime()
    const appended = []
    const agent = {
      id: 'sess-tb',
      session: {
        id: 'sess-tb',
        header: { id: 'sess-tb', cwd: dir },
        snapshotEvents: () => appended.slice(),
        surface: { nodes: [] },
        eventAt: () => undefined,
        append(type, data, options = {}) {
          const event = { type, data, seq: appended.length, ...options }
          appended.push(event)
          return event
        },
      },
    }
    const ctx = {
      get() { return undefined },
      workingDirectory: { async ensure() { return dir } },
    }
    const result = await performTokenBudgetReset(agent, ctx, {
      trigger: 'auto',
      tokenBudget: normalizeTokenBudgetConfig({ enabled: true }),
      hookOptions: { enabled: true, bypassHookTrust: true },
      model: 'gpt-5.5',
    })
    assert.equal(result.windowNumber, 1)
    assert.equal(appended.some((event) => event.type === 'compaction/start'), true)
    assert.equal(appended.some((event) => event.type === 'compaction/end' && event.data.error === undefined), true)
    assert.equal(appended.filter((event) => event.type === 'user/message').length, 2)
    const payloads = (await readFile(logFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.deepEqual(payloads.map((payload) => payload.hook_event_name), ['PreCompact', 'PostCompact'])
    assert.deepEqual(payloads.map((payload) => payload.trigger), ['auto', 'auto'])
    assert.equal(payloads[0].session_id, 'sess-tb')
    resetTokenBudgetRuntime()
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('token-budget PreCompact stop blocks reset and PostCompact stop rejects after installing the window', async () => {
  const { performTokenBudgetReset } = await import('../src/context.js')
  const { normalizeTokenBudgetConfig } = await import('../src/token-budget.js')
  const { resetTokenBudgetRuntime } = await import('../src/token-budget-runtime.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-tb-hooks-stop-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    const makeAgent = () => {
      const appended = []
      return {
        appended,
        agent: {
          id: 'sess-tb-stop',
          session: {
            id: 'sess-tb-stop',
            header: { id: 'sess-tb-stop', cwd: dir },
            snapshotEvents: () => appended.slice(),
            surface: { nodes: [] },
            eventAt: () => undefined,
            append(type, data, options = {}) {
              const event = { type, data, seq: appended.length, ...options }
              appended.push(event)
              return event
            },
          },
        },
      }
    }
    const ctx = { get() { return undefined }, workingDirectory: { async ensure() { return dir } } }
    const tokenBudget = normalizeTokenBudgetConfig({ enabled: true })
    resetTokenBudgetRuntime()
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: { PreCompact: [{ hooks: [{ type: 'command', command: `printf '{"continue":false,"stopReason":"pre-stop"}'` }] }] },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const preCase = makeAgent()
    await assert.rejects(() => performTokenBudgetReset(preCase.agent, ctx, {
      trigger: 'manual',
      sourceCommandId: 'cmd-1',
      tokenBudget,
      hookOptions: { enabled: true, bypassHookTrust: true },
      model: 'gpt-5.5',
    }), /pre-stop/)
    assert.equal(preCase.appended.some((event) => event.type === 'compaction/start'), false)
    assert.equal(preCase.appended.some((event) => event.type === 'user/message'), false)

    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        PreCompact: [{ hooks: [{ type: 'command', command: `printf '{"continue":true}'` }] }],
        PostCompact: [{ hooks: [{ type: 'command', command: `printf '{"continue":false,"stopReason":"post-stop"}'` }] }],
      },
    }), 'utf8')
    const postCase = makeAgent()
    await assert.rejects(() => performTokenBudgetReset(postCase.agent, ctx, {
      trigger: 'manual',
      sourceCommandId: 'cmd-2',
      tokenBudget,
      hookOptions: { enabled: true, bypassHookTrust: true },
      model: 'gpt-5.5',
    }), /post-stop/)
    assert.equal(postCase.appended.filter((event) => event.type === 'compaction/end').length, 1)
    assert.equal(postCase.appended.some((event) => event.type === 'compaction/end' && event.data.error !== undefined), false)
    assert.equal(postCase.appended.filter((event) => event.type === 'user/message').length, 2)
    resetTokenBudgetRuntime()
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

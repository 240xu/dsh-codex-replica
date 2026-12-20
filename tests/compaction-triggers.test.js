import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../src/compaction-entry.js'
import {
  getCompactionTriggerMetadata,
  resetCompactionTriggerMetadataForTests,
} from '../src/compaction-state.js'

function eventMap(events) {
  return new Map(events.map((event, index) => [event.seq ?? index, { ...event, seq: event.seq ?? index }]))
}

function makeSession(events, { model = 'gpt-5.5', tools = [] } = {}) {
  const bySeq = eventMap(events)
  const nodes = events.filter((event) => event.surface !== false).map((event) => event.seq)
  return {
    id: 'sess-trigger',
    header: { id: 'sess-trigger', cwd: '/tmp' },
    surface: { nodes },
    eventAt: (seq) => bySeq.get(seq),
    snapshotEvents: () => events,
    requestHeader: () => ({ config: { provider: 'codex-replica', model }, tools }),
    deriveEventMessage: (event) => ({ role: event.role ?? 'user', content: event.content ?? [] }),
  }
}

function baseEvents() {
  return [
    { seq: 0, type: 'system/message', role: 'system', content: [{ type: 'text', text: 'system' }] },
    { seq: 1, type: 'turn/start', surface: false },
    { seq: 2, type: 'user/message', role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { seq: 3, type: 'assistant/message', role: 'assistant', content: [{ type: 'text', text: 'done' }] },
  ]
}

function midTurnEvents() {
  return [
    { seq: 0, type: 'system/message', role: 'system', content: [{ type: 'text', text: 'system' }] },
    { seq: 1, type: 'turn/start', surface: false },
    { seq: 2, type: 'step/start', surface: false },
    { seq: 3, type: 'user/message', role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { seq: 4, type: 'assistant/message', role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'exec_command', arguments: '{}' }], data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'exec_command', arguments: '{}' }] } } },
    { seq: 5, type: 'tool/result', role: 'tool', content: [{ type: 'text', text: 'ok' }] },
  ]
}

function makeHarness(events, { model = 'gpt-5.5', activeTokens = 0, meter = true, selection = { provider: 'codex-replica', model }, config = {} } = {}) {
  const listeners = new Map()
  const session = makeSession(events, { model })
  const agent = {
    id: 'sess-trigger',
    options: { provider: 'codex-replica', model },
    model: { current: () => selection },
    session,
  }
  const calls = { ifNeeded: 0, pressure: 0, region: [] }
  const observedMetadata = []
  const engine = {
    async compactIfNeeded() { calls.ifNeeded += 1; return null },
    async compactPressure() { calls.pressure += 1; return null },
    async compactRegion(start, end) {
      calls.region.push([start, end])
      observedMetadata.push(getCompactionTriggerMetadata('sess-trigger'))
      return { shadowedSeqs: [start, end] }
    },
    async compactNow() { return null },
  }
  const services = {
    compaction: engine,
    ...(meter ? { tokenMeter: { measure: () => ({ totalTokens: activeTokens, nodes: [] }) } } : {}),
  }
  const ctx = {
    compaction: engine,
    on(event, handler) { listeners.set(event, handler) },
    effect() {},
    get(name) { return services[name] },
  }
  apply(ctx, config)
  return { agent, engine, listeners, calls, observedMetadata, session }
}

test('pressure pre-step triggers official context_limit compaction at mid-turn using usage tokens', async () => {
  resetCompactionTriggerMetadataForTests()
  const { agent, engine, calls, observedMetadata } = makeHarness(midTurnEvents(), {
    activeTokens: 20000,
    config: { modelAutoCompactTokenLimit: 10000 },
  })
  const result = await engine.compactIfNeeded(agent, 'pressure', new AbortController().signal)
  assert.deepEqual(result, { shadowedSeqs: [3, 5] })
  assert.equal(calls.ifNeeded, 0)
  assert.deepEqual(calls.region, [[3, 5]])
  assert.deepEqual(observedMetadata, [{
    trigger: 'auto',
    reason: 'context_limit',
    implementation: 'responses',
    phase: 'mid_turn',
    strategy: 'memento',
  }])
  assert.equal(getCompactionTriggerMetadata('sess-trigger'), undefined)
})

test('pressure pre-step triggers context_limit at pre-turn and respects the configured auto limit', async () => {
  resetCompactionTriggerMetadataForTests()
  // Fresh pre-turn surface: system + previous turn user/assistant.
  const preTurnEvents = [
    { seq: 0, type: 'system/message', role: 'system', content: [{ type: 'text', text: 'system' }] },
    { seq: 1, type: 'turn/start', surface: false },
    { seq: 2, type: 'user/message', role: 'user', content: [{ type: 'text', text: 'old' }] },
    { seq: 3, type: 'assistant/message', role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
    { seq: 4, type: 'turn/end', surface: false },
    { seq: 5, type: 'turn/start', surface: false },
  ]
  const harness = makeHarness(preTurnEvents, { activeTokens: 50000, config: { modelAutoCompactTokenLimit: 10000 } })
  const result = await harness.engine.compactIfNeeded(harness.agent, 'pressure', new AbortController().signal)
  assert.deepEqual(result, { shadowedSeqs: [2, 3] })
  assert.equal(harness.calls.ifNeeded, 0)
  assert.deepEqual(harness.observedMetadata[0].phase, 'pre_turn')
  assert.equal(harness.observedMetadata[0].reason, 'context_limit')
  assert.equal(harness.calls.pressure, 0)
})

test('pressure pre-step leaves context below the official limit alone instead of using DSH thresholds', async () => {
  const harness = makeHarness(baseEvents(), { activeTokens: 9000, config: { modelAutoCompactTokenLimit: 10000 } })
  const result = await harness.engine.compactIfNeeded(harness.agent, 'pressure', new AbortController().signal)
  assert.equal(result, null)
  assert.equal(harness.calls.ifNeeded, 0)
  assert.deepEqual(harness.calls.region, [])
})

test('model switch comp_hash change compacts before the new turn with previous model route', async () => {
  resetCompactionTriggerMetadataForTests()
  const events = [
    { seq: 0, type: 'system/message', role: 'system', content: [{ type: 'text', text: 'system' }] },
    { seq: 1, type: 'turn/start', surface: false },
    { seq: 2, type: 'user/message', role: 'user', content: [{ type: 'text', text: 'old' }] },
    { seq: 3, type: 'assistant/message', role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
    { seq: 4, type: 'turn/end', surface: false },
    { seq: 5, type: 'turn/start', surface: false },
  ]
  const harness = makeHarness(events, {
    model: 'gpt-5.5',
    selection: { provider: 'codex-replica', model: 'gpt-6.3-astra' },
    activeTokens: 20,
  })
  const result = await harness.engine.compactPressure(
    harness.agent,
    { config: { provider: 'codex-replica', model: 'gpt-6.3-astra' }, tools: [] },
    new AbortController().signal,
    true,
  )
  assert.deepEqual(result, { shadowedSeqs: [2, 3] })
  assert.equal(harness.calls.pressure, 0)
  assert.equal(harness.observedMetadata[0].reason, 'comp_hash_changed')
  assert.equal(harness.observedMetadata[0].phase, 'pre_turn')
})

test('model switch downshift compacts only when active tokens exceed the new model limit', async () => {
  resetCompactionTriggerMetadataForTests()
  const events = [
    { seq: 0, type: 'system/message', role: 'system', content: [{ type: 'text', text: 'system' }] },
    { seq: 1, type: 'turn/start', surface: false },
    { seq: 2, type: 'user/message', role: 'user', content: [{ type: 'text', text: 'old' }] },
    { seq: 3, type: 'assistant/message', role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
    { seq: 4, type: 'turn/end', surface: false },
    { seq: 5, type: 'turn/start', surface: false },
  ]
  const downshift = makeHarness(events, {
    model: 'gpt-6.2-sol',
    selection: { provider: 'codex-replica', model: 'gpt-6.3-astra' },
    activeTokens: 250000,
  })
  const result = await downshift.engine.compactPressure(
    downshift.agent,
    { config: { provider: 'codex-replica', model: 'gpt-6.3-astra' }, tools: [] },
    new AbortController().signal,
    true,
  )
  assert.deepEqual(result, { shadowedSeqs: [2, 3] })
  assert.equal(downshift.observedMetadata[0].reason, 'model_downshift')

  const below = makeHarness(events, {
    model: 'gpt-6.2-sol',
    selection: { provider: 'codex-replica', model: 'gpt-6.3-astra' },
    activeTokens: 100000,
  })
  assert.equal(await below.engine.compactPressure(
    below.agent,
    { config: { provider: 'codex-replica', model: 'gpt-6.3-astra' }, tools: [] },
    new AbortController().signal,
    true,
  ), null)
  assert.equal(below.calls.pressure, 0)
  assert.deepEqual(below.calls.region, [])
})

test('model switch still applies the current model context limit when no downshift trigger fires', async () => {
  resetCompactionTriggerMetadataForTests()
  const events = [
    { seq: 0, type: 'system/message', role: 'system', content: [{ type: 'text', text: 'system' }] },
    { seq: 1, type: 'turn/start', surface: false },
    { seq: 2, type: 'user/message', role: 'user', content: [{ type: 'text', text: 'old' }] },
    { seq: 3, type: 'assistant/message', role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
    { seq: 4, type: 'turn/end', surface: false },
    { seq: 5, type: 'turn/start', surface: false },
  ]
  const harness = makeHarness(events, {
    model: 'gpt-6.3-astra',
    selection: { provider: 'codex-replica', model: 'gpt-6.2-sol' },
    activeTokens: 300000,
    config: { modelAutoCompactTokenLimit: 250000 },
  })
  const result = await harness.engine.compactPressure(
    harness.agent,
    { config: { provider: 'codex-replica', model: 'gpt-6.2-sol' }, tools: [] },
    new AbortController().signal,
    true,
  )
  assert.deepEqual(result, { shadowedSeqs: [2, 3] })
  assert.equal(harness.observedMetadata[0].reason, 'context_limit')
  assert.equal(harness.observedMetadata[0].phase, 'pre_turn')
})

test('post-turn compaction runs from turn-stopping only above the configured threshold percent', async () => {
  resetCompactionTriggerMetadataForTests()
  const due = makeHarness(baseEvents(), {
    activeTokens: 150000,
    config: { modelPostTurnCompactThresholdPercent: 50 },
  })
  assert.equal(typeof due.listeners.get('agent/turn-stopping'), 'function')
  await due.listeners.get('agent/turn-stopping')({ agent: due.agent, turn: 1, signal: new AbortController().signal })
  assert.deepEqual(due.calls.region, [[2, 3]])
  assert.equal(due.observedMetadata[0].reason, 'context_limit')
  assert.equal(due.observedMetadata[0].phase, 'post_turn')

  const below = makeHarness(baseEvents(), {
    activeTokens: 100000,
    config: { modelPostTurnCompactThresholdPercent: 50 },
  })
  await below.listeners.get('agent/turn-stopping')({ agent: below.agent, turn: 1, signal: new AbortController().signal })
  assert.deepEqual(below.calls.region, [])

  const disabled = makeHarness(baseEvents(), { activeTokens: 150000 })
  await disabled.listeners.get('agent/turn-stopping')({ agent: disabled.agent, turn: 1, signal: new AbortController().signal })
  assert.deepEqual(disabled.calls.region, [])
})

test('unknown models keep host compaction fallback when no explicit policy applies', async () => {
  const harness = makeHarness(baseEvents(), {
    model: 'custom-model',
    selection: { provider: 'codex-replica', model: 'custom-model' },
    activeTokens: 900000,
  })
  const result = await harness.engine.compactIfNeeded(harness.agent, 'pressure', new AbortController().signal)
  assert.equal(result, null)
  assert.equal(harness.calls.ifNeeded, 1)
})

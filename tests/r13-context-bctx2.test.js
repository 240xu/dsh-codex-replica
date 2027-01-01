import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  performTokenBudgetReset,
  registerContext,
} from '../src/context.js'
import {
  resetPresetTransportConfig,
  setPresetTransportConfig,
} from '../src/preset-config.js'
import {
  normalizeTokenBudgetConfig,
} from '../src/token-budget.js'
import {
  requestNewContextWindow,
  resetTokenBudgetRuntime,
} from '../src/token-budget-runtime.js'
import {
  persistentTurnBudgetForModel,
  renderPersistentModeInstructions,
} from '../src/model-profiles.js'
import { resetPendingSessionStartSourcesForTest } from '../src/hooks.js'

const TURN_START = Date.UTC(2026, 5, 17, 17, 34, 15)
const DEADLINE = '2026-06-18 17:34:15 UTC'
const MODE_TEXT = `<persistent_mode>\n${renderPersistentModeInstructions('gpt-6.3-astra')}\n</persistent_mode>`
const BUDGET_TEXT = (() => {
  const budget = persistentTurnBudgetForModel('gpt-6.3-astra')
  assert.ok(budget)
  return `<developer_instructions>${budget.instructions}</developer_instructions>\n\n${budget.deadlineTemplate.replace('{{ deadline }}', DEADLINE)}`
})()

function createSession({ id, cwd }) {
  const events = []
  const eventBySeq = new Map()
  const nodes = []
  let nextSeq = 0
  const append = (type, data, options = {}) => {
    const event = {
      seq: nextSeq++,
      type,
      data,
      ...(type === 'turn/start' && Number.isFinite(Number(data?.time)) ? { time: Number(data.time) } : {}),
      ...(options.surfaceOp === undefined ? {} : { surfaceOp: options.surfaceOp }),
      ...(options.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: options.sourceEventSeqs }),
    }
    if (options.surfaceOp === 'append') {
      nodes.push(event.seq)
    } else if (options.surfaceOp?.op === 'replace') {
      const start = nodes.indexOf(options.surfaceOp.startSeq)
      const end = nodes.indexOf(options.surfaceOp.endSeq)
      if (start === -1 || end === -1 || end < start) {
        throw new Error(`invalid replace range ${options.surfaceOp.startSeq}..${options.surfaceOp.endSeq}`)
      }
      const shadowed = nodes.slice(start, end + 1)
      const sources = new Set(options.sourceEventSeqs ?? [])
      for (const shadowedSeq of shadowed) {
        if (!sources.has(shadowedSeq)) throw new Error(`replace missing shadowed seq ${shadowedSeq}`)
      }
      nodes.splice(start, end - start + 1, event.seq)
    }
    events.push(event)
    eventBySeq.set(event.seq, event)
    return event
  }
  const deriveEventMessage = (event) => {
    if (event === undefined) return undefined
    if (event.type === 'system/message') return event.data?.message
    if (event.type === 'assistant/message') return event.data?.message
    if (event.type === 'developer/message') return event.data?.message
    if (event.type === 'user/message') {
      return {
        id: event.data?.id,
        role: event.data?.role ?? 'user',
        source: event.data?.source,
        content: event.data?.content ?? [],
      }
    }
    return undefined
  }
  const session = {
    id,
    header: { id, cwd, origin: 'user' },
    surface: { nodes },
    append,
    eventAt: (seq) => eventBySeq.get(seq),
    snapshotEvents: () => events,
    deriveEventMessage,
    deriveMessages: () => nodes
      .map((seq) => deriveEventMessage(eventBySeq.get(seq)))
      .filter((message) => message !== undefined),
    requestHeader: () => ({
      config: { provider: 'codex-replica', model: 'gpt-6.3-astra', reasoningEffort: 'persistent' },
      tools: [],
    }),
  }
  return { session, events, eventBySeq, nodes }
}

function createAgent(session, { id }) {
  return {
    id,
    model: { current: () => ({ provider: 'codex-replica', model: 'gpt-6.3-astra', reasoningEffort: 'persistent' }) },
    session,
    async runMaintenance(task) {
      return task(new AbortController().signal)
    },
  }
}

function createHarness({ cwd, tokenMeter }) {
  const listeners = new Map()
  const ctx = {
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {
        const current = listeners.get(event) ?? []
        listeners.set(event, current.filter((entry) => entry !== handler))
      }
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') return cleanup
      return () => {}
    },
    get(name) {
      if (name === 'tokenMeter') return tokenMeter
      return undefined
    },
    workingDirectory: { async ensure() { return cwd }, host() { return undefined } },
  }
  const state = {
    startInjected: new Set(),
    modes: new Map(),
    lastModes: new Map(),
    fingerprints: new Map(),
    snapshots: new Map(),
    goalObjectives: new Map(),
  }
  return { ctx, listeners, state }
}

function registerHarnessContext({ ctx, state, cwd }) {
  resetTokenBudgetRuntime()
  resetPresetTransportConfig()
  resetPendingSessionStartSourcesForTest()
  setPresetTransportConfig({
    codexHome: join(cwd, 'codex-home'),
    environmentTimezone: 'UTC',
  })
  registerContext(ctx, state, {
    updatePlanEnabled: false,
    includeDshSkills: true,
    tokenBudget: normalizeTokenBudgetConfig({ enabled: true }),
    rawConfig: { codexHome: join(cwd, 'codex-home'), environmentTimezone: 'UTC' },
    codexHome: join(cwd, 'codex-home'),
    hookOptions: { enabled: false },
  })
}

async function runPersistentPreStep(handler, { agent, text, turn = 1, now = TURN_START + 1000, simulate = true }) {
  const user = {
    id: `user-${text}`,
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  }
  const result = await handler(
    {
      agent,
      turn,
      now,
      messages: [user],
      signal: new AbortController().signal,
      modelSelection: { provider: 'codex-replica', model: 'gpt-6.3-astra', reasoningEffort: 'persistent' },
    },
    async () => ({ kind: 'enter', messages: [user] }),
  )
  if (simulate && result.kind === 'enter') {
    for (const message of result.messages) {
      agent.session.append('user/message', message, { surfaceOp: 'append' })
    }
  }
  return { result, user }
}

function messageTexts(messages) {
  return (messages ?? []).flatMap((message) =>
    (message?.content ?? [])
      .filter((part) => typeof part?.text === 'string')
      .map((part) => part.text))
}

function countOccurrences(texts, needle) {
  return texts.reduce((total, text) => total + text.split(needle).length - 1, 0)
}

function visibleKind(session, kind) {
  return session.deriveMessages().filter((message) => message?.source?.kind === kind)
}

function persistentSwitch(message) {
  return message?.source?.kind === 'codex-model-switch'
    && (message.content ?? []).some((part) => part.text === MODE_TEXT)
}

test('B-CTX-2 explicit new_context reset restores persistent_mode once without duplicating context', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'r13-bctx2-explicit-'))
  try {
    await mkdir(join(cwd, '.git'), { recursive: true })
    const meter = { measure: () => ({ surfaceTokens: 1000, totalTokens: 1000 }) }
    const { ctx, listeners, state } = createHarness({ cwd, tokenMeter: meter })
    registerHarnessContext({ ctx, state, cwd })
    const handler = listeners.get('agent/pre-step')[0]
    const sessionId = 'r13-bctx2-explicit'
    const sessionCore = createSession({ id: sessionId, cwd })
    sessionCore.session.append('turn/start', { turn: 1, time: TURN_START })
    const agent = createAgent(sessionCore.session, { id: sessionId })

    const first = await runPersistentPreStep(handler, { agent, text: 'FIRST-PROMPT' })
    const firstSwitch = first.result.messages.find((message) => persistentSwitch(message))
    assert.ok(firstSwitch, 'initial persistent turn must emit <persistent_mode>')
    assert.equal(firstSwitch.content.some((part) => part.text === BUDGET_TEXT), true)

    requestNewContextWindow(sessionId)
    const second = await runPersistentPreStep(handler, {
      agent,
      text: 'AFTER-RESET',
      turn: 1,
      now: TURN_START + 2000,
    })
    assert.equal(second.result.kind, 'enter')
    // The reset already persisted the fresh context window; the admitting
    // pre-step must not inject duplicate codex-context/token-budget messages.
    assert.equal(second.result.messages.some((message) => message.source?.kind === 'codex-context'), false)
    assert.equal(second.result.messages.some((message) => message.source?.kind === 'codex-token-budget'), false)
    const secondSwitch = second.result.messages.find((message) => persistentSwitch(message))
    assert.ok(secondSwitch, 'post-reset pre-step must restore <persistent_mode> world state')
    assert.equal(secondSwitch.content.some((part) => part.text === BUDGET_TEXT), true)

    const visibleTexts = messageTexts(sessionCore.session.deriveMessages())
    assert.equal(countOccurrences(visibleTexts, '<persistent_mode>'), 1)
    assert.equal(countOccurrences(visibleTexts, '<developer_instructions>'), 1)
    assert.equal(visibleKind(sessionCore.session, 'codex-context').length, 1)
    assert.equal(visibleKind(sessionCore.session, 'codex-token-budget').length, 1)

    // The next turn in the same window must not repeat <persistent_mode>.
    const third = await runPersistentPreStep(handler, {
      agent,
      text: 'NEXT-TURN',
      turn: 2,
      now: TURN_START + 3000,
    })
    assert.equal(third.result.messages.some((message) => persistentSwitch(message)), false)
    assert.equal(countOccurrences(messageTexts(sessionCore.session.deriveMessages()), '<persistent_mode>'), 1)
    assert.equal(visibleKind(sessionCore.session, 'codex-context').length, 1)
  } finally {
    resetTokenBudgetRuntime()
    resetPresetTransportConfig()
    resetPendingSessionStartSourcesForTest()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('B-CTX-2 direct auto reset marks persistent world state for the next pre-step without duplicating context', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'r13-bctx2-direct-'))
  try {
    await mkdir(join(cwd, '.git'), { recursive: true })
    const meter = { measure: () => ({ surfaceTokens: 1000, totalTokens: 1000 }) }
    const { ctx, listeners, state } = createHarness({ cwd, tokenMeter: meter })
    registerHarnessContext({ ctx, state, cwd })
    const handler = listeners.get('agent/pre-step')[0]
    const sessionId = 'r13-bctx2-direct'
    const sessionCore = createSession({ id: sessionId, cwd })
    sessionCore.session.append('turn/start', { turn: 1, time: TURN_START })
    const agent = createAgent(sessionCore.session, { id: sessionId })

    const first = await runPersistentPreStep(handler, { agent, text: 'FIRST-PROMPT' })
    assert.ok(first.result.messages.find((message) => persistentSwitch(message)))

    const reset = await performTokenBudgetReset(agent, ctx, {
      trigger: 'auto',
      model: 'gpt-6.3-astra',
      modelSelection: { provider: 'codex-replica', model: 'gpt-6.3-astra', reasoningEffort: 'persistent' },
      tokenBudget: normalizeTokenBudgetConfig({ enabled: true }),
      hookOptions: { enabled: false },
      catalogOptions: { codexHome: join(cwd, 'codex-home') },
    })
    assert.ok(reset, 'reset must use the token budget config')
    assert.equal(visibleKind(sessionCore.session, 'codex-context').length, 1)
    assert.equal(visibleKind(sessionCore.session, 'codex-token-budget').length, 1)

    const follow = await runPersistentPreStep(handler, {
      agent,
      text: 'AFTER-AUTO-RESET',
      turn: 1,
      now: TURN_START + 4000,
    })
    assert.equal(follow.result.messages.some((message) => message.source?.kind === 'codex-context'), false)
    assert.equal(follow.result.messages.some((message) => message.source?.kind === 'codex-token-budget'), false)
    const followSwitch = follow.result.messages.find((message) => persistentSwitch(message))
    assert.ok(followSwitch, 'pre-step after direct auto reset must restore <persistent_mode>')
    assert.equal(followSwitch.content.some((part) => part.text === BUDGET_TEXT), true)
    const visibleTexts = messageTexts(sessionCore.session.deriveMessages())
    assert.equal(countOccurrences(visibleTexts, '<persistent_mode>'), 1)
    assert.equal(countOccurrences(visibleTexts, '<developer_instructions>'), 1)
    assert.equal(visibleKind(sessionCore.session, 'codex-context').length, 1)
    assert.equal(visibleKind(sessionCore.session, 'codex-token-budget').length, 1)
  } finally {
    resetTokenBudgetRuntime()
    resetPresetTransportConfig()
    resetPendingSessionStartSourcesForTest()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('B-CTX-2 auto limit reset in pre-step restores persistent_mode and keeps one fresh context', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'r13-bctx2-autolimit-'))
  try {
    await mkdir(join(cwd, '.git'), { recursive: true })
    const meter = { surfaceTokens: 1000, totalTokens: 1000 }
    const tokenMeter = {
      measure: () => ({ surfaceTokens: meter.surfaceTokens, totalTokens: meter.totalTokens }),
    }
    const { ctx, listeners, state } = createHarness({ cwd, tokenMeter })
    registerHarnessContext({ ctx, state, cwd })
    const handler = listeners.get('agent/pre-step')[0]
    const sessionId = 'r13-bctx2-autolimit'
    const sessionCore = createSession({ id: sessionId, cwd })
    sessionCore.session.append('turn/start', { turn: 1, time: TURN_START })
    const agent = createAgent(sessionCore.session, { id: sessionId })

    const first = await runPersistentPreStep(handler, { agent, text: 'FIRST-PROMPT' })
    assert.ok(first.result.messages.find((message) => persistentSwitch(message)))
    assert.equal(visibleKind(sessionCore.session, 'codex-token-budget').length, 1)

    // Cross the token limit with a prior assistant response in the window.
    meter.surfaceTokens = 1_000_000
    meter.totalTokens = 1_000_000
    sessionCore.session.append('assistant/message', {
      message: {
        id: 'assistant-1',
        role: 'assistant',
        source: { kind: 'model', provider: 'codex-replica', model: 'gpt-6.3-astra' },
        content: [{ type: 'text', text: 'previous answer' }],
      },
      usage: { totalTokens: 1_000_000, inputTokens: 1_000_000, outputTokens: 0 },
    })

    const second = await runPersistentPreStep(handler, {
      agent,
      text: 'AFTER-LIMIT-RESET',
      turn: 1,
      now: TURN_START + 5000,
    })
    assert.equal(sessionCore.events.some((event) => event.type === 'compaction/end'), true, 'auto reset must complete')
    assert.equal(second.result.messages.some((message) => message.source?.kind === 'codex-context'), false)
    assert.equal(second.result.messages.some((message) => message.source?.kind === 'codex-token-budget'), false)
    const secondSwitch = second.result.messages.find((message) => persistentSwitch(message))
    assert.ok(secondSwitch, 'auto-limit reset must restore <persistent_mode>')
    assert.equal(secondSwitch.content.some((part) => part.text === BUDGET_TEXT), true)
    const visibleTexts = messageTexts(sessionCore.session.deriveMessages())
    assert.equal(countOccurrences(visibleTexts, '<persistent_mode>'), 1)
    assert.equal(countOccurrences(visibleTexts, '<developer_instructions>'), 1)
    assert.equal(visibleKind(sessionCore.session, 'codex-context').length, 1)
    assert.equal(visibleKind(sessionCore.session, 'codex-token-budget').length, 1)
  } finally {
    resetTokenBudgetRuntime()
    resetPresetTransportConfig()
    resetPendingSessionStartSourcesForTest()
    await rm(cwd, { recursive: true, force: true })
  }
})

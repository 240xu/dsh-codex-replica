import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  performTokenBudgetReset,
  registerContext,
} from '../src/context.js'
import { apply as applyCompaction } from '../src/compaction-entry.js'
import { buildResponsesRequest } from '../src/responses-transport.js'
import {
  clearCompactionCarryover,
  getCompactionCarryover,
  setCompactionCarryover,
} from '../src/compaction-state.js'
import {
  resetPendingSessionStartSourcesForTest,
  takePendingSessionStartSources,
} from '../src/hooks.js'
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

let testCounter = 0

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
      ...(options.surfaceOp === undefined ? {} : { surfaceOp: options.surfaceOp }),
      ...(options.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: options.sourceEventSeqs }),
    }
    events.push(event)
    eventBySeq.set(event.seq, event)
    if (options.surfaceOp === 'append') {
      nodes.push(event.seq)
    } else if (options.surfaceOp?.op === 'replace') {
      const start = nodes.indexOf(options.surfaceOp.startSeq)
      const end = nodes.indexOf(options.surfaceOp.endSeq)
      if (start === -1 || end === -1 || end < start) {
        throw new Error(`invalid replace range ${options.surfaceOp.startSeq}..${options.surfaceOp.endSeq}`)
      }
      nodes.splice(start, end - start + 1, event.seq)
    }
    return event
  }
  const deriveEventMessage = (event) => {
    if (event === undefined) return undefined
    if (event.type === 'system/message') return event.data?.message
    if (event.type === 'assistant/message') return event.data?.message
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
      config: { provider: 'codex-replica', model: 'gpt-5.5', reasoningEffort: 'high' },
      tools: [],
    }),
  }
  return { session, events, eventBySeq, nodes }
}

function createAgent(session, { id }) {
  return {
    id,
    options: { model: 'gpt-5.5' },
    model: {
      current: () => ({ provider: 'codex-replica', model: 'gpt-5.5', reasoningEffort: 'high' }),
    },
    session,
    async runMaintenance(task) {
      return task(new AbortController().signal)
    },
  }
}

function createContextHarness({
  cwd,
  props = {},
  skills,
  meter,
  engine,
}) {
  const listeners = new Map()
  const cleanups = []
  const workingDirectory = {
    async ensure() { return cwd },
    host() { return undefined },
  }
  const ctx = {
    ...(engine === undefined ? {} : { compaction: engine }),
    ...(props.ctx === undefined ? {} : props.ctx),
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
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    get(name) {
      if (name === 'compaction') return engine
      if (name === 'skills') return skills
      if (name === 'tokenMeter') return meter
      if (name === 'workingDirectory') return workingDirectory
      return undefined
    },
    workingDirectory,
  }
  return { ctx, listeners, cleanups }
}

async function runContextPreStep(handler, { agent, text, simulate = true, extraPayload = {} }) {
  const user = {
    id: `user-${text}`,
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  }
  const result = await handler(
    {
      agent,
      messages: [user],
      signal: new AbortController().signal,
      modelSelection: { provider: 'codex-replica', model: 'gpt-5.5', reasoningEffort: 'high' },
      ...extraPayload,
    },
    async () => ({ kind: 'enter', messages: [user] }),
  )
  if (simulate && result.kind === 'enter') {
    // Mirror DSH's agent loop: every admitted pre-step message is appended to
    // the surface before the request is derived from it.
    for (const message of result.messages) {
      agent.session.append('user/message', message, { surfaceOp: 'append' })
    }
  }
  return { result, user }
}

function setupWorkspace() {
  const dir = tmpdir() + `/codex-atomic-${process.pid}-${++testCounter}`
  return (async () => {
    await mkdir(dir, { recursive: true })
    const workspace = join(dir, 'workspace')
    const codexHome = join(dir, 'codex-home')
    const hookOutputDir = join(dir, 'hook-output')
    await mkdir(join(workspace, '.git'), { recursive: true })
    await mkdir(join(workspace, '.dsh', 'skills', 'alpha'), { recursive: true })
    await writeFile(
      join(workspace, '.dsh', 'skills', 'alpha', 'SKILL.md'),
      '---\nname: alpha\ndescription: Base alpha skill.\n---\n',
      'utf8',
    )
    await mkdir(join(workspace, '.dsh', 'skills', 'delta'), { recursive: true })
    await writeFile(
      join(workspace, '.dsh', 'skills', 'delta', 'SKILL.md'),
      '---\nname: delta\ndescription: Delta skill.\n---\n',
      'utf8',
    )
    await writeFile(
      join(workspace, 'AGENTS.md'),
      '# AGENTS.md instructions for workspace\n\n<INSTRUCTIONS>\nALPHA-AGENTS-RULES\n</INSTRUCTIONS>\n',
      'utf8',
    )
    await mkdir(codexHome, { recursive: true })
    await mkdir(hookOutputDir, { recursive: true })
    const skills = {
      async snapshot() {
        return {
          complete: true,
          skills: [
            {
              name: 'alpha',
              description: 'Base alpha skill.',
              invocation: { modelInvocable: true, userInvocable: true },
              source: 'project-dsh',
              path: join(workspace, '.dsh', 'skills', 'alpha', 'SKILL.md'),
              resourceBase: { kind: 'directory', path: join(workspace, '.dsh', 'skills', 'alpha') },
            },
            {
              name: 'delta',
              description: 'Delta skill.',
              invocation: { modelInvocable: true, userInvocable: true },
              source: 'project-dsh',
              path: join(workspace, '.dsh', 'skills', 'delta', 'SKILL.md'),
              resourceBase: { kind: 'directory', path: join(workspace, '.dsh', 'skills', 'delta') },
            },
          ],
        }
      },
    }
    return { dir, workspace, codexHome, hookOutputDir, skills }
  })()
}

function presetFor(fixture, { hooks = true } = {}) {
  setPresetTransportConfig({
    codexHome: fixture.codexHome,
    environmentTimezone: 'UTC',
    hooksEnabled: hooks,
    hooksTrustProject: false,
    hooksBypassTrust: true,
    hookOutputDir: fixture.hookOutputDir,
  })
}

async function configureCompactHook(fixture, output = 'COMPACT-HOOK-CTX') {
  const log = join(fixture.dir, 'compact-hook.log')
  const payload = JSON.stringify({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: output },
  })
  const command = `cat >> ${JSON.stringify(log)}; printf '\\n' >> ${JSON.stringify(log)}; printf ${JSON.stringify(payload)}`
  await writeFile(join(fixture.codexHome, 'hooks.json'), JSON.stringify({
    hooks: {
      SessionStart: [
        { matcher: 'compact', hooks: [{ type: 'command', command }] },
      ],
    },
  }), 'utf8')
  return {
    log,
    lines: async () => {
      try {
        return (await readFile(log, 'utf8')).split('\n').filter(Boolean)
      } catch {
        return []
      }
    },
  }
}

async function writeEmptyHooks(fixture) {
  await writeFile(join(fixture.codexHome, 'hooks.json'), JSON.stringify({ hooks: {} }), 'utf8')
}

function visibleMessagesWithKind(session, kind) {
  return session.deriveMessages().filter((message) => message?.source?.kind === kind)
}

function inputLabels(body) {
  return body.input.map((item) => {
    const text = (item.content ?? [])
      .filter((part) => typeof part?.text === 'string')
      .map((part) => part.text)
      .join('\n')
    if (item.role === 'developer' && text.startsWith('BASE PROMPT')) return 'SYSTEM'
    if (item.role === 'developer' && text.includes('<permissions instructions>')) return 'PERMISSIONS'
    if (item.role === 'developer' && text.includes('<context_window>')) return 'TOKEN_BUDGET'
    if (item.role === 'user' && text.includes('<environment_context>')) return 'CONTEXT'
    if (item.role === 'user' && text.includes('Another language model started')) return 'SUMMARY'
    if (item.role === 'developer' && text.includes('COMPACT-HOOK-CTX')) return 'HOOK'
    if (item.role === 'user') return `USER:${text}`
    if (item.role === 'developer') return `DEV:${text.slice(0, 40)}`
    if (item.role === 'assistant') return `ASSISTANT:${text}`
    return `${item.role ?? item.type}:${text.slice(0, 40)}`
  })
}

function requestFromSurface(session) {
  return buildResponsesRequest({
    model: 'gpt-5.5',
    sessionId: session.id,
    system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written. `sandbox_mode` is `danger-full-access`: No filesystem sandboxing - all commands are permitted. Network access is enabled.\nApproval policy is currently never.',
    messages: session.deriveMessages().filter((message) => message.role !== 'system'),
    tools: [],
    maxTokens: 1000,
  }, {})
}

function autoCompactionEngine() {
  let compactionId = 'cid-auto'
  return {
    async compactIfNeeded() { return null },
    async compactNow() { return null },
    async compactRegion(start, end, agent) {
      const nodes = agent.session.surface.nodes
      const startSeq = nodes[1] ?? start
      const endSeq = nodes.at(-1) ?? end
      const startEvent = agent.session.append('compaction/start', { compactionId })
      const summaryEvent = agent.session.append('compaction/summary', {
        compactionId,
        summary: [{ type: 'text', text: 'AUTO-SUMMARY' }],
        shadowedSeqs: nodes.slice(1),
      })
      const checkpoint = {
        id: 'checkpoint-auto',
        role: 'user',
        source: { kind: 'compact-checkpoint', compactionId },
        content: [{ type: 'text', text: '<compacted-summary>AUTO-SUMMARY</compacted-summary>' }],
      }
      agent.session.append('user/message', checkpoint, {
        surfaceOp: { op: 'replace', startSeq, endSeq },
        sourceEventSeqs: [startEvent.seq, summaryEvent.seq],
      })
      const endEvent = agent.session.append('compaction/end', { compactionId })
      compactionId = `${compactionId}-next`
      return {
        compactionId,
        startSeq: startEvent.seq,
        summarySeq: summaryEvent.seq,
        endSeq: endEvent.seq,
        shadowedSeqs: nodes.slice(1),
        shadowedTokenCount: 50,
      }
    },
  }
}

function manualCompactionEngine(fixture) {
  const captured = []
  const meter = {
    measure: (session) => ({
      surfaceTokens: 100,
      totalTokens: 100,
      nodes: session.surface.nodes.map((seq) => ({ seq, tokens: 10, heuristicTokens: 10 })),
    }),
    estimateMessage: () => 1,
  }
  let flushed = 0
  const engine = {
    ctx: {
      tokenMeter: meter,
      sessions: { async flush() { flushed += 1 } },
    },
    async compactIfNeeded() { return null },
    async compactRegion() { throw new Error('compactRegion should not be used') },
    async compactNow() { throw new Error('original compactNow should not be used') },
    async summarize(input) {
      captured.push(input)
      return {
        summary: [{ type: 'text', text: 'MANUAL-SUMMARY' }],
        rawOutput: 'raw',
        llmStreamCall: true,
        provider: 'codex-replica',
        model: 'gpt-5.5',
        maxTokens: 100,
      }
    },
  }
  return {
    engine,
    meter,
    captured,
    flushCount: () => flushed,
    fixture,
  }
}

async function setupInitialTurn({ fixture, session, agent, state, ctx, listeners, options = {} }) {
  const preStep = listeners.get('agent/pre-step')[0]
  assert.ok(preStep, 'registerContext must install an agent/pre-step listener')
  const first = await runContextPreStep(preStep, { agent, text: 'FIRST-PROMPT' })
  assert.equal(first.result.kind, 'enter')
  return first
}

async function teardown(fixture, session) {
  clearCompactionCarryover(session?.id ?? '')
  resetPendingSessionStartSourcesForTest()
  resetTokenBudgetRuntime()
  resetPresetTransportConfig()
  await rm(fixture.dir, { recursive: true, force: true })
}

test('auto compactRegion appends context and skills, syncs baseline, and runs SessionStart(compact) once', async () => {
  const fixture = await setupWorkspace()
  const hooks = await configureCompactHook(fixture)
  presetFor(fixture, { hooks: true })
  const sessionId = 'sess-auto-atomic'
  const sessionCore = createSession({ id: sessionId, cwd: fixture.workspace })
  sessionCore.session.append('system/message', {
    message: { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
  }, { surfaceOp: 'append' })
  const agent = createAgent(sessionCore.session, { id: 'agent-auto-atomic' })
  const engine = autoCompactionEngine()
  const { ctx, listeners } = createContextHarness({
    cwd: fixture.workspace,
    skills: fixture.skills,
    engine,
  })
  const state = {
    startInjected: new Set(),
    modes: new Map(),
    lastModes: new Map(),
    fingerprints: new Map(),
    snapshots: new Map(),
    goalObjectives: new Map(),
  }
  registerContext(ctx, state, {
    updatePlanEnabled: false,
    includeDshSkills: true,
    rawConfig: {},
    codexHome: fixture.codexHome,
    hookOptions: {
      enabled: true,
      bypassHookTrust: true,
      hookOutputDir: fixture.hookOutputDir,
      codexHome: fixture.codexHome,
      rawConfig: {},
    },
  })
  applyCompaction(ctx, {})
  try {
    await setupInitialTurn({ fixture, session: sessionCore.session, agent, state, ctx, listeners })
    assert.ok(visibleMessagesWithKind(sessionCore.session, 'codex-context').length >= 1)
    const beforeNodes = [...sessionCore.session.surface.nodes]
    const result = await engine.compactRegion(beforeNodes[1], beforeNodes.at(-1), agent, new AbortController().signal)
    assert.ok(result !== null)

    const nodesAfter = sessionCore.session.surface.nodes
    const checkpointIndex = nodesAfter.findIndex((seq) =>
      sessionCore.session.eventAt(seq)?.data?.source?.kind === 'compact-checkpoint')
    assert.ok(checkpointIndex !== -1)
    const afterCheckpoint = nodesAfter.slice(checkpointIndex + 1)
    const contexts = visibleMessagesWithKind(sessionCore.session, 'codex-context')
    assert.equal(contexts.length, 1)
    assert.ok(nodesAfter.indexOf(afterCheckpoint.find((seq) =>
      sessionCore.session.eventAt(seq)?.data?.source?.kind === 'codex-context')) > checkpointIndex)
    const contextText = contexts[0].content.map((part) => part.text).join('\n')
    assert.match(contextText, /ALPHA-AGENTS-RULES/)
    assert.match(contextText, /<environment_context>/)
    assert.match(contextText, new RegExp(fixture.workspace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

    const catalogs = visibleMessagesWithKind(sessionCore.session, 'codex-skills')
    assert.equal(catalogs.length, 1)
    assert.deepEqual(catalogs[0].source.entries.map((entry) => entry.name), ['alpha', 'delta'])

    const hooksAfter = visibleMessagesWithKind(sessionCore.session, 'codex-hook')
    assert.equal(hooksAfter.length, 1)
    assert.equal(hooksAfter[0].source.form, 'session_start')
    assert.equal(hooksAfter[0].role, 'user')
    assert.match(hooksAfter[0].content.map((part) => part.text).join(''), /COMPACT-HOOK-CTX/)
    assert.equal((await hooks.lines()).length, 1)
    assert.equal(state.fingerprints.get(agent.id) !== undefined, true)
    assert.equal(state.snapshots.get(agent.id) !== undefined, true)
    assert.equal(state.startInjected.has(agent.id), true)
    assert.deepEqual(takePendingSessionStartSources(sessionId), [])

    // The next pre-step must not re-inject context/skills or run SessionStart again.
    const preStep = listeners.get('agent/pre-step')[0]
    const follow = await runContextPreStep(preStep, { agent, text: 'FOLLOWUP-PROMPT' })
    assert.equal(follow.result.kind, 'enter')
    assert.equal(follow.result.messages.some((message) => message.source?.kind === 'codex-context'), false)
    assert.equal(follow.result.messages.some((message) => message.source?.kind === 'codex-skills'), false)
    assert.equal(follow.result.messages.some((message) =>
      (message.content ?? []).some((part) => part.text?.includes('ALPHA-AGENTS-RULES'))), false)
    assert.equal((await hooks.lines()).length, 1)
    assert.equal(visibleMessagesWithKind(sessionCore.session, 'codex-context').length, 1)
    assert.equal(visibleMessagesWithKind(sessionCore.session, 'codex-skills').length, 1)
    assert.equal(visibleMessagesWithKind(sessionCore.session, 'codex-hook').length, 1)

    const body = requestFromSurface(sessionCore.session)
    assert.deepEqual(inputLabels(body), [
      'SYSTEM',
      'PERMISSIONS',
      'CONTEXT',
      'USER:FIRST-PROMPT',
      'SUMMARY',
      'HOOK',
      'USER:FOLLOWUP-PROMPT',
    ])
    assert.deepEqual(getCompactionCarryover(sessionId), [{ text: 'FIRST-PROMPT' }])
  } finally {
    await teardown(fixture, sessionCore.session)
  }
})

test('manual compactNow writes context and skills after compaction, syncs baseline, and runs SessionStart(compact) once', async () => {
  const fixture = await setupWorkspace()
  const hooks = await configureCompactHook(fixture)
  presetFor(fixture, { hooks: true })
  const sessionId = 'sess-manual-atomic'
  const sessionCore = createSession({ id: sessionId, cwd: fixture.workspace })
  sessionCore.session.append('system/message', {
    message: { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
  }, { surfaceOp: 'append' })
  const agent = createAgent(sessionCore.session, { id: 'agent-manual-atomic' })
  const manual = manualCompactionEngine(fixture)
  const { ctx, listeners } = createContextHarness({
    cwd: fixture.workspace,
    skills: fixture.skills,
    meter: manual.meter,
    engine: manual.engine,
  })
  const state = {
    startInjected: new Set(),
    modes: new Map(),
    lastModes: new Map(),
    fingerprints: new Map(),
    snapshots: new Map(),
    goalObjectives: new Map(),
  }
  registerContext(ctx, state, {
    updatePlanEnabled: false,
    includeDshSkills: true,
    rawConfig: {},
    codexHome: fixture.codexHome,
    hookOptions: {
      enabled: true,
      bypassHookTrust: true,
      hookOutputDir: fixture.hookOutputDir,
      codexHome: fixture.codexHome,
      rawConfig: {},
    },
  })
  applyCompaction(ctx, {})
  try {
    const init = await setupInitialTurn({ fixture, session: sessionCore.session, agent, state, ctx, listeners })
    assert.ok(init.result.messages.some((message) => message.source?.kind === 'codex-context'))
    const result = await manual.engine.compactNow(agent, new AbortController().signal, 'cmd-1')
    assert.ok(result !== null)
    assert.equal(manual.captured.length, 1)
    assert.equal(manual.flushCount(), 1)
    assert.equal(visibleMessagesWithKind(sessionCore.session, 'codex-context').length, 1)
    assert.equal(visibleMessagesWithKind(sessionCore.session, 'codex-skills').length, 1)
    assert.equal(visibleMessagesWithKind(sessionCore.session, 'codex-hook').length, 1)
    assert.equal((await hooks.lines()).length, 1)
    assert.deepEqual(takePendingSessionStartSources(sessionId), [])

    const follow = await runContextPreStep(listeners.get('agent/pre-step')[0], { agent, text: 'FOLLOWUP-PROMPT' })
    assert.equal(follow.result.messages.some((message) => message.source?.kind === 'codex-context'), false)
    assert.equal(follow.result.messages.some((message) => message.source?.kind === 'codex-skills'), false)
    assert.equal((await hooks.lines()).length, 1)
    assert.equal(visibleMessagesWithKind(sessionCore.session, 'codex-context').length, 1)
    assert.equal(visibleMessagesWithKind(sessionCore.session, 'codex-skills').length, 1)
    assert.equal(visibleMessagesWithKind(sessionCore.session, 'codex-hook').length, 1)
    const body = requestFromSurface(sessionCore.session)
    assert.deepEqual(inputLabels(body), [
      'SYSTEM',
      'PERMISSIONS',
      'CONTEXT',
      'USER:FIRST-PROMPT',
      'SUMMARY',
      'HOOK',
      'USER:FOLLOWUP-PROMPT',
    ])
  } finally {
    await teardown(fixture, sessionCore.session)
  }
})

test('manual compactNow supplies finite inputTokens for DSH 0.4 summarize output-cap fitting', async () => {
  const fixture = await setupWorkspace()
  await writeEmptyHooks(fixture)
  presetFor(fixture, { hooks: true })
  const sessionId = 'sess-manual-dsh04'
  const sessionCore = createSession({ id: sessionId, cwd: fixture.workspace })
  sessionCore.session.append('system/message', {
    message: { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
  }, { surfaceOp: 'append' })
  const agent = createAgent(sessionCore.session, { id: sessionId })
  const manual = manualCompactionEngine(fixture)
  manual.engine.summarize = async (input) => {
    manual.captured.push(input)
    // DSH >=0.3.0-rc.4 summarizeWithLlm fits maxTokens from input.inputTokens.
    const contextWindow = 272000
    const room = contextWindow - (input.inputTokens + 2048)
    const maxTokens = Math.min(4096, Math.floor(room - Math.min(32768, room / 4)))
    return {
      summary: [{ type: 'text', text: 'SUMMARY-040' }],
      rawOutput: [{ type: 'text', text: 'SUMMARY-040' }],
      llmStreamCall: true,
      provider: 'codex-replica',
      model: 'gpt-5.5',
      maxTokens,
    }
  }
  const summaryRecords = []
  const originalAppend = sessionCore.session.append
  sessionCore.session.append = (type, data, opts) => {
    if (type === 'compaction/summary') {
      if (!Number.isFinite(data.maxTokens)) {
        throw new Error('session event "compaction/summary" carries non-JSON-serializable data')
      }
      summaryRecords.push(data)
    }
    return originalAppend(type, data, opts)
  }
  const { ctx, listeners } = createContextHarness({
    cwd: fixture.workspace,
    skills: fixture.skills,
    meter: manual.meter,
    engine: manual.engine,
  })
  const state = {
    startInjected: new Set(),
    modes: new Map(),
    lastModes: new Map(),
    fingerprints: new Map(),
    snapshots: new Map(),
    goalObjectives: new Map(),
  }
  registerContext(ctx, state, {
    updatePlanEnabled: false,
    includeDshSkills: true,
    rawConfig: {},
    codexHome: fixture.codexHome,
    hookOptions: {
      enabled: true,
      bypassHookTrust: true,
      hookOutputDir: fixture.hookOutputDir,
      codexHome: fixture.codexHome,
      rawConfig: {},
    },
  })
  applyCompaction(ctx, {})
  try {
    await setupInitialTurn({ fixture, session: sessionCore.session, agent, state, ctx, listeners })
    const result = await manual.engine.compactNow(agent, new AbortController().signal, 'cmd-dsh04')
    assert.ok(result !== null)
    assert.equal(manual.captured.length, 1)
    const inputTokens = manual.captured[0].inputTokens
    assert.ok(Number.isInteger(inputTokens) && inputTokens > 0, `expected positive integer inputTokens, got ${inputTokens}`)
    assert.equal(summaryRecords.length, 1)
    assert.ok(Number.isFinite(summaryRecords[0].maxTokens) && summaryRecords[0].maxTokens > 0)
  } finally {
    await teardown(fixture, sessionCore.session)
  }
})

test('manual compactNow omits non-finite maxTokens and estimates inputTokens with minimal meter', async () => {
  const fixture = await setupWorkspace()
  await writeEmptyHooks(fixture)
  presetFor(fixture, { hooks: true })
  const sessionId = 'sess-manual-nan'
  const sessionCore = createSession({ id: sessionId, cwd: fixture.workspace })
  sessionCore.session.append('system/message', {
    message: { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
  }, { surfaceOp: 'append' })
  const agent = createAgent(sessionCore.session, { id: sessionId })
  const manual = manualCompactionEngine(fixture)
  const minimalMeter = {
    measure: (session) => ({
      surfaceTokens: 200,
      totalTokens: 200,
      nodes: session.surface.nodes.map((seq) => ({ seq, tokens: 100, heuristicTokens: 100 })),
    }),
  }
  manual.engine.summarize = async (input) => {
    manual.captured.push(input)
    return {
      summary: [{ type: 'text', text: 'SUMMARY-NAN' }],
      provider: 'codex-replica',
      model: 'gpt-5.5',
      maxTokens: Number.NaN,
    }
  }
  const summaryRecords = []
  const originalAppend = sessionCore.session.append
  sessionCore.session.append = (type, data, opts) => {
    if (type === 'compaction/summary') {
      if ('maxTokens' in data && !Number.isFinite(data.maxTokens)) {
        throw new Error('session event "compaction/summary" carries non-JSON-serializable data')
      }
      summaryRecords.push(data)
    }
    return originalAppend(type, data, opts)
  }
  const { ctx, listeners } = createContextHarness({
    cwd: fixture.workspace,
    skills: fixture.skills,
    meter: minimalMeter,
    engine: manual.engine,
  })
  const state = {
    startInjected: new Set(),
    modes: new Map(),
    lastModes: new Map(),
    fingerprints: new Map(),
    snapshots: new Map(),
    goalObjectives: new Map(),
  }
  registerContext(ctx, state, {
    updatePlanEnabled: false,
    includeDshSkills: true,
    rawConfig: {},
    codexHome: fixture.codexHome,
    hookOptions: {
      enabled: true,
      bypassHookTrust: true,
      hookOutputDir: fixture.hookOutputDir,
      codexHome: fixture.codexHome,
      rawConfig: {},
    },
  })
  applyCompaction(ctx, {})
  try {
    await setupInitialTurn({ fixture, session: sessionCore.session, agent, state, ctx, listeners })
    const result = await manual.engine.compactNow(agent, new AbortController().signal, 'cmd-nan')
    assert.ok(result !== null)
    const inputTokens = manual.captured[0].inputTokens
    assert.ok(Number.isInteger(inputTokens) && inputTokens > 0, `expected positive fallback inputTokens, got ${inputTokens}`)
    assert.equal(summaryRecords.length, 1)
    assert.equal('maxTokens' in summaryRecords[0], false)
  } finally {
    await teardown(fixture, sessionCore.session)
  }
})

test('manual compactNow estimates inputTokens with route-calibrated node tokens and inputScale', async () => {
  const fixture = await setupWorkspace()
  await writeEmptyHooks(fixture)
  presetFor(fixture, { hooks: true })
  const sessionId = 'sess-manual-routescale'
  const sessionCore = createSession({ id: sessionId, cwd: fixture.workspace })
  sessionCore.session.append('system/message', {
    message: { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
  }, { surfaceOp: 'append' })
  const agent = createAgent(sessionCore.session, { id: sessionId })
  const manual = manualCompactionEngine(fixture)
  // Route usage calibration makes totalTokens (50000) far exceed heuristic surface (10000),
  // while per-message heuristic estimates stay tiny.
  const routeMeter = {
    measure: (session) => ({
      surfaceTokens: 10000,
      totalTokens: 50000,
      nodes: session.surface.nodes.map((seq) => ({
        seq,
        tokens: seq === session.surface.nodes[0] ? 1000 : 8000,
        heuristicTokens: 100,
      })),
    }),
    estimateMessage: () => 1,
  }
  manual.engine.summarize = async (input) => {
    manual.captured.push(input)
    return {
      summary: [{ type: 'text', text: 'SUMMARY-ROUTE' }],
      rawOutput: [{ type: 'text', text: 'SUMMARY-ROUTE' }],
      llmStreamCall: true,
      provider: 'codex-replica',
      model: 'gpt-5.5',
      maxTokens: 4096,
    }
  }
  const { ctx, listeners } = createContextHarness({
    cwd: fixture.workspace,
    skills: fixture.skills,
    meter: routeMeter,
    engine: manual.engine,
  })
  const state = {
    startInjected: new Set(),
    modes: new Map(),
    lastModes: new Map(),
    fingerprints: new Map(),
    snapshots: new Map(),
    goalObjectives: new Map(),
  }
  registerContext(ctx, state, {
    updatePlanEnabled: false,
    includeDshSkills: true,
    rawConfig: {},
    codexHome: fixture.codexHome,
    hookOptions: {
      enabled: true,
      bypassHookTrust: true,
      hookOutputDir: fixture.hookOutputDir,
      codexHome: fixture.codexHome,
      rawConfig: {},
    },
  })
  applyCompaction(ctx, {})
  try {
    await setupInitialTurn({ fixture, session: sessionCore.session, agent, state, ctx, listeners })
    const result = await manual.engine.compactNow(agent, new AbortController().signal, 'cmd-scale')
    assert.ok(result !== null)
    const inputTokens = manual.captured[0].inputTokens
    // DSH prepareCompaction formula: inputScale * (fixedTokens + selectedRouteTokens)
    // with tools=[] -> toolsTokens=0, system head 1000, non-system selected nodes 8000 each,
    // inputScale = 50000 / (0 + 10000) = 5.
    const nodes = sessionCore.session.surface.nodes
    const nonSystemCount = nodes.filter((seq) => sessionCore.session.eventAt(seq)?.type !== 'system/message').length
    const expected = Math.ceil(5 * (1000 + 8000 * nonSystemCount))
    assert.equal(inputTokens, expected)
  } finally {
    await teardown(fixture, sessionCore.session)
  }
})

test('no SessionStart hook still consumes the compact source once and keeps the initial context', async () => {
  const fixture = await setupWorkspace()
  await writeEmptyHooks(fixture)
  presetFor(fixture, { hooks: true })
  const sessionId = 'sess-no-hook'
  const sessionCore = createSession({ id: sessionId, cwd: fixture.workspace })
  sessionCore.session.append('system/message', {
    message: { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
  }, { surfaceOp: 'append' })
  const agent = createAgent(sessionCore.session, { id: sessionId })
  const manual = manualCompactionEngine(fixture)
  const { ctx, listeners } = createContextHarness({
    cwd: fixture.workspace,
    skills: fixture.skills,
    meter: manual.meter,
    engine: manual.engine,
  })
  const state = {
    startInjected: new Set(),
    modes: new Map(),
    lastModes: new Map(),
    fingerprints: new Map(),
    snapshots: new Map(),
    goalObjectives: new Map(),
  }
  registerContext(ctx, state, {
    updatePlanEnabled: false,
    includeDshSkills: true,
    rawConfig: {},
    codexHome: fixture.codexHome,
    hookOptions: {
      enabled: true,
      bypassHookTrust: true,
      hookOutputDir: fixture.hookOutputDir,
      codexHome: fixture.codexHome,
      rawConfig: {},
    },
  })
  applyCompaction(ctx, {})
  try {
    const init = await setupInitialTurn({ fixture, session: sessionCore.session, agent, state, ctx, listeners })
    assert.ok(init.result.messages.some((message) => message.source?.kind === 'codex-context'))
    const result = await manual.engine.compactNow(agent, new AbortController().signal, 'cmd-nohook')
    assert.ok(result !== null)
    assert.equal(visibleMessagesWithKind(sessionCore.session, 'codex-hook').length, 0)
    assert.equal(visibleMessagesWithKind(sessionCore.session, 'codex-context').length, 1)
    assert.equal(visibleMessagesWithKind(sessionCore.session, 'codex-skills').length, 1)
    assert.deepEqual(takePendingSessionStartSources(sessionId), [])
    const follow = await runContextPreStep(listeners.get('agent/pre-step')[0], { agent, text: 'FOLLOWUP-PROMPT' })
    assert.equal(follow.result.messages.length, 1)
    assert.equal(follow.result.messages[0].content[0].text, 'FOLLOWUP-PROMPT')
    assert.equal(takePendingSessionStartSources(sessionId).length, 0)
  } finally {
    await teardown(fixture, sessionCore.session)
  }
})

test('performTokenBudgetReset auto pre-step keeps a single complete skills catalog and runs SessionStart(compact) on the first request', async () => {
  const fixture = await setupWorkspace()
  const hooks = await configureCompactHook(fixture)
  presetFor(fixture, { hooks: true })
  resetTokenBudgetRuntime()
  const sessionId = 'sess-tb-auto-atomic'
  const sessionCore = createSession({ id: sessionId, cwd: fixture.workspace })
  sessionCore.session.append('system/message', {
    message: { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
  }, { surfaceOp: 'append' })
  const agent = createAgent(sessionCore.session, { id: sessionId })
  const tokenBudget = normalizeTokenBudgetConfig({ enabled: true })
  const { ctx, listeners } = createContextHarness({
    cwd: fixture.workspace,
    skills: fixture.skills,
  })
  const state = {
    startInjected: new Set(),
    modes: new Map(),
    lastModes: new Map(),
    fingerprints: new Map(),
    snapshots: new Map(),
    goalObjectives: new Map(),
  }
  registerContext(ctx, state, {
    updatePlanEnabled: false,
    includeDshSkills: true,
    tokenBudget,
    rawConfig: { codexHome: fixture.codexHome, environmentTimezone: 'UTC' },
    codexHome: fixture.codexHome,
    hookOptions: {
      enabled: true,
      bypassHookTrust: true,
      hookOutputDir: fixture.hookOutputDir,
      codexHome: fixture.codexHome,
      rawConfig: {},
    },
  })
  try {
    await setupInitialTurn({ fixture, session: sessionCore.session, agent, state, ctx, listeners })
    const beforeContexts = visibleMessagesWithKind(sessionCore.session, 'codex-context')
    assert.equal(beforeContexts.length, 1)
    requestNewContextWindow(sessionId)
    const follow = await runContextPreStep(listeners.get('agent/pre-step')[0], { agent, text: 'AFTER-AUTO-RESET' })
    assert.equal(follow.result.kind, 'enter')
    // The reset installs the new window; this pre-step must not add a duplicate
    // context update or codex-skills catalog to the admitted messages.
    assert.equal(follow.result.messages.some((message) => message.source?.kind === 'codex-context'), false)
    assert.equal(follow.result.messages.some((message) => message.source?.kind === 'codex-skills'), false)
    assert.equal(follow.result.messages.some((message) =>
      (message.content ?? []).some((part) => part.text?.includes('ALPHA-AGENTS-RULES'))), false)

    const contexts = visibleMessagesWithKind(sessionCore.session, 'codex-context')
    assert.equal(contexts.length, 1)
    assert.match(contexts[0].content.map((part) => part.text).join('\n'), /ALPHA-AGENTS-RULES/)
    const catalogs = visibleMessagesWithKind(sessionCore.session, 'codex-skills')
    assert.equal(catalogs.length, 1)
    assert.deepEqual(catalogs[0].source.entries.map((entry) => entry.name), ['alpha', 'delta'])
    const hookMessages = visibleMessagesWithKind(sessionCore.session, 'codex-hook')
    assert.equal(hookMessages.length, 1)
    assert.equal(hookMessages[0].source.form, 'session_start')
    assert.equal((await hooks.lines()).length, 1)
    assert.equal(state.fingerprints.get(agent.id) !== undefined, true)
    assert.equal(state.snapshots.get(agent.id) !== undefined, true)
    assert.deepEqual(takePendingSessionStartSources(sessionId), [])

    const body = requestFromSurface(sessionCore.session)
    const labels = inputLabels(body)
    assert.deepEqual(labels.filter((label) => label === 'CONTEXT').length, 1)
    assert.equal(labels.includes('HOOK'), true)
    assert.equal(labels.at(-1), 'USER:AFTER-AUTO-RESET')
    assert.equal(body.input.some((item) => item.role === 'user' && (item.content ?? [])
      .some((part) => part.text?.includes('<codex_skills_catalog>'))), false)
  } finally {
    await teardown(fixture, sessionCore.session)
  }
})

test('performTokenBudgetReset manual syncs the baseline so changed AGENTS produce no duplicate world_state and keeps skills visible', async () => {
  const fixture = await setupWorkspace()
  const hooks = await configureCompactHook(fixture)
  presetFor(fixture, { hooks: true })
  resetTokenBudgetRuntime()
  const sessionId = 'sess-tb-manual-atomic'
  const sessionCore = createSession({ id: sessionId, cwd: fixture.workspace })
  sessionCore.session.append('system/message', {
    message: { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
  }, { surfaceOp: 'append' })
  const agent = createAgent(sessionCore.session, { id: sessionId })
  const tokenBudget = normalizeTokenBudgetConfig({ enabled: true })
  const { ctx, listeners } = createContextHarness({
    cwd: fixture.workspace,
    skills: fixture.skills,
  })
  const state = {
    startInjected: new Set(),
    modes: new Map(),
    lastModes: new Map(),
    fingerprints: new Map(),
    snapshots: new Map(),
    goalObjectives: new Map(),
  }
  const hookOptions = {
    enabled: true,
    bypassHookTrust: true,
    hookOutputDir: fixture.hookOutputDir,
    codexHome: fixture.codexHome,
    rawConfig: {},
  }
  registerContext(ctx, state, {
    updatePlanEnabled: false,
    includeDshSkills: true,
    tokenBudget,
    rawConfig: { codexHome: fixture.codexHome, environmentTimezone: 'UTC' },
    codexHome: fixture.codexHome,
    hookOptions,
  })
  try {
    await setupInitialTurn({ fixture, session: sessionCore.session, agent, state, ctx, listeners })
    assert.equal(visibleMessagesWithKind(sessionCore.session, 'codex-context').length, 1)
    await writeFile(
      join(fixture.workspace, 'AGENTS.md'),
      '# AGENTS.md instructions for workspace\n\n<INSTRUCTIONS>\nALPHA-AGENTS-V2\n</INSTRUCTIONS>\n',
      'utf8',
    )
    const reset = await performTokenBudgetReset(agent, ctx, {
      trigger: 'manual',
      sourceCommandId: 'cmd-manual-reset',
      tokenBudget,
      hookOptions,
      model: 'gpt-5.5',
    })
    assert.ok(reset)
    assert.equal((await hooks.lines()).length, 1)
    const contextsAfterReset = visibleMessagesWithKind(sessionCore.session, 'codex-context')
    assert.equal(contextsAfterReset.length, 1)
    assert.match(contextsAfterReset[0].content.map((part) => part.text).join('\n'), /ALPHA-AGENTS-V2/)
    const catalogsAfterReset = visibleMessagesWithKind(sessionCore.session, 'codex-skills')
    assert.equal(catalogsAfterReset.length, 1)
    assert.deepEqual(catalogsAfterReset[0].source.entries.map((entry) => entry.name), ['alpha', 'delta'])
    assert.equal(visibleMessagesWithKind(sessionCore.session, 'codex-hook').length, 1)
    assert.equal(state.fingerprints.get(agent.id) !== undefined, true)
    assert.equal(state.snapshots.get(agent.id) !== undefined, true)
    assert.deepEqual(takePendingSessionStartSources(sessionId), [])

    const follow = await runContextPreStep(listeners.get('agent/pre-step')[0], { agent, text: 'AFTER-MANUAL-RESET' })
    assert.equal(follow.result.messages.some((message) => message.source?.kind === 'codex-context'), false)
    assert.equal(follow.result.messages.some((message) => message.source?.kind === 'codex-skills'), false)
    assert.equal(follow.result.messages.some((message) =>
      (message.content ?? []).some((part) => part.text?.includes('ALPHA-AGENTS-V2'))), false)
    assert.equal((await hooks.lines()).length, 1)
    assert.equal(visibleMessagesWithKind(sessionCore.session, 'codex-context').length, 1)
    assert.equal(visibleMessagesWithKind(sessionCore.session, 'codex-skills').length, 1)
    const body = requestFromSurface(sessionCore.session)
    assert.deepEqual(inputLabels(body), [
      'SYSTEM',
      'PERMISSIONS',
      'TOKEN_BUDGET',
      'CONTEXT',
      'HOOK',
      'USER:AFTER-MANUAL-RESET',
    ])
  } finally {
    await teardown(fixture, sessionCore.session)
  }
})

test('responses transport stashes messages before a delayed codex-context and replays them after the summary', () => {
  const sessionId = 'sess-transport-reorder'
  try {
    setCompactionCarryover(sessionId, [{ text: 'FIRST-PROMPT' }, { text: 'INTERJECTION-1' }])
    const messages = [
      {
        role: 'user',
        source: { kind: 'compact-checkpoint' },
        content: [{ type: 'text', text: '<compacted-summary>SUMMARY</compacted-summary>' }],
      },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'text', text: 'FINAL-4' }],
      },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'session_start' },
        content: [{ type: 'text', text: 'COMPACT-HOOK-CTX' }],
      },
      {
        role: 'user',
        source: { kind: 'codex-context' },
        content: [{ type: 'text', text: '<environment_context>ENV</environment_context>' }],
      },
      {
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'FOLLOWUP-PROMPT' }],
      },
    ]
    const body = buildResponsesRequest({
      model: 'gpt-5.5',
      sessionId,
      messages,
      tools: [],
    }, {})
    const labels = body.input.map((item) => {
      const text = (item.content ?? []).map((part) => part.text ?? '').join('\n')
      if (text.includes('<environment_context>')) return 'CONTEXT'
      if (text.includes('Another language model started')) return 'SUMMARY'
      if (text.includes('COMPACT-HOOK-CTX')) return `HOOK:${item.role}`
      if (item.role === 'assistant') return `ASSISTANT:${text}`
      return `USER:${text}`
    })
    assert.deepEqual(labels, [
      'CONTEXT',
      'USER:FIRST-PROMPT',
      'USER:INTERJECTION-1',
      'SUMMARY',
      'ASSISTANT:FINAL-4',
      'HOOK:developer',
      'USER:FOLLOWUP-PROMPT',
    ])
  } finally {
    clearCompactionCarryover(sessionId)
  }
})

test('responses transport does not stash when no codex-context precedes the next real user message', () => {
  const sessionId = 'sess-transport-no-stash'
  try {
    setCompactionCarryover(sessionId, [{ text: 'FIRST-PROMPT' }])
    const messages = [
      {
        role: 'user',
        source: { kind: 'compact-checkpoint' },
        content: [{ type: 'text', text: '<compacted-summary>SUMMARY</compacted-summary>' }],
      },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'text', text: 'FINAL-4' }],
      },
      {
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'FOLLOWUP-PROMPT' }],
      },
    ]
    const body = buildResponsesRequest({
      model: 'gpt-5.5',
      sessionId,
      messages,
      tools: [],
    }, {})
    const labels = body.input.map((item) => {
      const text = (item.content ?? []).map((part) => part.text ?? '').join('\n')
      if (text.includes('Another language model started')) return 'SUMMARY'
      if (item.role === 'assistant') return `ASSISTANT:${text}`
      return `USER:${text}`
    })
    assert.deepEqual(labels, [
      'USER:FIRST-PROMPT',
      'SUMMARY',
      'ASSISTANT:FINAL-4',
      'USER:FOLLOWUP-PROMPT',
    ])
  } finally {
    clearCompactionCarryover(sessionId)
  }
})

test('responses transport keeps the existing context-before-summary order for immediate post-compaction context', () => {
  const sessionId = 'sess-transport-immediate'
  try {
    setCompactionCarryover(sessionId, [{ text: 'FIRST-PROMPT' }])
    const body = buildResponsesRequest({
      model: 'gpt-5.5',
      sessionId,
      messages: [
        {
          role: 'user',
          source: { kind: 'compact-checkpoint' },
          content: [{ type: 'text', text: '<compacted-summary>SUMMARY</compacted-summary>' }],
        },
        {
          role: 'user',
          source: { kind: 'codex-context' },
          content: [{ type: 'text', text: '<environment_context>ENV</environment_context>' }],
        },
        {
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'NEW-USER' }],
        },
      ],
      tools: [],
    }, {})
    const labels = body.input.map((item) => {
      const text = (item.content ?? []).map((part) => part.text ?? '').join('\n')
      if (text.includes('<environment_context>')) return 'CONTEXT'
      if (text.includes('Another language model started')) return 'SUMMARY'
      return `USER:${text}`
    })
    assert.deepEqual(labels, [
      'CONTEXT',
      'USER:FIRST-PROMPT',
      'SUMMARY',
      'USER:NEW-USER',
    ])
  } finally {
    clearCompactionCarryover(sessionId)
  }
})

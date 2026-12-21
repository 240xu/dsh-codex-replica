import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildAgentsInstructions, buildEnvironmentContext } from '../src/context.js'

test('AGENTS.md is collected from project root to cwd with override precedence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-agents-'))
  try {
    await mkdir(join(dir, '.git'))
    await mkdir(join(dir, 'sub'), { recursive: true })
    await writeFile(join(dir, 'AGENTS.md'), 'root instructions\n', 'utf8')
    await writeFile(join(dir, 'sub', 'AGENTS.md'), 'sub instructions\n', 'utf8')
    await writeFile(join(dir, 'sub', 'AGENTS.override.md'), 'override instructions\n', 'utf8')
    const text = buildAgentsInstructions(join(dir, 'sub'))
    assert.match(text, /^# AGENTS\.md instructions for /)
    assert.match(text, /root instructions/)
    assert.match(text, /override instructions/)
    assert.doesNotMatch(text, /sub instructions/)
    assert.match(text, /--- project-doc ---/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('environment context carries Codex cwd, shell, date and full-access filesystem', () => {
  const text = buildEnvironmentContext('/tmp/example')
  assert.match(text, /^<environment_context>\n/)
  assert.match(text, /<cwd>\/tmp\/example<\/cwd>/)
  assert.match(text, /<shell>[^<]+<\/shell>/)
  assert.match(text, /<current_date>\d{4}-\d{2}-\d{2}<\/current_date>/)
  assert.match(text, /<permission_profile type="disabled">/)
  assert.match(text, /<\/environment_context>$/)
})

test('environment context honors configured environment timezone overrides', async () => {
  const { environmentContextParts } = await import('../src/context.js')
  const { localDateInTimezone } = await import('../src/environment-timezone.js')
  const {
    registerBridgeEnvironmentTimezone,
    getConfiguredEnvironmentTimezone,
    resetPresetTransportConfig,
  } = await import('../src/preset-config.js')
  const parts = environmentContextParts('/tmp/example', undefined, 'America/Los_Angeles')
  assert.equal(parts.timezone, 'America/Los_Angeles')
  assert.equal(parts.current_date, localDateInTimezone('America/Los_Angeles'))
  const invalid = environmentContextParts('/tmp/example', undefined, 'Not/A_Zone')
  assert.ok(invalid.timezone.length > 0 && invalid.timezone !== 'Not/A_Zone')
  resetPresetTransportConfig()
  const dispose = registerBridgeEnvironmentTimezone('codex-replica-subscription', 'America/Los_Angeles')
  assert.equal(getConfiguredEnvironmentTimezone('codex-replica-subscription'), 'America/Los_Angeles')
  dispose()
  assert.equal(getConfiguredEnvironmentTimezone('codex-replica-subscription'), undefined)
})

test('environment context reflects a confined sandbox policy', async () => {
  const { environmentContextParts } = await import('../src/context.js')
  const parts = environmentContextParts('/tmp/example', { mode: 'workspace-write' })
  assert.match(parts.filesystem, /<workspace_roots><root>\/tmp\/example<\/root><\/workspace_roots>/)
  assert.match(parts.filesystem, /<permission_profile type="managed"><file_system type="restricted"><entry access="read"><special>:root<\/special><\/entry><entry access="write"><path>\/tmp\/example<\/path><\/entry>/)
  assert.match(parts.filesystem, /<entry access="write"><special>:slash_tmp<\/special><\/entry><entry access="write"><special>:tmpdir<\/special><\/entry>/)
  assert.match(parts.filesystem, /<entry access="read"><path>\/tmp\/example\/\.git<\/path><\/entry>/)
})

test('environment context workspace_roots includes additional writable roots', async () => {
  const { environmentContextParts } = await import('../src/context.js')
  const { realpath } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-roots-'))
  const extra = await mkdtemp(join(tmpdir(), 'codex-ctx-extra-'))
  try {
    const physicalDir = await realpath(dir)
    const physicalExtra = await realpath(extra)
    const parts = environmentContextParts(dir, {
      mode: 'workspace-write',
      workspaceRoot: dir,
      additionalWritableRoots: [extra],
    })
    assert.ok(parts.filesystem.includes(
      `<workspace_roots><root>${physicalDir}</root><root>${physicalExtra}</root></workspace_roots>`,
    ))
    const metadataOrder = [
      `<entry access="read"><path>${physicalDir}/.git</path></entry>`,
      `<entry access="read"><path>${physicalExtra}/.git</path></entry>`,
      `<entry access="read"><path>${physicalDir}/.agents</path></entry>`,
      `<entry access="read"><path>${physicalExtra}/.agents</path></entry>`,
    ].join('')
    assert.ok(parts.filesystem.includes(metadataOrder))
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(extra, { recursive: true, force: true })
  }
})

test('registerContext reinjects Codex context when AGENTS.md changes', async () => {
  const { registerContext } = await import('../src/context.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-'))
  try {
    await mkdir(join(dir, '.git'))
    await writeFile(join(dir, 'AGENTS.md'), 'alpha\n', 'utf8')
    const listeners = []
    const ctx = {
      on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map() }
    registerContext(ctx, state)
    const agent = { id: 'a1', session: { snapshotEvents: () => [] } }
    const userMessage = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
    const run = async () => listeners[0](
      { agent, messages: [], signal: undefined },
      async () => ({ kind: 'enter', messages: [userMessage('hi')] }),
    )
    const first = await run()
    assert.equal(first.messages[0].source.kind, 'codex-context')
    const unchanged = await run()
    assert.equal(unchanged.messages.some((m) => m.source.kind === 'codex-context'), false)
    await writeFile(join(dir, 'AGENTS.md'), 'beta\n', 'utf8')
    const changed = await run()
    assert.equal(changed.messages[0].source.kind, 'codex-context')
    assert.match(changed.messages[0].content[0].text, /beta/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('registerContext routes /codex-plan and /codex-review fallback lines', async () => {
  const { registerContext } = await import('../src/context.js')
  const listeners = []
  const ctx = {
    on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
    workingDirectory: { async ensure() { return '/tmp' } },
  }
  const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map() }
  registerContext(ctx, state)
  const agent = { id: 'a2', session: { snapshotEvents: () => [] } }
  const message = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const run = async (text) => listeners[0](
    { agent, messages: [], signal: undefined },
    async () => ({ kind: 'enter', messages: [message(text)] }),
  )
  const plan = await run('/codex-plan')
  assert.equal(plan.messages.some((m) => m.content[0].text === '/codex-plan'), false)
  assert.equal(state.modes.get('a2'), 'plan')
  const review = await run('/codex-review focus on tests')
  const reviewMessage = review.messages.find((m) => m.source.kind === 'codex-review')
  assert.ok(reviewMessage)
  assert.equal(reviewMessage.content[0].text, 'focus on tests')
})

test('AGENTS.md byte budget counts UTF-8 bytes and skips whitespace-only files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-agents-bytes-'))
  try {
    await mkdir(join(dir, '.git'))
    await writeFile(join(dir, 'AGENTS.md'), `${'你'.repeat(12000)}\n`, 'utf8')
    const text = buildAgentsInstructions(dir)
    const inner = text.slice(text.indexOf('<INSTRUCTIONS>\n') + '<INSTRUCTIONS>\n'.length, text.lastIndexOf('\n</INSTRUCTIONS>'))
    assert.ok(Buffer.byteLength(inner, 'utf8') <= 32768)
    assert.ok(inner.length > 0)
    assert.equal(inner.includes('\uFFFD'), false)
    await writeFile(join(dir, 'AGENTS.md'), '   \n\t\n', 'utf8')
    assert.equal(buildAgentsInstructions(dir), undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AGENTS update keeps the cwd header and merges with environment diff in one message', async () => {
  const { registerContext } = await import('../src/context.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-merge-'))
  const previousShell = process.env.SHELL
  try {
    await mkdir(join(dir, '.git'))
    await writeFile(join(dir, 'AGENTS.md'), 'alpha\n', 'utf8')
    const listeners = []
    const ctx = {
      on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
    registerContext(ctx, state)
    const agent = { id: 'a-merge', session: { snapshotEvents: () => [] } }
    const userMessage = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
    const run = async () => listeners[0](
      { agent, messages: [], signal: undefined },
      async () => ({ kind: 'enter', messages: [userMessage('hi')] }),
    )
    await run()
    await writeFile(join(dir, 'AGENTS.md'), 'beta\n', 'utf8')
    process.env.SHELL = '/bin/zsh'
    const changed = await run()
    const update = changed.messages.find((message) => message.source.kind === 'codex-context')
    assert.ok(update)
    assert.equal(update.content.length, 2)
    assert.match(update.content[0].text, new RegExp(`^# AGENTS\\.md instructions for ${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n`))
    assert.match(update.content[0].text, /replace all previously provided AGENTS\.md instructions/)
    assert.match(update.content[0].text, /beta/)
    assert.match(update.content[1].text, /^<environment_context>\n  <cwd>/)
    assert.match(update.content[1].text, /  <shell>zsh<\/shell>/)
    assert.match(update.content[1].text, /  <current_date>/)
    assert.match(update.content[1].text, /  <timezone>/)
    assert.match(update.content[1].text, /  <filesystem>/)
  } finally {
    if (previousShell === undefined) delete process.env.SHELL
    else process.env.SHELL = previousShell
    await rm(dir, { recursive: true, force: true })
  }
})

test('collaboration mode message follows context messages and precedes the first real user message', async () => {
  const { registerContext } = await import('../src/context.js')
  const listeners = []
  const ctx = {
    on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
    workingDirectory: { async ensure() { return '/tmp' } },
  }
  const state = { startInjected: new Set(), modes: new Map([['a-mode', 'plan']]), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
  registerContext(ctx, state)
  const agent = { id: 'a-mode', session: { snapshotEvents: () => [] } }
  const result = await listeners[0](
    { agent, messages: [], signal: undefined },
    async () => ({ kind: 'enter', messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'plan it' }] }] }),
  )
  assert.deepEqual(result.messages.map((message) => message.source.kind), ['codex-context', 'codex-mode', 'user'])
})

test('goal budget template preserves dollar replacement patterns in the objective', async () => {
  const { registerContext } = await import('../src/context.js')
  const { setGoalTokenBudget, clearGoalTokenBudget } = await import('../src/goal-state.js')
  const listeners = new Map()
  const goal = { id: 'goal-dollar', revision: 1, objective: 'Keep $& and $` literal', phase: 'active', createdAt: 1700000000000, updatedAt: 1700000000000 }
  const ctx = {
    on(event, handler) { listeners.set(event, handler) },
    get(name) {
      if (name === 'goals') return { get: () => goal, pause() {} }
      return undefined
    },
  }
  registerContext(ctx, { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }, {})
  setGoalTokenBudget('goal-dollar', 10)
  try {
    const agent = {
      id: 'a-dollar',
      session: { snapshotEvents: () => [{ seq: 1, type: 'goal/change', data: { operation: 'create' } }, { seq: 2, type: 'assistant/message', data: { usage: { inputTokens: 10, outputTokens: 5 } } }] },
    }
    const payload = { agent, messages: [{ id: 'g1', role: 'user', source: { kind: 'goal', goalId: 'goal-dollar', revision: 1, round: 1 }, content: [{ type: 'text', text: '<goal_round>x</goal_round>' }] }] }
    const result = await listeners.get('agent/pre-step')(payload, async () => ({ kind: 'enter', messages: payload.messages }))
    const text = result.messages.find((message) => message.source?.kind === 'goal').content[0].text
    assert.match(text, /Keep \$&amp; and \$` literal/)
  } finally {
    clearGoalTokenBudget('goal-dollar')
  }
})

test('context restores Plan mode from codex-mode history after resume', async () => {
  const { registerContext } = await import('../src/context.js')
  const listeners = new Map()
  const ctx = {
    on(event, handler) { listeners.set(event, handler) },
    get(name) { return name === 'workingDirectory' ? { async ensure() { return process.cwd() } } : undefined },
  }
  const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map(), goalObjectives: new Map() }
  registerContext(ctx, state, {})
  const agent = {
    id: 'a-resume-plan',
    session: {
      id: 's-resume-plan',
      snapshotEvents: () => [{
        seq: 1,
        type: 'user/message',
        data: { source: { kind: 'codex-mode' }, content: [{ type: 'text', text: '<collaboration_mode># Plan Mode (Conversational)</collaboration_mode>' }] },
      }],
    },
  }
  const payload = { agent, messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }] }] }
  const result = await listeners.get('agent/pre-step')(payload, async () => ({ kind: 'enter', messages: payload.messages }))
  const modeMessage = result.messages.find((message) => message.source?.kind === 'codex-mode')
  assert.ok(modeMessage)
  assert.match(modeMessage.content[0].text, /# Plan Mode \(Conversational\)/)
  assert.equal(state.modes.get('a-resume-plan'), 'plan')
})

test('goal edit events inject the Codex objective_updated steering fragment', async () => {
  const { registerContext } = await import('../src/context.js')
  const { setGoalTokenBudget, clearGoalTokenBudget } = await import('../src/goal-state.js')
  const listeners = new Map()
  const goal = { id: 'goal-edit', revision: 2, objective: 'New <obj> & $&', phase: 'active', createdAt: 1700000000000, updatedAt: 1700000004000 }
  const ctx = {
    on(event, handler) { listeners.set(event, handler) },
    get(name) {
      if (name === 'goals') return { get: () => goal, pause() {} }
      return undefined
    },
  }
  registerContext(ctx, { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }, {})
  const steered = []
  const agent = {
    id: 'a-goal-edit',
    steer(message) { steered.push(message) },
    session: {
      snapshotEvents: () => [
        { seq: 1, type: 'goal/change', data: { operation: 'create', goal: { id: 'goal-edit', objective: 'Old objective', phase: 'active' } } },
        { seq: 2, type: 'assistant/message', data: { usage: { inputTokens: 30, outputTokens: 20 } } },
      ],
      append() {},
    },
  }
  setGoalTokenBudget(agent, 'goal-edit', 100)
  try {
    listeners.get('goal/changed')({ agent, change: { operation: 'edit', goal } })
    assert.equal(steered.length, 1)
    assert.equal(steered[0].source.kind, 'codex-goal-objective')
    const text = steered[0].content[0].text
    assert.match(text, /^<codex_internal_context source="goal">\nThe active thread goal objective was edited by the user\./)
    assert.match(text, /<untrusted_objective>\nNew &lt;obj&gt; &amp; \$&amp;\n<\/untrusted_objective>/)
    assert.match(text, /- Tokens used: 50\n- Token budget: 100\n- Tokens remaining: 50/)
    listeners.get('goal/changed')({ agent, change: { operation: 'clear', ref: { id: 'goal-edit', revision: 3 } } })
    const { getGoalTokenBudget } = await import('../src/goal-state.js')
    assert.equal(getGoalTokenBudget(agent, 'goal-edit'), undefined)
  } finally {
    clearGoalTokenBudget(agent, 'goal-edit')
  }
})

test('goal edit only steers when the active objective actually changes', async () => {
  const { registerContext } = await import('../src/context.js')
  const listeners = new Map()
  let goal = { id: 'goal-same', revision: 1, objective: 'Same objective', phase: 'active', createdAt: 1700000000000, updatedAt: 1700000000000 }
  const ctx = {
    on(event, handler) { listeners.set(event, handler) },
    get(name) { return name === 'goals' ? { get: () => goal } : undefined },
  }
  registerContext(ctx, { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }, {})
  const steered = []
  const events = [{ seq: 1, type: 'goal/change', data: { operation: 'create', goal: { id: 'goal-same', objective: 'Same objective', phase: 'active' } } }]
  const agent = {
    id: 'a-goal-same',
    steer(message) { steered.push(message) },
    session: { snapshotEvents: () => events, append() {} },
  }
  listeners.get('goal/changed')({ agent, change: { operation: 'edit', goal: { ...goal, revision: 2 } } })
  assert.equal(steered.length, 0)
  goal = { ...goal, phase: 'paused', revision: 3 }
  listeners.get('goal/changed')({ agent, change: { operation: 'edit', goal } })
  assert.equal(steered.length, 0)
  goal = { ...goal, phase: 'active', revision: 4, objective: 'Changed objective' }
  listeners.get('goal/changed')({ agent, change: { operation: 'edit', goal } })
  assert.equal(steered.length, 1)
})

test('first-turn context is injected even when the first message is review, goal or hook sourced', async () => {
  const { registerContext } = await import('../src/context.js')
  for (const kind of ['codex-review', 'goal', 'codex-hook']) {
    const listeners = []
    const ctx = {
      on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
      workingDirectory: { async ensure() { return '/tmp' } },
    }
    const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
    registerContext(ctx, state)
    const agent = { id: `a-${kind}`, session: { snapshotEvents: () => [] } }
    const message = { id: 'm1', role: 'user', source: { kind }, content: [{ type: 'text', text: 'first' }] }
    const result = await listeners[0](
      { agent, messages: [], signal: undefined },
      async () => ({ kind: 'enter', messages: [message] }),
    )
    assert.equal(result.messages[0].source.kind, 'codex-context', kind)
    assert.equal(result.messages.some((item) => item.id === 'm1'), true, kind)
  }
})

test('world-state updates use Codex replacement and environment diff notices', async () => {
  const { buildAgentsUpdate, buildEnvironmentContextDiff } = await import('../src/context.js')
  const previousAgents = '# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>\nold\n</INSTRUCTIONS>'
  const nextAgents = '# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>\nnew\n</INSTRUCTIONS>'
  const replaced = buildAgentsUpdate(previousAgents, nextAgents, '/repo')
  assert.match(replaced, /^# AGENTS\.md instructions for \/repo\n\n<INSTRUCTIONS>\nThese AGENTS\.md instructions replace all previously provided AGENTS\.md instructions\.\n\nnew\n<\/INSTRUCTIONS>$/)
  assert.match(buildAgentsUpdate(nextAgents, undefined), /The previously provided AGENTS\.md instructions no longer apply\./)
  assert.equal(buildAgentsUpdate(previousAgents, previousAgents), undefined)
  const parts = { cwd: '/repo', shell: 'bash', current_date: '2026-12-19', timezone: 'UTC', filesystem: '<filesystem />' }
  const next = { ...parts, current_date: '2026-12-20' }
  const diff = buildEnvironmentContextDiff('/repo', parts, next)
  assert.equal(diff, '<environment_context>\n  <current_date>2026-12-20</current_date>\n  <timezone>UTC</timezone>\n  <filesystem />\n</environment_context>')
  assert.equal(buildEnvironmentContextDiff('/repo', parts, parts), undefined)
})

test('registerContext re-injects Codex context after a compaction checkpoint', async () => {
  const { registerContext } = await import('../src/context.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-'))
  try {
    await mkdir(join(dir, '.git'))
    const listeners = []
    const ctx = {
      on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    const state = { startInjected: new Set(['a1']), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
    registerContext(ctx, state)
    const events = [
      { type: 'user/message', data: { source: { kind: 'codex-context' }, role: 'user', content: [] } },
      { type: 'user/message', data: { source: { kind: 'compact-checkpoint' }, role: 'user', content: [] } },
    ]
    const agent = { id: 'a1', session: { snapshotEvents: () => events } }
    const userMessage = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
    const result = await listeners[0](
      { agent, messages: [], signal: undefined },
      async () => ({ kind: 'enter', messages: [userMessage('after')] }),
    )
    assert.equal(result.messages[0].source.kind, 'codex-context')
    assert.match(result.messages[0].content.at(-1).text, /<environment_context>/)
    assert.equal(result.messages[1].source.kind, 'user')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('goal round prompts reframe as Codex continuation and budget_limit steering', async () => {
  const { registerContext } = await import('../src/context.js')
  const { setGoalTokenBudget, clearGoalTokenBudget } = await import('../src/goal-state.js')
  const listeners = new Map()
  let paused = false
  const goal = { id: 'goal-ctx-1', revision: 1, objective: 'Do <x> & y', phase: 'active', createdAt: 1700000000000, updatedAt: 1700000005000 }
  const ctx = {
    on(event, handler) { listeners.set(event, handler) },
    get(name) {
      if (name === 'goals') {
        return {
          get() { return goal },
          pause() { paused = true },
        }
      }
      return undefined
    },
  }
  registerContext(ctx, { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }, {})
  const steered = []
  const agent = {
    id: 'agent-goal',
    steer(message) { steered.push(message) },
    session: {
      snapshotEvents() {
        return [
          { seq: 1, type: 'goal/change', data: { operation: 'create' } },
          { seq: 2, type: 'assistant/message', data: { usage: { inputTokens: 30, outputTokens: 20 } } },
        ]
      },
    },
  }
  const payload = {
    agent,
    turn: 2,
    signal: undefined,
    messages: [{
      id: 'm1',
      role: 'user',
      source: { kind: 'goal', goalId: 'goal-ctx-1', revision: 1, round: 1 },
      content: [{ type: 'text', text: '<goal_round>\nObjective: "Do <x> & y"\nRound: 1/256\n</goal_round>' }],
    }],
  }
  const next = async () => ({ kind: 'enter', messages: payload.messages })
  const first = await listeners.get('agent/pre-step')(payload, next)
  const text = first.messages.find((message) => message.source?.kind === 'goal').content[0].text
  assert.match(text, /^<codex_internal_context source="goal">\nContinue working toward the active thread goal\./)
  assert.match(text, /- Tokens used: 50\n- Token budget: none\n- Tokens remaining: unbounded/)
  assert.equal(paused, false)

  setGoalTokenBudget('goal-ctx-1', 40)
  const second = await listeners.get('agent/pre-step')(payload, next)
  const budgetText = second.messages.find((message) => message.source?.kind === 'goal').content[0].text
  assert.match(budgetText, /^<codex_internal_context source="goal">\nThe active thread goal has reached its token budget\./)
  assert.match(budgetText, /<objective>\nDo &lt;x&gt; &amp; y\n<\/objective>/)
  assert.match(budgetText, /- Time spent pursuing goal: 5 seconds\n- Tokens used: 50\n- Token budget: 40/)
  const stopping = listeners.get('agent/turn-stopping')
  await stopping({ agent })
  assert.equal(paused, true)
  // Codex injects budget_limit on tool finish or as the replacement for a
  // queued continuation; turn-stopping itself does not steer an extra step.
  assert.equal(steered.length, 0)
  clearGoalTokenBudget('goal-ctx-1')
})

test('active goal token budget crossing injects budget_limit steering on the next step', async () => {
  const { registerContext } = await import('../src/context.js')
  const { setGoalTokenBudget, clearGoalTokenBudget, isGoalBudgetLimited } = await import('../src/goal-state.js')
  const listeners = new Map()
  let paused = false
  const goal = { id: 'goal-auto-budget', revision: 1, objective: 'Finish the task', phase: 'active', createdAt: 1700000000000, updatedAt: 1700000005000 }
  const ctx = {
    on(event, handler) { listeners.set(event, handler) },
    get(name) {
      if (name === 'goals') return { get() { return goal }, pause() { paused = true } }
      return undefined
    },
  }
  registerContext(ctx, { startInjected: new Set(['agent-auto']), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }, {})
  const agent = {
    id: 'agent-auto',
    session: {
      id: 'session-goal-auto',
      snapshotEvents() {
        return [
          { seq: 1, type: 'goal/change', data: { operation: 'create' } },
          { seq: 2, type: 'assistant/message', data: { usage: { inputTokens: 30, outputTokens: 20 } } },
        ]
      },
    },
  }
  setGoalTokenBudget('goal-auto-budget', 40)
  const payload = { agent, turn: 1, signal: undefined, messages: [] }
  const next = async () => ({ kind: 'enter', messages: [] })
  const first = await listeners.get('agent/pre-step')(payload, next)
  assert.equal(first.messages.length, 1)
  assert.equal(first.messages[0].source.kind, 'codex-goal-budget')
  assert.match(first.messages[0].content[0].text, /^<codex_internal_context source="goal">\nThe active thread goal has reached its token budget\./)
  assert.equal(isGoalBudgetLimited(agent, 'goal-auto-budget'), true)
  const second = await listeners.get('agent/pre-step')(payload, next)
  assert.equal(second.messages.length, 0)
  await listeners.get('agent/turn-stopping')({ agent })
  assert.equal(paused, true)
  clearGoalTokenBudget('goal-auto-budget')
})

test('a resumed process reconstructs the world-state snapshot from durable context messages', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { registerContext, buildAgentsInstructions, buildEnvironmentContext, environmentContextParts } = await import('../src/context.js')
  const { resolvePolicy } = await import('../src/policy.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-resume-'))
  try {
    await mkdir(join(dir, '.git'))
    await writeFile(join(dir, 'AGENTS.md'), 'OLD-AGENTS', 'utf8')
    const policy = resolvePolicy({}, undefined, dir)
    const initial = [
      { type: 'text', text: buildAgentsInstructions(dir) },
      { type: 'text', text: buildEnvironmentContext(dir, environmentContextParts(dir, policy)) },
    ]
    const events = [
      { type: 'user/message', data: { source: { kind: 'codex-context' }, role: 'user', content: initial } },
      { type: 'user/message', data: { source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text: 'earlier' }] } },
    ]
    const listeners = []
    const ctx = {
      on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
    registerContext(ctx, state)
    const agent = { id: 'a1', session: { snapshotEvents: () => events } }
    const userMessage = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
    const first = await listeners[0]({ agent, messages: [], signal: undefined }, async () => ({ kind: 'enter', messages: [userMessage('resume turn')] }))
    assert.equal(first.messages.length, 1)
    assert.equal(state.snapshots.get('a1').agents.includes('OLD-AGENTS'), true)
    await writeFile(join(dir, 'AGENTS.md'), 'NEW-AGENTS', 'utf8')
    const second = await listeners[0]({ agent, messages: [], signal: undefined }, async () => ({ kind: 'enter', messages: [userMessage('next turn')] }))
    const update = second.messages.find((message) => message?.source?.kind === 'codex-context')
    assert.ok(update)
    assert.match(update.content[0].text, /replace all previously provided AGENTS\.md instructions/)
    assert.match(update.content[0].text, /NEW-AGENTS/)
    assert.equal(state.snapshots.get('a1').agents.includes('NEW-AGENTS'), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

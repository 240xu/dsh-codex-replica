import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildAgentsInstructions, buildEnvironmentContext } from '../src/context.js'
import { mirroredSkillDirName } from '../src/skills-mirror.js'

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
    // Multiple project docs are separated with a blank line; the project-doc
    // marker only marks the transition from global/user instructions.
    assert.doesNotMatch(text, /--- project-doc ---/)
    assert.match(text, /root instructions\n\n\noverride instructions/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('project AGENTS.md files join with blank lines and only global instructions use project-doc marker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-agents-global-'))
  const codexHome = await mkdtemp(join(tmpdir(), 'codex-home-agents-'))
  try {
    await mkdir(join(dir, '.git'))
    await mkdir(join(dir, 'sub'), { recursive: true })
    await writeFile(join(dir, 'AGENTS.md'), 'project root', 'utf8')
    await writeFile(join(dir, 'sub', 'AGENTS.md'), 'project sub', 'utf8')
    // No global instructions yet: project -> project separator stays plain.
    const projectOnly = buildAgentsInstructions(join(dir, 'sub'), { codexHome })
    assert.equal(
      projectOnly,
      `# AGENTS.md instructions for ${join(dir, 'sub')}\n\n<INSTRUCTIONS>\nproject root\n\nproject sub\n</INSTRUCTIONS>`,
    )
    await writeFile(join(codexHome, 'AGENTS.md'), '\n  global default  \n', 'utf8')
    await writeFile(join(codexHome, 'AGENTS.override.md'), 'global override', 'utf8')
    const withGlobal = buildAgentsInstructions(join(dir, 'sub'), { codexHome })
    assert.equal(
      withGlobal,
      `# AGENTS.md instructions for ${join(dir, 'sub')}\n\n<INSTRUCTIONS>\nglobal override\n\n--- project-doc ---\n\nproject root\n\nproject sub\n</INSTRUCTIONS>`,
    )
    // Whitespace-only override falls back to the trimmed global AGENTS.md.
    await writeFile(join(codexHome, 'AGENTS.override.md'), ' \n\t', 'utf8')
    const fallback = buildAgentsInstructions(join(dir, 'sub'), { codexHome })
    assert.match(fallback, /<INSTRUCTIONS>\nglobal default\n\n--- project-doc ---\n\nproject root\n\nproject sub\n<\/INSTRUCTIONS>/)
    // A directory named AGENTS.override.md also falls back to AGENTS.md.
    await rm(join(codexHome, 'AGENTS.override.md'), { force: true })
    await mkdir(join(codexHome, 'AGENTS.override.md'))
    const directoryFallback = buildAgentsInstructions(join(dir, 'sub'), { codexHome })
    assert.match(directoryFallback, /<INSTRUCTIONS>\nglobal default\n\n--- project-doc ---/)
    // Global-only instructions omit the cwd header suffix.
    const emptyCwd = await mkdtemp(join(tmpdir(), 'codex-agents-empty-'))
    try {
      const globalOnly = buildAgentsInstructions(emptyCwd, { codexHome })
      assert.equal(
        globalOnly,
        '# AGENTS.md instructions\n\n<INSTRUCTIONS>\nglobal default\n</INSTRUCTIONS>',
      )
    } finally {
      await rm(emptyCwd, { recursive: true, force: true })
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(codexHome, { recursive: true, force: true })
  }
})

test('AGENTS.md global instructions load from CODEX_HOME by default and from context options', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-agents-env-'))
  const defaultHome = await mkdtemp(join(tmpdir(), 'codex-home-default-'))
  const optionHome = await mkdtemp(join(tmpdir(), 'codex-home-option-'))
  const previous = process.env.CODEX_HOME
  try {
    await mkdir(join(dir, '.git'))
    await writeFile(join(dir, 'AGENTS.md'), 'local project', 'utf8')
    await writeFile(join(defaultHome, 'AGENTS.md'), 'env global', 'utf8')
    await writeFile(join(optionHome, 'AGENTS.md'), 'option global', 'utf8')
    process.env.CODEX_HOME = defaultHome
    assert.match(buildAgentsInstructions(dir), /env global\n\n--- project-doc ---\n\nlocal project/)
    assert.match(buildAgentsInstructions(dir, { codexHome: optionHome }), /option global\n\n--- project-doc ---\n\nlocal project/)

    const { registerContext } = await import('../src/context.js')
    const listeners = []
    const ctx = {
      on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
    registerContext(ctx, state, { rawConfig: { codexHome: optionHome } })
    const agent = { id: 'a-global', session: { snapshotEvents: () => [] } }
    const result = await listeners[0](
      { agent, messages: [], signal: undefined },
      async () => ({
        kind: 'enter',
        messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
      }),
    )
    const context = result.messages.find((message) => message.source?.kind === 'codex-context')
    assert.ok(context)
    assert.match(context.content[0].text, /option global\n\n--- project-doc ---\n\nlocal project/)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
    await rm(defaultHome, { recursive: true, force: true })
    await rm(optionHome, { recursive: true, force: true })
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
    // Official full format: all workspace-root write grants precede the
    // temporary grants, then protected metadata reads are emitted per metadata
    // name across each workspace root.
    const ordered = [
      `<entry access="read"><special>:root</special></entry>`,
      `<entry access="write"><path>${physicalDir}</path></entry>`,
      `<entry access="write"><path>${physicalExtra}</path></entry>`,
      `<entry access="write"><special>:slash_tmp</special></entry>`,
      `<entry access="write"><special>:tmpdir</special></entry>`,
      ...['.git', '.agents', '.codex', '.aws'].flatMap((name) => [
        `<entry access="read"><path>${physicalDir}/${name}</path></entry>`,
        `<entry access="read"><path>${physicalExtra}/${name}</path></entry>`,
      ]),
    ].join('')
    assert.ok(parts.filesystem.includes(ordered))
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(extra, { recursive: true, force: true })
  }
})

test('multiple additional writable roots use write-then-name-major metadata order', async () => {
  const { environmentContextParts } = await import('../src/context.js')
  const { realpath } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-roots3-'))
  const extra1 = await mkdtemp(join(tmpdir(), 'codex-ctx-extra1-'))
  const extra2 = await mkdtemp(join(tmpdir(), 'codex-ctx-extra2-'))
  try {
    const physicalDir = await realpath(dir)
    const physical1 = await realpath(extra1)
    const physical2 = await realpath(extra2)
    const parts = environmentContextParts(dir, {
      mode: 'workspace-write',
      workspaceRoot: dir,
      additionalWritableRoots: [extra1, extra2],
    })
    const ordered = [
      `<entry access="write"><path>${physicalDir}</path></entry>`,
      `<entry access="write"><path>${physical1}</path></entry>`,
      `<entry access="write"><path>${physical2}</path></entry>`,
      `<entry access="write"><special>:slash_tmp</special></entry>`,
      `<entry access="write"><special>:tmpdir</special></entry>`,
      ...['.git', '.agents', '.codex', '.aws'].flatMap((name) => [
        `<entry access="read"><path>${physicalDir}/${name}</path></entry>`,
        `<entry access="read"><path>${physical1}/${name}</path></entry>`,
        `<entry access="read"><path>${physical2}/${name}</path></entry>`,
      ]),
    ].join('')
    assert.ok(parts.filesystem.includes(ordered))
    assert.ok(parts.filesystem.includes(
      `<workspace_roots><root>${physicalDir}</root><root>${physical1}</root><root>${physical2}</root></workspace_roots>`,
    ))
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(extra1, { recursive: true, force: true })
    await rm(extra2, { recursive: true, force: true })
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
  const officialReview = await run('/review focus on docs')
  const officialReviewMessage = officialReview.messages.find((m) => m.source.kind === 'codex-review')
  assert.ok(officialReviewMessage)
  assert.equal(officialReviewMessage.content[0].text, 'focus on docs')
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

test('goal create events record objective state without injecting duplicate context or steering', async () => {
  const { registerContext } = await import('../src/context.js')
  const listeners = new Map()
  const ctx = {
    on(event, handler) { listeners.set(event, handler) },
    get() { return undefined },
  }
  const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map(), goalObjectives: new Map() }
  registerContext(ctx, state, {})
  const steered = []
  const appended = []
  const agent = {
    id: 'a-goal-create',
    steer(message) { steered.push(message) },
    session: {
      snapshotEvents: () => [],
      append(...args) { appended.push(args) },
    },
  }
  const goal = { id: 'goal-create', revision: 1, objective: 'Created objective', phase: 'active', createdAt: 1, updatedAt: 1 }
  listeners.get('goal/changed')({ agent, change: { operation: 'create', goal } })
  assert.equal(steered.length, 0)
  assert.equal(appended.length, 0)
  assert.equal(state.goalObjectives.get('a-goal-create:goal-create'), 'Created objective')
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
          { seq: 1, type: 'tool/call', data: { name: 'create_goal', arguments: '{"token_budget":40}', callId: 'call-create-goal' } },
          { seq: 2, type: 'goal/change', data: { operation: 'create', goal: { id: 'goal-auto-budget' } } },
          { seq: 3, type: 'assistant/message', data: { usage: { inputTokens: 30, outputTokens: 20 } } },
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

test('world-state updates emit on tool steps without a user message', async () => {
  const { registerContext } = await import('../src/context.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-tool-step-'))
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
    const agent = { id: 'a-tool', session: { snapshotEvents: () => [] } }
    const userMessage = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
    const run = async (messages) => listeners[0](
      { agent, messages: [], signal: undefined },
      async () => ({ kind: 'enter', messages }),
    )
    const first = await run([userMessage('hi')])
    assert.equal(first.messages[0].source.kind, 'codex-context')
    // A tool step has no user message; an AGENTS.md edit must still emit a
    // world-state replacement update on that step.
    await writeFile(join(dir, 'AGENTS.md'), 'beta\n', 'utf8')
    process.env.SHELL = '/bin/zsh'
    const toolStep = await run([])
    const update = toolStep.messages.find((message) => message.source?.kind === 'codex-context')
    assert.ok(update)
    assert.match(update.content[0].text, /replace all previously provided AGENTS\.md instructions/)
    assert.match(update.content[0].text, /beta/)
    assert.match(update.content[1].text, /^<environment_context>\n  <cwd>/)
    assert.match(update.content[1].text, /<shell>zsh<\/shell>/)
  } finally {
    if (previousShell === undefined) delete process.env.SHELL
    else process.env.SHELL = previousShell
    await rm(dir, { recursive: true, force: true })
  }
})

test('model-switch updates emit on tool steps without a user message', async () => {
  const { registerContext } = await import('../src/context.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-tool-switch-'))
  try {
    await mkdir(join(dir, '.git'))
    const listeners = []
    const ctx = {
      on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
    registerContext(ctx, state)
    const agent = {
      id: 'a-switch-tool',
      session: {
        id: 'a-switch-tool',
        header: { cwd: dir },
        snapshotEvents: () => [],
        requestHeader: () => ({ config: { provider: 'codex-replica', model: 'gpt-5.5', reasoningEffort: 'medium' } }),
      },
    }
    const run = async (messages, selection) => listeners[0](
      { agent, modelSelection: selection, messages: [], signal: undefined },
      async () => ({ kind: 'enter', messages }),
    )
    const first = await run(
      [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
      { provider: 'codex-replica', model: 'gpt-5.5', reasoningEffort: 'medium' },
    )
    assert.equal(first.messages[0].source.kind, 'codex-context')
    const switched = await run([], { provider: 'codex-replica', model: 'gpt-6.3-astra', reasoningEffort: 'medium' })
    const switchMessage = switched.messages.find((message) => message.source?.kind === 'codex-model-switch')
    assert.ok(switchMessage)
    assert.match(switchMessage.content[0].text, /^<model_instructions>/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cold resume restores the durable baseline and immediately emits changed world-state diffs', async () => {
  const { registerContext, buildAgentsInstructions, buildEnvironmentContext, environmentContextParts } = await import('../src/context.js')
  const { resolvePolicy } = await import('../src/policy.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-resume-diff-'))
  try {
    await mkdir(join(dir, '.git'))
    await writeFile(join(dir, 'AGENTS.md'), 'OLD-COLD-AGENTS', 'utf8')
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
    const agent = { id: 'a-cold', session: { id: 'a-cold', snapshotEvents: () => events } }
    const userMessage = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
    // The instruction file changed while the process was suspended.
    await writeFile(join(dir, 'AGENTS.md'), 'NEW-COLD-AGENTS', 'utf8')
    const first = await listeners[0](
      { agent, messages: [], signal: undefined },
      async () => ({ kind: 'enter', messages: [userMessage('resume turn')] }),
    )
    assert.equal(first.messages.length, 2)
    assert.equal(first.messages[0].source.kind, 'codex-context')
    assert.match(first.messages[0].content[0].text, /replace all previously provided AGENTS\.md instructions/)
    assert.match(first.messages[0].content[0].text, /NEW-COLD-AGENTS/)
    assert.doesNotMatch(first.messages[0].content[0].text, /OLD-COLD-AGENTS/)
    assert.equal(first.messages[1].content[0].text, 'resume turn')
    assert.equal(state.snapshots.get('a-cold').agents.includes('NEW-COLD-AGENTS'), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('effort-only ultra transitions emit multi_agent_mode updates for RLite V2 models', async () => {
  const { registerContext } = await import('../src/context.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-ultra-only-'))
  try {
    await mkdir(join(dir, '.git'))
    const listeners = []
    const ctx = {
      on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
    registerContext(ctx, state)
    let header = { config: { provider: 'codex-replica', model: 'gpt-6.3-astra', reasoningEffort: 'medium' } }
    const agent = {
      id: 'a-ultra-only',
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-6.3-astra', reasoningEffort: header.config.reasoningEffort }) },
      session: {
        id: 'a-ultra-only',
        header: { cwd: dir, origin: 'user' },
        snapshotEvents: () => [],
        requestHeader: () => header,
      },
    }
    const userMessage = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }
    const run = async (selection, messages = []) => listeners[0](
      { agent, modelSelection: selection, messages: [], signal: undefined },
      async () => ({ kind: 'enter', messages }),
    )
    const first = await run({ provider: 'codex-replica', model: 'gpt-6.3-astra', reasoningEffort: 'medium' }, [userMessage])
    assert.equal(first.messages[0].source.kind, 'codex-context')
    const entered = await run({ provider: 'codex-replica', model: 'gpt-6.3-astra', reasoningEffort: 'ultra' })
    const enterSwitch = entered.messages.find((message) => message.source?.kind === 'codex-model-switch')
    assert.ok(enterSwitch)
    assert.equal(enterSwitch.content.length, 1)
    assert.match(enterSwitch.content[0].text, /^<multi_agent_mode>Proactive multi-agent delegation is active\./)
    assert.doesNotMatch(enterSwitch.content[0].text, /<model_instructions>|<multi_agent_role>/)
    header = { config: { provider: 'codex-replica', model: 'gpt-6.3-astra', reasoningEffort: 'ultra' } }
    const exited = await run({ provider: 'codex-replica', model: 'gpt-6.3-astra', reasoningEffort: 'medium' }, [userMessage])
    const exitSwitch = exited.messages.find((message) => message.source?.kind === 'codex-model-switch')
    assert.ok(exitSwitch)
    assert.equal(exitSwitch.content.length, 1)
    assert.match(exitSwitch.content[0].text, /^<multi_agent_mode>Any earlier instruction enabling proactive multi-agent delegation no longer applies\./)

    // Classic models have no multi_agent_mode world-state fragment.
    const classicState = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
    const classicListeners = []
    const classicCtx = {
      on(event, handler) { if (event === 'agent/pre-step') classicListeners.push(handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    registerContext(classicCtx, classicState)
    let classicHeader = { config: { provider: 'codex-replica', model: 'gpt-5.5', reasoningEffort: 'medium' } }
    const classicAgent = {
      id: 'a-ultra-classic',
      session: {
        id: 'a-ultra-classic',
        header: { cwd: dir, origin: 'user' },
        snapshotEvents: () => [],
        requestHeader: () => classicHeader,
      },
    }
    const runClassic = async (effort, messages) => classicListeners[0](
      { agent: classicAgent, modelSelection: { provider: 'codex-replica', model: 'gpt-5.5', reasoningEffort: effort }, messages: [], signal: undefined },
      async () => ({ kind: 'enter', messages }),
    )
    await runClassic('medium', [userMessage])
    const classicUltra = await runClassic('ultra', [userMessage])
    assert.equal(classicUltra.messages.some((message) => message.source?.kind === 'codex-model-switch'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('persistent effort injects persistent_mode and deadline budget fragments when active', async () => {
  const { registerContext } = await import('../src/context.js')
  const {
    persistentTurnBudgetForModel,
    renderPersistentModeInstructions,
  } = await import('../src/model-profiles.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-persistent-'))
  try {
    await mkdir(join(dir, '.git'))
    const listeners = []
    const ctx = {
      on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
    registerContext(ctx, state)
    const turnStart = Date.UTC(2026, 5, 17, 17, 34, 15)
    const agent = {
      id: 'a-persistent',
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-6.3-astra', reasoningEffort: 'persistent' }) },
      session: {
        id: 'a-persistent',
        header: { cwd: dir, origin: 'user' },
        snapshotEvents: () => [{ type: 'turn/start', data: { turn: 1 }, time: turnStart }],
        requestHeader: () => ({ config: { provider: 'codex-replica', model: 'gpt-6.3-astra', reasoningEffort: 'medium' } }),
      },
    }
    const userMessage = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }
    const run = async (selection, turn = 1) => listeners[0](
      { agent, turn, now: turnStart + 1000, modelSelection: selection, messages: [], signal: undefined },
      async () => ({ kind: 'enter', messages: [userMessage] }),
    )
    const persistentSelection = { provider: 'codex-replica', model: 'gpt-6.3-astra', reasoningEffort: 'persistent' }
    const first = await run(persistentSelection)
    const instructions = renderPersistentModeInstructions('gpt-6.3-astra')
    const modeText = `<persistent_mode>\n${instructions}\n</persistent_mode>`
    const persistentMessage = first.messages.find((message) =>
      message.source?.kind === 'codex-model-switch'
      && message.content?.some((part) => part.text === modeText))
    assert.ok(persistentMessage)
    const budget = persistentTurnBudgetForModel('gpt-6.3-astra')
    assert.ok(budget)
    const budgetText = `<developer_instructions>${budget.instructions}</developer_instructions>\n\n${budget.deadlineTemplate.replace('{{ deadline }}', '2026-06-18 17:34:15 UTC')}`
    assert.equal(persistentMessage.content.some((part) => part.text === budgetText), true)

    // The same turn/instructions/deadline must not repeat on the next step.
    const again = await run(persistentSelection)
    assert.equal(again.messages.some((message) =>
      message.source?.kind === 'codex-model-switch'
      && message.content?.some((part) => part.text?.startsWith('<persistent_mode>'))), false)

    // Leaving persistent mode retires both persistent fragments.
    const exited = await run({ provider: 'codex-replica', model: 'gpt-6.3-astra', reasoningEffort: 'medium' }, 2)
    const exitMessage = exited.messages.find((message) =>
      message.source?.kind === 'codex-model-switch'
      && message.content?.some((part) => part.text?.startsWith('<persistent_mode>')))
    assert.ok(exitMessage)
    assert.equal(exitMessage.content.some((part) =>
      part.text === '<persistent_mode>\nThe previously provided persistent-mode instructions no longer apply.\n</persistent_mode>'), true)
    assert.equal(exitMessage.content.some((part) =>
      part.text === 'The previous reasoning budget and deadline no longer apply.'), true)

    // Non-persistent effort never emits persistent fragments.
    const plainState = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
    const plainListeners = []
    const plainCtx = {
      on(event, handler) { if (event === 'agent/pre-step') plainListeners.push(handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    registerContext(plainCtx, plainState)
    const plain = await plainListeners[0](
      { agent, turn: 1, modelSelection: { provider: 'codex-replica', model: 'gpt-6.3-astra', reasoningEffort: 'medium' }, messages: [], signal: undefined },
      async () => ({ kind: 'enter', messages: [userMessage] }),
    )
    assert.equal(plain.messages.some((message) => message.content?.some((part) =>
      part.text?.includes('<persistent_mode>') || part.text?.includes('<developer_instructions>'))), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('persistent turn deadline renews after the model refresh interval and restores its anchor on resume', async () => {
  const { registerContext } = await import('../src/context.js')
  const { persistentTurnBudgetForModel, renderPersistentModeInstructions } = await import('../src/model-profiles.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-persistent-renew-'))
  try {
    await mkdir(join(dir, '.git'))
    const turnStart = Date.UTC(2026, 5, 17, 17, 34, 15)
    const refreshMs = 43200 * 1000
    const budgetMs = 86400 * 1000
    const makeAgent = (events = [{ type: 'turn/start', data: { turn: 1 }, time: turnStart }]) => ({
      id: 'a-persistent-renew',
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-6.3-astra', reasoningEffort: 'persistent' }) },
      session: {
        id: 'a-persistent-renew',
        header: { cwd: dir, origin: 'user' },
        snapshotEvents: () => events,
        requestHeader: () => ({ config: { provider: 'codex-replica', model: 'gpt-6.3-astra', reasoningEffort: 'medium' } }),
      },
    })
    const userMessage = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }
    const makeRunner = () => {
      const listeners = []
      const ctx = {
        on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
        workingDirectory: { async ensure() { return dir } },
      }
      registerContext(ctx, { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() })
      return listeners[0]
    }
    const run = (handler, agent, now) => handler(
      { agent, turn: 1, now, modelSelection: { provider: 'codex-replica', model: 'gpt-6.3-astra', reasoningEffort: 'persistent' }, messages: [], signal: undefined },
      async () => ({ kind: 'enter', messages: [userMessage] }),
    )
    const budget = persistentTurnBudgetForModel('gpt-6.3-astra')
    assert.ok(budget)
    const instructions = renderPersistentModeInstructions('gpt-6.3-astra')
    const modeText = `<persistent_mode>\n${instructions}\n</persistent_mode>`
    const firstDeadline = '2026-06-18 17:34:15 UTC'
    const handler = makeRunner()
    const first = await run(handler, makeAgent(), turnStart + 1000)
    const firstSwitch = first.messages.find((message) => message.source?.kind === 'codex-model-switch')
    assert.ok(firstSwitch)
    assert.equal(firstSwitch.content.some((part) => part.text === modeText), true)
    assert.equal(firstSwitch.content.some((part) =>
      part.text === `<developer_instructions>${budget.instructions}</developer_instructions>\n\n${budget.deadlineTemplate.replace('{{ deadline }}', firstDeadline)}`), true)

    const renewedAt = turnStart + refreshMs + 5000
    const renewed = await run(handler, makeAgent(), renewedAt)
    const renewedDeadline = '2026-06-19 05:34:20 UTC'
    const renewedSwitch = renewed.messages.find((message) => message.source?.kind === 'codex-model-switch')
    assert.ok(renewedSwitch)
    assert.equal(renewedSwitch.content.length, 1)
    assert.equal(renewedSwitch.content.some((part) =>
      part.text === `<developer_instructions>${budget.deadlineTemplate.replace('{{ deadline }}', renewedDeadline)} This replaces the previous task deadline.</developer_instructions>`), true)

    // A cold-resumed active turn reconstructs its renewal anchor from durable step times.
    const resumedEvents = [
      { type: 'turn/start', data: { turn: 1 }, time: turnStart },
      { type: 'step/start', data: { turn: 1, step: 1 }, time: turnStart + 1000 },
      { type: 'step/start', data: { turn: 1, step: 2 }, time: turnStart + refreshMs },
    ]
    const resumed = await run(makeRunner(), makeAgent(resumedEvents), turnStart + refreshMs + 60000)
    const resumedDeadline = '2026-06-19 05:34:15 UTC'
    const resumedSwitch = resumed.messages.find((message) => message.source?.kind === 'codex-model-switch')
    assert.ok(resumedSwitch)
    assert.equal(resumedSwitch.content.some((part) =>
      part.text === `<developer_instructions>${budget.instructions}</developer_instructions>\n\n${budget.deadlineTemplate.replace('{{ deadline }}', resumedDeadline)}`), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('context model profile, persistent, and mode helpers receive model catalog options from config', async () => {
  const { registerContext } = await import('../src/context.js')
  const { resetCustomModelCatalogCache } = await import('../src/model-catalog.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-catalog-options-'))
  try {
    await mkdir(join(dir, '.git'))
    const catalog = {
      models: [{
        slug: 'custom-context-persistent',
        use_responses_lite: false,
        multi_agent_version: 'v1',
        supported_reasoning_levels: [
          { effort: 'low', description: 'Low' },
          { effort: 'persistent', description: 'Persistent' },
        ],
        default_reasoning_level: 'low',
        model_messages: {
          instructions_template: 'CONTEXT CATALOG BASE',
          persistent_instructions: 'CONTEXT PERSISTENT {{ async_message_tool }}',
          persistent_turn_budget: {
            instructions: 'CONTEXT BUDGET',
            deadline_template: 'Context due {{ deadline }}.',
            budget_seconds: 7200,
          },
        },
      }],
    }
    resetCustomModelCatalogCache()
    const listeners = []
    const ctx = {
      on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
    registerContext(ctx, state, { rawConfig: { modelCatalogJson: catalog } })
    const turnStart = Date.UTC(2026, 5, 17, 17, 34, 15)
    const agent = {
      id: 'a-context-catalog',
      model: { current: () => ({ provider: 'codex-replica', model: 'custom-context-persistent', reasoningEffort: 'persistent' }) },
      session: {
        id: 'a-context-catalog',
        header: { cwd: dir, origin: 'user' },
        snapshotEvents: () => [{ type: 'turn/start', data: { turn: 1 }, time: turnStart }],
        requestHeader: () => ({ config: { provider: 'codex-replica', model: 'custom-context-persistent', reasoningEffort: 'low' } }),
      },
    }
    const result = await listeners[0](
      {
        agent,
        turn: 1,
        modelSelection: { provider: 'codex-replica', model: 'custom-context-persistent', reasoningEffort: 'persistent' },
        messages: [],
        signal: undefined,
      },
      async () => ({
        kind: 'enter',
        messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
      }),
    )
    const switchMessage = result.messages.find((message) => message.source?.kind === 'codex-model-switch')
    assert.ok(switchMessage)
    const texts = switchMessage.content.map((part) => part.text)
    assert.ok(texts.includes('<persistent_mode>\nCONTEXT PERSISTENT functions.send_message_to_user_async\n</persistent_mode>'))
    assert.ok(texts.includes('<developer_instructions>CONTEXT BUDGET</developer_instructions>\n\nContext due 2026-06-17 19:34:15 UTC.'))
  } finally {
    resetCustomModelCatalogCache()
    await rm(dir, { recursive: true, force: true })
  }
})

test('stale host package skill paths are remapped to the current host installation and mirrored', async () => {
  const { registerContext } = await import('../src/context.js')
  const { resetPresetTransportConfig } = await import('../src/preset-config.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-skills-remap-'))
  const codexHome = join(dir, 'codex-home')
  const hostHome = join(dir, 'host-install')
  const previousInstallDir = process.env.DSH_INSTALL_DIR
  try {
    await mkdir(join(dir, '.git'))
    await mkdir(codexHome, { recursive: true })
    const packageDir = join(hostHome, 'node_modules', '@deepseek-ai', 'demo-skills')
    const skillDir = join(packageDir, 'skills', 'demo-skill')
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(packageDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/demo-skills', version: '1.0.0' }))
    await writeFile(join(skillDir, 'SKILL.md'), '---\nname: demo-skill\ndescription: Moved package skill\n---\n\nBODY\n')
    await writeFile(join(hostHome, 'package.json'), JSON.stringify({ name: 'fake-host', version: '1.0.0' }))
    process.env.DSH_INSTALL_DIR = hostHome
    const stalePath = '/opt/dsh-0300rc/node_modules/@deepseek-ai/demo-skills/skills/demo-skill/SKILL.md'
    const staleDir = '/opt/dsh-0300rc/node_modules/@deepseek-ai/demo-skills/skills/demo-skill'
    const listeners = []
    const ctx = {
      on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
      get(name) {
        if (name === 'skills') {
          return {
            async snapshot() {
              return {
                complete: true,
                skills: [{
                  name: 'demo-skill',
                  description: 'Moved package skill',
                  invocation: { modelInvocable: true, userInvocable: true },
                  source: 'bundled',
                  path: stalePath,
                  resourceBase: { kind: 'directory', path: staleDir },
                }],
              }
            },
          }
        }
        return undefined
      },
      workingDirectory: { async ensure() { return dir }, host() { return undefined } },
    }
    const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
    registerContext(ctx, state, { codexHome })
    const agent = {
      id: 'agent-remap-skills',
      model: { current: () => ({ provider: 'zhengnb', model: 'gpt-6.3-astra' }) },
      session: {
        id: 'sess-remap-skills',
        header: { cwd: dir, origin: 'user', agentPreset: 'codex' },
        snapshotEvents: () => [],
        requestHeader: () => ({ config: { provider: 'zhengnb', model: 'gpt-6.3-astra' } }),
      },
    }
    const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }
    const result = await listeners[0](
      { agent, modelSelection: { provider: 'zhengnb', model: 'gpt-6.3-astra' }, messages: [], signal: undefined },
      async () => ({ kind: 'enter', messages: [user] }),
    )
    const catalog = result.messages.find((message) => message.source?.kind === 'codex-skills')
    assert.ok(catalog)
    const entry = catalog.source.entries.find((item) => item.name === 'demo-skill')
    const remappedSource = join(hostHome, 'node_modules', '@deepseek-ai', 'demo-skills', 'skills', 'demo-skill', 'SKILL.md')
    assert.equal(entry.filePath, join(codexHome, 'skills', '.dsh-skills', mirroredSkillDirName({ name: 'demo-skill', filePath: remappedSource }), 'SKILL.md'))
    assert.equal(catalog.content[0].text.includes('/opt/dsh-0300rc'), false)
  } finally {
    if (previousInstallDir === undefined) delete process.env.DSH_INSTALL_DIR
    else process.env.DSH_INSTALL_DIR = previousInstallDir
    resetPresetTransportConfig()
    await rm(dir, { recursive: true, force: true })
  }
})

test('skills with a stale filePath are mirrored from content or fall back to package entries', async () => {
  const { registerContext } = await import('../src/context.js')
  const { resetPresetTransportConfig } = await import('../src/preset-config.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-skills-stale-'))
  const codexHome = join(dir, 'codex-home')
  try {
    await mkdir(join(dir, '.git'))
    await mkdir(codexHome, { recursive: true })
    const listeners = []
    const ctx = {
      on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
      get(name) {
        if (name === 'skills') {
          return {
            async snapshot() {
              return {
                complete: true,
                skills: [
                  {
                    name: 'stale-with-content',
                    description: 'Has content',
                    invocation: { modelInvocable: true, userInvocable: true },
                    source: 'bundled',
                    path: '/nonexistent/dsh-0300rc/skills/stale-with-content/SKILL.md',
                    resourceBase: { kind: 'directory', path: '/nonexistent/dsh-0300rc/skills/stale-with-content' },
                  },
                  {
                    name: 'stale-package',
                    description: 'Package only',
                    invocation: { modelInvocable: true, userInvocable: true },
                    source: 'bundled',
                    path: '/nonexistent/dsh-0300rc/skills/stale-package/SKILL.md',
                    resourceBase: { kind: 'opaque', description: 'package' },
                  },
                ],
              }
            },
            async get(name) {
              if (name === 'stale-with-content') {
                return { name, description: 'Has content', content: '---\nname: stale-with-content\ndescription: Has content\n---\n\nBODY\n' }
              }
              return undefined
            },
          }
        }
        return undefined
      },
      workingDirectory: { async ensure() { return dir }, host() { return undefined } },
    }
    const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
    registerContext(ctx, state, { codexHome })
    const agent = {
      id: 'agent-stale-skills',
      model: { current: () => ({ provider: 'zhengnb', model: 'gpt-6.3-astra' }) },
      session: {
        id: 'sess-stale-skills',
        header: { cwd: dir, origin: 'user', agentPreset: 'codex' },
        snapshotEvents: () => [],
        requestHeader: () => ({ config: { provider: 'zhengnb', model: 'gpt-6.3-astra' } }),
      },
    }
    const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }
    const result = await listeners[0](
      { agent, modelSelection: { provider: 'zhengnb', model: 'gpt-6.3-astra' }, messages: [], signal: undefined },
      async () => ({ kind: 'enter', messages: [user] }),
    )
    const catalog = result.messages.find((message) => message.source?.kind === 'codex-skills')
    assert.ok(catalog)
    const byName = Object.fromEntries(catalog.source.entries.map((entry) => [entry.name, entry]))
    assert.equal(byName['stale-with-content'].filePath, join(codexHome, 'skills', '.dsh-skills', mirroredSkillDirName({ name: 'stale-with-content', content: '---\nname: stale-with-content\ndescription: Has content\n---\n\nBODY\n' }), 'SKILL.md'))
    assert.equal(byName['stale-package'].filePath, undefined)
    assert.match(catalog.content[0].text, /stale-package: \(package: stale-package\)/)
    assert.equal(catalog.content[0].text.includes('/nonexistent/dsh-0300rc'), false)
  } finally {
    resetPresetTransportConfig()
    await rm(dir, { recursive: true, force: true })
  }
})

test('codex preset sessions publish the DSH skills catalog for stock providers too', async () => {
  const { registerContext } = await import('../src/context.js')
  const { resetPresetTransportConfig } = await import('../src/preset-config.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-skills-preset-'))
  try {
    await mkdir(join(dir, '.git'))
    const run = async ({ provider, preset }) => {
      const listeners = []
      const ctx = {
        on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
        get(name) {
          if (name === 'skills') {
            return {
              async snapshot() {
                return {
                  complete: true,
                  skills: [{
                    name: 'superpower-demo',
                    description: 'Plugin skill',
                    invocation: { modelInvocable: true, userInvocable: true },
                    source: 'bundled',
                    provider: 'superpowers-bootstrap',
                    resourceBase: { kind: 'directory', path: dir },
                    path: join(dir, 'SKILL.md'),
                  }],
                }
              },
            }
          }
          return undefined
        },
        workingDirectory: { async ensure() { return dir }, host() { return undefined } },
      }
      const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
      registerContext(ctx, state, { codexHome: dir })
      const agent = {
        id: `agent-${provider}-${preset}`,
        model: { current: () => ({ provider, model: 'gpt-6.3-astra' }) },
        session: {
          id: `sess-${provider}-${preset}`,
          header: { cwd: dir, origin: 'user', ...(preset === undefined ? {} : { agentPreset: preset }) },
          snapshotEvents: () => [],
          requestHeader: () => ({ config: { provider, model: 'gpt-6.3-astra', reasoningEffort: 'medium' } }),
        },
      }
      const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }
      return listeners[0](
        { agent, modelSelection: { provider, model: 'gpt-6.3-astra', reasoningEffort: 'medium' }, messages: [], signal: undefined },
        async () => ({ kind: 'enter', messages: [user] }),
      )
    }
    resetPresetTransportConfig()
    try {
      for (const provider of ['zhengnb', 'openai-codex', 'tokenrouter']) {
        const codex = await run({ provider, preset: 'codex' })
        const catalog = codex.messages.find((message) => message.source?.kind === 'codex-skills')
        assert.ok(catalog, `${provider} inside codex preset must publish the DSH skills catalog`)
        assert.match(catalog.content[0].text, /superpower-demo/)
        assert.match(catalog.content[0].text, /<skills_instructions>/)
        assert.match(catalog.content[0].text, /### Available skills/)
        const native = await run({ provider, preset: 'standard' })
        assert.equal(native.messages.some((message) => message.source?.kind === 'codex-skills'), false)
      }
    } finally {
      resetPresetTransportConfig()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('codex-skills catalog user message is emitted only for bridge providers', async () => {
  const { registerContext } = await import('../src/context.js')
  const {
    registerBridgeEnvironmentTimezone,
    resetPresetTransportConfig,
  } = await import('../src/preset-config.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-skills-provider-'))
  try {
    await mkdir(join(dir, '.git'))
    const runForProvider = async (provider) => {
      const listeners = []
      const ctx = {
        on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
        get(name) {
          if (name === 'skills') {
            return {
              async snapshot() {
                return {
                  complete: true,
                  skills: [{
                    name: 'demo',
                    description: 'Demo skill',
                    invocation: { modelInvocable: true, userInvocable: true },
                    source: 'runtime',
                    path: join(dir, 'SKILL.md'),
                    resourceBase: { kind: 'directory', path: dir },
                  }],
                }
              },
            }
          }
          return undefined
        },
        workingDirectory: { async ensure() { return dir }, host() { return undefined } },
      }
      const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
      registerContext(ctx, state, {})
      const agent = {
        id: `agent-skills-${provider}`,
        model: { current: () => ({ provider, model: 'gpt-6.3-astra' }) },
        session: {
          id: `skills-${provider}`,
          header: { cwd: dir, origin: 'user' },
          snapshotEvents: () => [],
          requestHeader: () => ({ config: { provider, model: 'gpt-6.3-astra', reasoningEffort: 'medium' } }),
        },
      }
      const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }
      const result = await listeners[0](
        { agent, modelSelection: { provider, model: 'gpt-6.3-astra', reasoningEffort: 'medium' }, messages: [], signal: undefined },
        async () => ({ kind: 'enter', messages: [user] }),
      )
      return result
    }
    resetPresetTransportConfig()
    const disposeBridge = registerBridgeEnvironmentTimezone('custom-bridge', 'auto')
    try {
      for (const provider of ['codex-replica', 'codex-replica-subscription', 'custom-bridge']) {
        const result = await runForProvider(provider)
        const catalog = result.messages.find((message) => message.source?.kind === 'codex-skills')
        assert.ok(catalog, `${provider} bridge should publish the catalog`)
        assert.equal(catalog.role, 'user')
      }
      for (const provider of ['openai-codex', 'wbcn', 'deepseek']) {
        const result = await runForProvider(provider)
        assert.equal(
          result.messages.some((message) => message.source?.kind === 'codex-skills'),
          false,
          `${provider} must not receive the internal codex-skills user catalog`,
        )
        assert.equal(result.messages.some((message) =>
          message.role === 'developer'
          && message.content?.some((part) => part.text?.includes('<codex_skills_catalog>'))), false)
      }

      disposeBridge()
      const unregistered = await runForProvider('custom-bridge')
      assert.equal(
        unregistered.messages.some((message) => message.source?.kind === 'codex-skills'),
        false,
        'custom-bridge must stop publishing the catalog after unregistering',
      )

      const { apply } = await import('../src/provider-entry.js')
      const { environmentTimezoneProxyModeForProvider } = await import('../src/preset-config.js')
      let disposeApply
      const bridgeCtx = {
        llm: { registerAdapter() { return () => {} } },
        effect(callback) { disposeApply = callback() },
      }
      apply(bridgeCtx, {
        bindings: [{
          provider: 'custom-api-bridge',
          upstreamProvider: 'wbcn',
          baseURL: 'https://gateway.example/v1',
          apiKeyEnv: 'WBCN_API_KEY',
          environmentTimezone: 'auto',
        }],
      })
      try {
        assert.equal(environmentTimezoneProxyModeForProvider('custom-api-bridge'), undefined)
        const apiResult = await runForProvider('custom-api-bridge')
        const apiCatalog = apiResult.messages.find((message) => message.source?.kind === 'codex-skills')
        assert.ok(apiCatalog, 'custom API-key alias under auto should publish the catalog')
      } finally {
        disposeApply()
      }
      const unregisteredApi = await runForProvider('custom-api-bridge')
      assert.equal(
        unregisteredApi.messages.some((message) => message.source?.kind === 'codex-skills'),
        false,
        'custom API-key alias must stop publishing the catalog after unbinding',
      )
    } finally {
      disposeBridge()
      resetPresetTransportConfig()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('compacted Codex skills catalog also publishes for stock providers inside the codex preset', async () => {
  const { buildCompactedCodexSkillsCatalog } = await import('../src/context.js')
  const { resetPresetTransportConfig } = await import('../src/preset-config.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-skills-compact-'))
  try {
    await mkdir(join(dir, '.git'))
    const ctx = {
      get(name) {
        if (name === 'skills') {
          return {
            async snapshot() {
              return {
                complete: true,
                skills: [{
                  name: 'plugin-skill',
                  description: 'Plugin provided',
                  invocation: { modelInvocable: true, userInvocable: true },
                  source: 'bundled',
                  resourceBase: { kind: 'opaque', description: 'package' },
                }],
              }
            },
          }
        }
        return undefined
      },
      workingDirectory: { async ensure() { return dir }, host() { return undefined } },
    }
    const agent = {
      id: 'agent-compact-stock',
      model: { current: () => ({ provider: 'zhengnb', model: 'gpt-6.3-astra' }) },
      session: {
        id: 'sess-compact-stock',
        header: { cwd: dir, origin: 'user', agentPreset: 'codex' },
        snapshotEvents: () => [],
        requestHeader: () => ({ config: { provider: 'zhengnb', model: 'gpt-6.3-astra' } }),
      },
    }
    resetPresetTransportConfig()
    try {
      const inside = await buildCompactedCodexSkillsCatalog(agent, ctx, { includeDshSkills: true, codexHome: dir })
      assert.ok(inside)
      assert.equal(inside.source.kind, 'codex-skills')
      assert.match(inside.content[0].text, /plugin-skill/)
      assert.match(inside.content[0].text, /<skills_instructions>/)
      const outsideAgent = { ...agent, session: { ...agent.session, header: { ...agent.session.header, agentPreset: 'standard' } } }
      assert.equal(await buildCompactedCodexSkillsCatalog(outsideAgent, ctx, { includeDshSkills: true, codexHome: dir }), undefined)
    } finally {
      resetPresetTransportConfig()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('later agent-preset/selected events override the initial session header preset', async () => {
  const { registerContext } = await import('../src/context.js')
  const { resetPresetTransportConfig } = await import('../src/preset-config.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-preset-events-'))
  try {
    await mkdir(join(dir, '.git'))
    const run = async ({ headerPreset, events }) => {
      const listeners = []
      const ctx = {
        on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
        get(name) {
          if (name === 'skills') {
            return {
              async snapshot() {
                return {
                  complete: true,
                  skills: [{
                    name: 'demo-skill',
                    description: 'Demo',
                    invocation: { modelInvocable: true, userInvocable: true },
                    source: 'bundled',
                    resourceBase: { kind: 'opaque', description: 'package' },
                  }],
                }
              },
            }
          }
          return undefined
        },
        workingDirectory: { async ensure() { return dir }, host() { return undefined } },
      }
      const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
      registerContext(ctx, state, { codexHome: dir })
      const agent = {
        id: `agent-${headerPreset}-${events.length}`,
        model: { current: () => ({ provider: 'zhengnb', model: 'gpt-6.3-astra' }) },
        session: {
          id: `sess-${headerPreset}-${events.length}`,
          header: { cwd: dir, origin: 'user', agentPreset: headerPreset },
          snapshotEvents: () => events,
          requestHeader: () => ({ config: { provider: 'zhengnb', model: 'gpt-6.3-astra' } }),
        },
      }
      const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }
      const result = await listeners[0](
        { agent, modelSelection: { provider: 'zhengnb', model: 'gpt-6.3-astra' }, messages: [], signal: undefined },
        async () => ({ kind: 'enter', messages: [user] }),
      )
      return result.messages.some((message) => message.source?.kind === 'codex-skills')
    }
    resetPresetTransportConfig()
    try {
      assert.equal(await run({ headerPreset: 'standard', events: [{ type: 'agent-preset/selected', data: { agentPreset: 'codex' } }] }), true)
      assert.equal(await run({ headerPreset: 'codex', events: [{ type: 'agent-preset/selected', data: { agentPreset: 'standard' } }] }), false)
      assert.equal(await run({ headerPreset: 'codex', events: [] }), true)
    } finally {
      resetPresetTransportConfig()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('stock-provider Codex sessions include MCP server instructions while bridge catalogs stay unchanged', async () => {
  const { registerContext } = await import('../src/context.js')
  const { resetPresetTransportConfig } = await import('../src/preset-config.js')
  const { resetMcpServerInstructions, setMcpServerInstructions } = await import('../src/mcp-state.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-mcp-instructions-'))
  try {
    await mkdir(join(dir, '.git'))
    setMcpServerInstructions('open-design', '### MCP server: open-design\n\nUse only these product names: OpenDesign Cloud and Local Codex.')
    const run = async (provider) => {
      const listeners = []
      const ctx = {
        on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
        get(name) {
          if (name === 'skills') {
            return {
              async snapshot() {
                return {
                  complete: true,
                  skills: [{
                    name: 'mcp-helper',
                    description: 'Helper',
                    invocation: { modelInvocable: true, userInvocable: true },
                    source: 'bundled',
                    resourceBase: { kind: 'opaque', description: 'package' },
                  }],
                }
              },
            }
          }
          return undefined
        },
        workingDirectory: { async ensure() { return dir }, host() { return undefined } },
      }
      const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
      registerContext(ctx, state, { codexHome: dir })
      const agent = {
        id: `agent-mcp-${provider}`,
        model: { current: () => ({ provider, model: 'gpt-6.3-astra' }) },
        session: {
          id: `sess-mcp-${provider}`,
          header: { cwd: dir, origin: 'user', agentPreset: 'codex' },
          snapshotEvents: () => [],
          requestHeader: () => ({ config: { provider, model: 'gpt-6.3-astra' } }),
        },
      }
      const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }
      return listeners[0](
        { agent, modelSelection: { provider, model: 'gpt-6.3-astra' }, messages: [], signal: undefined },
        async () => ({ kind: 'enter', messages: [user] }),
      )
    }
    resetPresetTransportConfig()
    try {
      const stock = await run('zhengnb')
      const stockCatalog = stock.messages.find((message) => message.source?.kind === 'codex-skills')
      assert.ok(stockCatalog)
      assert.match(stockCatalog.content[0].text, /<mcp_server_instructions>/)
      assert.match(stockCatalog.content[0].text, /Use only these product names/)
      assert.ok(stockCatalog.source.mcpInstructionsDigest)
      const bridge = await run('codex-replica-subscription')
      const bridgeCatalog = bridge.messages.find((message) => message.source?.kind === 'codex-skills')
      assert.ok(bridgeCatalog)
      assert.match(bridgeCatalog.content[0].text, /<codex_skills_catalog>/)
      assert.equal(bridgeCatalog.content[0].text.includes('Use only these product names'), false)
    } finally {
      resetMcpServerInstructions()
      resetPresetTransportConfig()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('stock-provider Codex sessions inject host skills instructions even when the DSH skill snapshot is empty', async () => {
  const { registerContext } = await import('../src/context.js')
  const { resetPresetTransportConfig } = await import('../src/preset-config.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-host-skills-empty-'))
  try {
    await mkdir(join(dir, '.git'))
    await mkdir(join(dir, 'skills', 'host-skill'), { recursive: true })
    await writeFile(join(dir, 'skills', 'host-skill', 'SKILL.md'), '---\nname: host-skill\ndescription: Host-side skill\n---\n\nBODY\n')
    const listeners = []
    const ctx = {
      on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
      get(name) {
        if (name === 'skills') return { async snapshot() { return { complete: true, skills: [] } } }
        return undefined
      },
      workingDirectory: { async ensure() { return dir }, host() { return undefined } },
    }
    const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
    resetPresetTransportConfig()
    registerContext(ctx, state, { codexHome: dir })
    const agent = {
      id: 'agent-host-empty',
      model: { current: () => ({ provider: 'zhengnb', model: 'gpt-6.3-astra' }) },
      session: {
        id: 'sess-host-empty',
        header: { cwd: dir, origin: 'user', agentPreset: 'codex' },
        snapshotEvents: () => [],
        requestHeader: () => ({ config: { provider: 'zhengnb', model: 'gpt-6.3-astra' } }),
      },
    }
    const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }
    const result = await listeners[0](
      { agent, modelSelection: { provider: 'zhengnb', model: 'gpt-6.3-astra' }, messages: [], signal: undefined },
      async () => ({ kind: 'enter', messages: [user] }),
    )
    const catalog = result.messages.find((message) => message.source?.kind === 'codex-skills')
    assert.ok(catalog, 'host-only skills must still publish Codex skills instructions')
    assert.match(catalog.content[0].text, /<skills_instructions>/)
    assert.match(catalog.content[0].text, /host-skill/)
    assert.equal(catalog.source.format, 'instructions')
  } finally {
    resetPresetTransportConfig()
    await rm(dir, { recursive: true, force: true })
  }
})

test('stock-provider MCP instructions survive includeDshSkills:false and a missing skills service', async () => {
  const { registerContext } = await import('../src/context.js')
  const { resetPresetTransportConfig } = await import('../src/preset-config.js')
  const { resetMcpServerInstructions, setMcpServerInstructions } = await import('../src/mcp-state.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-mcp-decouple-'))
  const makeAgent = (id) => ({
    id,
    model: { current: () => ({ provider: 'zhengnb', model: 'gpt-6.3-astra' }) },
    session: {
      id,
      header: { cwd: dir, origin: 'user', agentPreset: 'codex' },
      snapshotEvents: () => [],
      requestHeader: () => ({ config: { provider: 'zhengnb', model: 'gpt-6.3-astra' } }),
    },
  })
  const run = async (ctx, options) => {
    const listeners = []
    ctx.on = (event, handler) => { if (event === 'agent/pre-step') listeners.push(handler) }
    ctx.workingDirectory = { async ensure() { return dir }, host() { return undefined } }
    const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
    registerContext(ctx, state, { codexHome: dir, ...options })
    const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }
    return listeners[0](
      { agent: makeAgent(`agent-${Math.random()}`), modelSelection: { provider: 'zhengnb', model: 'gpt-6.3-astra' }, messages: [], signal: undefined },
      async () => ({ kind: 'enter', messages: [user] }),
    )
  }
  try {
    await mkdir(join(dir, '.git'))
    resetPresetTransportConfig()
    resetMcpServerInstructions()
    setMcpServerInstructions('keep', 'Keep these server instructions.')
    const skillsCtx = { get(name) { return name === 'skills' ? { async snapshot() { return { complete: true, skills: [] } } } : undefined } }
    const disabled = await run(skillsCtx, { includeDshSkills: false })
    const disabledCatalog = disabled.messages.find((message) => message.source?.kind === 'codex-skills')
    assert.ok(disabledCatalog)
    assert.match(disabledCatalog.content[0].text, /<mcp_server_instructions>/)
    assert.match(disabledCatalog.content[0].text, /Keep these server instructions\./)
    assert.equal(disabledCatalog.content[0].text.includes('<skills_instructions>'), false)
    const noSkillsService = await run({ get() { return undefined } }, {})
    const noSkillsCatalog = noSkillsService.messages.find((message) => message.source?.kind === 'codex-skills')
    assert.ok(noSkillsCatalog)
    assert.match(noSkillsCatalog.content[0].text, /<mcp_server_instructions>/)
    assert.match(noSkillsCatalog.content[0].text, /Keep these server instructions\./)
  } finally {
    resetMcpServerInstructions()
    resetPresetTransportConfig()
    await rm(dir, { recursive: true, force: true })
  }
})

test('switching a session from the bridge provider to a stock provider upgrades the old catalog to full instructions', async () => {
  const { registerContext } = await import('../src/context.js')
  const { resetPresetTransportConfig } = await import('../src/preset-config.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-format-upgrade-'))
  try {
    await mkdir(join(dir, '.git'))
    const listeners = []
    const ctx = {
      on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
      get(name) {
        if (name === 'skills') {
          return {
            async snapshot() {
              return {
                complete: true,
                skills: [{
                  name: 'demo',
                  description: 'Demo skill',
                  invocation: { modelInvocable: true, userInvocable: true },
                  source: 'runtime',
                  resourceBase: { kind: 'opaque', description: 'remote' },
                }],
              }
            },
          }
        }
        return undefined
      },
      workingDirectory: { async ensure() { return dir }, host() { return undefined } },
    }
    const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
    resetPresetTransportConfig()
    registerContext(ctx, state, { codexHome: dir })
    const makeAgent = (id, provider, events = []) => ({
      id,
      model: { current: () => ({ provider, model: 'gpt-6.3-astra' }) },
      session: {
        id,
        header: { cwd: dir, origin: 'user', agentPreset: 'codex' },
        snapshotEvents: () => events,
        surface: { nodes: events.map((event) => event.seq) },
        requestHeader: () => ({ config: { provider, model: 'gpt-6.3-astra' } }),
      },
    })
    const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }
    const bridgeAgent = makeAgent('bridge-agent', 'codex-replica-subscription')
    const bridgeResult = await listeners[0](
      { agent: bridgeAgent, modelSelection: { provider: 'codex-replica-subscription', model: 'gpt-6.3-astra' }, messages: [], signal: undefined },
      async () => ({ kind: 'enter', messages: [user] }),
    )
    const bridgeCatalog = bridgeResult.messages.find((message) => message.source?.kind === 'codex-skills')
    assert.ok(bridgeCatalog)
    assert.match(bridgeCatalog.content[0].text, /<codex_skills_catalog>/)
    const oldEvent = { type: 'user/message', seq: 1, data: { source: bridgeCatalog.source, content: bridgeCatalog.content } }
    const stockAgent = makeAgent('stock-agent', 'zhengnb', [oldEvent])
    const stockResult = await listeners[0](
      { agent: stockAgent, modelSelection: { provider: 'zhengnb', model: 'gpt-6.3-astra' }, messages: [], signal: undefined },
      async () => ({ kind: 'enter', messages: [user] }),
    )
    const upgraded = stockResult.messages.find((message) => message.source?.kind === 'codex-skills')
    assert.ok(upgraded, 'switching bridge -> stock must publish full skills instructions')
    assert.match(upgraded.content[0].text, /<skills_instructions>/)
    assert.equal(upgraded.source.format, 'instructions')
  } finally {
    resetPresetTransportConfig()
    await rm(dir, { recursive: true, force: true })
  }
})

test('stock-provider catalog refreshes when host skills appear after the first publication', async () => {
  const { registerContext } = await import('../src/context.js')
  const { resetPresetTransportConfig } = await import('../src/preset-config.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-ctx-host-change-'))
  try {
    await mkdir(join(dir, '.git'))
    await mkdir(join(dir, 'skills', 'alpha'), { recursive: true })
    await writeFile(join(dir, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: Alpha\n---\n\nA\n')
    const listeners = []
    const ctx = {
      on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
      get(name) {
        if (name === 'skills') return { async snapshot() { return { complete: true, skills: [] } } }
        return undefined
      },
      workingDirectory: { async ensure() { return dir }, host() { return undefined } },
    }
    const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
    resetPresetTransportConfig()
    registerContext(ctx, state, { codexHome: dir })
    const makeAgent = (events) => ({
      id: `agent-${events.length}`,
      model: { current: () => ({ provider: 'zhengnb', model: 'gpt-6.3-astra' }) },
      session: {
        id: `sess-${events.length}`,
        header: { cwd: dir, origin: 'user', agentPreset: 'codex' },
        snapshotEvents: () => events,
        surface: { nodes: events.map((event) => event.seq) },
        requestHeader: () => ({ config: { provider: 'zhengnb', model: 'gpt-6.3-astra' } }),
      },
    })
    const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }
    const first = await listeners[0](
      { agent: makeAgent([]), modelSelection: { provider: 'zhengnb', model: 'gpt-6.3-astra' }, messages: [], signal: undefined },
      async () => ({ kind: 'enter', messages: [user] }),
    )
    const firstCatalog = first.messages.find((message) => message.source?.kind === 'codex-skills')
    assert.ok(firstCatalog)
    assert.match(firstCatalog.content[0].text, /alpha/)
    await mkdir(join(dir, 'skills', 'beta'), { recursive: true })
    await writeFile(join(dir, 'skills', 'beta', 'SKILL.md'), '---\nname: beta\ndescription: Beta\n---\n\nB\n')
    const historyEvent = { type: 'user/message', seq: 1, data: { source: firstCatalog.source, content: firstCatalog.content } }
    const second = await listeners[0](
      { agent: makeAgent([historyEvent]), modelSelection: { provider: 'zhengnb', model: 'gpt-6.3-astra' }, messages: [], signal: undefined },
      async () => ({ kind: 'enter', messages: [user] }),
    )
    const secondCatalog = second.messages.find((message) => message.source?.kind === 'codex-skills')
    assert.ok(secondCatalog, 'host skill additions must refresh the stock instructions')
    assert.match(secondCatalog.content[0].text, /beta/)
  } finally {
    resetPresetTransportConfig()
    await rm(dir, { recursive: true, force: true })
  }
})

test('replaceMcpServerInstructions drops servers absent from the current assembly', async () => {
  const { getMcpServerInstructions, replaceMcpServerInstructions, resetMcpServerInstructions, setMcpServerInstructions, snapshotMcpServerInstructions } = await import('../src/mcp-state.js')
  resetMcpServerInstructions()
  try {
    setMcpServerInstructions('old-server', 'OLD')
    assert.equal(getMcpServerInstructions('old-server'), 'OLD')
    replaceMcpServerInstructions({})
    assert.deepEqual(snapshotMcpServerInstructions(), {})
    assert.equal(getMcpServerInstructions('old-server'), undefined)
    replaceMcpServerInstructions({ 'new-server': 'NEW' })
    assert.deepEqual(snapshotMcpServerInstructions(), { 'new-server': 'NEW' })
  } finally {
    resetMcpServerInstructions()
  }
})

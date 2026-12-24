import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  discoverHooks,
  loadHooksConfig,
  registerHooks,
} from '../src/hooks.js'
import { apply as applyCompaction } from '../src/compaction-entry.js'
import { registerTools } from '../src/tools.js'
import { createCodexResponsesAdapter } from '../src/responses-transport.js'
import {
  getPresetTransportConfig,
  resetPresetTransportConfig,
  setPresetTransportConfig,
} from '../src/preset-config.js'
import { apply as applyHostPlugin } from '../index.js'
import { resetTokenBudgetRuntime, setTokenBudgetRuntimeConfig } from '../src/token-budget-runtime.js'
import { isolatedTestEnv } from './helpers/isolated-env.js'

globalThis.fetch = async () => {
  throw new Error('network disabled in hook-policy tests')
}

const markerCommand = (marker, output = '{}') =>
  `printf x >> ${JSON.stringify(marker)}; printf ${JSON.stringify(output)}`

const hitCount = (path) => {
  if (!existsSync(path)) return 0
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).length
}

const contextOutput = (event, text) => JSON.stringify({
  hookSpecificOutput: { hookEventName: event, additionalContext: text },
})

function hooksFor(marker, events, output = '{}') {
  return Object.fromEntries(events.map((event) => [
    event,
    [{ hooks: [{ type: 'command', command: markerCommand(marker, output) }] }],
  ]))
}

async function makeFixture(name, hooks) {
  const dir = await mkdtemp(join(isolatedTestEnv.temp, name))
  const home = join(dir, 'codex-home')
  await mkdir(home, { recursive: true })
  const marker = join(dir, 'marker.log')
  const previous = process.env.CODEX_HOME
  process.env.CODEX_HOME = home
  const resolvedHooks = typeof hooks === 'function' ? hooks(marker) : hooks
  await writeFile(join(home, 'hooks.json'), JSON.stringify({ hooks: resolvedHooks }), 'utf8')
  return {
    dir,
    home,
    marker,
    async cleanup() {
      if (previous === undefined) delete process.env.CODEX_HOME
      else process.env.CODEX_HOME = previous
      resetPresetTransportConfig()
      resetTokenBudgetRuntime()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

function makeHostContext(cwd) {
  const listeners = new Map()
  const tools = new Map()
  const services = {
    subagents: {
      async startActivation(spec) {
        return {
          childId: spec.childId ?? 'child-1',
          name: 'agent-1',
          result: new Promise(() => {}),
          async dispose() {},
        }
      },
    },
    agents: { get() { return undefined }, list() { return [] } },
    sessions: { get() { return undefined } },
    workingDirectory: { async ensure() { return cwd } },
  }
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
      getAll() { return [...tools.values()] },
    },
    effect(callback) { return callback() },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(handler)
      return () => {}
    },
    get(name) {
      if (name in services) return services[name]
      return undefined
    },
    workingDirectory: services.workingDirectory,
  }
  return { ctx, listeners, tools }
}

function parentAgent(cwd) {
  return {
    id: 'parent-agent',
    model: { current: () => ({ provider: 'codex-replica', model: 'gpt-5.5' }) },
    session: {
      id: 'parent-session',
      header: { id: 'parent-session', cwd, origin: 'user' },
      snapshotEvents: () => [],
      requestHeader: () => ({ config: { provider: 'codex-replica', model: 'gpt-5.5' } }),
    },
    inject() {},
    steer() {},
  }
}

async function runSpawnAgent(tools, cwd) {
  const spawn = tools.get('spawn_agent')
  assert.ok(spawn, 'spawn_agent must be registered')
  const output = await spawn.execute({ message: 'do work' }, {
    agent: parentAgent(cwd),
    signal: undefined,
  })
  return JSON.parse(output)
}

function makeCompactionHarness(cwd) {
  const events = []
  const listeners = new Map()
  let originalCalls = 0
  const engine = {
    async compactIfNeeded(agent, trigger, signal) {
      return this.compactRegion('s1', 'e1', agent, signal)
    },
    async compactRegion() {
      originalCalls += 1
      return { shadowedSeqs: ['s1'] }
    },
    async compactNow() {
      originalCalls += 1
      return { shadowedSeqs: ['s1'] }
    },
  }
  const ctx = {
    compaction: engine,
    on(event, handler) { listeners.set(event, handler) },
    effect(fn) { fn() },
    get(name) {
      if (name === 'compaction') return engine
      return undefined
    },
    workingDirectory: { async ensure() { return cwd } },
  }
  const session = {
    id: 'compact-session',
    header: { id: 'compact-session', cwd, origin: 'user' },
    snapshotEvents: () => events,
    surface: { nodes: [] },
    eventAt: () => undefined,
    requestHeader: () => ({ config: { provider: 'codex-replica', model: 'gpt-5.5' } }),
    append(type, data, options = {}) {
      const event = { type, data, seq: events.length, ...options }
      events.push(event)
      return event
    },
  }
  const agent = {
    id: 'compact-agent',
    model: { current: () => ({ provider: 'codex-replica', model: 'gpt-5.5' }) },
    session,
    inject() {},
    steer() {},
  }
  applyCompaction(ctx, {})
  return {
    engine,
    agent,
    events,
    originalCalls: () => originalCalls,
  }
}

async function driveAutoCompaction(cwd) {
  const harness = makeCompactionHarness(cwd)
  await harness.engine.compactIfNeeded(harness.agent, 'pressure', new AbortController().signal)
  return harness
}

async function driveManualCompaction(cwd) {
  const harness = makeCompactionHarness(cwd)
  await harness.engine.compactNow(harness.agent, new AbortController().signal)
  return harness
}

async function driveBudgetCompaction(cwd) {
  setTokenBudgetRuntimeConfig({ enabled: true })
  const harness = makeCompactionHarness(cwd)
  await harness.engine.compactNow(harness.agent, new AbortController().signal)
  return harness
}

function sseResponse(text = 'ok') {
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, delta: text },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: { type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text }] },
    },
    {
      type: 'response.completed',
      response: {
        id: 'resp_hook_policy',
        status: 'completed',
        output: [],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ]
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function makeModelSession(id, cwd) {
  return {
    id,
    header: { id, origin: 'user', cwd },
    requestHeader: () => undefined,
    requestContext: () => undefined,
    snapshotEvents: () => [],
    deriveMessages: () => [],
    toolHistory: () => [],
    surface: { contentGeneration: 0, nodes: [], replaceGeneration: 0 },
    append() { return { seq: 0 } },
  }
}

function makeModelCtx(sessions, cwd) {
  return {
    on() {},
    get(name) {
      if (name === 'sessions') return { get: (id) => sessions.get(String(id)) }
      if (name === 'workingDirectory') return { async ensure() { return cwd } }
      return undefined
    },
    llm: {
      async listModels() { return [] },
      async resolveModelInfo(provider, model) {
        return {
          provider,
          id: model,
          name: model,
          context: { contextWindow: 999 },
          inputModalities: ['text'],
          reasoning: { efforts: [{ id: 'turbo', name: 'Turbo' }], defaultEffort: 'turbo' },
        }
      },
    },
  }
}

async function runModelObservation(cwd, bindingConfig, sessionId = 'hook-model-session') {
  const sessions = new Map([[sessionId, makeModelSession(sessionId, cwd)]])
  const adapter = createCodexResponsesAdapter(makeModelCtx(sessions, cwd), {
    auth: 'subscription',
    provider: 'route',
    upstreamProvider: 'openai-codex',
    baseURL: 'https://chatgpt.com/backend-api',
    skillsInstructions: false,
    toolsContext: false,
    __subscriptionAuth: { access: 'fixture-access', accountId: 'fixture-account' },
    __proxy: new URL('http://127.0.0.1:27891'),
    __fetch: async () => sseResponse(),
    ...bindingConfig,
  })
  for await (const _chunk of adapter.stream({
    model: 'gpt-5.5',
    sessionId,
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }],
  })) {
    // drain
  }
}

test('discoverHooks denies untrusted user hooks by default but preserves explicit bypass and trusted hashes', async () => {
  const fixture = await makeFixture('hook-policy-discover-', (marker) => hooksFor(
    marker,
    ['SessionStart'],
    contextOutput('SessionStart', 'TRUSTED-CTX'),
  ))
  try {
    const discovered = discoverHooks(fixture.dir)
    assert.equal(discovered.hooks.length, 1)
    assert.equal(discovered.hooks[0].allowed, false)
    assert.equal(discovered.hooks[0].trustStatus, 'untrusted')
    assert.deepEqual(loadHooksConfig(fixture.dir), {})
    assert.deepEqual(loadHooksConfig(fixture.dir, { bypassHookTrust: 'true' }), {})
    assert.equal(existsSync(fixture.marker), false)

    const entry = discovered.hooks[0].hook
    const trusted = loadHooksConfig(fixture.dir, {
      hookStates: { [entry.key]: { trustedHash: entry.hash } },
    })
    assert.equal(trusted.SessionStart?.[0]?.hooks?.[0]?.command, entry.command)
    assert.deepEqual(loadHooksConfig(fixture.dir, {
      hookStates: { [entry.key]: { enabled: false, trustedHash: entry.hash } },
    }), {})

    const bypassed = loadHooksConfig(fixture.dir, { bypassHookTrust: true })
    assert.equal(bypassed.SessionStart?.[0]?.hooks?.[0]?.command, entry.command)

    const previousEnv = process.env.CODEX_REPLICA_BYPASS_HOOK_TRUST
    process.env.CODEX_REPLICA_BYPASS_HOOK_TRUST = '1'
    try {
      assert.equal(discoverHooks(fixture.dir).hooks[0].allowed, true)
    } finally {
      if (previousEnv === undefined) delete process.env.CODEX_REPLICA_BYPASS_HOOK_TRUST
      else process.env.CODEX_REPLICA_BYPASS_HOOK_TRUST = previousEnv
    }
  } finally {
    await fixture.cleanup()
  }
})

test('registerHooks denies untrusted hooks by default and runs them only with explicit trust or a trusted hash', async () => {
  const fixture = await makeFixture('hook-policy-register-', (marker) => hooksFor(
    marker,
    ['SessionStart'],
    contextOutput('SessionStart', 'REGISTER-CTX'),
  ))
  try {
    const run = async (options, id) => {
      const listeners = new Map()
      const ctx = {
        on(event, handler) { listeners.set(event, handler) },
        workingDirectory: { async ensure() { return fixture.dir } },
        get() { return undefined },
      }
      registerHooks(ctx, { model: 'gpt-5.5', hookOutputDir: join(fixture.dir, 'outputs'), ...options })
      const injected = []
      const agent = {
        id,
        session: { id, header: { id, cwd: fixture.dir }, snapshotEvents: () => [] },
        inject(message) { injected.push(message) },
      }
      await listeners.get('agent/created')({ agent, source: 'startup', signal: undefined })
      return injected
    }
    assert.deepEqual(await run({}, 'untrusted-agent'), [])

    const injectedByBypass = await run({ bypassHookTrust: true }, 'bypass-agent')
    assert.equal(injectedByBypass.length, 1)
    assert.equal(injectedByBypass[0].content[0].text, 'REGISTER-CTX')

    const entry = discoverHooks(fixture.dir).hooks[0].hook
    const injectedByHash = await run({
      hookStates: { [entry.key]: { trustedHash: entry.hash } },
    }, 'hash-agent')
    assert.equal(injectedByHash.length, 1)
    assert.equal(injectedByHash[0].content[0].text, 'REGISTER-CTX')

    const injectedByDeniedState = await run({
      bypassHookTrust: 'true',
    }, 'string-bypass-agent')
    assert.equal(injectedByDeniedState.length, 0)
  } finally {
    await fixture.cleanup()
  }
})

test('preset hooks:false and hooksEnabled:false disable compaction, budget, subagent and model hook paths', async () => {
  const fixture = await makeFixture('hook-policy-disabled-', (marker) => hooksFor(
    marker,
    ['PreCompact', 'PostCompact', 'SubagentStart', 'PreModelRequest', 'PostModelRequest'],
  ))
  try {
    for (const presetConfig of [
      { hooks: false, hooksEnabled: true, hooksBypassTrust: true },
      { hooks: true, hooksEnabled: false, hooksBypassTrust: true },
    ]) {
      resetPresetTransportConfig()
      const host = makeHostContext(fixture.dir)
      await applyHostPlugin(host.ctx, {
        codexHome: fixture.home,
        ...presetConfig,
      })
      assert.equal(getPresetTransportConfig().hooksEnabled, false)
      assert.equal(getPresetTransportConfig().hooksBypassTrust, true)

      await runSpawnAgent(host.tools, fixture.dir)
      assert.equal(existsSync(fixture.marker), false, `SubagentStart ran for ${JSON.stringify(presetConfig)}`)

      for (const drive of [driveAutoCompaction, driveManualCompaction, driveBudgetCompaction]) {
        resetTokenBudgetRuntime()
        await drive(fixture.dir)
        assert.equal(existsSync(fixture.marker), false, `compaction hook ran for ${JSON.stringify(presetConfig)}`)
      }

      resetPresetTransportConfig()
      await applyModelObservationDisabledCheck(fixture, presetConfig)
    }
  } finally {
    await fixture.cleanup()
  }

  async function applyModelObservationDisabledCheck(fx, presetConfig) {
    // The adapter reads the preset dynamically; a binding that tries to enable
    // hooks must still be gated by the preset's disabled switches.
    const host = makeHostContext(fx.dir)
    await applyHostPlugin(host.ctx, { codexHome: fx.home, ...presetConfig })
    await runModelObservation(fx.dir, { hooksEnabled: true, hooksBypassTrust: true })
    assert.equal(existsSync(fx.marker), false, `model hook ran for ${JSON.stringify(presetConfig)}`)
  }
})

test('independent compaction entry reads preset trust dynamically for manual, auto and budget compaction', async () => {
  const fixture = await makeFixture('hook-policy-compaction-', (marker) => hooksFor(
    marker,
    ['PreCompact', 'PostCompact'],
  ))
  try {
    resetPresetTransportConfig()
    await driveManualCompaction(fixture.dir)
    assert.equal(existsSync(fixture.marker), false, 'default untrusted manual compaction hook ran')

    resetPresetTransportConfig()
    await driveAutoCompaction(fixture.dir)
    assert.equal(existsSync(fixture.marker), false, 'default untrusted auto compaction hook ran')

    resetPresetTransportConfig()
    await driveBudgetCompaction(fixture.dir)
    assert.equal(existsSync(fixture.marker), false, 'default untrusted budget compaction hook ran')

    for (const [drive, label] of [
      [driveManualCompaction, 'manual'],
      [driveAutoCompaction, 'auto'],
      [driveBudgetCompaction, 'budget'],
    ]) {
      resetPresetTransportConfig()
      resetTokenBudgetRuntime()
      setPresetTransportConfig({ hooksEnabled: true, hooksBypassTrust: true })
      await drive(fixture.dir)
      assert.equal(existsSync(fixture.marker), true, `${label} compaction hook did not inherit preset bypass trust`)
      await rm(fixture.marker, { force: true })
    }

    const entry = discoverHooks(fixture.dir).hooks[0].hook
    resetPresetTransportConfig()
    setPresetTransportConfig({
      hooksEnabled: true,
      hooksBypassTrust: false,
      hookStates: { [entry.key]: { trustedHash: entry.hash } },
    })
    await driveManualCompaction(fixture.dir)
    assert.equal(existsSync(fixture.marker), true, 'manual compaction hook did not inherit trusted hookStates')
  } finally {
    await fixture.cleanup()
  }
})

test('independent compaction entry inherits preset hooksTrustProject for project hook trust', async () => {
  const dir = await mkdtemp(join(isolatedTestEnv.temp, 'hook-policy-compaction-project-'))
  const home = join(dir, 'codex-home')
  const project = join(dir, 'project')
  await mkdir(home, { recursive: true })
  await mkdir(join(project, '.git'), { recursive: true })
  await mkdir(join(project, '.codex'), { recursive: true })
  const marker = join(dir, 'marker.log')
  const previous = process.env.CODEX_HOME
  process.env.CODEX_HOME = home
  try {
    await writeFile(join(project, '.codex', 'hooks.json'), JSON.stringify({
      hooks: hooksFor(marker, ['PreCompact', 'PostCompact']),
    }), 'utf8')
    const projectEntry = discoverHooks(project, {
      bypassHookTrust: true,
      trustProject: true,
    }).hooks.find((entry) => entry.hook.sourcePath === join(project, '.codex', 'hooks.json'))?.hook
    assert.ok(projectEntry, 'project hook must be discoverable with explicit project trust')
    setPresetTransportConfig({
      hooksEnabled: true,
      hooksBypassTrust: false,
      hooksTrustProject: true,
      hookStates: { [projectEntry.key]: { trustedHash: projectEntry.hash } },
    })
    await driveManualCompaction(project)
    assert.equal(existsSync(marker), true, 'compaction hook did not inherit preset project trust')
  } finally {
    resetPresetTransportConfig()
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('runCompactionHook passes explicit catalog and codexHome options to the shadow transcript', async () => {
  const dir = await mkdtemp(join(isolatedTestEnv.temp, 'hook-policy-compact-shadow-'))
  const explicitHome = join(dir, 'explicit-home')
  const presetHome = join(dir, 'preset-home')
  await mkdir(explicitHome, { recursive: true })
  await mkdir(presetHome, { recursive: true })
  const previous = process.env.CODEX_HOME
  process.env.CODEX_HOME = explicitHome
  const log = join(dir, 'hook.jsonl')
  try {
    await writeFile(join(explicitHome, 'hooks.json'), JSON.stringify({
      hooks: {
        PreCompact: [{
          hooks: [{
            type: 'command',
            command: `cat >> ${JSON.stringify(log)}; printf '\\n' >> ${JSON.stringify(log)}; printf '{}'`,
          }],
        }],
      },
    }), 'utf8')
    const catalog = (tag) => ({
      models: [{
        slug: 'gpt-5.5',
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }],
        default_reasoning_level: 'medium',
        model_messages: { instructions_template: `${tag}-COMPACT-PROMPT` },
      }],
    })
    setPresetTransportConfig({
      hooksEnabled: true,
      hooksBypassTrust: false,
      codexHome: presetHome,
      modelCatalogJson: catalog('PRESET'),
    })
    const agent = {
      id: 'shadow-compact-agent',
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-5.5' }) },
      session: {
        id: 'shadow-compact-session',
        header: { id: 'shadow-compact-session', cwd: dir, origin: 'user' },
        snapshotEvents: () => [],
        requestHeader: () => ({ config: { provider: 'codex-replica', model: 'gpt-5.5' } }),
      },
    }
    const { runCompactionHook } = await import('../src/hooks.js')
    await runCompactionHook(agent, 'PreCompact', 'manual', {
      cwd: dir,
      ctx: { get() { return undefined } },
      hookOutputDir: join(dir, 'outputs'),
      bypassHookTrust: true,
      codexHome: explicitHome,
      modelCatalogJson: catalog('EXPLICIT'),
    })
    const payload = JSON.parse((await readFile(log, 'utf8')).trim().split('\n').at(-1))
    assert.ok(payload.transcript_path)
    const transcript = await readFile(payload.transcript_path, 'utf8')
    assert.match(transcript, /EXPLICIT-COMPACT-PROMPT/)
    assert.doesNotMatch(transcript, /PRESET-COMPACT-PROMPT/)
  } finally {
    resetPresetTransportConfig()
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('compaction entry snapshots preset catalog and codexHome at compaction start for Pre and Post shadows', async () => {
  const dir = await mkdtemp(join(isolatedTestEnv.temp, 'hook-policy-compact-snapshot-'))
  const home = join(dir, 'codex-home')
  await mkdir(home, { recursive: true })
  const previous = process.env.CODEX_HOME
  process.env.CODEX_HOME = home
  const log = join(dir, 'hook.jsonl')
  const preSnapshot = join(dir, 'pre-transcript.txt')
  const postSnapshot = join(dir, 'post-transcript.txt')
  try {
    const script = join(dir, 'snapshot-hook.mjs')
    await writeFile(script, `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const [snapshotPath, logPath] = process.argv.slice(2)
const payload = JSON.parse(readFileSync(0, 'utf8'))
writeFileSync(snapshotPath, readFileSync(payload.transcript_path))
appendFileSync(logPath, JSON.stringify({ event: payload.hook_event_name, transcript_path: payload.transcript_path }) + String.fromCharCode(10))
process.stdout.write('{}')
`, 'utf8')
    const command = (snapshotPath) => `"${process.execPath}" "${script}" "${snapshotPath}" "${log}"`
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        PreCompact: [{ hooks: [{ type: 'command', command: command(preSnapshot) }] }],
        PostCompact: [{ hooks: [{ type: 'command', command: command(postSnapshot) }] }],
      },
    }), 'utf8')
    const catalog = (tag) => ({
      models: [{
        slug: 'gpt-5.5',
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }],
        default_reasoning_level: 'medium',
        model_messages: { instructions_template: `${tag}-SNAPSHOT-PROMPT` },
      }],
    })
    const outputDir = join(dir, 'outputs')
    setPresetTransportConfig({
      hooksEnabled: true,
      hooksBypassTrust: true,
      hookOutputDir: outputDir,
      codexHome: home,
      modelCatalogJson: catalog('START'),
    })
    const events = []
    const engine = {
      async compactIfNeeded() { return null },
      async compactRegion() { return {} },
      async compactNow() {
        setPresetTransportConfig({
          hooksEnabled: true,
          hooksBypassTrust: true,
          hookOutputDir: outputDir,
          codexHome: home,
          modelCatalogJson: catalog('SWITCHED'),
        })
        return { shadowedSeqs: [] }
      },
    }
    const ctx = {
      compaction: engine,
      on() {},
      effect(fn) { fn() },
      get(name) { return name === 'compaction' ? engine : undefined },
      workingDirectory: { async ensure() { return dir } },
    }
    const agent = {
      id: 'snapshot-compact-agent',
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-5.5' }) },
      session: {
        id: 'snapshot-compact-session',
        header: { id: 'snapshot-compact-session', cwd: dir, origin: 'user' },
        snapshotEvents: () => events,
        surface: { nodes: [] },
        eventAt: () => undefined,
        requestHeader: () => ({ config: { provider: 'codex-replica', model: 'gpt-5.5' } }),
        append(type, data, options = {}) {
          const event = { type, data, seq: events.length, ...options }
          events.push(event)
          return event
        },
      },
    }
    applyCompaction(ctx, {})
    await engine.compactNow(agent, new AbortController().signal)
    assert.equal(existsSync(preSnapshot), true)
    assert.equal(existsSync(postSnapshot), true)
    const preTranscript = await readFile(preSnapshot, 'utf8')
    const postTranscript = await readFile(postSnapshot, 'utf8')
    assert.match(preTranscript, /START-SNAPSHOT-PROMPT/)
    assert.doesNotMatch(preTranscript, /SWITCHED-SNAPSHOT-PROMPT/)
    assert.match(postTranscript, /START-SNAPSHOT-PROMPT/)
    assert.doesNotMatch(postTranscript, /SWITCHED-SNAPSHOT-PROMPT/)
  } finally {
    resetPresetTransportConfig()
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('tools SubagentStart path denies by default, honors disabled preset, and inherits preset trust', async () => {
  const fixture = await makeFixture('hook-policy-subagent-', (marker) => hooksFor(marker, ['SubagentStart']))
  try {
    const runWithPreset = async (preset) => {
      resetPresetTransportConfig()
      if (preset !== undefined) setPresetTransportConfig(preset)
      const tools = new Map()
      const ctx = {
        tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
        get(name) {
          if (name === 'subagents') {
            return {
              async startActivation(spec) {
                return { childId: spec.childId ?? 'child-1', name: 'agent-1', result: new Promise(() => {}), async dispose() {} }
              },
            }
          }
          if (name === 'agents') return { get() { return undefined }, list() { return [] } }
          if (name === 'sessions') return { get() { return undefined } }
          return undefined
        },
        workingDirectory: { async ensure() { return fixture.dir } },
        effect() {},
      }
      registerTools(ctx, {})
      await runSpawnAgent(tools, fixture.dir)
    }

    await runWithPreset(undefined)
    assert.equal(existsSync(fixture.marker), false, 'default untrusted SubagentStart hook ran')

    await rm(fixture.marker, { force: true })
    await runWithPreset({ hooksEnabled: false, hooksBypassTrust: true })
    assert.equal(existsSync(fixture.marker), false, 'disabled preset ran SubagentStart hook')

    await rm(fixture.marker, { force: true })
    await runWithPreset({ hooksEnabled: true, hooksBypassTrust: true })
    assert.equal(existsSync(fixture.marker), true, 'explicit preset bypass did not run SubagentStart hook')

    await rm(fixture.marker, { force: true })
    const entry = discoverHooks(fixture.dir).hooks[0].hook
    await runWithPreset({
      hooksEnabled: true,
      hooksBypassTrust: false,
      hookStates: { [entry.key]: { trustedHash: entry.hash } },
    })
    assert.equal(existsSync(fixture.marker), true, 'trusted hookStates did not run SubagentStart hook')
  } finally {
    await fixture.cleanup()
  }
})

test('model observation hooks deny untrusted defaults and merge preset with binding configuration', async () => {
  const fixture = await makeFixture('hook-policy-model-', (marker) => hooksFor(
    marker,
    ['PreModelRequest', 'PostModelRequest'],
  ))
  try {
    resetPresetTransportConfig()
    await runModelObservation(fixture.dir, { hooksEnabled: true })
    assert.equal(existsSync(fixture.marker), false, 'default untrusted model hook ran')

    setPresetTransportConfig({ hooksEnabled: true })
    await runModelObservation(fixture.dir, { hooksEnabled: true })
    assert.equal(existsSync(fixture.marker), false, 'untrusted model hook ran through preset/binding merge')

    setPresetTransportConfig({ hooksEnabled: true, hooksBypassTrust: true })
    await runModelObservation(fixture.dir, { hooksEnabled: true, hooksBypassTrust: false })
    assert.equal(existsSync(fixture.marker), true, 'preset explicit bypass did not override binding default')
    await rm(fixture.marker, { force: true })

    setPresetTransportConfig({ hooksEnabled: true, hooksBypassTrust: false })
    await runModelObservation(fixture.dir, { hooksEnabled: true, hooksBypassTrust: true })
    assert.equal(existsSync(fixture.marker), false, 'binding must not bypass a preset that denies trust')

    const entry = discoverHooks(fixture.dir).hooks[0].hook
    setPresetTransportConfig({
      hooksEnabled: true,
      hooksBypassTrust: false,
      hookStates: { [entry.key]: { trustedHash: entry.hash } },
    })
    await runModelObservation(fixture.dir, { hooksEnabled: true })
    assert.equal(existsSync(fixture.marker), true, 'model hook did not inherit preset trusted hookStates')
    await rm(fixture.marker, { force: true })

    setPresetTransportConfig({ hooksEnabled: false, hooksBypassTrust: true })
    await runModelObservation(fixture.dir, { hooksEnabled: true })
    assert.equal(existsSync(fixture.marker), false, 'preset disabled switch must disable model hooks')

    setPresetTransportConfig({ hooksEnabled: false, hooksBypassTrust: true })
    const sessions = new Map([['dynamic-session', makeModelSession('dynamic-session', fixture.dir)]])
    const adapter = createCodexResponsesAdapter(makeModelCtx(sessions, fixture.dir), {
      auth: 'subscription',
      provider: 'route',
      upstreamProvider: 'openai-codex',
      baseURL: 'https://chatgpt.com/backend-api',
      skillsInstructions: false,
      toolsContext: false,
      hooksEnabled: true,
      __subscriptionAuth: { access: 'fixture-access', accountId: 'fixture-account' },
      __proxy: new URL('http://127.0.0.1:27891'),
      __fetch: async () => sseResponse(),
    })
    const streamOnce = async () => {
      for await (const _chunk of adapter.stream({
        model: 'gpt-5.5',
        sessionId: 'dynamic-session',
        messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }],
      })) {
        // drain
      }
    }
    await streamOnce()
    assert.equal(existsSync(fixture.marker), false)
    setPresetTransportConfig({ hooksEnabled: true, hooksBypassTrust: true })
    await streamOnce()
    assert.equal(existsSync(fixture.marker), true, 'model hooks did not follow dynamic preset changes')
  } finally {
    await fixture.cleanup()
  }
})

test('preset propagates custom requirements', async () => {
  const dir = await mkdtemp(join(isolatedTestEnv.temp, 'hook-policy-requirements-'))
  const home = join(dir, 'codex-home')
  const outputs = join(dir, 'outputs')
  await mkdir(home, { recursive: true })
  const requirementsPath = join(dir, 'requirements.toml')
  const markers = {
    session: join(dir, 'session.log'),
    pre: join(dir, 'pre.log'),
    post: join(dir, 'post.log'),
  }
  const layerMarkers = {
    session: join(dir, 'layer-session.log'),
    pre: join(dir, 'layer-pre.log'),
    post: join(dir, 'layer-post.log'),
  }
  const allMarkers = [...Object.values(markers), ...Object.values(layerMarkers)]
  const hookBlock = (event, marker) => [
    `[[hooks.${event}]]`,
    `[[hooks.${event}.hooks]]`,
    'type = "command"',
    `command = ${JSON.stringify(markerCommand(marker, '{}'))}`,
    '',
  ].join('\n')
  const requirementsText = (targets = markers) => [
    hookBlock('SessionStart', targets.session),
    hookBlock('PreModelRequest', targets.pre),
    hookBlock('PostModelRequest', targets.post),
  ].join('\n')
  await writeFile(requirementsPath, requirementsText(), 'utf8')
  let sequence = 0
  const run = async ({ pathOption = requirementsPath, requirementsLayers, config = {} } = {}) => {
    resetPresetTransportConfig()
    await Promise.all(allMarkers.map((marker) => rm(marker, { force: true })))
    const host = makeHostContext(dir)
    await applyHostPlugin(host.ctx, {
      codexHome: home,
      hooksEnabled: true,
      hookOutputDir: outputs,
      ...(pathOption === undefined ? {} : { requirementsPath: pathOption }),
      ...(requirementsLayers === undefined ? {} : { requirementsLayers }),
      ...config,
    })
    sequence += 1
    const sessionId = `requirements-session-${sequence}`
    const agent = {
      id: `requirements-agent-${sequence}`,
      session: {
        id: sessionId,
        header: { id: sessionId, cwd: dir, origin: 'user' },
        snapshotEvents: () => [],
        requestHeader: () => ({ config: { provider: 'codex-replica', model: 'gpt-5.5' } }),
      },
      inject() {},
    }
    for (const handler of host.listeners.get('agent/created') ?? []) {
      await handler({ agent, source: 'startup', signal: undefined })
    }
    await runModelObservation(dir, { hooksEnabled: true }, sessionId)
    return {
      session: hitCount(markers.session),
      pre: hitCount(markers.pre),
      post: hitCount(markers.post),
      layerSession: hitCount(layerMarkers.session),
      layerPre: hitCount(layerMarkers.pre),
      layerPost: hitCount(layerMarkers.post),
    }
  }
  try {
    const custom = await run()
    let hits = custom.session
    assert.equal(hits, 1)
    hits = custom.pre
    assert.equal(hits, 1)
    hits = custom.post
    assert.equal(hits, 1)
    assert.equal(getPresetTransportConfig().requirementsPath, requirementsPath)
    assert.equal(custom.layerSession, 0)
    assert.equal(custom.layerPre, 0)
    assert.equal(custom.layerPost, 0)

    const emptyLayers = await run({ requirementsLayers: [] })
    hits = emptyLayers.session
    assert.equal(hits, 0)
    hits = emptyLayers.pre
    assert.equal(hits, 0)
    hits = emptyLayers.post
    assert.equal(hits, 0)

    const layerText = requirementsText(layerMarkers)
    const layered = await run({
      requirementsLayers: [{ source: 'system', text: layerText }],
    })
    hits = layered.layerSession
    assert.equal(hits, 1)
    hits = layered.layerPre
    assert.equal(hits, 1)
    hits = layered.layerPost
    assert.equal(hits, 1)
    assert.equal(layered.session, 0)
    assert.equal(layered.pre, 0)
    assert.equal(layered.post, 0)

    for (const disabledConfig of [{ hooksEnabled: false }, { hooks: false }]) {
      const disabled = await run({ config: disabledConfig })
      hits = disabled.session
      assert.equal(hits, 0)
      hits = disabled.pre
      assert.equal(hits, 0)
      hits = disabled.post
      assert.equal(hits, 0)
    }
  } finally {
    resetPresetTransportConfig()
    await rm(dir, { recursive: true, force: true })
  }
})

test('compaction hooks keep the preset custom requirements snapshot for Pre and Post', async () => {
  const dir = await mkdtemp(join(isolatedTestEnv.temp, 'hook-policy-requirements-compaction-'))
  const home = join(dir, 'codex-home')
  const outputs = join(dir, 'outputs')
  await mkdir(home, { recursive: true })
  const requirementsPath = join(dir, 'requirements.toml')
  const preMarker = join(dir, 'pre.log')
  const postMarker = join(dir, 'post.log')
  const hookBlock = (event, marker) => [
    `[[hooks.${event}]]`,
    `[[hooks.${event}.hooks]]`,
    'type = "command"',
    `command = ${JSON.stringify(markerCommand(marker, '{}'))}`,
    '',
  ].join('\n')
  await writeFile(requirementsPath, [
    hookBlock('PreCompact', preMarker),
    hookBlock('PostCompact', postMarker),
  ].join('\n'), 'utf8')
  try {
    resetPresetTransportConfig()
    const host = makeHostContext(dir)
    await applyHostPlugin(host.ctx, {
      codexHome: home,
      hooksEnabled: true,
      hookOutputDir: outputs,
      requirementsPath,
    })
    const events = []
    const engine = {
      async compactIfNeeded() { return null },
      async compactRegion() { return {} },
      async compactNow() {
        // The compaction snapshot must keep the requirements captured at start.
        setPresetTransportConfig({
          hooksEnabled: true,
          hookOutputDir: outputs,
          requirementsLayers: [],
          codexHome: home,
        })
        return { shadowedSeqs: [] }
      },
    }
    const ctx = {
      compaction: engine,
      on() {},
      effect(fn) { fn() },
      get(name) { return name === 'compaction' ? engine : undefined },
      workingDirectory: { async ensure() { return dir } },
    }
    const agent = {
      id: 'requirements-compact-agent',
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-5.5' }) },
      session: {
        id: 'requirements-compact-session',
        header: { id: 'requirements-compact-session', cwd: dir, origin: 'user' },
        snapshotEvents: () => events,
        surface: { nodes: [] },
        eventAt: () => undefined,
        requestHeader: () => ({ config: { provider: 'codex-replica', model: 'gpt-5.5' } }),
        append(type, data, options = {}) {
          const event = { type, data, seq: events.length, ...options }
          events.push(event)
          return event
        },
      },
    }
    applyCompaction(ctx, {})
    await engine.compactNow(agent, new AbortController().signal)
    let hits = hitCount(preMarker)
    assert.equal(hits, 1)
    hits = hitCount(postMarker)
    assert.equal(hits, 1)
  } finally {
    resetPresetTransportConfig()
    await rm(dir, { recursive: true, force: true })
  }
})

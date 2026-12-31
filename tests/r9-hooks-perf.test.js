import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, readFileSync, statSync, utimesSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import {
  discoverHooks,
  loadHooksConfig,
  queueSessionStartSource,
  registerHooks,
  runCompactSessionStartHook,
  runCompactionHook,
  runModelRequestHook,
  takePendingSessionStartSources,
} from '../src/hooks.js'
import { pluginContentHash } from '../src/hook-config.js'
import {
  compactionResponseIdFor,
  disposeShadowTranscripts,
  ensureShadowTranscript,
  rememberCompactionResponseId,
} from '../src/hook-rollout.js'

function buildEvents(turns, toolsPerTurn = 0) {
  const events = []
  let seq = 0
  let time = Date.UTC(2026, 11, 1)
  const push = (type, data) => { events.push({ seq: seq++, time: time += 100, type, data }) }
  push('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'You are Codex.' }] } })
  for (let turn = 1; turn <= turns; turn += 1) {
    push('turn/start', { turn })
    push('user/message', {
      source: { kind: 'user' },
      content: [{ type: 'text', text: `user prompt ${turn}` }],
      message: { role: 'user', content: [{ type: 'text', text: `user prompt ${turn}` }] },
    })
    for (let tool = 0; tool < toolsPerTurn; tool += 1) {
      const callId = `call_${turn}_${tool}`
      push('tool/call', { callId, name: 'exec_command', arguments: JSON.stringify({ cmd: 'echo hi' }) })
      push('tool/result', {
        callId,
        message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: 'output\n'.repeat(20) }] },
      })
    }
    push('assistant/message', {
      message: { role: 'assistant', content: [{ type: 'text', text: `answer ${turn}` }] },
      usage: { inputTokens: 100, outputTokens: 50 },
    })
    push('turn/end', { turn })
  }
  return events
}

async function makeWorkspace(label, { events = [], header = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), `r9-hooks-${label}-`))
  const cwd = join(dir, 'cwd')
  const home = join(dir, 'codex-home')
  const outputs = join(dir, 'outputs')
  await mkdir(join(cwd, '.git'), { recursive: true })
  await mkdir(home, { recursive: true })
  await writeFile(join(home, 'config.toml'), '')
  return { dir, cwd, home, outputs, events, header }
}

function makeSession(id, cwd, events, header = {}) {
  return {
    id,
    header: { id, cwd, agentPreset: 'codex', ...header },
    snapshotEvents: () => events,
    requestContext: () => ({ provider: 'openai-codex', model: 'gpt-5.5' }),
    requestHeader: () => ({ config: { provider: 'openai-codex', model: 'gpt-5.5' } }),
    append() {},
  }
}

function makeAgent(id, session) {
  return {
    id,
    session,
    model: { current: () => ({ provider: 'openai-codex', model: 'gpt-5.5' }) },
    inject() {},
    steer() {},
  }
}

function makeCtx(cwd, { sessions = new Map(), agents = new Map() } = {}) {
  const listeners = new Map()
  const ctx = {
    on(event, handler) {
      listeners.set(event, handler)
      return () => {}
    },
    effect() {},
    workingDirectory: { async ensure() { return cwd } },
    get(name) {
      if (name === 'sessions') return { get: (id) => sessions.get(String(id)) }
      if (name === 'agents') return { get: (id) => agents.get(String(id)), list: () => [...agents.values()] }
      return undefined
    },
  }
  return { ctx, listeners, sessions, agents }
}

async function walk(dir) {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...await walk(path))
    else out.push(path)
  }
  return out
}

const userMessage = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }
const postToolExec = {
  name: 'exec_command',
  arguments: { cmd: 'echo hi' },
  callId: 'call_x',
  signal: undefined,
}
const toolResult = { isError: false, content: [{ type: 'text', text: 'hi\n'.repeat(20) }] }

test('zero-hook PostToolUse/Stop/compaction skip shadow transcript writes and rewrites', async () => {
  const f = await makeWorkspace('skip')
  const events = buildEvents(300)
  const session = makeSession('sess-skip', f.cwd, events)
  const agent = makeAgent('sess-skip', session)
  const { ctx, listeners } = makeCtx(f.cwd, { sessions: new Map([[session.id, session]]), agents: new Map([[agent.id, agent]]) })
  registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: f.outputs, codexHome: f.home })
  ensureShadowTranscript(session, {
    hookOutputDir: f.outputs,
    cwd: f.cwd,
    model: 'gpt-5.5',
    codexHome: f.home,
    environmentTimezone: 'UTC',
  })
  const files = await walk(f.outputs)
  assert.equal(files.length, 1)
  const transcriptPath = files[0]
  const beforeStat = statSync(transcriptPath)
  const beforeContent = readFileSync(transcriptPath, 'utf8')

  const postTool = listeners.get('tools/post-execute')
  const stop = listeners.get('agent/turn-stopping')
  const sessionEvent = listeners.get('session/event')

  const timings = []
  for (let i = 0; i < 5; i += 1) {
    const t0 = performance.now()
    const decision = await postTool({ ...postToolExec, callId: `call_${i}`, agent }, toolResult, async () => ({ kind: 'accept' }))
    timings.push(performance.now() - t0)
    assert.equal(decision.kind, 'accept')
  }
  timings.sort((a, b) => a - b)
  assert.ok(timings[2] < 100, `zero-hook PostToolUse median rewrite took ${timings[2].toFixed(1)}ms`)
  const stopTimings = []
  for (let i = 0; i < 3; i += 1) {
    const t0 = performance.now()
    await stop({ agent, turn: 300, signal: undefined })
    stopTimings.push(performance.now() - t0)
  }
  stopTimings.sort((a, b) => a - b)
  assert.ok(stopTimings[1] < 100, `zero-hook Stop median rewrite took ${stopTimings[1].toFixed(1)}ms`)
  await sessionEvent(session, { type: 'compaction/start', data: { compactionId: 'compact-zero' } })

  assert.equal(statSync(transcriptPath).mtimeMs, beforeStat.mtimeMs)
  assert.equal(readFileSync(transcriptPath, 'utf8'), beforeContent)
  assert.deepEqual(await walk(f.outputs), [transcriptPath])
  await rm(f.dir, { recursive: true, force: true })

  // Fresh workspace: no-hook direct/standalone compaction paths must not create files.
  const fresh = await makeWorkspace('skip-fresh')
  const freshSession = makeSession('sess-fresh', fresh.cwd, buildEvents(20))
  const freshAgent = makeAgent('sess-fresh', freshSession)
  const freshCtxInfo = makeCtx(fresh.cwd, {
    sessions: new Map([[freshSession.id, freshSession]]),
    agents: new Map([[freshAgent.id, freshAgent]]),
  })
  registerHooks(freshCtxInfo.ctx, {
    model: 'gpt-5.5',
    bypassHookTrust: true,
    hookOutputDir: fresh.outputs,
    codexHome: fresh.home,
  })
  const postToolFresh = freshCtxInfo.listeners.get('tools/post-execute')
  await postToolFresh({ ...postToolExec, agent: freshAgent }, toolResult, async () => ({ kind: 'accept' }))
  await freshCtxInfo.listeners.get('agent/turn-stopping')({ agent: freshAgent, turn: 20, signal: undefined })
  await freshCtxInfo.listeners.get('session/event')(freshSession, { type: 'compaction/start', data: { compactionId: 'compact-fresh' } })
  assert.equal(await runCompactionHook(freshAgent, 'PreCompact', 'auto', {
    ctx: freshCtxInfo.ctx,
    cwd: fresh.cwd,
    hookOutputDir: fresh.outputs,
    codexHome: fresh.home,
    bypassHookTrust: true,
  }), undefined)
  queueSessionStartSource(freshSession.id, 'compact')
  assert.equal(await runCompactSessionStartHook(freshAgent, freshCtxInfo.ctx, {
    cwd: fresh.cwd,
    hookOutputDir: fresh.outputs,
    codexHome: fresh.home,
    bypassHookTrust: true,
  }), undefined)
  assert.equal(takePendingSessionStartSources(freshSession.id).includes('compact'), false)
  assert.deepEqual(await walk(fresh.outputs), [])
  await rm(fresh.dir, { recursive: true, force: true })
})

test('configured PostToolUse and Stop hooks still run and materialize shadow transcripts', async () => {
  const f = await makeWorkspace('configured')
  const marker = join(f.dir, 'marker.log')
  const script = join(f.dir, 'record-hook.mjs')
  await writeFile(script, [
    "import { appendFileSync, readFileSync } from 'node:fs'",
    "const payload = JSON.parse(readFileSync(0, 'utf8'))",
    "appendFileSync(process.argv[2], payload.hook_event_name + '\\n')",
    "process.stdout.write('{}')",
    '',
  ].join('\n'))
  const command = `"${process.execPath}" "${script}" "${marker}"`
  await writeFile(join(f.home, 'hooks.json'), JSON.stringify({
    hooks: {
      PostToolUse: [{ hooks: [{ type: 'command', command }] }],
      Stop: [{ hooks: [{ type: 'command', command }] }],
    },
  }))
  const events = buildEvents(5)
  const session = makeSession('sess-hooked', f.cwd, events)
  const agent = makeAgent('sess-hooked', session)
  const { ctx, listeners } = makeCtx(f.cwd, { sessions: new Map([[session.id, session]]), agents: new Map([[agent.id, agent]]) })
  registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: f.outputs, codexHome: f.home })
  await listeners.get('tools/post-execute')({ ...postToolExec, agent }, toolResult, async () => ({ kind: 'accept' }))
  await listeners.get('agent/turn-stopping')({ agent, turn: 5, signal: undefined })
  const lines = (await readFile(marker, 'utf8')).trim().split('\n')
  assert.deepEqual(lines, ['PostToolUse', 'Stop'])
  const files = await walk(f.outputs)
  assert.equal(files.some((path) => path.endsWith('.jsonl')), true)
  await rm(f.dir, { recursive: true, force: true })
})

test('plugin content hash cache invalidates on asset/config changes and keeps trust semantics', async () => {
  const f = await makeWorkspace('plugin-cache')
  const root = join(f.home, 'plugins', 'cache', 'market', 'demo', '1.0.0')
  await mkdir(join(root, '.codex-plugin'), { recursive: true })
  await mkdir(join(root, 'hooks'), { recursive: true })
  await mkdir(join(root, 'assets'), { recursive: true })
  await writeFile(join(root, '.codex-plugin', 'plugin.json'), JSON.stringify({ name: 'demo', version: '1.0.0', hooks: 'hooks/hooks.json' }))
  const events = [
    'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop',
    'SubagentStart', 'SubagentStop', 'PreCompact', 'SessionEnd',
  ]
  const writeHooksJson = async (count) => {
    const hooks = {}
    for (let i = 0; i < count; i += 1) {
      hooks[events[i % events.length]] = [{ hooks: [{ type: 'command', command: 'true' }] }]
    }
    await writeFile(join(root, 'hooks', 'hooks.json'), JSON.stringify({ hooks }))
  }
  await writeHooksJson(8)
  for (let i = 0; i < 40; i += 1) {
    await writeFile(join(root, 'assets', `f-${String(i).padStart(3, '0')}.txt`), 'x'.repeat(50 * 1024))
  }
  await writeFile(join(f.home, 'config.toml'), '[plugins."demo@market"]\nenabled = true\n')
  const isolate = {
    codexHome: f.home,
    systemConfigPath: join(f.dir, 'no-system.toml'),
    requirementsPath: join(f.dir, 'no-requirements.toml'),
    legacyManagedConfigPath: join(f.dir, 'no-legacy.toml'),
  }
  const coldStart = performance.now()
  const first = discoverHooks(f.cwd, { ...isolate, bypassHookTrust: true })
  const coldMs = performance.now() - coldStart
  assert.equal(first.hooks.length, 8)
  const firstHash = first.hooks[0].hook.contentHash
  assert.equal(typeof firstHash, 'string')
  assert.equal(first.hooks.every((entry) => entry.hook.contentHash === firstHash), true)
  assert.equal(first.hooks[0].trustStatus, 'untrusted')

  const warmTimes = []
  for (let i = 0; i < 3; i += 1) {
    const t0 = performance.now()
    const warm = discoverHooks(f.cwd, { ...isolate, bypassHookTrust: true })
    warmTimes.push(performance.now() - t0)
    assert.equal(warm.hooks.every((entry) => entry.hook.contentHash === firstHash), true)
  }
  warmTimes.sort((a, b) => a - b)
  assert.ok(
    warmTimes[1] < Math.max(coldMs, 1) * 0.6 || warmTimes[1] < 40,
    `warm discoverHooks ${warmTimes[1].toFixed(1)}ms was not faster than cold ${coldMs.toFixed(1)}ms`,
  )
  assert.equal(firstHash, pluginContentHash(root))

  const hookKey = first.hooks[0].hook.officialKey
  const writeTrustedConfig = (contentHash) => writeFile(join(f.home, 'config.toml'), [
    '[plugins."demo@market"]',
    'enabled = true',
    '',
    `[hooks.state.${JSON.stringify(hookKey)}]`,
    `trusted_hash = ${JSON.stringify(first.hooks[0].hook.hash)}`,
    `trusted_content_hash = ${JSON.stringify(contentHash)}`,
    '',
  ].join('\n'))
  await writeTrustedConfig(firstHash)
  const trusted = discoverHooks(f.cwd, { ...isolate, bypassHookTrust: false })
  assert.equal(trusted.hooks[0].trustStatus, 'trusted')
  const loadedTrusted = loadHooksConfig(f.cwd, { ...isolate, bypassHookTrust: false })
  const loadedTrustedHooks = Object.values(loadedTrusted)
    .reduce((total, groups) => total + groups.reduce((count, group) => count + group.hooks.length, 0), 0)
  assert.equal(loadedTrustedHooks, 1)

  const asset = join(root, 'assets', 'f-000.txt')
  await writeFile(asset, 'y'.repeat(51 * 1024))
  const modified = discoverHooks(f.cwd, { ...isolate, bypassHookTrust: false })
  assert.notEqual(modified.hooks[0].hook.contentHash, firstHash)
  assert.equal(modified.hooks[0].hook.contentHash, pluginContentHash(root))
  assert.equal(modified.hooks[0].trustStatus, 'modified')
  assert.deepEqual(loadHooksConfig(f.cwd, { ...isolate, bypassHookTrust: false }), {})

  await writeTrustedConfig(modified.hooks[0].hook.contentHash)
  assert.equal(discoverHooks(f.cwd, { ...isolate, bypassHookTrust: false }).hooks[0].trustStatus, 'trusted')
  // Hooks config changes are picked up immediately without stale cache reuse.
  await writeHooksJson(9)
  const updated = discoverHooks(f.cwd, { ...isolate, bypassHookTrust: false })
  assert.equal(updated.hooks.length, 9)
  await rm(f.dir, { recursive: true, force: true })
})

test('sessionAgentPreset cache is incremental and reacts to appended/durable preset events', async () => {
  const f = await makeWorkspace('preset-cache')
  const backing = []
  for (let i = 0; i < 1500; i += 1) backing.push({ seq: i, type: 'assistant/message', data: { i } })
  let numericReads = 0
  const session = {
    id: 'sess-proxy',
    header: { id: 'sess-proxy', cwd: f.cwd, agentPreset: 'codex' },
    snapshotEvents: () => new Proxy(backing, {
      get(target, prop) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) numericReads += 1
        return target[prop]
      },
    }),
    append() {},
  }
  const agent = makeAgent('sess-proxy', session)
  const { ctx, listeners } = makeCtx(f.cwd, { sessions: new Map([[session.id, session]]), agents: new Map([[agent.id, agent]]) })
  registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: f.outputs, codexHome: f.home })
  const sessionEvent = listeners.get('session/event')
  await sessionEvent(session, { type: 'turn/start', data: { turn: 1 } })
  assert.ok(numericReads >= 1500, `first lookup should scan events, read ${numericReads}`)
  numericReads = 0
  await sessionEvent(session, { type: 'turn/start', data: { turn: 2 } })
  assert.ok(numericReads <= 5, `cached lookup should only read boundary/new events, read ${numericReads}`)
  numericReads = 0
  backing.push({ seq: 1500, type: 'agent-preset/selected', data: { agentPreset: 'standard' } })
  await sessionEvent(session, { type: 'turn/start', data: { turn: 3 } })
  assert.ok(numericReads <= 5, `incremental append should read only new events, read ${numericReads}`)

  // Durable event overrides the header; snapshotEvents returning a fresh array works.
  const marker = join(f.dir, 'model.log')
  const script = join(f.dir, 'model-hook.mjs')
  await writeFile(script, "import { appendFileSync } from 'node:fs'; appendFileSync(process.argv[2], 'run\\n'); process.stdout.write('{}')")
  const home2 = join(f.dir, 'codex-home-2')
  await mkdir(home2, { recursive: true })
  await writeFile(join(home2, 'hooks.json'), JSON.stringify({
    hooks: { PreModelRequest: [{ hooks: [{ type: 'command', command: `"${process.execPath}" "${script}" "${marker}"` }] }] },
  }))
  const durableEvents = []
  const durableSession = {
    id: 'sess-durable',
    header: { id: 'sess-durable', cwd: f.cwd, agentPreset: 'cordis' },
    snapshotEvents: () => durableEvents.slice(),
    append() {},
  }
  const opts = { enabled: true, bypassHookTrust: true, cwd: f.cwd, hookOutputDir: join(f.dir, 'out2'), codexHome: home2, session: durableSession }
  const base = { kind: 'sampling', requestId: 'req-1', attemptNumber: 1, sessionId: 'sess-durable', threadId: 'sess-durable', turnId: 'turn-1', cwd: f.cwd, transcriptPath: null, model: 'gpt-5.5' }
  await runModelRequestHook({}, { ...base, event: 'PreModelRequest' }, opts)
  assert.equal(existsSync(marker), false, 'non-Codex header should skip after scan')
  durableEvents.push({ type: 'agent-preset/selected', data: { agentPreset: 'codex' } })
  await runModelRequestHook({}, { ...base, event: 'PreModelRequest' }, opts)
  assert.equal((await readFile(marker, 'utf8')).trim().split('\n').length, 1)
  await runModelRequestHook({}, { ...base, requestId: 'req-2', event: 'PreModelRequest' }, opts)
  assert.equal((await readFile(marker, 'utf8')).trim().split('\n').length, 2)
  // Truncating/replacing the event array is detected even when the cached length shrinks.
  durableEvents.splice(0, durableEvents.length, { type: 'agent-preset/selected', data: { agentPreset: 'standard' } })
  durableEvents.length = 1
  durableEvents[0] = { type: 'agent-preset/selected', data: { agentPreset: 'standard' } }
  await runModelRequestHook({}, { ...base, requestId: 'req-3', event: 'PreModelRequest' }, opts)
  assert.equal((await readFile(marker, 'utf8')).trim().split('\n').length, 2)
  // No snapshotEvents falls back to the header.
  const bare = { id: 'sess-bare', header: { id: 'sess-bare', cwd: f.cwd, agentPreset: 'codex' } }
  await runModelRequestHook({}, { ...base, requestId: 'req-4', event: 'PreModelRequest' }, { ...opts, session: bare })
  assert.equal((await readFile(marker, 'utf8')).trim().split('\n').length, 3)
  await rm(f.dir, { recursive: true, force: true })
})

test('agent disposal removes shadow transcript and compaction sidecar without touching other sessions', async () => {
  const f = await makeWorkspace('dispose-clean')
  const sessionA = makeSession('sess-a', f.cwd, buildEvents(1))
  const sessionB = makeSession('sess-b', f.cwd, buildEvents(1))
  const agentA = makeAgent('sess-a', sessionA)
  const transcriptA = ensureShadowTranscript(sessionA, {
    hookOutputDir: f.outputs, cwd: f.cwd, model: 'gpt-5.5', codexHome: f.home, environmentTimezone: 'UTC',
  })
  const transcriptB = ensureShadowTranscript(sessionB, {
    hookOutputDir: f.outputs, cwd: f.cwd, model: 'gpt-5.5', codexHome: f.home, environmentTimezone: 'UTC',
  })
  rememberCompactionResponseId('sess-a', 'resp-a', { hookOutputDir: f.outputs })
  rememberCompactionResponseId('sess-b', 'resp-b', { hookOutputDir: f.outputs })
  const sidecarDir = join(f.outputs, '.state', 'compaction-response-ids')
  assert.equal(existsSync(join(sidecarDir, 'sess-a.json')), true)
  assert.equal(existsSync(join(sidecarDir, 'sess-b.json')), true)
  assert.equal(existsSync(transcriptA), true)
  const { ctx, listeners } = makeCtx(f.cwd, {
    sessions: new Map([[sessionA.id, sessionA], [sessionB.id, sessionB]]),
    agents: new Map([[agentA.id, agentA]]),
  })
  registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: f.outputs, codexHome: f.home })
  await listeners.get('agent/disposed')({ agent: agentA })
  assert.equal(existsSync(transcriptA), false)
  assert.equal(existsSync(join(sidecarDir, 'sess-a.json')), false)
  assert.equal(existsSync(join(sidecarDir, 'sess-b.json')), true)
  assert.equal(existsSync(transcriptB), true)
  assert.equal(compactionResponseIdFor('sess-a', 0, { hookOutputDir: f.outputs }), null)
  assert.equal(compactionResponseIdFor('sess-b', 0, { hookOutputDir: f.outputs }), 'resp-b')
  await rm(f.dir, { recursive: true, force: true })
})

test('subagent additionalContext spill is recorded under root and child keys so child disposal cleans it', async () => {
  const f = await makeWorkspace('subagent-spill')
  const script = join(f.dir, 'big-context.mjs')
  await writeFile(script, [
    'process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "X".repeat(20000) } }))',
    '',
  ].join('\n'))
  await writeFile(join(f.home, 'hooks.json'), JSON.stringify({
    hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: `"${process.execPath}" "${script}"` }] }] },
  }))
  const rootSession = makeSession('root-session', f.cwd, buildEvents(1))
  const childSession = makeSession('child-session', f.cwd, buildEvents(1), { origin: 'subagent', parentSession: 'root-session' })
  const childAgent = makeAgent('child-session', childSession)
  const { ctx, listeners } = makeCtx(f.cwd, {
    sessions: new Map([[rootSession.id, rootSession], [childSession.id, childSession]]),
    agents: new Map([[childAgent.id, childAgent]]),
  })
  registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: f.outputs, codexHome: f.home })
  await listeners.get('agent/pre-step')({
    agent: childAgent,
    turn: 1,
    signal: undefined,
    messages: [userMessage],
  }, async () => ({ kind: 'enter', messages: [userMessage] }))
  const spillFiles = (await walk(f.outputs)).filter((path) => path.endsWith('.txt'))
  assert.equal(spillFiles.length, 1)
  assert.match(spillFiles[0], /root-session/)
  assert.equal(statSync(spillFiles[0]).size >= 20000, true)
  await listeners.get('agent/disposed')({ agent: childAgent })
  assert.equal(existsSync(spillFiles[0]), false)
  assert.equal(existsSync(join(f.outputs, 'root-session')), false)
  await rm(f.dir, { recursive: true, force: true })
})

test('shadow state eviction removes the oldest transcript file from disk', async () => {
  const f = await makeWorkspace('eviction')
  disposeShadowTranscripts()
  const events = buildEvents(1)
  let firstPath
  let lastPath
  const total = 501
  for (let i = 0; i < total; i += 1) {
    const session = makeSession(`sess-evict-${i}`, f.cwd, events)
    const path = ensureShadowTranscript(session, {
      hookOutputDir: f.outputs, cwd: f.cwd, model: 'gpt-5.5', codexHome: f.home, environmentTimezone: 'UTC',
    })
    if (i === 0) firstPath = path
    lastPath = path
    if (i === 0) assert.equal(existsSync(firstPath), true)
  }
  assert.equal(existsSync(firstPath), false)
  assert.equal(existsSync(lastPath), true)
  disposeShadowTranscripts()
  await rm(f.dir, { recursive: true, force: true })
})

test('hook output sweep removes old inactive sessions while protecting active runtimes and symlinks', async () => {
  const f = await makeWorkspace('sweep')
  const marker = join(f.dir, 'exec.log')
  const script = join(f.dir, 'exec-hook.mjs')
  await writeFile(script, [
    "import { appendFileSync, readFileSync } from 'node:fs'",
    "const payload = JSON.parse(readFileSync(0, 'utf8'))",
    "appendFileSync(process.argv[2], payload.transcript_path + '\\n')",
    "process.stdout.write('{}')",
    '',
  ].join('\n'))
  await writeFile(join(f.home, 'hooks.json'), JSON.stringify({
    hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: `"${process.execPath}" "${script}" "${marker}"` }] }] },
  }))
  const session = makeSession('sess-active', f.cwd, buildEvents(2))
  const agent = makeAgent('sess-active', session)
  const first = makeCtx(f.cwd, { sessions: new Map([[session.id, session]]), agents: new Map([[agent.id, agent]]) })
  registerHooks(first.ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: f.outputs, codexHome: f.home })
  await first.listeners.get('tools/pre-execute')(
    { name: 'exec_command', arguments: { cmd: 'echo hi' }, callId: 'call-1', agent, signal: undefined },
    async () => ({ kind: 'allow' }),
  )
  const transcriptPath = (await readFile(marker, 'utf8')).trim().split('\n')[0]
  assert.equal(existsSync(transcriptPath), true)
  const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
  utimesSync(transcriptPath, old, old)

  const inactiveDir = join(f.outputs, 'old-session', 'sessions')
  await mkdir(inactiveDir, { recursive: true })
  const inactiveFile = join(inactiveDir, 'rollout-old.jsonl')
  await writeFile(inactiveFile, 'old'.repeat(10))
  utimesSync(inactiveFile, old, old)
  utimesSync(inactiveDir, old, old)
  utimesSync(join(f.outputs, 'old-session'), old, old)
  const recentFile = join(inactiveDir, 'rollout-recent.jsonl')
  await writeFile(recentFile, 'recent')

  const externalDir = join(f.dir, 'external')
  await mkdir(externalDir, { recursive: true })
  const externalFile = join(externalDir, 'keep.txt')
  await writeFile(externalFile, 'KEEP')
  utimesSync(externalFile, old, old)
  await symlink(externalDir, join(f.outputs, 'linked-session'), 'dir')

  // A second registerHooks triggers the sweep; active shadow transcripts are protected.
  const second = makeCtx(f.cwd)
  registerHooks(second.ctx, {
    model: 'gpt-5.5',
    bypassHookTrust: true,
    hookOutputDir: f.outputs,
    codexHome: f.home,
    hookOutputTtlMs: 24 * 60 * 60 * 1000,
    hookOutputQuotaBytes: 10 * 1024 * 1024,
  })
  assert.equal(existsSync(transcriptPath), true)
  assert.equal(existsSync(inactiveFile), false)
  assert.equal(existsSync(recentFile), true)
  assert.equal(existsSync(externalFile), true)
  assert.equal(lstatSync(join(f.outputs, 'linked-session')).isSymbolicLink(), true)
  await rm(f.dir, { recursive: true, force: true })
})

import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createCodexResponsesAdapter } from '../src/responses-transport.js'
import { resetPresetTransportConfig } from '../src/preset-config.js'
import {
  planModelRequestHooks,
  queueSessionStartSource,
  registerHooks,
  runCompactSessionStartHook,
  runCompactionHook,
  runModelRequestHook,
  runSubagentStartHook,
  takePendingSessionStartSources,
} from '../src/hooks.js'
import { callMcpServerTool } from '../src/mcp-hook-client.js'

function buildEvents(turns) {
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
    push('assistant/message', {
      message: { role: 'assistant', content: [{ type: 'text', text: `answer ${turn}` }] },
      usage: { inputTokens: 100, outputTokens: 50 },
    })
    push('turn/end', { turn })
  }
  return Object.freeze(events)
}

async function makeWorkspace(label, { events = [], header = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), `r10-hooks-${label}-`))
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

function sseResponse(text = 'ok') {
  const evs = [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text }] } },
    { type: 'response.completed', response: { id: 'resp_hook_policy', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ]
  return new Response(evs.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

async function runModelRequest(fixture, preset, { withHook = false } = {}) {
  const { cwd, home, outputs } = fixture
  const marker = join(fixture.dir, 'model-hook-marker.log')
  if (withHook) {
    const script = join(fixture.dir, 'model-hook.mjs')
    await writeFile(script, [
      "import { appendFileSync } from 'node:fs'",
      `appendFileSync(${JSON.stringify(marker)}, 'PreModelRequest\\n')`,
      'process.stdout.write(\'{}\')',
      '',
    ].join('\n'), 'utf8')
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        PreModelRequest: [{ hooks: [{ type: 'command', command: `"${process.execPath}" "${script}"` }] }],
      },
    }), 'utf8')
  }
  const events = buildEvents(300)
  const sessionId = `model-hook-${preset}-${withHook ? 'hook' : 'nohook'}`
  const session = {
    id: sessionId,
    header: { id: sessionId, origin: 'user', cwd, agentPreset: preset },
    requestHeader: () => ({ config: { provider: 'openai-codex', model: 'gpt-5.5' } }),
    requestContext: () => ({ provider: 'openai-codex', model: 'gpt-5.5' }),
    snapshotEvents: () => events,
    deriveMessages: () => [],
    toolHistory: () => [],
    surface: { contentGeneration: 0, nodes: [], replaceGeneration: 0 },
    append() { return { seq: 0 } },
  }
  const sessions = new Map([[sessionId, session]])
  const ctx = {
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
  resetPresetTransportConfig()
  const adapter = createCodexResponsesAdapter(ctx, {
    auth: 'subscription',
    provider: 'route',
    upstreamProvider: 'openai-codex',
    baseURL: 'https://chatgpt.com/backend-api',
    skillsInstructions: false,
    toolsContext: false,
    __subscriptionAuth: { access: 'fixture-access', accountId: 'fixture-account' },
    __proxy: new URL('http://127.0.0.1:27891'),
    __fetch: async () => sseResponse(),
    hooksEnabled: true,
    hooksBypassTrust: true,
    hookOutputDir: outputs,
    codexHome: home,
    cwd,
    environmentTimezone: 'UTC',
  })
  const times = []
  for (let i = 0; i < 2; i += 1) {
    const t0 = performance.now()
    for await (const _chunk of adapter.stream({
      model: 'gpt-5.5',
      sessionId,
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }],
    })) { /* drain */ }
    times.push(performance.now() - t0)
  }
  times.sort((a, b) => a - b)
  return {
    medianMs: times[0],
    files: await walk(outputs),
    markerExists: existsSync(marker),
    markerLines: existsSync(marker) ? (await readFile(marker, 'utf8')).trim().split('\n').filter(Boolean) : [],
  }
}

test('zero-hook and non-Codex model requests skip shadow transcript resolution/writes', async () => {
  const codexZero = await makeWorkspace('model-codex-zero')
  const codexResult = await runModelRequest(codexZero, 'codex', { withHook: false })
  assert.deepEqual(codexResult.files, [], 'zero-hook Codex model request must not create shadow files')
  assert.equal(codexResult.markerExists, false)
  assert.ok(codexResult.medianMs < 250, `zero-hook model request took ${codexResult.medianMs.toFixed(1)}ms`)
  await rm(codexZero.dir, { recursive: true, force: true })

  const cordis = await makeWorkspace('model-cordis')
  const cordisResult = await runModelRequest(cordis, 'cordis', { withHook: true })
  assert.deepEqual(cordisResult.files, [], 'non-Codex model request must not create shadow files')
  assert.equal(cordisResult.markerExists, false, 'non-Codex model request must not run PreModelRequest hook')
  assert.ok(cordisResult.medianMs < 250, `non-Codex model request took ${cordisResult.medianMs.toFixed(1)}ms`)
  await rm(cordis.dir, { recursive: true, force: true })

  const codexHooked = await makeWorkspace('model-codex-hook')
  const hookResult = await runModelRequest(codexHooked, 'codex', { withHook: true })
  assert.equal(hookResult.markerExists, true, 'configured Codex PreModelRequest hook must still run')
  assert.deepEqual(hookResult.markerLines, ['PreModelRequest', 'PreModelRequest'])
  assert.equal(hookResult.files.some((path) => path.endsWith('.jsonl')), true)
  await rm(codexHooked.dir, { recursive: true, force: true })
})

test('model request hook plan gates non-Codex presets and reports Pre/Post availability', async () => {
  const f = await makeWorkspace('model-plan')
  const script = join(f.dir, 'record.mjs')
  await writeFile(script, "process.stdout.write('{}')", 'utf8')
  await writeFile(join(f.home, 'hooks.json'), JSON.stringify({
    hooks: {
      PreModelRequest: [{ hooks: [{ type: 'command', command: `"${process.execPath}" "${script}"` }] }],
    },
  }), 'utf8')
  const codexSession = makeSession('sess-plan-codex', f.cwd, [], { agentPreset: 'codex' })
  const codexAgent = makeAgent('sess-plan-codex', codexSession)
  const cordisSession = makeSession('sess-plan-cordis', f.cwd, [], { agentPreset: 'cordis' })
  const cordisAgent = makeAgent('sess-plan-cordis', cordisSession)
  const ctx = {
    get(name) {
      if (name === 'sessions') return { get: (id) => [codexSession, cordisSession].find((s) => s.id === String(id)) }
      return undefined
    },
  }
  const base = {
    cwd: f.cwd,
    bypassHookTrust: true,
    hookOutputDir: f.outputs,
    codexHome: f.home,
  }
  const codexPlan = planModelRequestHooks(ctx, { ...base, session: codexSession, agent: codexAgent, sessionId: codexSession.id, threadId: codexSession.id })
  assert.equal(codexPlan.active, true)
  assert.equal(codexPlan.hasPre, true)
  assert.equal(codexPlan.hasPost, false)
  assert.equal((codexPlan.config?.PreModelRequest?.length ?? 0), 1)
  const cordisPlan = planModelRequestHooks(ctx, { ...base, session: cordisSession, agent: cordisAgent, sessionId: cordisSession.id, threadId: cordisSession.id })
  assert.equal(cordisPlan.active, false)
  assert.equal(cordisPlan.config, undefined)
  assert.equal(cordisPlan.hasPre, false)
  assert.equal(cordisPlan.hasPost, false)
  await writeFile(join(f.home, 'hooks.json'), JSON.stringify({
    hooks: {
      PostModelRequest: [{ hooks: [{ type: 'command', command: `"${process.execPath}" "${script}"` }] }],
    },
  }), 'utf8')
  const postOnlyPlan = planModelRequestHooks(ctx, { ...base, session: codexSession, agent: codexAgent, sessionId: codexSession.id, threadId: codexSession.id })
  assert.equal(postOnlyPlan.active, true)
  assert.equal(postOnlyPlan.hasPre, false)
  assert.equal(postOnlyPlan.hasPost, true)
  // Non-Codex: runModelRequestHook must skip after loading/precheck.
  const out = await runModelRequestHook(ctx, { event: 'PreModelRequest', sessionId: cordisSession.id, threadId: cordisSession.id, cwd: f.cwd, model: 'gpt-5.5', requestId: 'r1', attemptNumber: 1, kind: 'sampling' }, { ...base, session: cordisSession, agent: cordisAgent })
  assert.equal(out, undefined)
  await rm(f.dir, { recursive: true, force: true })
})

test('configFor hot reloads [mcp_servers] changes for plugin MCP hooks', async () => {
  const f = await makeWorkspace('mcp-hotreload')
  const marker = join(f.dir, 'marker.log')
  const serverSrc = (name) => `
import { appendFileSync } from 'node:fs'
let buf = ''
process.stdin.on('data', (c) => {
  buf += c
  let i
  while ((i = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1)
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (msg.id !== undefined) {
      if (msg.method === 'tools/call') appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(name)} + '\\n')
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: msg.method === 'initialize' ? {} : { content: [{ type: 'text', text: '{}' }] } }) + '\\n')
    }
  }
})
`
  const serverA = join(f.dir, 'serverA.mjs')
  const serverB = join(f.dir, 'serverB.mjs')
  await writeFile(serverA, serverSrc('A'), 'utf8')
  await writeFile(serverB, serverSrc('B'), 'utf8')
  const root = join(f.home, 'plugins', 'cache', 'market', 'demo', '1.0.0')
  await mkdir(join(root, '.codex-plugin'), { recursive: true })
  await mkdir(join(root, 'hooks'), { recursive: true })
  await writeFile(join(root, '.codex-plugin', 'plugin.json'), JSON.stringify({ name: 'demo', version: '1.0.0', hooks: 'hooks/hooks.json' }))
  await writeFile(join(root, 'hooks', 'hooks.json'), JSON.stringify({
    hooks: { UserPromptSubmit: [{ hooks: [{ type: 'mcp_tool', server: 'stub', tool: 'echo', input: {} }] }] },
  }))
  const writeConfig = (server) => writeFile(join(f.home, 'config.toml'), [
    '[plugins."demo@market"]',
    'enabled = true',
    '',
    '[mcp_servers.stub]',
    `command = ${JSON.stringify(process.execPath)}`,
    `args = [${JSON.stringify(server)}]`,
    '',
  ].join('\n'), 'utf8')
  await writeConfig(serverA)
  const session = makeSession('sess-hot', f.cwd, [], { agentPreset: 'codex' })
  const agent = makeAgent('sess-hot', session)
  const { ctx, listeners } = makeCtx(f.cwd, {
    sessions: new Map([[session.id, session]]),
    agents: new Map([[agent.id, agent]]),
  })
  registerHooks(ctx, {
    model: 'gpt-5.5',
    bypassHookTrust: true,
    hookOutputDir: f.outputs,
    codexHome: f.home,
    rawConfig: { environmentTimezone: 'UTC' },
  })
  const userMsg = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }
  const fire = async () => {
    await listeners.get('agent/pre-step')({ agent, messages: [userMsg], signal: undefined, turn: 1 }, async () => ({ kind: 'enter', messages: [userMsg] }))
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  await fire()
  assert.deepEqual((await readFile(marker, 'utf8')).trim().split('\n'), ['A'])
  await writeConfig(serverB)
  await fire()
  assert.deepEqual((await readFile(marker, 'utf8')).trim().split('\n'), ['A', 'B'], 'mcp_servers change must invalidate configFor cache')
  await rm(f.dir, { recursive: true, force: true })
})

test('agent disposal releases sweep owner protection for disposed sessions', async () => {
  const f = await makeWorkspace('sweep-owner')
  const session = makeSession('sess-owner-leak', f.cwd, [])
  const agent = makeAgent('sess-owner-leak', session)
  const first = makeCtx(f.cwd, {
    sessions: new Map([[session.id, session]]),
    agents: new Map([[agent.id, agent]]),
  })
  registerHooks(first.ctx, {
    model: 'gpt-5.5',
    bypassHookTrust: true,
    hookOutputDir: f.outputs,
    codexHome: f.home,
    rawConfig: { environmentTimezone: 'UTC' },
  })
  await first.listeners.get('agent/created')({ agent, source: 'startup', signal: undefined })
  await first.listeners.get('agent/disposed')({ agent })
  const staleDir = join(f.outputs, 'sess-owner-leak')
  await mkdir(staleDir, { recursive: true })
  const stale = join(staleDir, 'stale.txt')
  await writeFile(stale, 'old')
  const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
  const { utimesSync } = await import('node:fs')
  utimesSync(stale, old, old)
  utimesSync(staleDir, old, old)
  const second = makeCtx(f.cwd)
  registerHooks(second.ctx, {
    model: 'gpt-5.5',
    bypassHookTrust: true,
    hookOutputDir: f.outputs,
    codexHome: f.home,
    hookOutputTtlMs: 24 * 60 * 60 * 1000,
    rawConfig: { environmentTimezone: 'UTC' },
  })
  assert.equal(existsSync(stale), false, 'disposed session directory must be eligible for TTL sweep')
  await rm(f.dir, { recursive: true, force: true })
})

test('SubagentStart spill files are cleaned by child disposal', async () => {
  const f = await makeWorkspace('substart-spill')
  const script = join(f.dir, 'big-context.mjs')
  await writeFile(script, [
    'process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: "X".repeat(20000) } }))',
    '',
  ].join('\n'), 'utf8')
  await writeFile(join(f.home, 'hooks.json'), JSON.stringify({
    hooks: {
      SubagentStart: [{ hooks: [{ type: 'command', command: `"${process.execPath}" "${script}"`, additionalContextLimit: 10 }] }],
    },
  }), 'utf8')
  const events = buildEvents(1)
  const rootSession = makeSession('root-spill', f.cwd, events)
  const childSession = makeSession('child-spill', f.cwd, events, { origin: 'subagent', parentSession: 'root-spill' })
  const rootAgent = makeAgent('root-spill', rootSession)
  const childAgent = makeAgent('child-spill', childSession)
  const { ctx, listeners } = makeCtx(f.cwd, {
    sessions: new Map([[rootSession.id, rootSession], [childSession.id, childSession]]),
    agents: new Map([[rootAgent.id, rootAgent], [childAgent.id, childAgent]]),
  })
  registerHooks(ctx, {
    model: 'gpt-5.5',
    bypassHookTrust: true,
    hookOutputDir: f.outputs,
    codexHome: f.home,
    rawConfig: { environmentTimezone: 'UTC' },
  })
  const start = await runSubagentStartHook(ctx, rootAgent, 'child-spill', f.cwd, undefined, {
    model: 'gpt-5.5',
    bypassHookTrust: true,
    hookOutputDir: f.outputs,
    codexHome: f.home,
  })
  const ctxText = start?.context?.content?.[0]?.text ?? JSON.stringify(start)
  const match = /Full hook output saved to: (.+)/.exec(ctxText)
  assert.ok(match, `expected spill path in SubagentStart context: ${ctxText.slice(0, 160)}`)
  const saved = match[1].trim()
  assert.equal(existsSync(saved), true)
  await listeners.get('agent/disposed')({ agent: childAgent })
  assert.equal(existsSync(saved), false, 'child disposal must remove SubagentStart spill file')
  await rm(f.dir, { recursive: true, force: true })
})

test('MCP hook server env filters official non-inheritable and scrubbed variables after merge', async () => {
  const f = await makeWorkspace('mcp-env')
  const serverScript = join(f.dir, 'server.mjs')
  const seenFile = join(f.dir, 'seen.json')
  await writeFile(serverScript, `
import { writeFileSync } from 'node:fs'
const seen = {}
for (const key of Object.keys(process.env)) seen[key] = process.env[key]
writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify(seen))
let buf = ''
process.stdin.on('data', (c) => {
  buf += c
  let i
  while ((i = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1)
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (msg.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: msg.method === 'initialize' ? {} : { content: [{ type: 'text', text: 'ok' }] } }) + '\\n')
  }
})
`, 'utf8')
  const baseEnv = { SAFE_BASE: 'base', CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN: 'base-official' }
  const config = {
    command: process.execPath,
    args: [serverScript],
    env: {
      CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN: 'from-config',
      NODE_REPL_AUTH_TOKEN: 'from-config-lower',
      SAFE_CONFIG: 'keep-config',
      MOCK_API_KEY: 'secret-config',
    },
  }
  const pluginEnv = { PLUGIN_ROOT: '/root', NODE_REPL_AUTH_TOKEN: 'from-plugin', codEX_guardian_decisions_api_key: 'lower-guardian' }
  const result = await callMcpServerTool({
    config,
    server: 'stub',
    tool: 'echo',
    input: {},
    baseEnv,
    pluginEnv,
    cwd: f.dir,
    timeoutMs: 5000,
    envMode: 'scrubbed',
  })
  assert.equal(result.error, undefined)
  const seen = JSON.parse(await readFile(seenFile, 'utf8'))
  for (const name of [
    'CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN',
    'NODE_REPL_AUTH_TOKEN',
    'CODEX_GUARDIAN_DECISIONS_API_KEY',
    'codEX_guardian_decisions_api_key',
  ]) {
    assert.equal(seen[name], undefined, `official non-inheritable ${name} leaked to MCP hook server`)
  }
  assert.equal(seen.SAFE_BASE, 'base')
  assert.equal(seen.SAFE_CONFIG, 'keep-config')
  assert.equal(seen.PLUGIN_ROOT, '/root')
  assert.equal(seen.MOCK_API_KEY, undefined, 'scrubbed mode must filter credential names from merged env')
  await rm(f.dir, { recursive: true, force: true })
})

test('compaction hook entry points skip non-Codex presets and still run for Codex', async () => {
  const f = await makeWorkspace('compaction-gate')
  const log = join(f.dir, 'hook.log')
  const command = `printf x >> ${JSON.stringify(log)}`
  await writeFile(join(f.home, 'hooks.json'), JSON.stringify({
    hooks: {
      PreCompact: [{ hooks: [{ type: 'command', command }] }],
      PostCompact: [{ hooks: [{ type: 'command', command }] }],
      SessionStart: [{ hooks: [{ type: 'command', command }] }],
    },
  }), 'utf8')
  const standardSession = makeSession('sess-standard-compact', f.cwd, [], { agentPreset: 'standard' })
  const standardAgent = makeAgent(standardSession.id, standardSession)
  const ctx = {
    on() {},
    effect() {},
    workingDirectory: { async ensure() { return f.cwd } },
    get(name) {
      if (name === 'sessions') return { get: (id) => String(id) === standardSession.id ? standardSession : undefined }
      if (name === 'agents') return { get: () => undefined, list: () => [standardAgent] }
      return undefined
    },
  }
  registerHooks(ctx, {
    model: 'gpt-5.5',
    bypassHookTrust: true,
    hookOutputDir: f.outputs,
    codexHome: f.home,
    rawConfig: { environmentTimezone: 'UTC' },
  })
  const opts = { ctx, cwd: f.cwd, bypassHookTrust: true, hookOutputDir: f.outputs, codexHome: f.home, enabled: true }
  assert.equal(await runCompactionHook(standardAgent, 'PreCompact', 'manual', opts), undefined)
  assert.equal(await runCompactionHook(standardAgent, 'PostCompact', 'manual', opts), undefined)
  queueSessionStartSource(standardSession.id, 'compact')
  assert.equal(await runCompactSessionStartHook(standardAgent, ctx, opts), undefined)
  assert.equal(existsSync(log), false, 'standard preset compaction/SessionStart hooks must not run')
  assert.deepEqual(await walk(f.outputs), [], 'standard preset compaction must not create shadows')

  const codexSession = makeSession('sess-codex-compact', f.cwd, [], { agentPreset: 'codex' })
  const codexAgent = makeAgent(codexSession.id, codexSession)
  await runCompactionHook(codexAgent, 'PreCompact', 'manual', opts)
  await runCompactionHook(codexAgent, 'PostCompact', 'manual', opts)
  queueSessionStartSource(codexSession.id, 'compact')
  await runCompactSessionStartHook(codexAgent, ctx, opts)
  await new Promise((resolve) => setTimeout(resolve, 250))
  assert.equal(existsSync(log), true)
  assert.ok(statSync(log).size >= 3)
  await rm(f.dir, { recursive: true, force: true })
})

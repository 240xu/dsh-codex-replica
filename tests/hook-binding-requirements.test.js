import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { apply as applyPreset } from '../index.js'
import { apply as applyProvider } from '../src/provider-entry.js'
import { apply as applyCompaction } from '../src/compaction-entry.js'
import { runSubagentStartHook } from '../src/hooks.js'
import { resetPresetTransportConfig } from '../src/preset-config.js'
import { requestNewContextWindow, resetTokenBudgetRuntime } from '../src/token-budget-runtime.js'
import { SYSTEM_SKILLS_MARKER } from '../src/system-skills.js'
import { isolatedTestEnv } from './helpers/isolated-env.js'

process.env.CODEX_REPLICA_SYNTHETIC_KEY = 'synthetic-test-key'

let outbound = []
let onFetch = null
globalThis.fetch = async (url, init) => {
  let body
  try {
    body = JSON.parse(init?.body)
  } catch {
    body = init?.body
  }
  outbound.push({ url: String(url), body })
  if (onFetch !== null) await onFetch()
  return new Response('', { status: 500, headers: { 'content-type': 'text/plain' } })
}

function write(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

function collectSkillNames(text) {
  const names = []
  const blocks = /<skills_instructions>([\s\S]*?)<\/skills_instructions>/g
  let match
  while ((match = blocks.exec(text)) !== null) {
    const block = match[1]
    const start = block.indexOf('### Available skills')
    if (start < 0) continue
    const rest = block.slice(start + '### Available skills'.length)
    const end = rest.indexOf('### How to use skills')
    const section = end >= 0 ? rest.slice(0, end) : rest
    for (const line of section.split('\n')) {
      const skill = /^- (.+?): \(/.exec(line.trim())
      if (skill !== null) names.push(skill[1])
    }
  }
  return names
}

function skillsFromBody(body) {
  const names = new Set()
  for (const item of body?.input ?? []) {
    for (const part of Array.isArray(item?.content) ? item.content : []) {
      if (typeof part?.text === 'string') {
        for (const name of collectSkillNames(part.text)) names.add(name)
      }
    }
  }
  return [...names].sort()
}

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walkFiles(path, out)
    else out.push(path)
  }
  return out
}

function readJsonl(path) {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

function skillsFromEntries(entries) {
  const names = new Set()
  for (const entry of entries) {
    if (entry?.type !== 'response_item') continue
    for (const part of Array.isArray(entry.payload?.content) ? entry.payload.content : []) {
      if (typeof part?.text === 'string') {
        for (const name of collectSkillNames(part.text)) names.add(name)
      }
    }
  }
  return [...names].sort()
}

function skillsFromSnapshot(path) {
  return skillsFromEntries(readJsonl(path))
}

function shadowSkills(fixture, sessionId) {
  const names = new Set()
  let found = false
  for (const file of walkFiles(fixture.hookOut).filter((entry) => entry.endsWith('.jsonl'))) {
    const entries = readJsonl(file)
    const meta = entries.find((entry) => entry?.type === 'session_meta')
    if (meta !== undefined && meta.payload?.id !== sessionId) continue
    if (meta === undefined && !file.includes(sessionId)) continue
    found = true
    for (const name of skillsFromEntries(entries)) names.add(name)
  }
  return found ? [...names].sort() : []
}

function installCopyHooks(fixture, mapping) {
  const script = join(fixture.root, 'copy-transcript.mjs')
  writeFileSync(script, [
    'import { readFileSync, writeFileSync } from "node:fs"',
    'const payload = JSON.parse(readFileSync(0, "utf8"))',
    'writeFileSync(process.argv[2], readFileSync(payload.transcript_path))',
    'process.stdout.write("{}")',
    '',
  ].join('\n'))
  const hooks = {}
  for (const [event, target] of Object.entries(mapping)) {
    hooks[event] = [{
      hooks: [{
        type: 'command',
        command: `"${process.execPath}" "${script}" "${target}"`,
      }],
    }]
  }
  writeFileSync(join(fixture.codexHome, 'hooks.json'), JSON.stringify({ hooks }))
}

function installCompactionModelCaptureHooks(fixture, logPath, snapshotDir) {
  const script = join(fixture.root, 'capture-compaction-model.mjs')
  writeFileSync(script, [
    'import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"',
    'import { join } from "node:path"',
    'const payload = JSON.parse(readFileSync(0, "utf8"))',
    'appendFileSync(process.argv[2], `${JSON.stringify(payload)}\\n`)',
    'if (typeof payload.transcript_path === "string" && existsSync(payload.transcript_path)) {',
    '  mkdirSync(process.argv[3], { recursive: true })',
    '  copyFileSync(payload.transcript_path, join(process.argv[3], `${payload.hook_event_name}.jsonl`))',
    '}',
    'process.stdout.write("{}")',
    '',
  ].join('\n'))
  const hooks = {}
  for (const event of ['PreCompact', 'PostCompact']) {
    hooks[event] = [{
      hooks: [{
        type: 'command',
        command: `"${process.execPath}" "${script}" "${logPath}" "${snapshotDir}"`,
      }],
    }]
  }
  writeFileSync(join(fixture.codexHome, 'hooks.json'), JSON.stringify({ hooks }))
}

function collectModelStrings(value, out) {
  if (Array.isArray(value)) {
    for (const item of value) collectModelStrings(item, out)
    return
  }
  if (value === null || typeof value !== 'object') return
  for (const [key, child] of Object.entries(value)) {
    if (key === 'model' && typeof child === 'string' && child.length > 0) out.push(child)
    collectModelStrings(child, out)
  }
}

function transcriptModelStrings(entries) {
  const out = []
  collectModelStrings(entries, out)
  return [...new Set(out)]
}

function transcriptSessionMetaModel(entries) {
  const meta = entries.find((entry) => entry?.type === 'session_meta')
  return meta?.payload?.base_instructions?.provenance?.model
}

function transcriptThreadSettingsModels(entries) {
  return entries
    .filter((entry) => entry?.type === 'event_msg' && entry.payload?.type === 'thread_settings_applied')
    .map((entry) => entry.payload?.thread_settings?.model)
    .filter((model) => typeof model === 'string' && model.length > 0)
}

function createFixture(t) {
  const root = mkdtempSync(join(isolatedTestEnv.temp, 'hook-binding-req-'))
  const codexHome = join(root, 'codex-home')
  const proj = join(root, 'proj')
  const reqDir = join(root, 'req')
  const mktDir = join(root, 'mkt')
  const otherDir = join(root, 'other')
  const hookOut = join(root, 'hook-out')
  const allowText = `[marketplaces]\nrestrict_to_allowed_sources = true\n[marketplaces.allowed_sources.mkt]\nsource = "local"\npath = ${JSON.stringify(mktDir)}\n`
  const denyText = `[marketplaces]\nrestrict_to_allowed_sources = true\n[marketplaces.allowed_sources.other]\nsource = "local"\npath = ${JSON.stringify(otherDir)}\n`
  const allowPath = join(reqDir, 'allow.toml')
  const denyPath = join(reqDir, 'deny.toml')
  write(join(proj, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  write(join(mktDir, '.keep'), '')
  write(join(otherDir, '.keep'), '')
  write(allowPath, allowText)
  write(denyPath, denyText)
  write(join(codexHome, 'config.toml'), `[plugins."plug@mkt"]\nenabled = true\n[marketplaces.mkt]\nsource_type = "local"\nsource = ${JSON.stringify(mktDir)}\n`)
  const pluginRoot = join(codexHome, 'plugins', 'cache', 'mkt', 'plug', '1.0.0')
  write(join(pluginRoot, '.codex-plugin', 'plugin.json'), '{"name":"plug","skills":"./skills"}\n')
  write(join(pluginRoot, 'skills', 'plgalpha', 'SKILL.md'), '---\nname: plgalpha\ndescription: Synthetic plugin skill\n---\nbody\n')
  write(join(codexHome, 'skills', '.system', 'sysalpha', 'SKILL.md'), '---\nname: sysalpha\ndescription: Synthetic system skill\n---\nbody\n')
  write(join(codexHome, 'skills', '.system', '.codex-system-skills.marker'), `${SYSTEM_SKILLS_MARKER}\n`)
  const cleanups = []
  t.after(() => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      try { cleanup() } catch { /* best effort */ }
    }
    resetPresetTransportConfig()
    resetTokenBudgetRuntime()
    rmSync(root, { recursive: true, force: true })
  })
  return {
    root, codexHome, proj, allowPath, denyPath, allowText, denyText, hookOut,
    allowLayer: { source: 'system', text: allowText },
    denyLayer: { source: 'system', text: denyText },
    cleanups,
  }
}

function makeShared() {
  return { handlers: new Map(), sessions: new Map(), agents: new Map() }
}

function sharedGet(shared) {
  return (name) => {
    if (name === 'sessions') return { get: (id) => shared.sessions.get(String(id)) }
    if (name === 'agents') {
      return {
        get: (id) => shared.agents.get(String(id)),
        list: () => [...shared.agents.values()],
      }
    }
    return undefined
  }
}

function basePreset(fixture, overrides = {}) {
  return {
    codexHome: fixture.codexHome,
    hookOutputDir: fixture.hookOut,
    includeDshSkills: false,
    environmentTimezone: 'UTC',
    hooksBypassTrust: false,
    hooksEnabled: true,
    ...overrides,
  }
}

function applyPresetHost(fixture, shared, overrides = {}) {
  const ctx = {
    tools: {
      register() { return { dispose() {} } },
      getAll() { return [] },
      get() { return undefined },
    },
    get: sharedGet(shared),
    on(name, fn) {
      if (!shared.handlers.has(name)) shared.handlers.set(name, [])
      shared.handlers.get(name).push(fn)
      return () => {}
    },
    effect(fn) {
      return fn()
    },
    workingDirectory: { async ensure() { return fixture.proj } },
  }
  applyPreset(ctx, basePreset(fixture, overrides))
  return ctx
}

function baseBinding(fixture, overrides = {}) {
  return {
    provider: 'codex-replica-test',
    upstreamProvider: 'mock-upstream',
    transport: 'responses',
    auth: 'api-key',
    baseURL: 'http://127.0.0.1:1',
    apiKeyEnv: 'CODEX_REPLICA_SYNTHETIC_KEY',
    codexHome: fixture.codexHome,
    captureFile: join(fixture.root, 'capture.jsonl'),
    skillsInstructions: true,
    environmentTimezone: 'UTC',
    ...overrides,
  }
}

function applyProviderRow(fixture, shared, bindingOverrides, { failAfter } = {}) {
  const list = Array.isArray(bindingOverrides) ? bindingOverrides : [bindingOverrides]
  const adapters = new Map()
  const cleanups = []
  let disposed = false
  const ctx = {
    get: sharedGet(shared),
    on() { return () => {} },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
    workingDirectory: { async ensure() { return fixture.proj } },
    llm: {
      registerAdapter(ids, adapter) {
        if (failAfter !== undefined && adapters.size >= failAfter) {
          throw new Error('synthetic adapter failure')
        }
        for (const id of ids) adapters.set(id, adapter)
        return () => {}
      },
      async *stream() {},
      listModels: async () => [],
      resolveModelInfo: async () => ({}),
    },
  }
  applyProvider(ctx, { bindings: list.map((entry) => baseBinding(fixture, entry)) })
  const row = {
    ctx,
    adapters,
    adapterFor(provider = 'codex-replica-test') { return adapters.get(provider) },
    dispose() {
      if (disposed) return
      disposed = true
      for (const dispose of cleanups.splice(0).reverse()) {
        try { dispose() } catch { /* best effort */ }
      }
    },
  }
  fixture.cleanups.push(() => row.dispose())
  return row
}

function addSession(shared, fixture, id, { provider = 'codex-replica-test', model = 'gpt-5.5', header = {} } = {}) {
  const events = [
    { type: 'turn/start', time: Date.now() - 2000, data: { turn: 1 } },
    {
      type: 'user/message',
      time: Date.now() - 1000,
      data: {
        id: `${id}-m1`,
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'hello' }],
      },
    },
  ]
  const session = {
    id,
    header: { id, cwd: fixture.proj, model, agentPreset: 'codex', ...header },
    snapshotEvents: () => events,
    requestHeader: () => ({ config: { model, provider }, tools: [] }),
    requestContext: () => ({ model, provider }),
  }
  const agent = {
    id,
    session,
    model: { current: () => ({ model, provider }) },
    inject() {},
    steer() {},
  }
  shared.sessions.set(id, session)
  shared.agents.set(id, agent)
  return { session, agent, events }
}

async function fire(shared, name, ...args) {
  for (const handler of shared.handlers.get(name) ?? []) await handler(...args)
}

async function runPreStep(shared, agent, payloadOverrides = {}) {
  const handlers = shared.handlers.get('agent/pre-step') ?? []
  const message = {
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'hello' }],
  }
  const dispatch = (index) => {
    if (index >= handlers.length) return Promise.resolve({ kind: 'enter', messages: [] })
    return handlers[index](
      { agent, messages: [message], signal: undefined, turn: 1, step: 1, ...payloadOverrides },
      () => dispatch(index + 1),
    )
  }
  return dispatch(0)
}

async function runMain(adapter, sessionId, model = 'gpt-5.5') {
  const before = outbound.length
  try {
    for await (const _chunk of adapter.stream({
      model,
      sessionId,
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }],
      system: 'BASE SYSTEM',
      tools: [],
      reasoningEffort: 'medium',
    })) { /* drain */ }
  } catch {
    // The fetch stub returns HTTP 500; the request body was already captured.
  }
  assert.ok(outbound.length > before, `expected a model wire request for ${sessionId}`)
  return { skills: skillsFromBody(outbound.at(-1).body), body: outbound.at(-1).body }
}

async function runAutoBudgetResetScenario(t, label, options = {}) {
  const agentProvider = options.agentProvider === undefined ? 'codex-replica-a' : options.agentProvider
  const sessionProvider = options.sessionProvider === undefined ? 'codex-replica-a' : options.sessionProvider
  const fixture = createFixture(t)
  const shared = makeShared()
  const prePath = join(fixture.root, `${label}-pre.jsonl`)
  const postPath = join(fixture.root, `${label}-post.jsonl`)
  applyPresetHost(fixture, shared, {
    hooksBypassTrust: true,
    tokenBudget: { enabled: true },
    ...(options.explicitEmpty === true ? { requirementsLayers: [] } : {}),
    ...(options.presetDenyPath === true ? { requirementsPath: fixture.denyPath } : {}),
  })
  installCopyHooks(fixture, { PreCompact: prePath, PostCompact: postPath })
  const row = applyProviderRow(fixture, shared, [
    {
      provider: 'codex-replica-a',
      requirementsLayers: [fixture.allowLayer],
      captureFile: join(fixture.root, `${label}-capture-a.jsonl`),
    },
    {
      provider: 'codex-replica-b',
      requirementsLayers: [fixture.denyLayer],
      captureFile: join(fixture.root, `${label}-capture-b.jsonl`),
    },
  ])
  const id = `auto-budget-${label}`
  const { agent, session, events } = addSession(shared, fixture, id, {
    provider: sessionProvider ?? 'codex-replica-a',
  })
  if (sessionProvider === null) {
    session.requestHeader = () => ({ config: { model: 'gpt-5.5' }, tools: [] })
    session.requestContext = () => ({ model: 'gpt-5.5' })
  }
  agent.model = agentProvider === null
    ? { current: () => ({ model: 'gpt-5.5' }) }
    : { current: () => ({ model: 'gpt-5.5', provider: agentProvider }) }
  session.surface = { nodes: [] }
  session.eventAt = () => undefined
  session.append = (type, data, appendOptions = {}) => {
    const event = { type, data, seq: events.length, ...appendOptions }
    events.push(event)
    return event
  }
  requestNewContextWindow(id)
  const payload = options.selectionProvider === undefined
    ? {}
    : { modelSelection: { provider: options.selectionProvider, model: 'gpt-5.5' } }
  const decision = await runPreStep(shared, agent, payload)
  assert.equal(decision.kind, 'enter', `${label}: pre-step decision`)
  assert.equal(existsSync(prePath), true, `${label}: automatic PreCompact shadow was written`)
  assert.equal(existsSync(postPath), true, `${label}: automatic PostCompact shadow was written`)
  const result = {
    preSkills: skillsFromSnapshot(prePath),
    postSkills: skillsFromSnapshot(postPath),
  }
  row.dispose()
  return result
}

const PLUGIN_SKILL = 'plug:plgalpha'
const ALL_SKILLS = ['plug:plgalpha', 'sysalpha']
const SYSTEM_ONLY = ['sysalpha']

test('early SessionStart, pre-step and model shadows match wire for path deny plus explicit empty binding layers', async (t) => {
  const fixture = createFixture(t)
  const shared = makeShared()
  const sessionStartSnapshot = join(fixture.root, 'session-start.jsonl')
  const preModelSnapshot = join(fixture.root, 'pre-model.jsonl')
  const postModelSnapshot = join(fixture.root, 'post-model.jsonl')
  installCopyHooks(fixture, {
    SessionStart: sessionStartSnapshot,
    PreModelRequest: preModelSnapshot,
    PostModelRequest: postModelSnapshot,
  })
  applyPresetHost(fixture, shared, {
    hooksBypassTrust: true,
    requirementsPath: fixture.denyPath,
  })
  const row = applyProviderRow(fixture, shared, {
    requirementsLayers: [],
    captureFile: join(fixture.root, 'capture-empty.jsonl'),
  })
  const { agent } = addSession(shared, fixture, 'early-empty-layers')
  await fire(shared, 'agent/created', { agent, source: 'startup', signal: undefined })
  const earlyStart = shadowSkills(fixture, 'early-empty-layers')
  const sessionStartSeen = skillsFromSnapshot(sessionStartSnapshot)
  assert.ok(existsSync(sessionStartSnapshot), 'SessionStart hook saw a shadow transcript')

  await runPreStep(shared, agent)
  const earlyPreStep = shadowSkills(fixture, 'early-empty-layers')

  const main = await runMain(row.adapterFor(), 'early-empty-layers')
  const earlyFetch = shadowSkills(fixture, 'early-empty-layers')
  assert.deepEqual(main.skills, ALL_SKILLS)
  assert.ok(main.skills.includes(PLUGIN_SKILL))
  assert.deepEqual(earlyStart, main.skills)
  assert.deepEqual(sessionStartSeen, main.skills)
  assert.deepEqual(earlyPreStep, main.skills)
  assert.deepEqual(skillsFromSnapshot(preModelSnapshot), main.skills)
  assert.deepEqual(skillsFromSnapshot(postModelSnapshot), main.skills)
  assert.deepEqual(earlyFetch, main.skills)
})

test('early SessionStart and pre-step shadows match wire for path allow plus deny binding layers', async (t) => {
  const fixture = createFixture(t)
  const shared = makeShared()
  applyPresetHost(fixture, shared, { requirementsPath: fixture.allowPath })
  const row = applyProviderRow(fixture, shared, {
    requirementsLayers: [fixture.denyLayer],
    captureFile: join(fixture.root, 'capture-deny-layers.jsonl'),
  })
  const { agent } = addSession(shared, fixture, 'early-deny-layers')
  await fire(shared, 'agent/created', { agent, source: 'startup', signal: undefined })
  const earlyStart = shadowSkills(fixture, 'early-deny-layers')
  await runPreStep(shared, agent)
  const earlyPreStep = shadowSkills(fixture, 'early-deny-layers')

  const main = await runMain(row.adapterFor(), 'early-deny-layers')
  const shadowAfter = shadowSkills(fixture, 'early-deny-layers')
  assert.deepEqual(main.skills, SYSTEM_ONLY)
  assert.ok(!main.skills.includes(PLUGIN_SKILL))
  assert.deepEqual(earlyStart, main.skills)
  assert.deepEqual(earlyPreStep, main.skills)
  assert.deepEqual(shadowAfter, main.skills)
})

test('explicit preset empty layers and bindingless fields resolve like the wire request', async (t) => {
  const fixture = createFixture(t)
  const shared = makeShared()
  applyPresetHost(fixture, shared, {
    requirementsPath: fixture.denyPath,
    requirementsLayers: [],
  })
  const first = applyProviderRow(fixture, shared, {
    requirementsLayers: [fixture.denyLayer],
    captureFile: join(fixture.root, 'capture-preset-empty.jsonl'),
  })
  const firstSession = addSession(shared, fixture, 'preset-explicit-empty')
  await fire(shared, 'agent/created', { agent: firstSession.agent, source: 'startup', signal: undefined })
  const early = shadowSkills(fixture, 'preset-explicit-empty')
  const main = await runMain(first.adapterFor(), 'preset-explicit-empty')
  assert.deepEqual(main.skills, ALL_SKILLS)
  assert.ok(main.skills.includes(PLUGIN_SKILL))
  assert.deepEqual(early, main.skills)
  first.dispose()

  resetPresetTransportConfig()
  const sharedDeny = makeShared()
  applyPresetHost(fixture, sharedDeny, { requirementsPath: fixture.denyPath })
  const second = applyProviderRow(fixture, sharedDeny, {
    captureFile: join(fixture.root, 'capture-no-binding.jsonl'),
  })
  const secondSession = addSession(sharedDeny, fixture, 'no-binding-fields-deny')
  await fire(sharedDeny, 'agent/created', { agent: secondSession.agent, source: 'startup', signal: undefined })
  const earlyDeny = shadowSkills(fixture, 'no-binding-fields-deny')
  const mainDeny = await runMain(second.adapterFor(), 'no-binding-fields-deny')
  assert.deepEqual(mainDeny.skills, SYSTEM_ONLY)
  assert.deepEqual(earlyDeny, mainDeny.skills)
  second.dispose()
})

test('provider replacement restores registrations in order, cleans up and rolls back failed apply', async (t) => {
  const fixture = createFixture(t)
  const shared = makeShared()
  applyPresetHost(fixture, shared, { requirementsPath: fixture.allowPath })

  const denyRow = applyProviderRow(fixture, shared, {
    requirementsLayers: [fixture.denyLayer],
    captureFile: join(fixture.root, 'capture-1.jsonl'),
  })
  const first = addSession(shared, fixture, 'replacement-1')
  await fire(shared, 'agent/created', { agent: first.agent, source: 'startup', signal: undefined })
  const firstMain = await runMain(denyRow.adapterFor(), 'replacement-1')
  assert.deepEqual(firstMain.skills, SYSTEM_ONLY)
  assert.deepEqual(shadowSkills(fixture, 'replacement-1'), firstMain.skills)

  const allowRow = applyProviderRow(fixture, shared, {
    requirementsLayers: [fixture.allowLayer],
    captureFile: join(fixture.root, 'capture-2.jsonl'),
  })
  const second = addSession(shared, fixture, 'replacement-2')
  await fire(shared, 'agent/created', { agent: second.agent, source: 'startup', signal: undefined })
  const secondMain = await runMain(allowRow.adapterFor(), 'replacement-2')
  assert.deepEqual(secondMain.skills, ALL_SKILLS)
  assert.deepEqual(shadowSkills(fixture, 'replacement-2'), secondMain.skills)

  allowRow.dispose()
  const third = addSession(shared, fixture, 'replacement-3')
  await fire(shared, 'agent/created', { agent: third.agent, source: 'startup', signal: undefined })
  assert.deepEqual(shadowSkills(fixture, 'replacement-3'), SYSTEM_ONLY)

  denyRow.dispose()
  const fourth = addSession(shared, fixture, 'replacement-4')
  await fire(shared, 'agent/created', { agent: fourth.agent, source: 'startup', signal: undefined })
  assert.deepEqual(shadowSkills(fixture, 'replacement-4'), ALL_SKILLS)

  // Disposing an older shadowed row must not remove the newer active row.
  const olderAllowRow = applyProviderRow(fixture, shared, {
    requirementsLayers: [fixture.allowLayer],
    captureFile: join(fixture.root, 'capture-older.jsonl'),
  })
  const newerDenyRow = applyProviderRow(fixture, shared, {
    requirementsLayers: [fixture.denyLayer],
    captureFile: join(fixture.root, 'capture-newer.jsonl'),
  })
  olderAllowRow.dispose()
  const fifth = addSession(shared, fixture, 'replacement-5')
  await fire(shared, 'agent/created', { agent: fifth.agent, source: 'startup', signal: undefined })
  assert.deepEqual(shadowSkills(fixture, 'replacement-5'), SYSTEM_ONLY)
  newerDenyRow.dispose()
  const sixth = addSession(shared, fixture, 'replacement-6')
  await fire(shared, 'agent/created', { agent: sixth.agent, source: 'startup', signal: undefined })
  assert.deepEqual(shadowSkills(fixture, 'replacement-6'), ALL_SKILLS)
})

test('failed provider apply rolls back registered requirements', async (t) => {
  const fixture = createFixture(t)
  const shared = makeShared()
  applyPresetHost(fixture, shared, { requirementsPath: fixture.allowPath })
  assert.throws(() => {
    applyProviderRow(fixture, shared, [
      { provider: 'rollback-a', requirementsLayers: [fixture.denyLayer] },
      { provider: 'rollback-b' },
    ], { failAfter: 1 })
  }, /synthetic adapter failure/)
  const { agent } = addSession(shared, fixture, 'rollback-session', { provider: 'rollback-a' })
  await fire(shared, 'agent/created', { agent, source: 'startup', signal: undefined })
  assert.deepEqual(shadowSkills(fixture, 'rollback-session'), ALL_SKILLS)
})

test('manual and automatic compaction preserve the start binding requirements snapshot', async (t) => {
  const fixture = createFixture(t)
  const shared = makeShared()
  const autoPre = join(fixture.root, 'auto-pre.jsonl')
  const autoPost = join(fixture.root, 'auto-post.jsonl')
  const manualPre = join(fixture.root, 'manual-pre.jsonl')
  const manualPost = join(fixture.root, 'manual-post.jsonl')
  applyPresetHost(fixture, shared, {
    hooksBypassTrust: true,
    requirementsPath: fixture.denyPath,
  })
  installCopyHooks(fixture, { PreCompact: autoPre, PostCompact: autoPost })
  const startRow = applyProviderRow(fixture, shared, {
    requirementsLayers: [fixture.allowLayer],
    captureFile: join(fixture.root, 'capture-compact.jsonl'),
  })
  const wire = await runMain(startRow.adapterFor(), 'compile-wire-check')
  assert.deepEqual(wire.skills, ALL_SKILLS)

  let onCompaction = () => {}
  const engine = {
    async compactIfNeeded(agent, trigger, signal) {
      return this.compactRegion('s1', 'e1', agent, signal)
    },
    async compactRegion() {
      onCompaction()
      return { shadowedSeqs: ['s1'] }
    },
    async compactNow() {
      onCompaction()
      return { shadowedSeqs: ['s1'] }
    },
  }
  const compactionCtx = {
    compaction: engine,
    on() { return () => {} },
    effect(fn) { fn() },
    get(name) {
      if (name === 'compaction') return engine
      return undefined
    },
    workingDirectory: { async ensure() { return fixture.proj } },
  }
  applyCompaction(compactionCtx, {})

  const makeCompactionAgent = (id, provider = 'codex-replica-test') => {
    const { agent, session } = addSession(shared, fixture, id, { provider })
    session.surface = { nodes: [] }
    session.eventAt = () => undefined
    session.append = (type, data, options = {}) => {
      const event = { type, data, seq: 0, ...options }
      return event
    }
    return agent
  }

  let mutatedRow
  const autoAgent = makeCompactionAgent('compact-auto')
  onCompaction = () => {
    if (mutatedRow !== undefined) return
    mutatedRow = applyProviderRow(fixture, shared, {
      requirementsLayers: [fixture.denyLayer],
      captureFile: join(fixture.root, 'capture-compact-deny.jsonl'),
    })
  }
  await engine.compactIfNeeded(autoAgent, 'pressure', new AbortController().signal)
  assert.equal(existsSync(autoPre), true, 'automatic PreCompact shadow was written')
  assert.equal(existsSync(autoPost), true, 'automatic PostCompact shadow was written')
  assert.deepEqual(skillsFromSnapshot(autoPre), wire.skills)
  assert.deepEqual(skillsFromSnapshot(autoPost), wire.skills)
  assert.ok(skillsFromSnapshot(autoPre).includes(PLUGIN_SKILL))
  assert.ok(skillsFromSnapshot(autoPost).includes(PLUGIN_SKILL))
  mutatedRow.dispose()
  mutatedRow = undefined

  installCopyHooks(fixture, { PreCompact: manualPre, PostCompact: manualPost })
  const manualAgent = makeCompactionAgent('compact-manual')
  await engine.compactNow(manualAgent, new AbortController().signal)
  assert.equal(existsSync(manualPre), true, 'manual PreCompact shadow was written')
  assert.equal(existsSync(manualPost), true, 'manual PostCompact shadow was written')
  assert.deepEqual(skillsFromSnapshot(manualPre), wire.skills)
  assert.deepEqual(skillsFromSnapshot(manualPost), wire.skills)
})

test('binding requirements do not change early hook discovery or execution', async (t) => {
  const fixture = createFixture(t)
  const shared = makeShared()
  const marker = join(fixture.root, 'binding-hook-ran')
  const hookLayer = `${fixture.allowText}\n[[hooks.SessionStart]]\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(`printf x >> ${JSON.stringify(marker)}; printf '{}'`)}\n`
  applyPresetHost(fixture, shared, {
    hooksBypassTrust: true,
    requirementsPath: fixture.allowPath,
  })
  applyProviderRow(fixture, shared, {
    requirementsLayers: [{ source: 'system', text: hookLayer }],
    captureFile: join(fixture.root, 'capture-hooks.jsonl'),
  })
  const { agent } = addSession(shared, fixture, 'binding-hook-scope')
  await fire(shared, 'agent/created', { agent, source: 'startup', signal: undefined })
  await runPreStep(shared, agent)
  assert.equal(existsSync(marker), false, 'binding requirements hooks must not enter early hook discovery')
  assert.deepEqual(shadowSkills(fixture, 'binding-hook-scope'), ALL_SKILLS)
})

test('concurrent and parent-child sessions resolve requirements by their own provider binding', async (t) => {
  const fixture = createFixture(t)
  const shared = makeShared()
  applyPresetHost(fixture, shared, {
    hooksBypassTrust: true,
    requirementsPath: fixture.denyPath,
  })
  const row = applyProviderRow(fixture, shared, [
    {
      provider: 'codex-replica-a',
      requirementsLayers: [fixture.denyLayer],
      captureFile: join(fixture.root, 'capture-a.jsonl'),
    },
    {
      provider: 'codex-replica-b',
      requirementsLayers: [fixture.allowLayer],
      captureFile: join(fixture.root, 'capture-b.jsonl'),
    },
  ])
  const rootA = addSession(shared, fixture, 'concurrent-a', { provider: 'codex-replica-a' })
  const rootB = addSession(shared, fixture, 'concurrent-b', { provider: 'codex-replica-b' })
  const childB = addSession(shared, fixture, 'child-b', {
    provider: 'codex-replica-b',
    header: { origin: 'subagent', parentSession: 'concurrent-a' },
  })
  await fire(shared, 'agent/created', { agent: rootA.agent, source: 'startup', signal: undefined })
  await fire(shared, 'agent/created', { agent: rootB.agent, source: 'startup', signal: undefined })
  assert.deepEqual(shadowSkills(fixture, 'concurrent-a'), SYSTEM_ONLY)
  assert.deepEqual(shadowSkills(fixture, 'concurrent-b'), ALL_SKILLS)

  outbound = []
  await Promise.all([
    runMain(row.adapterFor('codex-replica-a'), 'concurrent-a'),
    runMain(row.adapterFor('codex-replica-b'), 'concurrent-b'),
  ])
  const wireSkills = outbound.map((entry) => skillsFromBody(entry.body)).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  assert.deepEqual(wireSkills, [SYSTEM_ONLY, ALL_SKILLS].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))))
  assert.deepEqual(shadowSkills(fixture, 'concurrent-a'), SYSTEM_ONLY)
  assert.deepEqual(shadowSkills(fixture, 'concurrent-b'), ALL_SKILLS)

  // The child transcript is keyed by child session id, so it must use the
  // child's provider binding even when the parent agent is passed alongside.
  await runSubagentStartHook(row.ctx, rootA.agent, 'child-b', fixture.proj, undefined, {
    model: 'gpt-5.5',
    bypassHookTrust: true,
    hookOutputDir: fixture.hookOut,
    codexHome: fixture.codexHome,
    requirementsPath: fixture.denyPath,
  })
  assert.deepEqual(shadowSkills(fixture, 'child-b'), ALL_SKILLS)

  await runPreStep(shared, childB.agent)
  assert.deepEqual(shadowSkills(fixture, 'child-b'), ALL_SKILLS)
})

test('captured request requirements win over a provider replaced during the request', async (t) => {
  const fixture = createFixture(t)
  const shared = makeShared()
  const postModelSnapshot = join(fixture.root, 'post-model-captured.jsonl')
  applyPresetHost(fixture, shared, {
    hooksBypassTrust: true,
    requirementsPath: fixture.allowPath,
  })
  installCopyHooks(fixture, { PostModelRequest: postModelSnapshot })
  const denyRow = applyProviderRow(fixture, shared, {
    requirementsLayers: [fixture.denyLayer],
    captureFile: join(fixture.root, 'capture-captured.jsonl'),
  })
  const { agent } = addSession(shared, fixture, 'captured-inflight')
  await fire(shared, 'agent/created', { agent, source: 'startup', signal: undefined })
  assert.deepEqual(shadowSkills(fixture, 'captured-inflight'), SYSTEM_ONLY)

  let replacement
  onFetch = async () => {
    if (replacement !== undefined) return
    replacement = applyProviderRow(fixture, shared, {
      requirementsLayers: [fixture.allowLayer],
      captureFile: join(fixture.root, 'capture-replacement.jsonl'),
    })
  }
  try {
    const main = await runMain(denyRow.adapterFor(), 'captured-inflight')
    assert.deepEqual(main.skills, SYSTEM_ONLY)
    assert.deepEqual(shadowSkills(fixture, 'captured-inflight'), main.skills)
    assert.deepEqual(skillsFromSnapshot(postModelSnapshot), main.skills)
  } finally {
    onFetch = null
  }

  const next = addSession(shared, fixture, 'after-replacement')
  await fire(shared, 'agent/created', { agent: next.agent, source: 'startup', signal: undefined })
  const nextMain = await runMain(replacement.adapterFor(), 'after-replacement')
  assert.deepEqual(nextMain.skills, ALL_SKILLS)
  assert.deepEqual(shadowSkills(fixture, 'after-replacement'), nextMain.skills)
})

test('automatic token-budget reset from the root preset snapshots binding requirements across Pre and Post', async (t) => {
  const fixture = createFixture(t)
  const shared = makeShared()
  const prePath = join(fixture.root, 'budget-pre.jsonl')
  const postPath = join(fixture.root, 'budget-post.jsonl')
  applyPresetHost(fixture, shared, {
    hooksBypassTrust: true,
    requirementsPath: fixture.denyPath,
    tokenBudget: { enabled: true },
  })
  installCopyHooks(fixture, { PreCompact: prePath, PostCompact: postPath })
  const startRow = applyProviderRow(fixture, shared, {
    requirementsLayers: [fixture.allowLayer],
    captureFile: join(fixture.root, 'capture-budget.jsonl'),
  })
  const { agent, session, events } = addSession(shared, fixture, 'auto-budget-reset')
  session.surface = { nodes: [] }
  session.eventAt = () => undefined
  let switched = false
  session.append = (type, data, options = {}) => {
    const event = { type, data, seq: events.length, ...options }
    events.push(event)
    if (!switched && type === 'compaction/start') {
      switched = true
      applyProviderRow(fixture, shared, {
        requirementsLayers: [fixture.denyLayer],
        captureFile: join(fixture.root, 'capture-budget-deny.jsonl'),
      })
    }
    return event
  }
  requestNewContextWindow('auto-budget-reset')
  const decision = await runPreStep(shared, agent)
  assert.equal(decision.kind, 'enter')
  assert.equal(switched, true, 'binding switched during the token-budget reset')
  assert.equal(existsSync(prePath), true, 'automatic PreCompact shadow was written')
  assert.equal(existsSync(postPath), true, 'automatic PostCompact shadow was written')
  const wire = await runMain(startRow.adapterFor(), 'auto-budget-wire-check')
  assert.deepEqual(wire.skills, ALL_SKILLS)
  assert.deepEqual(skillsFromSnapshot(prePath), wire.skills)
  assert.deepEqual(skillsFromSnapshot(postPath), wire.skills)
})

test('automatic token-budget reset shadows explicit pre-step modelSelection provider over current and session route', async (t) => {
  for (const [label, sessionProvider] of [
    ['selection-b-session-a', 'codex-replica-a'],
    ['selection-b-session-b', 'codex-replica-b'],
  ]) {
    const result = await runAutoBudgetResetScenario(t, label, {
      agentProvider: 'codex-replica-a',
      sessionProvider,
      selectionProvider: 'codex-replica-b',
    })
    assert.deepEqual(result.preSkills, SYSTEM_ONLY, `${label}: PreCompact shadow follows explicit modelSelection`)
    assert.deepEqual(result.postSkills, SYSTEM_ONLY, `${label}: PostCompact shadow follows explicit modelSelection`)
  }
})

test('automatic token-budget reset keeps current over stale route and falls back for selection, route and explicit empty', async (t) => {
  const currentOverStaleRoute = await runAutoBudgetResetScenario(t, 'no-selection-current-over-stale-route', {
    agentProvider: 'codex-replica-a',
    sessionProvider: 'codex-replica-b',
  })
  assert.deepEqual(currentOverStaleRoute.preSkills, ALL_SKILLS, 'PreCompact shadow prefers current over stale route')
  assert.deepEqual(currentOverStaleRoute.postSkills, ALL_SKILLS, 'PostCompact shadow prefers current over stale route')

  const routeFallback = await runAutoBudgetResetScenario(t, 'no-selection-no-current-route-fallback', {
    agentProvider: null,
    sessionProvider: 'codex-replica-b',
  })
  assert.deepEqual(routeFallback.preSkills, SYSTEM_ONLY, 'PreCompact shadow falls back to session route')
  assert.deepEqual(routeFallback.postSkills, SYSTEM_ONLY, 'PostCompact shadow falls back to session route')

  const presetFallback = await runAutoBudgetResetScenario(t, 'no-selection-no-route-preset-fallback', {
    agentProvider: null,
    sessionProvider: null,
    presetDenyPath: true,
  })
  assert.deepEqual(presetFallback.preSkills, SYSTEM_ONLY, 'PreCompact shadow falls back to preset requirements')
  assert.deepEqual(presetFallback.postSkills, SYSTEM_ONLY, 'PostCompact shadow falls back to preset requirements')

  const explicitEmpty = await runAutoBudgetResetScenario(t, 'explicit-empty-with-selection-b', {
    agentProvider: 'codex-replica-a',
    sessionProvider: 'codex-replica-a',
    selectionProvider: 'codex-replica-b',
    explicitEmpty: true,
  })
  assert.deepEqual(explicitEmpty.preSkills, ALL_SKILLS, 'PreCompact shadow keeps explicit empty preset override')
  assert.deepEqual(explicitEmpty.postSkills, ALL_SKILLS, 'PostCompact shadow keeps explicit empty preset override')
})

async function runAutoBudgetResetModelScenario(t, label, options = {}) {
  const fixture = createFixture(t)
  const shared = makeShared()
  const hookLog = join(fixture.root, `${label}-compact-hooks.jsonl`)
  const snapshotDir = join(fixture.root, `${label}-compact-snaps`)
  applyPresetHost(fixture, shared, {
    hooksBypassTrust: true,
    tokenBudget: { enabled: true },
  })
  installCompactionModelCaptureHooks(fixture, hookLog, snapshotDir)
  const row = applyProviderRow(fixture, shared, [
    {
      provider: 'codex-replica-a',
      requirementsLayers: [fixture.allowLayer],
      captureFile: join(fixture.root, `${label}-capture-a.jsonl`),
    },
    {
      provider: 'codex-replica-b',
      requirementsLayers: [fixture.denyLayer],
      captureFile: join(fixture.root, `${label}-capture-b.jsonl`),
    },
  ])
  const id = `auto-budget-model-${label}`
  const sessionModel = options.sessionModel ?? 'gpt-5.5'
  const sessionProvider = options.sessionProvider ?? 'codex-replica-a'
  const headerModel = options.headerModel ?? sessionModel
  const liveModel = options.liveModel ?? sessionModel
  const events = []
  const append = (type, data, appendOptions = {}) => {
    const event = { type, data, seq: events.length, ...appendOptions }
    events.push(event)
    return event
  }
  const requestHeader = () => {
    const event = [...events].reverse().find((candidate) => candidate.type === 'request/header')
    return event?.data?.header
  }
  const requestContext = () => {
    const event = [...events].reverse().find((candidate) => candidate.type === 'request/context')
    return event?.data ?? { provider: sessionProvider, model: headerModel }
  }
  append('request/header', {
    header: { config: { provider: sessionProvider, model: headerModel }, tools: [] },
    reason: 'initial',
  })
  append('request/context', { provider: sessionProvider, model: headerModel })
  append('assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: [] },
    usage: { totalTokens: 500000, inputTokens: 500000, outputTokens: 0 },
    stream: [],
  })
  const session = {
    id,
    header: { id, cwd: fixture.proj, model: headerModel, agentPreset: 'codex' },
    surface: { nodes: [] },
    snapshotEvents: () => events,
    eventAt: (eventSeq) => events.find((event) => event.seq === eventSeq),
    requestHeader,
    requestContext,
    append,
  }
  let selection = { provider: sessionProvider, model: liveModel }
  const agent = {
    id,
    session,
    options: { provider: sessionProvider, model: liveModel },
    model: {
      current: () => ({ ...selection }),
      select(next) {
        if (next.provider === selection.provider && next.model === selection.model) return
        selection = { ...next }
        append('model/selection', { ...next })
      },
    },
    inject() {},
    steer() {},
  }
  shared.sessions.set(id, session)
  shared.agents.set(id, agent)
  const expectedSelectionEvents = []
  let simulatedSelection = { ...selection }
  const noteSelection = (target) => {
    if (target.provider === simulatedSelection.provider && target.model === simulatedSelection.model) return
    simulatedSelection = { ...target }
    expectedSelectionEvents.push({ ...target })
  }
  if (options.preCaptureSelection !== undefined) {
    const target = { provider: options.preCaptureProvider ?? sessionProvider, model: options.preCaptureSelection }
    agent.model.select(target)
    noteSelection(target)
  }
  const captured = agent.model.current()
  const switchTargets = (options.switchSequence ?? (options.switchTo === undefined ? [] : [options.switchTo]))
    .map((target) => ({ provider: target.provider ?? sessionProvider, model: target.model }))
  if (options.switchMode === 'before-pre-step') {
    for (const target of switchTargets) {
      agent.model.select(target)
      noteSelection(target)
    }
  }
  if (options.switchMode === 'on-compaction-start') {
    const originalAppend = session.append
    let switched = false
    session.append = (type, data, appendOptions = {}) => {
      const event = originalAppend(type, data, appendOptions)
      if (!switched && type === 'compaction/start') {
        switched = true
        for (const target of switchTargets) {
          agent.model.select(target)
          noteSelection(target)
        }
      }
      return event
    }
  }
  requestNewContextWindow(id)
  const payloadOverrides = options.explicitSelection === false
    ? {}
    : { modelSelection: options.payloadModelSelection ?? { ...captured } }
  const decision = await runPreStep(shared, agent, payloadOverrides)
  assert.equal(decision.kind, 'enter', `${label}: pre-step decision`)
  assert.equal(existsSync(hookLog), true, `${label}: PreCompact and PostCompact hooks ran`)
  const hookPayloads = readJsonl(hookLog)
  const pre = hookPayloads.find((payload) => payload.hook_event_name === 'PreCompact')
  const post = hookPayloads.find((payload) => payload.hook_event_name === 'PostCompact')
  assert.ok(pre, `${label}: PreCompact payload captured`)
  assert.ok(post, `${label}: PostCompact payload captured`)
  const prePath = join(snapshotDir, 'PreCompact.jsonl')
  const postPath = join(snapshotDir, 'PostCompact.jsonl')
  assert.equal(existsSync(prePath), true, `${label}: PreCompact transcript captured`)
  assert.equal(existsSync(postPath), true, `${label}: PostCompact transcript captured`)
  const selectionEvents = events
    .filter((event) => event.type === 'model/selection')
    .map((event) => event.data)
  assert.deepEqual(
    selectionEvents,
    expectedSelectionEvents,
    `${label}: session model/selection history is preserved unchanged`,
  )
  assert.deepEqual(
    agent.model.current(),
    { ...simulatedSelection },
    `${label}: live agent model matches the recorded selections`,
  )
  const result = {
    captured,
    headerModel,
    liveModel,
    finalLiveModel: simulatedSelection.model,
    sessionProvider,
    selectionEvents,
    expectedSelectionEvents,
    pre,
    post,
    preEntries: readJsonl(prePath),
    postEntries: readJsonl(postPath),
    prePath,
    postPath,
    preSkills: skillsFromSnapshot(prePath),
    postSkills: skillsFromSnapshot(postPath),
  }
  row.dispose()
  return result
}

test('automatic token-budget reset freezes the explicit captured step model for PreCompact and PostCompact across switch directions, model-only and repeated switches', async (t) => {
  const scenarios = [
    ['cross-a-to-b', {
      sessionProvider: 'codex-replica-a',
      sessionModel: 'gpt-5.5',
      switchTo: { provider: 'codex-replica-b', model: 'gpt-5.6-luna' },
      switchMode: 'before-pre-step',
    }],
    ['cross-b-to-a', {
      sessionProvider: 'codex-replica-b',
      sessionModel: 'gpt-5.6-luna',
      switchTo: { provider: 'codex-replica-a', model: 'gpt-5.5' },
      switchMode: 'before-pre-step',
    }],
    ['model-only-a-to-b', {
      sessionProvider: 'codex-replica-a',
      sessionModel: 'gpt-5.5',
      switchTo: { provider: 'codex-replica-a', model: 'gpt-5.6-luna' },
      switchMode: 'before-pre-step',
    }],
    ['model-only-b-to-a', {
      sessionProvider: 'codex-replica-b',
      sessionModel: 'gpt-5.6-luna',
      switchTo: { provider: 'codex-replica-b', model: 'gpt-5.5' },
      switchMode: 'before-pre-step',
    }],
    ['double-switch-back-to-captured', {
      sessionProvider: 'codex-replica-a',
      sessionModel: 'gpt-5.5',
      switchSequence: [
        { provider: 'codex-replica-a', model: 'gpt-5.6-luna' },
        { provider: 'codex-replica-a', model: 'gpt-5.5' },
      ],
      switchMode: 'before-pre-step',
    }],
  ]
  for (const [label, options] of scenarios) {
    const result = await runAutoBudgetResetModelScenario(t, label, options)
    assert.equal(result.pre.model, result.captured.model, `${label}: PreCompact payload uses the captured step model`)
    assert.equal(result.post.model, result.captured.model, `${label}: PostCompact payload uses the captured step model`)
    assert.equal(
      transcriptSessionMetaModel(result.preEntries),
      result.captured.model,
      `${label}: PreCompact session_meta keeps the historical original model`,
    )
    assert.equal(
      transcriptSessionMetaModel(result.postEntries),
      result.captured.model,
      `${label}: PostCompact session_meta keeps the historical original model`,
    )
    const postThreadSettings = new Set(transcriptThreadSettingsModels(result.postEntries))
    for (const selection of result.expectedSelectionEvents) {
      assert.ok(
        postThreadSettings.has(selection.model),
        `${label}: PostCompact transcript preserves the recorded selection setting ${selection.model}`,
      )
    }
    assert.ok(
      transcriptModelStrings(result.postEntries).includes(result.captured.model),
      `${label}: PostCompact transcript still includes the historical step model`,
    )
    const expectedSkills = result.sessionProvider === 'codex-replica-a' ? ALL_SKILLS : SYSTEM_ONLY
    assert.deepEqual(result.preSkills, expectedSkills, `${label}: PreCompact binding requirements unchanged`)
    assert.deepEqual(result.postSkills, expectedSkills, `${label}: PostCompact binding requirements unchanged`)
  }
})

test('automatic token-budget reset keeps the captured step model when a switch lands during the reset', async (t) => {
  const result = await runAutoBudgetResetModelScenario(t, 'switch-on-compaction-start', {
    sessionProvider: 'codex-replica-a',
    sessionModel: 'gpt-5.5',
    switchTo: { provider: 'codex-replica-b', model: 'gpt-5.6-luna' },
    switchMode: 'on-compaction-start',
  })
  assert.equal(result.pre.model, result.captured.model, 'PreCompact payload uses the captured step model')
  assert.equal(result.post.model, result.captured.model, 'PostCompact payload uses the captured step model')
  assert.deepEqual(
    result.selectionEvents,
    [{ provider: 'codex-replica-b', model: 'gpt-5.6-luna' }],
    'the mid-reset switch remains in session history',
  )
  assert.equal(transcriptSessionMetaModel(result.preEntries), result.captured.model)
  assert.equal(transcriptSessionMetaModel(result.postEntries), result.captured.model)
  assert.ok(
    transcriptThreadSettingsModels(result.postEntries).includes('gpt-5.6-luna'),
    'PostCompact transcript preserves the setting recorded during the reset',
  )
  assert.deepEqual(result.preSkills, ALL_SKILLS)
  assert.deepEqual(result.postSkills, ALL_SKILLS)
})

test('automatic token-budget reset without explicit selection keeps original hook live-over-header fallback', async (t) => {
  const noSwitch = await runAutoBudgetResetModelScenario(t, 'no-selection-header-ne-live', {
    sessionProvider: 'codex-replica-a',
    headerModel: 'gpt-5.6-luna',
    liveModel: 'gpt-5.5',
    explicitSelection: false,
    switchMode: 'none',
  })
  assert.equal(noSwitch.pre.model, 'gpt-5.5', 'PreCompact uses the live model over the historical header')
  assert.equal(noSwitch.post.model, 'gpt-5.5', 'PostCompact uses the live model over the historical header')
  assert.deepEqual(noSwitch.selectionEvents, [], 'no selection event is invented')
  assert.equal(
    transcriptSessionMetaModel(noSwitch.postEntries),
    'gpt-5.6-luna',
    'shadow session_meta keeps the historical header model',
  )
  assert.deepEqual(noSwitch.preSkills, ALL_SKILLS)
  assert.deepEqual(noSwitch.postSkills, ALL_SKILLS)

  const duringReset = await runAutoBudgetResetModelScenario(t, 'no-selection-during-reset', {
    sessionProvider: 'codex-replica-a',
    headerModel: 'gpt-5.6-luna',
    liveModel: 'gpt-5.5',
    switchTo: { provider: 'codex-replica-a', model: 'gpt-5.6-luna' },
    switchMode: 'on-compaction-start',
    explicitSelection: false,
  })
  assert.equal(duringReset.pre.model, 'gpt-5.5', 'PreCompact uses the live model before the reset switch')
  assert.equal(duringReset.post.model, 'gpt-5.6-luna', 'PostCompact uses the live model after the reset switch')
  assert.deepEqual(
    duringReset.selectionEvents,
    [{ provider: 'codex-replica-a', model: 'gpt-5.6-luna' }],
    'the live switch remains in session history',
  )
  assert.ok(
    transcriptThreadSettingsModels(duringReset.postEntries).includes('gpt-5.6-luna'),
    'PostCompact transcript preserves the live selection setting',
  )
  assert.equal(transcriptSessionMetaModel(duringReset.postEntries), 'gpt-5.6-luna')
  assert.deepEqual(duringReset.preSkills, ALL_SKILLS)
  assert.deepEqual(duringReset.postSkills, ALL_SKILLS)

  const emptySelection = await runAutoBudgetResetModelScenario(t, 'empty-model-selection-fallback', {
    sessionProvider: 'codex-replica-a',
    headerModel: 'gpt-5.6-luna',
    liveModel: 'gpt-5.5',
    payloadModelSelection: { provider: 'codex-replica-a', model: '' },
    switchMode: 'none',
  })
  assert.equal(emptySelection.pre.model, 'gpt-5.5', 'empty modelSelection.model is not captured as explicit')
  assert.equal(emptySelection.post.model, 'gpt-5.5', 'PostCompact keeps the live fallback for empty modelSelection.model')
  assert.deepEqual(emptySelection.preSkills, ALL_SKILLS)
  assert.deepEqual(emptySelection.postSkills, ALL_SKILLS)
})

test('reset hooks keep A history, explicit B step model, and C future selection settings in the shadow transcript', async (t) => {
  const historyModel = 'gpt-5.5'
  const stepModel = 'gpt-5.6-luna'
  const futureModel = 'gpt-5.6-sol'
  const result = await runAutoBudgetResetModelScenario(t, 'history-step-future', {
    sessionProvider: 'codex-replica-a',
    sessionModel: historyModel,
    headerModel: historyModel,
    liveModel: historyModel,
    preCaptureSelection: stepModel,
    switchTo: { provider: 'codex-replica-a', model: futureModel },
    switchMode: 'before-pre-step',
  })
  assert.equal(result.captured.model, stepModel, 'the explicit step selection is B')
  assert.deepEqual(
    result.selectionEvents,
    [
      { provider: 'codex-replica-a', model: stepModel },
      { provider: 'codex-replica-a', model: futureModel },
    ],
    'B step and C future selection events stay intact in session history',
  )
  assert.equal(result.pre.model, stepModel, 'PreCompact payload uses explicit B')
  assert.equal(result.post.model, stepModel, 'PostCompact payload uses explicit B')
  assert.equal(
    transcriptSessionMetaModel(result.preEntries),
    historyModel,
    'PreCompact session_meta keeps history model A',
  )
  assert.equal(
    transcriptSessionMetaModel(result.postEntries),
    historyModel,
    'PostCompact session_meta keeps history model A',
  )
  assert.ok(
    transcriptThreadSettingsModels(result.preEntries).includes(stepModel),
    'PreCompact transcript keeps step setting B',
  )
  assert.ok(
    transcriptThreadSettingsModels(result.postEntries).includes(stepModel),
    'PostCompact transcript keeps step setting B',
  )
  assert.ok(
    transcriptThreadSettingsModels(result.preEntries).includes(futureModel),
    'PreCompact transcript keeps future setting C',
  )
  assert.ok(
    transcriptThreadSettingsModels(result.postEntries).includes(futureModel),
    'PostCompact transcript keeps future setting C',
  )
  assert.ok(transcriptModelStrings(result.postEntries).includes(futureModel))
  assert.deepEqual(result.preSkills, ALL_SKILLS)
  assert.deepEqual(result.postSkills, ALL_SKILLS)
})

test('performTokenBudgetReset captures the step modelSelection model before the reset hooks and transcript', async (t) => {
  const fixture = createFixture(t)
  const shared = makeShared()
  const hookLog = join(fixture.root, 'direct-reset-hooks.jsonl')
  const snapshotDir = join(fixture.root, 'direct-reset-snaps')
  const ctx = applyPresetHost(fixture, shared, { tokenBudget: { enabled: true } })
  installCompactionModelCaptureHooks(fixture, hookLog, snapshotDir)
  const id = 'direct-reset-selection'
  const events = []
  const append = (type, data, appendOptions = {}) => {
    const event = { type, data, seq: events.length, ...appendOptions }
    events.push(event)
    return event
  }
  append('request/header', {
    header: { config: { provider: 'codex-replica-a', model: 'gpt-5.6-luna' }, tools: [] },
    reason: 'initial',
  })
  append('request/context', { provider: 'codex-replica-a', model: 'gpt-5.6-luna' })
  append('model/selection', { provider: 'codex-replica-a', model: 'gpt-5.5' })
  append('model/selection', { provider: 'codex-replica-a', model: 'gpt-5.6-sol' })
  const session = {
    id,
    header: { id, cwd: fixture.proj, model: 'gpt-5.6-luna' },
    surface: { nodes: [] },
    snapshotEvents: () => events,
    eventAt: (eventSeq) => events.find((event) => event.seq === eventSeq),
    requestHeader: () => ({ config: { provider: 'codex-replica-a', model: 'gpt-5.6-luna' }, tools: [] }),
    requestContext: () => ({ provider: 'codex-replica-a', model: 'gpt-5.6-luna' }),
    append,
  }
  const agent = {
    id,
    session,
    model: { current: () => ({ provider: 'codex-replica-a', model: 'gpt-5.6-sol' }) },
  }
  const { performTokenBudgetReset } = await import('../src/context.js')
  const { normalizeTokenBudgetConfig } = await import('../src/token-budget.js')
  const result = await performTokenBudgetReset(agent, ctx, {
    trigger: 'auto',
    tokenBudget: normalizeTokenBudgetConfig({ enabled: true }),
    modelSelection: { provider: 'codex-replica-a', model: 'gpt-5.5' },
    hookOptions: {
      enabled: true,
      bypassHookTrust: true,
      codexHome: fixture.codexHome,
      hookOutputDir: fixture.hookOut,
    },
  })
  assert.ok(result, 'token-budget reset completed')
  assert.equal(existsSync(hookLog), true, 'PreCompact and PostCompact hooks ran')
  const hookPayloads = readJsonl(hookLog)
  const pre = hookPayloads.find((payload) => payload.hook_event_name === 'PreCompact')
  const post = hookPayloads.find((payload) => payload.hook_event_name === 'PostCompact')
  assert.equal(pre?.model, 'gpt-5.5', 'PreCompact payload uses the explicit step modelSelection model')
  assert.equal(post?.model, 'gpt-5.5', 'PostCompact payload uses the explicit step modelSelection model')
  const prePath = join(snapshotDir, 'PreCompact.jsonl')
  const postPath = join(snapshotDir, 'PostCompact.jsonl')
  assert.equal(existsSync(prePath), true, 'PreCompact transcript captured')
  assert.equal(existsSync(postPath), true, 'PostCompact transcript captured')
  assert.deepEqual(
    events.filter((event) => event.type === 'model/selection').map((event) => event.data),
    [
      { provider: 'codex-replica-a', model: 'gpt-5.5' },
      { provider: 'codex-replica-a', model: 'gpt-5.6-sol' },
    ],
    'session selection events remain intact',
  )
  const preEntries = readJsonl(prePath)
  const postEntries = readJsonl(postPath)
  assert.equal(transcriptSessionMetaModel(preEntries), 'gpt-5.6-luna')
  assert.equal(transcriptSessionMetaModel(postEntries), 'gpt-5.6-luna')
  assert.ok(transcriptThreadSettingsModels(preEntries).includes('gpt-5.5'))
  assert.ok(transcriptThreadSettingsModels(postEntries).includes('gpt-5.5'))
  assert.ok(transcriptThreadSettingsModels(postEntries).includes('gpt-5.6-sol'))
})

test('runCompactionHook uses the explicit captured stepModel and preserves historical and future selection settings', async (t) => {
  const fixture = createFixture(t)
  const shared = makeShared()
  const hookLog = join(fixture.root, 'selection-hook.jsonl')
  const snapshotDir = join(fixture.root, 'selection-snaps')
  const ctx = applyPresetHost(fixture, shared, {})
  installCompactionModelCaptureHooks(fixture, hookLog, snapshotDir)
  const historyModel = 'gpt-5.5'
  const stepModel = 'gpt-5.6-luna'
  const futureModel = 'gpt-5.6-sol'
  const events = [
    {
      type: 'request/header',
      data: { header: { config: { provider: 'codex-replica-a', model: historyModel }, tools: [] } },
      seq: 0,
    },
    { type: 'request/context', data: { provider: 'codex-replica-a', model: historyModel }, seq: 1 },
    { type: 'model/selection', data: { provider: 'codex-replica-a', model: stepModel }, seq: 2 },
    { type: 'model/selection', data: { provider: 'codex-replica-a', model: futureModel }, seq: 3 },
  ]
  const agent = {
    id: 'selection-priority-agent',
    session: {
      id: 'selection-priority-agent',
      header: { id: 'selection-priority-agent', cwd: fixture.proj, model: historyModel },
      snapshotEvents: () => events,
      requestHeader: () => ({ config: { provider: 'codex-replica-a', model: historyModel }, tools: [] }),
      requestContext: () => ({ provider: 'codex-replica-a', model: historyModel }),
    },
    model: { current: () => ({ provider: 'codex-replica-a', model: futureModel }) },
  }
  const { runCompactionHook } = await import('../src/hooks.js')
  await runCompactionHook(agent, 'PreCompact', 'auto', {
    cwd: fixture.proj,
    ctx,
    bypassHookTrust: true,
    hookOutputDir: fixture.hookOut,
    codexHome: fixture.codexHome,
    stepModel,
  })
  const payloads = readJsonl(hookLog)
  assert.equal(payloads[0]?.model, stepModel, 'explicit captured step model wins over live selection and header')
  assert.deepEqual(
    events.filter((event) => event.type === 'model/selection').map((event) => event.data),
    [
      { provider: 'codex-replica-a', model: stepModel },
      { provider: 'codex-replica-a', model: futureModel },
    ],
    'selection events stay in history',
  )
  const entries = readJsonl(join(snapshotDir, 'PreCompact.jsonl'))
  assert.equal(transcriptSessionMetaModel(entries), historyModel, 'session_meta keeps historical original model')
  assert.ok(transcriptThreadSettingsModels(entries).includes(stepModel))
  assert.ok(transcriptThreadSettingsModels(entries).includes(futureModel), 'future selection setting is preserved')

  await runCompactionHook(agent, 'PreCompact', 'auto', {
    cwd: fixture.proj,
    ctx,
    bypassHookTrust: true,
    hookOutputDir: fixture.hookOut,
    codexHome: fixture.codexHome,
  })
  const payloadsAfter = readJsonl(hookLog)
  assert.equal(payloadsAfter.at(-1)?.model, futureModel, 'without explicit step model the live model wins over header')

  const fallbackLog = join(fixture.root, 'fallback-hook.jsonl')
  const fallbackDir = join(fixture.root, 'fallback-snaps')
  installCompactionModelCaptureHooks(fixture, fallbackLog, fallbackDir)
  const noHistoryAgent = {
    id: 'selection-fallback-agent',
    session: {
      id: 'selection-fallback-agent',
      header: { id: 'selection-fallback-agent', cwd: fixture.proj },
      snapshotEvents: () => [],
      requestContext: () => ({ provider: 'codex-replica-a' }),
    },
    model: { current: () => ({ provider: 'codex-replica-a', model: futureModel }) },
  }
  await runCompactionHook(noHistoryAgent, 'PreCompact', 'auto', {
    cwd: fixture.proj,
    ctx,
    bypassHookTrust: true,
    hookOutputDir: fixture.hookOut,
    codexHome: fixture.codexHome,
    stepModel,
  })
  assert.equal(readJsonl(fallbackLog).at(-1)?.model, stepModel)
  const fallbackEntries = readJsonl(join(fallbackDir, 'PreCompact.jsonl'))
  assert.equal(
    transcriptSessionMetaModel(fallbackEntries),
    stepModel,
    'resolveTranscriptPath receives the captured step model option',
  )
})

test('resume SessionStart prefers the same agent current provider over stale session metadata', async (t) => {
  const fixture = createFixture(t)
  const shared = makeShared()
  applyPresetHost(fixture, shared, {
    hooksBypassTrust: true,
    requirementsPath: fixture.denyPath,
  })
  const row = applyProviderRow(fixture, shared, [
    {
      provider: 'codex-replica-old',
      requirementsLayers: [fixture.denyLayer],
      captureFile: join(fixture.root, 'capture-old.jsonl'),
    },
    {
      provider: 'codex-replica-new',
      requirementsLayers: [fixture.allowLayer],
      captureFile: join(fixture.root, 'capture-new.jsonl'),
    },
  ])
  const { agent } = addSession(shared, fixture, 'resume-provider-switch', { provider: 'codex-replica-old' })
  // The durable session header/context still names the old provider, while
  // the same live agent's current selection is the new provider binding.
  agent.model = { current: () => ({ model: 'gpt-5.5', provider: 'codex-replica-new' }) }
  await fire(shared, 'agent/created', { agent, source: 'resume', signal: undefined })
  assert.deepEqual(shadowSkills(fixture, 'resume-provider-switch'), ALL_SKILLS)
  await runPreStep(shared, agent)
  assert.deepEqual(shadowSkills(fixture, 'resume-provider-switch'), ALL_SKILLS)
  const wire = await runMain(row.adapterFor('codex-replica-new'), 'resume-provider-switch')
  assert.deepEqual(wire.skills, ALL_SKILLS)
  assert.deepEqual(shadowSkills(fixture, 'resume-provider-switch'), wire.skills)
})

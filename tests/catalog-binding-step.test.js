import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { apply as applyPreset } from '../index.js'
import { apply as applyProvider } from '../src/provider-entry.js'
import { apply as applyPromptInstructions } from '../src/prompt-instructions-entry.js'
import { resetPresetTransportConfig } from '../src/preset-config.js'
import { resetCustomModelCatalogCache } from '../src/model-catalog.js'
import { classicInstructionsText, profileFor } from '../src/model-profiles.js'
import { resetTokenBudgetRuntime } from '../src/token-budget-runtime.js'
import { isolatedTestEnv } from './helpers/isolated-env.js'

const fetched = []
globalThis.fetch = async (url, init) => {
  fetched.push({ url: String(url), body: JSON.parse(init.body) })
  const sse = 'data: ' + JSON.stringify({
    type: 'response.completed',
    response: {
      id: 'resp_catalog_step',
      status: 'completed',
      output: [{ type: 'message', id: 'm_catalog_step', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
    },
  }) + '\n\n'
  return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

let messageCounter = 0

function catalogEntry(slug, template) {
  return {
    slug,
    display_name: slug,
    ...(template === undefined ? {} : { model_messages: { instructions_template: template } }),
    supported_reasoning_levels: [{ effort: 'high' }, { effort: 'medium' }],
    default_reasoning_level: 'high',
  }
}

function writeCatalog(path, entries) {
  writeFileSync(path, JSON.stringify({ models: entries.map(([slug, template]) => catalogEntry(slug, template)) }), 'utf8')
}

function writeHome(root, name, { template, slug = 'gpt-5.5' }) {
  const home = join(root, name)
  mkdirSync(home, { recursive: true })
  writeCatalog(join(home, 'catalog.json'), [[slug, template]])
  writeFileSync(join(home, 'config.toml'), 'model_catalog_json = "catalog.json"\n', 'utf8')
  return home
}

function makeCatalogHomes(root) {
  const homeA = join(root, 'codex-home-a')
  const homeB = join(root, 'codex-home-b')
  mkdirSync(homeA, { recursive: true })
  mkdirSync(homeB, { recursive: true })
  const pathA = join(homeA, 'catalog-a.json')
  const pathB = join(homeB, 'catalog-b.json')
  writeCatalog(pathA, [['gpt-5.5', 'CATALOG_A_TEMPLATE']])
  writeFileSync(join(homeA, 'config.toml'), 'model_catalog_json = "catalog-a.json"\n', 'utf8')
  writeCatalog(pathB, [['gpt-5.5', 'CATALOG_B_TEMPLATE']])
  writeFileSync(join(homeB, 'config.toml'), 'model_catalog_json = "catalog-b.json"\n', 'utf8')
  return { homeA, homeB, pathA, pathB }
}

function makeSharedGet(shared) {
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

function createHost(t) {
  const root = mkdtempSync(join(isolatedTestEnv.temp, 'catalog-step-'))
  const cwd = join(root, 'project')
  mkdirSync(join(cwd, '.git'), { recursive: true })
  const handlers = new Map()
  const sessions = new Map()
  const agents = new Map()
  const adapters = new Map()
  const promptVariables = new Map()
  const cleanups = []
  let disposed = false
  const sharedGet = makeSharedGet({ sessions, agents })
  const host = { root, cwd, handlers, sessions, agents, adapters, promptVariables }

  host.applyPreset = (config = {}) => {
    const presetCtx = {
      tools: {
        register() { return { dispose() {} } },
        getAll() { return [] },
        get() { return undefined },
      },
      get: sharedGet,
      on(name, fn) {
        if (!handlers.has(name)) handlers.set(name, [])
        handlers.get(name).push(fn)
        return () => {}
      },
      effect(fn) {
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
        return cleanup
      },
      workingDirectory: { async ensure() { return cwd } },
    }
    applyPreset(presetCtx, {
      hooks: false,
      hooksEnabled: false,
      includeDshSkills: false,
      environmentTimezone: 'UTC',
      enableUpdatePlan: false,
      ...config,
    })
  }

  host.applyPromptRow = (config = {}) => {
    const promptCtx = {
      systemPrompt: {
        variable(name, resolve) {
          promptVariables.set(name, resolve)
          return () => {
            if (promptVariables.get(name) === resolve) promptVariables.delete(name)
          }
        },
      },
      effect(fn) {
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
        return cleanup
      },
    }
    applyPromptInstructions(promptCtx, config)
  }

  host.instructionsFor = (agent, selection) => {
    const resolve = promptVariables.get('codex_instructions')
    assert.ok(resolve, 'prompt instructions variable must be registered')
    return resolve({ agent, modelSelection: selection })
  }

  host.applyBindings = (bindings) => {
    const rowCleanups = []
    const providerCtx = {
      get: sharedGet,
      on() { return () => {} },
      effect(fn) {
        const cleanup = fn()
        if (typeof cleanup === 'function') rowCleanups.push(cleanup)
        return cleanup
      },
      workingDirectory: { async ensure() { return cwd } },
      llm: {
        registerAdapter(ids, adapter) {
          for (const id of ids) adapters.set(id, adapter)
          return () => {
            for (const id of ids) if (adapters.get(id) === adapter) adapters.delete(id)
          }
        },
        async *stream() {},
        async listModels() { return [] },
        async resolveModelInfo(provider, model) {
          return {
            provider,
            id: model,
            name: model,
            context: { contextWindow: 999 },
            inputModalities: ['text'],
            reasoning: {
              efforts: [{ id: 'high', name: 'High' }, { id: 'medium', name: 'Medium' }],
              defaultEffort: 'high',
            },
          }
        },
      },
    }
    applyProvider(providerCtx, {
      bindings: bindings.map((entry) => ({
        upstreamProvider: 'mock-upstream',
        transport: 'responses',
        auth: 'api-key',
        baseURL: 'http://127.0.0.1:9',
        apiKeyEnv: 'DUMMY',
        skillsInstructions: false,
        toolsContext: false,
        ...entry,
      })),
    })
    let rowDisposed = false
    const dispose = () => {
      if (rowDisposed) return
      rowDisposed = true
      for (const cleanup of rowCleanups.splice(0).reverse()) {
        try { cleanup() } catch { /* best effort */ }
      }
    }
    cleanups.push(dispose)
    return { dispose }
  }

  host.dispose = () => {
    if (disposed) return
    disposed = true
    for (const cleanup of cleanups.splice(0).reverse()) {
      try { cleanup() } catch { /* best effort */ }
    }
  }

  t.after(() => {
    host.dispose()
    resetPresetTransportConfig()
    resetTokenBudgetRuntime()
    resetCustomModelCatalogCache()
    fetched.length = 0
    rmSync(root, { recursive: true, force: true })
  })
  return host
}

function addSession(host, id, route = {}) {
  let current = {
    provider: route.provider,
    model: route.model ?? 'old-model-x',
    reasoningEffort: route.reasoningEffort ?? 'high',
  }
  const session = {
    id,
    header: { id, cwd: host.cwd, origin: 'user' },
    snapshotEvents: () => [],
    deriveMessages: () => [],
    toolHistory: () => [],
    surface: { contentGeneration: 0, nodes: [], replaceGeneration: 0 },
    requestHeader: () => ({
      config: { provider: current.provider, model: current.model, reasoningEffort: current.reasoningEffort },
      adapterDefaults: {},
    }),
    requestContext: () => ({ provider: current.provider }),
    append(event) { return { seq: 0, ...event } },
  }
  const agent = {
    id: `agent-${id}`,
    session,
    model: { current: () => ({ ...current }) },
  }
  host.sessions.set(id, session)
  host.agents.set(agent.id, agent)
  return {
    session,
    agent,
    setRoute(next) {
      current = { ...current, ...next }
    },
  }
}

async function runPreStep(host, agent, selection) {
  const message = {
    id: `user-${++messageCounter}`,
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'hello' }],
  }
  let decision = { kind: 'enter', messages: [message] }
  const handlers = host.handlers.get('agent/pre-step') ?? []
  assert.equal(handlers.length, 1, 'preset must register one pre-step handler')
  for (const handler of handlers) {
    decision = await handler({
      agent,
      messages: [message],
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
      modelSelection: {
        provider: selection.provider,
        model: selection.model ?? 'gpt-5.5',
        reasoningEffort: selection.reasoningEffort ?? 'high',
      },
    }, async () => decision)
  }
  return decision.messages
}

async function runAdapter(host, { provider, model = 'gpt-5.5', session, messages, reasoningEffort = 'high', systemText }) {
  const adapter = host.adapters.get(provider)
  assert.ok(adapter, `adapter must be registered for ${provider}`)
  const start = fetched.length
  const prepared = await adapter.prepareCall(provider, model)
  const system = { id: 'sys', role: 'system', content: [{ type: 'text', text: systemText ?? 'DSH SYSTEM PROMPT' }] }
  let chunks = 0
  for await (const _chunk of prepared.stream({
    model,
    sessionId: session.id,
    messages: [system, ...messages],
    reasoningEffort,
    cwd: host.cwd,
    signal: new AbortController().signal,
  })) {
    chunks += 1
  }
  assert.equal(fetched.length, start + 1, 'adapter must make one request')
  assert.ok(chunks > 0)
  return fetched[start].body
}

async function runPair(host, { provider, model = 'gpt-5.5', session, agent, reasoningEffort = 'high' }) {
  const messages = await runPreStep(host, agent, { provider, model, reasoningEffort })
  const switchMsg = messages.find((message) => message?.source?.kind === 'codex-model-switch')
  const body = await runAdapter(host, { provider, model, session, messages, reasoningEffort })
  return { messages, switchMsg, body }
}

async function runVariablePair(host, {
  provider,
  model = 'gpt-5.5',
  session,
  agent,
  reasoningEffort = 'high',
}) {
  const selection = { provider, model, reasoningEffort }
  const instructions = host.instructionsFor(agent, selection)
  const messages = await runPreStep(host, agent, selection)
  const body = await runAdapter(host, {
    provider,
    model,
    session,
    messages,
    reasoningEffort,
    systemText: instructions,
  })
  return { instructions, messages, switchMsg: messages.find((message) => message?.source?.kind === 'codex-model-switch'), body }
}

function switchText(message) {
  assert.ok(message, 'pre-step must emit a model switch message')
  return message.content.map((part) => part.text).join('\n')
}

function assertCatalogConsistent(result, expected, other) {
  const text = switchText(result.switchMsg)
  assert.ok(text.includes(expected), `switch block should include ${expected}`)
  assert.equal(text.includes(other), false, `switch block must not include ${other}`)
  const input = result.body?.input ?? []
  assert.equal(input[0]?.content?.[0]?.text, expected, 'adapter base instructions should match the selected catalog')
  const switchItem = input.find((item) => JSON.stringify(item).includes('<model_switch>'))
  assert.ok(switchItem, 'adapter body should carry the pre-step model switch')
  assert.ok(JSON.stringify(switchItem).includes(expected), 'adapter model switch should match the selected catalog')
  const bodyText = JSON.stringify(result.body)
  assert.equal(bodyText.includes(other), false, `adapter body must not include ${other}`)
  assert.equal((bodyText.match(new RegExp(expected, 'g')) ?? []).length, 2, 'base prompt and switch block should share the catalog')
}

test('pre-step model switch and adapter body use the selected provider catalog precedence', async (t) => {
  const cases = [
    {
      name: 'preset codexHome with binding explicit modelCatalogJson path',
      preset: (h) => ({ codexHome: h.homeA }),
      binding: (h) => ({ modelCatalogJson: h.pathB }),
      expected: 'CATALOG_B_TEMPLATE',
      other: 'CATALOG_A_TEMPLATE',
    },
    {
      name: 'preset modelCatalogJson with binding modelCatalogJson path',
      preset: (h) => ({ codexHome: h.homeA, modelCatalogJson: h.pathA }),
      binding: (h) => ({ modelCatalogJson: h.pathB }),
      expected: 'CATALOG_B_TEMPLATE',
      other: 'CATALOG_A_TEMPLATE',
    },
    {
      name: 'preset codexHome with implicit binding codexHome catalog',
      preset: (h) => ({ codexHome: h.homeA }),
      binding: (h) => ({ codexHome: h.homeB }),
      expected: 'CATALOG_B_TEMPLATE',
      other: 'CATALOG_A_TEMPLATE',
    },
    {
      name: 'matching preset and binding codexHome',
      preset: (h) => ({ codexHome: h.homeA }),
      binding: (h) => ({ codexHome: h.homeA }),
      expected: 'CATALOG_A_TEMPLATE',
      other: 'CATALOG_B_TEMPLATE',
    },
    {
      name: 'preset explicit catalog wins over implicit binding home',
      preset: (h) => ({ codexHome: h.homeA, modelCatalogJson: h.pathA }),
      binding: (h) => ({ codexHome: h.homeB }),
      expected: 'CATALOG_A_TEMPLATE',
      other: 'CATALOG_B_TEMPLATE',
    },
    {
      name: 'binding explicit catalog with default preset',
      preset: () => ({}),
      binding: (h) => ({ modelCatalogJson: h.pathB }),
      expected: 'CATALOG_B_TEMPLATE',
      other: 'CATALOG_A_TEMPLATE',
    },
    {
      name: 'binding catalogPath overrides preset explicit catalog',
      preset: (h) => ({ codexHome: h.homeA, modelCatalogJson: h.pathA }),
      binding: (h) => ({ catalogPath: h.pathB }),
      expected: 'CATALOG_B_TEMPLATE',
      other: 'CATALOG_A_TEMPLATE',
    },
    {
      name: 'binding inherits preset-only modelCatalogJson',
      preset: (h) => ({ modelCatalogJson: h.pathA }),
      binding: () => ({}),
      expected: 'CATALOG_A_TEMPLATE',
      other: 'CATALOG_B_TEMPLATE',
    },
    {
      name: 'binding inherits preset-only codexHome',
      preset: (h) => ({ codexHome: h.homeA }),
      binding: () => ({}),
      expected: 'CATALOG_A_TEMPLATE',
      other: 'CATALOG_B_TEMPLATE',
    },
    {
      name: 'binding env CODEX_HOME supplies implicit catalog',
      preset: () => ({}),
      binding: (h) => ({ env: { CODEX_HOME: h.homeB } }),
      expected: 'CATALOG_B_TEMPLATE',
      other: 'CATALOG_A_TEMPLATE',
    },
  ]
  for (const entry of cases) {
    await t.test(entry.name, async (st) => {
      const host = createHost(st)
      const homes = makeCatalogHomes(host.root)
      host.applyPreset(entry.preset(homes))
      host.applyBindings([{ provider: 'catalog-step-priority', ...entry.binding(homes) }])
      const { session, agent } = addSession(host, 'sess-priority', { provider: 'catalog-step-priority' })
      const result = await runPair(host, {
        provider: 'catalog-step-priority',
        session,
        agent,
      })
      assertCatalogConsistent(result, entry.expected, entry.other)
    })
  }
})

test('same size and mtime catalog rewrite is read fresh by pre-step and adapter', async (t) => {
  const host = createHost(t)
  resetCustomModelCatalogCache()
  const home = join(host.root, 'fresh-home')
  mkdirSync(home, { recursive: true })
  const catalogPath = join(home, 'catalog.json')
  writeCatalog(catalogPath, [['gpt-5.5', 'SAME_SIZE_V1']])
  writeFileSync(join(home, 'config.toml'), 'model_catalog_json = "catalog.json"\n', 'utf8')
  const fixed = new Date(1_700_000_000_000)
  utimesSync(catalogPath, fixed, fixed)
  host.applyPreset({})
  host.applyBindings([{ provider: 'catalog-step-fresh', codexHome: home }])
  const { session, agent } = addSession(host, 'sess-fresh', { provider: 'catalog-step-fresh' })

  const first = await runPair(host, { provider: 'catalog-step-fresh', session, agent })
  assertCatalogConsistent(first, 'SAME_SIZE_V1', 'SAME_SIZE_V2')

  // Populate the non-fresh cache with the old content before the rewrite.
  assert.equal(profileFor('gpt-5.5', { codexHome: home })?.instructionsTemplate, 'SAME_SIZE_V1')
  const before = statSync(catalogPath)
  writeCatalog(catalogPath, [['gpt-5.5', 'SAME_SIZE_V2']])
  utimesSync(catalogPath, fixed, fixed)
  const after = statSync(catalogPath)
  assert.equal(after.size, before.size, 'fixture rewrite must keep the catalog byte size')
  assert.equal(after.mtimeMs, before.mtimeMs, 'fixture rewrite must keep the catalog mtime')

  const second = await runPair(host, { provider: 'catalog-step-fresh', session, agent })
  assertCatalogConsistent(second, 'SAME_SIZE_V2', 'SAME_SIZE_V1')
})

test('same size and mtime config.toml rewrite is read fresh by pre-step and adapter', async (t) => {
  const host = createHost(t)
  resetCustomModelCatalogCache()
  const home = join(host.root, 'fresh-config-home')
  mkdirSync(home, { recursive: true })
  writeCatalog(join(home, 'catalog-a.json'), [['gpt-5.5', 'CATALOG_A_TEMPLATE']])
  writeCatalog(join(home, 'catalog-b.json'), [['gpt-5.5', 'CATALOG_B_TEMPLATE']])
  const configPath = join(home, 'config.toml')
  writeFileSync(configPath, 'model_catalog_json = "catalog-a.json"\n', 'utf8')
  const fixed = new Date(1_700_000_000_000)
  utimesSync(configPath, fixed, fixed)
  host.applyPreset({})
  host.applyBindings([{ provider: 'catalog-step-fresh-config', codexHome: home }])
  const { session, agent } = addSession(host, 'sess-fresh-config', { provider: 'catalog-step-fresh-config' })

  const first = await runPair(host, { provider: 'catalog-step-fresh-config', session, agent })
  assertCatalogConsistent(first, 'CATALOG_A_TEMPLATE', 'CATALOG_B_TEMPLATE')

  assert.equal(profileFor('gpt-5.5', { codexHome: home })?.instructionsTemplate, 'CATALOG_A_TEMPLATE')
  const before = statSync(configPath)
  writeFileSync(configPath, 'model_catalog_json = "catalog-b.json"\n', 'utf8')
  utimesSync(configPath, fixed, fixed)
  const after = statSync(configPath)
  assert.equal(after.size, before.size, 'fixture config rewrite must keep the byte size')
  assert.equal(after.mtimeMs, before.mtimeMs, 'fixture config rewrite must keep the mtime')

  const second = await runPair(host, { provider: 'catalog-step-fresh-config', session, agent })
  assertCatalogConsistent(second, 'CATALOG_B_TEMPLATE', 'CATALOG_A_TEMPLATE')
})

test('pre-step follows selected route across A/B switches and two sessions', async (t) => {
  const host = createHost(t)
  const homeA = join(host.root, 'switch-home-a')
  const homeB = join(host.root, 'switch-home-b')
  mkdirSync(homeA, { recursive: true })
  mkdirSync(homeB, { recursive: true })
  writeCatalog(join(homeA, 'catalog.json'), [
    ['gpt-5.5', 'CATALOG_A_TEMPLATE'],
    ['model-a', 'MODEL_A_TEMPLATE'],
  ])
  writeFileSync(join(homeA, 'config.toml'), 'model_catalog_json = "catalog.json"\n', 'utf8')
  writeCatalog(join(homeB, 'catalog.json'), [
    ['gpt-5.5', 'CATALOG_B_TEMPLATE'],
    ['model-b', 'MODEL_B_TEMPLATE'],
  ])
  writeFileSync(join(homeB, 'config.toml'), 'model_catalog_json = "catalog.json"\n', 'utf8')
  host.applyPreset({})
  host.applyBindings([
    { provider: 'catalog-step-a', codexHome: homeA },
    { provider: 'catalog-step-b', codexHome: homeB },
  ])

  // Two sessions on different providers can interleave pre-step and adapter calls.
  const sessionA = addSession(host, 'sess-a', { provider: 'catalog-step-a' })
  const sessionB = addSession(host, 'sess-b', { provider: 'catalog-step-b' })
  const messagesA = await runPreStep(host, sessionA.agent, { provider: 'catalog-step-a', model: 'gpt-5.5' })
  const messagesB = await runPreStep(host, sessionB.agent, { provider: 'catalog-step-b', model: 'gpt-5.5' })
  const bodyB = await runAdapter(host, {
    provider: 'catalog-step-b',
    session: sessionB.session,
    messages: messagesB,
  })
  const bodyA = await runAdapter(host, {
    provider: 'catalog-step-a',
    session: sessionA.session,
    messages: messagesA,
  })
  assertCatalogConsistent({
    switchMsg: messagesA.find((message) => message?.source?.kind === 'codex-model-switch'),
    body: bodyA,
  }, 'CATALOG_A_TEMPLATE', 'CATALOG_B_TEMPLATE')
  assertCatalogConsistent({
    switchMsg: messagesB.find((message) => message?.source?.kind === 'codex-model-switch'),
    body: bodyB,
  }, 'CATALOG_B_TEMPLATE', 'CATALOG_A_TEMPLATE')

  // The same session switching selected providers A -> B -> A follows the new route.
  const switching = addSession(host, 'sess-switch', { provider: 'catalog-step-a', model: 'old-model-x' })
  const stepA = await runPair(host, {
    provider: 'catalog-step-a',
    model: 'model-a',
    session: switching.session,
    agent: switching.agent,
  })
  assertCatalogConsistent(stepA, 'MODEL_A_TEMPLATE', 'MODEL_B_TEMPLATE')
  switching.setRoute({ provider: 'catalog-step-a', model: 'model-a' })
  const stepB = await runPair(host, {
    provider: 'catalog-step-b',
    model: 'model-b',
    session: switching.session,
    agent: switching.agent,
  })
  assertCatalogConsistent(stepB, 'MODEL_B_TEMPLATE', 'MODEL_A_TEMPLATE')
  switching.setRoute({ provider: 'catalog-step-b', model: 'model-b' })
  const stepReturn = await runPair(host, {
    provider: 'catalog-step-a',
    model: 'model-a',
    session: switching.session,
    agent: switching.agent,
  })
  assertCatalogConsistent(stepReturn, 'MODEL_A_TEMPLATE', 'MODEL_B_TEMPLATE')
})

test('disposing a binding removes only its own registration and falls back to preset logic', async (t) => {
  const host = createHost(t)
  const homes = makeCatalogHomes(host.root)
  const homeC = writeHome(host.root, 'codex-home-c', { template: 'CATALOG_C_TEMPLATE' })
  host.applyPreset({ codexHome: homes.homeA })
  const firstRow = host.applyBindings([{ provider: 'catalog-step-dispose', codexHome: homes.homeB }])
  const { session, agent } = addSession(host, 'sess-dispose', { provider: 'catalog-step-dispose' })

  const first = await runPair(host, { provider: 'catalog-step-dispose', session, agent })
  assertCatalogConsistent(first, 'CATALOG_B_TEMPLATE', 'CATALOG_A_TEMPLATE')

  const replacementRow = host.applyBindings([{ provider: 'catalog-step-dispose', codexHome: homeC }])
  const second = await runPair(host, { provider: 'catalog-step-dispose', session, agent })
  assertCatalogConsistent(second, 'CATALOG_C_TEMPLATE', 'CATALOG_B_TEMPLATE')

  // Disposing the replaced row must not remove the active replacement.
  firstRow.dispose()
  const third = await runPair(host, { provider: 'catalog-step-dispose', session, agent })
  assertCatalogConsistent(third, 'CATALOG_C_TEMPLATE', 'CATALOG_B_TEMPLATE')

  // Disposing the active row restores the old preset-only fallback.
  replacementRow.dispose()
  assert.equal(host.adapters.has('catalog-step-dispose'), false)
  const afterMessages = await runPreStep(host, agent, {
    provider: 'catalog-step-dispose',
    model: 'gpt-5.5',
  })
  const afterSwitch = switchText(afterMessages.find((message) => message?.source?.kind === 'codex-model-switch'))
  assert.ok(afterSwitch.includes('CATALOG_A_TEMPLATE'))
  assert.equal(afterSwitch.includes('CATALOG_C_TEMPLATE'), false)
})

test('binding home stays scoped to its catalog and does not switch agents or workspace config', async (t) => {
  const host = createHost(t)
  const homes = makeCatalogHomes(host.root)
  writeFileSync(join(homes.homeA, 'AGENTS.md'), 'PRESET_AGENTS_ONLY', 'utf8')
  writeFileSync(join(homes.homeB, 'AGENTS.md'), 'BINDING_AGENTS_ONLY', 'utf8')
  host.applyPreset({ codexHome: homes.homeA })
  host.applyBindings([{ provider: 'catalog-step-scope', codexHome: homes.homeB }])
  const { session, agent } = addSession(host, 'sess-scope', { provider: 'catalog-step-scope' })
  const result = await runPair(host, { provider: 'catalog-step-scope', session, agent })
  assertCatalogConsistent(result, 'CATALOG_B_TEMPLATE', 'CATALOG_A_TEMPLATE')
  const context = result.messages.find((message) => message?.source?.kind === 'codex-context')
  assert.ok(context, 'pre-step must emit the Codex context message')
  const contextText = JSON.stringify(context)
  assert.match(contextText, /PRESET_AGENTS_ONLY/)
  assert.equal(contextText.includes('BINDING_AGENTS_ONLY'), false)
  assert.ok(context.content.some((part) => part.text?.includes(host.cwd)))
  assert.equal(JSON.stringify(result.messages).includes(homes.homeB), false)
})

test('binding env CODEX_HOME stays scoped to its catalog and does not switch global agents config', async (t) => {
  const host = createHost(t)
  const homes = makeCatalogHomes(host.root)
  const globalHome = join(host.root, 'global-env-home')
  mkdirSync(globalHome, { recursive: true })
  writeFileSync(join(globalHome, 'AGENTS.md'), 'GLOBAL_ENV_AGENTS', 'utf8')
  writeFileSync(join(homes.homeB, 'AGENTS.md'), 'BINDING_ENV_AGENTS', 'utf8')
  const previousCodexHome = process.env.CODEX_HOME
  process.env.CODEX_HOME = globalHome
  t.after(() => {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousCodexHome
  })
  host.applyPreset({})
  host.applyBindings([{
    provider: 'catalog-step-env',
    env: { CODEX_HOME: homes.homeB, UNRELATED_BINDING_ENV: 'BINDING_ENV_SECRET' },
  }])
  const { session, agent } = addSession(host, 'sess-env', { provider: 'catalog-step-env' })
  const result = await runPair(host, { provider: 'catalog-step-env', session, agent })
  assertCatalogConsistent(result, 'CATALOG_B_TEMPLATE', 'CATALOG_A_TEMPLATE')
  const context = result.messages.find((message) => message?.source?.kind === 'codex-context')
  assert.ok(context, 'pre-step must emit the Codex context message')
  const contextText = JSON.stringify(context)
  assert.match(contextText, /GLOBAL_ENV_AGENTS/)
  assert.equal(contextText.includes('BINDING_ENV_AGENTS'), false)
  assert.equal(JSON.stringify(result.messages).includes('BINDING_ENV_SECRET'), false)
  assert.equal(JSON.stringify(result.messages).includes(homes.homeB), false)
})

test('prompt instructions variable follows the selected binding catalog for real request shaping', async (t) => {
  await t.test('binding catalog without an instructions template aligns variable, switch and request on built-in instructions', async (st) => {
    const host = createHost(st)
    const homeP = writeHome(host.root, 'variable-preset-p', { template: 'PRESET_TEMPLATE_P' })
    const noTemplatePath = join(host.root, 'binding-no-template.json')
    writeFileSync(noTemplatePath, JSON.stringify({ models: [catalogEntry('gpt-5.5', undefined)] }), 'utf8')
    host.applyPreset({ codexHome: homeP })
    host.applyPromptRow({})
    host.applyBindings([{ provider: 'catalog-variable-no-template', modelCatalogJson: noTemplatePath }])
    const { session, agent } = addSession(host, 'sess-variable-no-template', { provider: 'catalog-variable-no-template' })

    const result = await runVariablePair(host, {
      provider: 'catalog-variable-no-template',
      session,
      agent,
    })
    const builtin = classicInstructionsText(false)
    assert.equal(result.instructions, builtin)
    assert.equal(result.instructions.includes('PRESET_TEMPLATE_P'), false)
    assert.ok(switchText(result.switchMsg).includes('You are Codex, a coding agent based on GPT-5.'))
    assert.equal(switchText(result.switchMsg).includes('PRESET_TEMPLATE_P'), false)
    assert.equal(result.body.input[0].content[0].text, builtin)
    assert.equal(JSON.stringify(result.body).includes('PRESET_TEMPLATE_P'), false)
  })

  await t.test('binding explicit template wins over preset and reaches request base instructions', async (st) => {
    const host = createHost(st)
    const homes = makeCatalogHomes(host.root)
    host.applyPreset({ codexHome: homes.homeA })
    host.applyPromptRow({})
    host.applyBindings([{ provider: 'catalog-variable-explicit', modelCatalogJson: homes.pathB }])
    const { session, agent } = addSession(host, 'sess-variable-explicit', { provider: 'catalog-variable-explicit' })

    const result = await runVariablePair(host, {
      provider: 'catalog-variable-explicit',
      session,
      agent,
    })
    assert.equal(result.instructions, 'CATALOG_B_TEMPLATE')
    assertCatalogConsistent(result, 'CATALOG_B_TEMPLATE', 'CATALOG_A_TEMPLATE')
    assert.equal(JSON.stringify(result.body).includes('CATALOG_A_TEMPLATE'), false)
  })

  await t.test('binding without catalog fields inherits the preset template consistently', async (st) => {
    const host = createHost(st)
    const homes = makeCatalogHomes(host.root)
    host.applyPreset({ codexHome: homes.homeA })
    host.applyPromptRow({})
    host.applyBindings([{ provider: 'catalog-variable-empty' }])
    const { session, agent } = addSession(host, 'sess-variable-empty', { provider: 'catalog-variable-empty' })

    const result = await runVariablePair(host, {
      provider: 'catalog-variable-empty',
      session,
      agent,
    })
    assert.equal(result.instructions, 'CATALOG_A_TEMPLATE')
    assertCatalogConsistent(result, 'CATALOG_A_TEMPLATE', 'CATALOG_B_TEMPLATE')
  })

  await t.test('explicit selection and the agent route follow their own bindings including chat and forward rows', async (st) => {
    const host = createHost(st)
    const homes = makeCatalogHomes(host.root)
    const chatCatalog = join(host.root, 'chat-catalog.json')
    writeCatalog(chatCatalog, [['gpt-5.5', 'CHAT_TEMPLATE']])
    host.applyPreset({ codexHome: homes.homeA })
    host.applyPromptRow({})
    host.applyBindings([
      { provider: 'catalog-variable-a', modelCatalogJson: homes.pathA },
      { provider: 'catalog-variable-forward', transport: 'forward', modelCatalogJson: homes.pathB },
      { provider: 'catalog-variable-chat', transport: 'chat-completions', modelCatalogJson: chatCatalog },
    ])
    const { agent, setRoute } = addSession(host, 'sess-variable-cross', { provider: 'catalog-variable-a' })

    assert.equal(host.instructionsFor(agent, { provider: 'catalog-variable-a', model: 'gpt-5.5' }), 'CATALOG_A_TEMPLATE')
    assert.equal(host.instructionsFor(agent, { provider: 'catalog-variable-forward', model: 'gpt-5.5' }), 'CATALOG_B_TEMPLATE')
    assert.equal(host.instructionsFor(agent, { provider: 'catalog-variable-chat', model: 'gpt-5.5' }), 'CHAT_TEMPLATE')
    assert.equal(host.instructionsFor(agent, { model: 'gpt-5.5' }), 'CATALOG_A_TEMPLATE')

    setRoute({ provider: 'catalog-variable-forward' })
    assert.equal(host.instructionsFor(agent, { model: 'gpt-5.5' }), 'CATALOG_B_TEMPLATE')
    setRoute({ provider: 'catalog-variable-chat' })
    assert.equal(host.instructionsFor(agent, { model: 'gpt-5.5' }), 'CHAT_TEMPLATE')
    assert.equal(host.instructionsFor(agent, { provider: 'catalog-variable-a', model: 'gpt-5.5' }), 'CATALOG_A_TEMPLATE')
    assert.equal(host.instructionsFor(agent, { provider: 'unregistered-provider', model: 'gpt-5.5' }), 'CATALOG_A_TEMPLATE')
  })

  await t.test('same size and mtime binding catalog rewrite is read fresh by the variable and request', async (st) => {
    const host = createHost(st)
    resetCustomModelCatalogCache()
    const homeP = writeHome(host.root, 'variable-fresh-preset', { template: 'PRESET_TEMPLATE_P' })
    const homeS = join(host.root, 'variable-fresh-home')
    mkdirSync(homeS, { recursive: true })
    const catalogPath = join(homeS, 'catalog.json')
    writeCatalog(catalogPath, [['gpt-5.5', 'SAME_SIZE_V1']])
    writeFileSync(join(homeS, 'config.toml'), 'model_catalog_json = "catalog.json"\n', 'utf8')
    const fixed = new Date(1_700_000_000_000)
    utimesSync(catalogPath, fixed, fixed)
    host.applyPreset({ codexHome: homeP })
    host.applyPromptRow({})
    host.applyBindings([{ provider: 'catalog-variable-fresh', codexHome: homeS }])
    const { session, agent } = addSession(host, 'sess-variable-fresh', { provider: 'catalog-variable-fresh' })

    const first = await runVariablePair(host, { provider: 'catalog-variable-fresh', session, agent })
    assert.equal(first.instructions, 'SAME_SIZE_V1')
    assertCatalogConsistent(first, 'SAME_SIZE_V1', 'SAME_SIZE_V2')

    assert.equal(profileFor('gpt-5.5', { codexHome: homeS })?.instructionsTemplate, 'SAME_SIZE_V1')
    const before = statSync(catalogPath)
    writeCatalog(catalogPath, [['gpt-5.5', 'SAME_SIZE_V2']])
    utimesSync(catalogPath, fixed, fixed)
    const after = statSync(catalogPath)
    assert.equal(after.size, before.size)
    assert.equal(after.mtimeMs, before.mtimeMs)

    const second = await runVariablePair(host, { provider: 'catalog-variable-fresh', session, agent })
    assert.equal(second.instructions, 'SAME_SIZE_V2')
    assertCatalogConsistent(second, 'SAME_SIZE_V2', 'SAME_SIZE_V1')
    assert.equal(JSON.stringify(second.body).includes('SAME_SIZE_V1'), false)
  })

  await t.test('row config and preset update plan remain fallbacks without a binding or old module support', async (st) => {
    const host = createHost(st)
    const rowHome = writeHome(host.root, 'variable-row-home', { template: 'ROW_TEMPLATE' })
    resetPresetTransportConfig()
    host.applyPromptRow({ codexHome: rowHome, enableUpdatePlan: false })
    const rowSession = addSession(host, 'sess-variable-row', { provider: 'unregistered-row' })
    assert.equal(
      host.instructionsFor(rowSession.agent, { provider: 'unregistered-row', model: 'gpt-5.5' }),
      'ROW_TEMPLATE',
    )

    const updateHost = createHost(st)
    updateHost.applyPreset({ enableUpdatePlan: true })
    updateHost.applyPromptRow({})
    const updateSession = addSession(updateHost, 'sess-variable-update', { provider: 'unregistered-update' })
    assert.equal(
      updateHost.instructionsFor(updateSession.agent, { provider: 'unregistered-update', model: 'gpt-5.5' }),
      classicInstructionsText(true),
    )

    const oldDir = join(updateHost.root, 'old-prompt-module')
    mkdirSync(oldDir, { recursive: true })
    writeFileSync(join(oldDir, 'model-catalog.js'), 'export const oldCatalog = true\n', 'utf8')
    writeFileSync(join(oldDir, 'preset-config.js'), 'export function getPresetTransportConfig() { return { updatePlanEnabled: true, codexHome: \'old-home\' } }\n', 'utf8')
    writeFileSync(join(oldDir, 'model-profiles.js'), 'export function profileFor() { return { useResponsesLite: false } }\nexport function classicInstructionsText(updatePlan) { return updatePlan ? \'OLD_CLASSIC_UPDATE\' : \'OLD_CLASSIC\' }\n', 'utf8')
    writeFileSync(
      join(oldDir, 'prompt-instructions-entry.js'),
      readFileSync(new URL('../src/prompt-instructions-entry.js', import.meta.url), 'utf8'),
      'utf8',
    )
    const oldModule = await import(`${pathToFileURL(join(oldDir, 'prompt-instructions-entry.js')).href}?v=${Date.now()}`)
    let oldResolve
    oldModule.apply({
      systemPrompt: {
        variable(name, resolve) {
          assert.equal(name, 'codex_instructions')
          oldResolve = resolve
          return () => {}
        },
      },
      effect(fn) {
        return fn()
      },
    }, {})
    assert.equal(
      oldResolve({
        agent: { model: { current: () => ({ provider: 'catalog-variable-old', model: 'gpt-5.5' }) } },
        modelSelection: { provider: 'catalog-variable-old', model: 'gpt-5.5' },
      }),
      'OLD_CLASSIC_UPDATE',
    )
  })
})

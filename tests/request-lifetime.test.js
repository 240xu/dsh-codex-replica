import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  applyCodexTransportDefaults,
  buildResponsesRequest,
  createCodexResponsesAdapter,
  streamResponses,
} from '../src/responses-transport.js'
import {
  presetConfigOverrides,
  resetPresetTransportConfig,
  setPresetTransportConfig,
} from '../src/preset-config.js'
import { buildInitialShadowContext } from '../src/shadow-context.js'
import { inferredSubagentProxyIndex } from '../src/subagent-proxy.js'
import { isolatedTestEnv } from './helpers/isolated-env.js'

// These tests must never reach the network. Real dispatch is always injected
// with the synthetic __fetch fixture below.
globalThis.fetch = async () => {
  throw new Error('network disabled in request-lifetime tests')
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
        id: 'resp_fixture',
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

function userMessage(text = 'hello') {
  return { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
}

function upstreamInfo(provider, model) {
  return {
    provider,
    id: model,
    name: model,
    context: { contextWindow: 999 },
    inputModalities: ['text'],
    reasoning: { efforts: [{ id: 'turbo', name: 'Turbo' }], defaultEffort: 'turbo' },
  }
}

function makeSession(id, { header = {}, requestHeader = undefined } = {}) {
  return {
    id,
    header: { id, origin: 'user', cwd: isolatedTestEnv.temp, ...header },
    requestHeader: requestHeader ?? (() => undefined),
    requestContext: () => undefined,
    snapshotEvents: () => [],
    deriveMessages: () => [],
    toolHistory: () => [],
    surface: { contentGeneration: 0, nodes: [], replaceGeneration: 0 },
    append(event) {
      return { seq: 0, ...event }
    },
  }
}

function makeCtx({ sessions = new Map(), credentials = undefined, info = upstreamInfo } = {}) {
  return {
    on() {},
    get(name) {
      if (name === 'sessions') return { get: (id) => sessions.get(id) }
      if (name === 'credentials') return credentials
      if (name === 'workingDirectory') return { async ensure() { return isolatedTestEnv.temp } }
      return undefined
    },
    llm: {
      async listModels() { return [] },
      async resolveModelInfo(provider, model) { return info(provider, model) },
    },
  }
}

function subscriptionConfig(captured, config = {}) {
  return {
    auth: 'subscription',
    provider: 'route',
    upstreamProvider: 'openai-codex',
    baseURL: 'https://chatgpt.com/backend-api',
    skillsInstructions: false,
    toolsContext: false,
    __subscriptionAuth: { access: 'fixture-access', accountId: 'fixture-account' },
    __proxy: new URL('http://127.0.0.1:27891'),
    __fetch: async (url, init) => {
      captured.push({ url, headers: init.headers, body: JSON.parse(init.body) })
      return sseResponse('ok')
    },
    ...config,
  }
}

async function drive(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

async function listFiles(dir) {
  const out = []
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return out
    throw error
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...await listFiles(path))
    else out.push(path)
  }
  return out
}

test('api-key routes require explicit baseURL before dispatch', async () => {
  const previous = process.env.ECO_LIFETIME_KEY
  process.env.ECO_LIFETIME_KEY = 'fixture-key'
  let fetched = 0
  try {
    const chunks = await drive(streamResponses({ get() { return undefined } }, {
      model: 'gpt-5.5',
      messages: [userMessage()],
    }, {
      auth: 'api-key',
      provider: 'route',
      baseURL: undefined,
      apiKeyEnv: 'ECO_LIFETIME_KEY',
      skillsInstructions: false,
      toolsContext: false,
      __fetch: async () => {
        fetched += 1
        return sseResponse()
      },
    }))
    assert.equal(fetched, 0)
    const finish = chunks.at(-1)
    assert.equal(finish?.type, 'finish')
    assert.equal(finish.reason.kind, 'error')
    assert.match(finish.reason.failure.message, /explicit baseURL/i)
  } finally {
    if (previous === undefined) delete process.env.ECO_LIFETIME_KEY
    else process.env.ECO_LIFETIME_KEY = previous
  }
})

test('api-key routes require explicit apiKeyEnv before dispatch', async () => {
  const previous = process.env.WBCN_API_KEY
  delete process.env.WBCN_API_KEY
  let fetched = 0
  try {
    const chunks = await drive(streamResponses({ get() { return undefined } }, {
      model: 'gpt-5.5',
      messages: [userMessage()],
    }, {
      auth: 'api-key',
      provider: 'route',
      baseURL: 'http://127.0.0.1:9/v1',
      apiKeyEnv: undefined,
      skillsInstructions: false,
      toolsContext: false,
      __fetch: async () => {
        fetched += 1
        return sseResponse()
      },
    }))
    assert.equal(fetched, 0)
    const finish = chunks.at(-1)
    assert.equal(finish?.type, 'finish')
    assert.equal(finish.reason.kind, 'error')
    assert.match(finish.reason.failure.message, /explicit apiKeyEnv/i)
  } finally {
    if (previous !== undefined) process.env.WBCN_API_KEY = previous
  }
})

test('api-key routes use explicit endpoint and key with synthetic __fetch', async () => {
  const previous = process.env.ECO_LIFETIME_KEY
  process.env.ECO_LIFETIME_KEY = 'fixture-key'
  const captured = []
  try {
    const chunks = await drive(streamResponses({ get() { return undefined } }, {
      model: 'm',
      messages: [userMessage()],
    }, {
      auth: 'api-key',
      provider: 'route',
      baseURL: 'http://127.0.0.1:9/v1',
      apiKeyEnv: 'ECO_LIFETIME_KEY',
      skillsInstructions: false,
      toolsContext: false,
      __fetch: async (url, init) => {
        captured.push({ url, headers: init.headers })
        return sseResponse()
      },
    }))
    assert.equal(captured.length, 1)
    assert.equal(captured[0].url, 'http://127.0.0.1:9/v1/responses')
    assert.equal(captured[0].headers.Authorization, 'Bearer fixture-key')
    assert.ok(chunks.some((chunk) => chunk.type === 'finish' && chunk.reason.kind === 'stop'))
  } finally {
    if (previous === undefined) delete process.env.ECO_LIFETIME_KEY
    else process.env.ECO_LIFETIME_KEY = previous
  }
})

test('createCodexResponsesAdapter requires explicit upstreamProvider in api mode', () => {
  assert.throws(
    () => createCodexResponsesAdapter(makeCtx(), {
      provider: 'route',
      auth: 'api-key',
      baseURL: 'http://127.0.0.1:9/v1',
      apiKeyEnv: 'ECO_LIFETIME_KEY',
    }),
    /upstreamProvider/i,
  )
})

test('known auxiliary calls use official reasoning effort wire mapping and do not invent defaults', () => {
  const config = { ...applyCodexTransportDefaults({}), skillsInstructions: false }
  const body = (model, purpose, reasoningEffort) => buildResponsesRequest({
    model,
    purpose,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    system: 'Task instructions.',
    messages: [userMessage('task')],
  }, config)

  assert.deepEqual(body('gpt-6.3-astra', 'session-title', 'ultra').reasoning, { effort: 'xhigh' })
  assert.deepEqual(body('gpt-6.3-astra', 'auto-review', 'persistent').reasoning, { effort: 'disabled' })
  assert.deepEqual(body('gpt-5.5', 'timeline-report', 'persistent').reasoning, { effort: 'medium' })
  assert.deepEqual(body('unknown-model-xyz', 'session-title', 'turbo').reasoning, { effort: 'turbo' })
  assert.deepEqual(body('unknown-model-xyz', 'session-title').reasoning, {})

  const emptyCatalog = {
    models: [{ slug: 'gpt-5.5', supported_reasoning_levels: [], default_reasoning_level: null }],
  }
  assert.deepEqual(buildResponsesRequest({
    model: 'gpt-5.5',
    purpose: 'session-title',
    system: 'Task instructions.',
    messages: [userMessage('task')],
  }, { ...config, modelCatalogJson: emptyCatalog }).reasoning, {})
})

test('compaction drops stale session effort when the catalog supports no levels', async (t) => {
  t.after(resetPresetTransportConfig)
  const sessionId = 'sess-compaction-empty'
  const sessions = new Map()
  sessions.set(sessionId, makeSession(sessionId, {
    requestHeader: () => ({
      config: { provider: 'route', model: 'gpt-5.5', reasoningEffort: 'high' },
      adapterDefaults: {},
      tools: [],
    }),
  }))
  setPresetTransportConfig({
    modelCatalogJson: {
      models: [{ slug: 'gpt-5.5', supported_reasoning_levels: [], default_reasoning_level: null }],
    },
  })
  const captured = []
  const adapter = createCodexResponsesAdapter(makeCtx({ sessions }), subscriptionConfig(captured, { hooksEnabled: false }))
  const chunks = await drive(adapter.stream({
    model: 'gpt-5.5',
    sessionId,
    purpose: 'compaction',
    messages: [userMessage('You are performing a CONTEXT CHECKPOINT COMPACTION.')],
  }))
  assert.ok(chunks.some((chunk) => chunk.type === 'finish' && chunk.reason.kind === 'stop'))
  assert.deepEqual(captured.at(-1).body.reasoning, {})
})

test('compaction drops an unsupported stale header and falls back only to a valid default', async (t) => {
  t.after(resetPresetTransportConfig)
  const sessionId = 'sess-compaction-limited'
  const sessions = new Map()
  sessions.set(sessionId, makeSession(sessionId, {
    requestHeader: () => ({
      config: { provider: 'route', model: 'gpt-5.5', reasoningEffort: 'low' },
      adapterDefaults: {},
      tools: [],
    }),
  }))
  setPresetTransportConfig({
    modelCatalogJson: {
      models: [{
        slug: 'gpt-5.5',
        supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }],
        default_reasoning_level: 'medium',
      }],
    },
  })
  const captured = []
  const adapter = createCodexResponsesAdapter(makeCtx({ sessions }), subscriptionConfig(captured, { hooksEnabled: false }))
  await drive(adapter.stream({
    model: 'gpt-5.5',
    sessionId,
    purpose: 'compaction',
    messages: [userMessage('You are performing a CONTEXT CHECKPOINT COMPACTION.')],
  }))
  assert.deepEqual(captured.at(-1).body.reasoning, { effort: 'medium' })
})

test('compaction keeps a stale header effort that the catalog supports', async (t) => {
  t.after(resetPresetTransportConfig)
  const sessionId = 'sess-compaction-valid'
  const sessions = new Map()
  sessions.set(sessionId, makeSession(sessionId, {
    requestHeader: () => ({
      config: { provider: 'route', model: 'gpt-5.5', reasoningEffort: 'high' },
      adapterDefaults: {},
      tools: [],
    }),
  }))
  setPresetTransportConfig({
    modelCatalogJson: {
      models: [{
        slug: 'gpt-5.5',
        supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }],
        default_reasoning_level: null,
      }],
    },
  })
  const captured = []
  const adapter = createCodexResponsesAdapter(makeCtx({ sessions }), subscriptionConfig(captured, { hooksEnabled: false }))
  await drive(adapter.stream({
    model: 'gpt-5.5',
    sessionId,
    purpose: 'compaction',
    messages: [userMessage('You are performing a CONTEXT CHECKPOINT COMPACTION.')],
  }))
  assert.deepEqual(captured.at(-1).body.reasoning, { effort: 'high' })
})

test('prepared call keeps its catalog when a catalog file is edited before dispatch', async (t) => {
  t.after(resetPresetTransportConfig)
  const dir = await mkdtemp(join(isolatedTestEnv.temp, 'catalog-file-'))
  const file = join(dir, 'catalog.json')
  const writeCatalog = async (tag, levels, defaultEffort) => {
    await writeFile(file, JSON.stringify({
      models: [{
        slug: 'gpt-5.5',
        supported_reasoning_levels: levels.map((effort) => ({ effort })),
        default_reasoning_level: defaultEffort,
        model_messages: { instructions_template: `${tag}-PROMPT` },
      }],
    }))
  }
  await writeCatalog('OLD-FILE', ['low', 'medium'], 'low')
  setPresetTransportConfig({ modelCatalogJson: file })
  const captured = []
  const adapter = createCodexResponsesAdapter(makeCtx(), subscriptionConfig(captured, { hooksEnabled: false }))
  const prepared = await adapter.prepareCall('route', 'gpt-5.5')
  assert.deepEqual(prepared.model.reasoning.efforts.map((entry) => entry.id), ['low', 'medium'])
  assert.equal(prepared.model.reasoning.defaultEffort, 'low')

  await writeCatalog('NEW-FILE', ['high'], 'high')
  await drive(prepared.stream({
    model: 'gpt-5.5',
    messages: [{ role: 'system', content: [{ type: 'text', text: 'BASE' }] }, userMessage()],
  }))
  assert.deepEqual(captured.at(-1).body.reasoning, { effort: 'low' })
  const serialized = JSON.stringify(captured.at(-1).body)
  assert.equal(serialized.includes('OLD-FILE-PROMPT'), true)
  assert.equal(serialized.includes('NEW-FILE-PROMPT'), false)
})

test('prepared call keeps its catalog when a catalog object is edited before dispatch', async (t) => {
  t.after(resetPresetTransportConfig)
  const catalog = {
    models: [{
      slug: 'gpt-5.5',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }],
      default_reasoning_level: 'low',
      model_messages: { instructions_template: 'OLD-OBJ-PROMPT' },
    }],
  }
  setPresetTransportConfig({ modelCatalogJson: catalog })
  const captured = []
  const adapter = createCodexResponsesAdapter(makeCtx(), subscriptionConfig(captured, { hooksEnabled: false }))
  const prepared = await adapter.prepareCall('route', 'gpt-5.5')
  catalog.models[0].supported_reasoning_levels = [{ effort: 'high' }]
  catalog.models[0].default_reasoning_level = 'high'
  catalog.models[0].model_messages.instructions_template = 'NEW-OBJ-PROMPT'
  await drive(prepared.stream({
    model: 'gpt-5.5',
    messages: [{ role: 'system', content: [{ type: 'text', text: 'BASE' }] }, userMessage()],
  }))
  assert.deepEqual(captured.at(-1).body.reasoning, { effort: 'low' })
  const serialized = JSON.stringify(captured.at(-1).body)
  assert.equal(serialized.includes('OLD-OBJ-PROMPT'), true)
  assert.equal(serialized.includes('NEW-OBJ-PROMPT'), false)
})

test('preset codexHome and env are inherited only when the binding leaves them absent', async (t) => {
  t.after(resetPresetTransportConfig)
  const home = await mkdtemp(join(isolatedTestEnv.temp, 'preset-home-'))
  await writeFile(join(home, 'catalog.json'), JSON.stringify({
    models: [{
      slug: 'gpt-5.5',
      supported_reasoning_levels: [{ effort: 'low' }],
      default_reasoning_level: 'low',
      model_messages: { instructions_template: 'PRESET-HOME-PROMPT' },
    }],
  }))
  await writeFile(join(home, 'config.toml'), 'model_catalog_json = "catalog.json"\n')
  const presetEnv = { DSH_CODEX_SUBSCRIPTION_PROXY: 'http://127.0.0.1:27891' }
  setPresetTransportConfig({ codexHome: home, env: presetEnv })

  const inherited = presetConfigOverrides({})
  assert.equal(inherited.codexHome, home)
  assert.deepEqual(inherited.env, presetEnv)
  const explicitHome = join(isolatedTestEnv.temp, 'binding-home')
  const explicitEnv = { DSH_CODEX_SUBSCRIPTION_PROXY: 'http://127.0.0.1:27892' }
  const explicit = presetConfigOverrides({ codexHome: explicitHome, env: explicitEnv })
  assert.equal(explicit.codexHome, explicitHome)
  assert.deepEqual(explicit.env, explicitEnv)

  const captured = []
  const adapter = createCodexResponsesAdapter(makeCtx(), subscriptionConfig(captured, { hooksEnabled: false }))
  const prepared = await adapter.prepareCall('route', 'gpt-5.5')
  assert.deepEqual(prepared.model.reasoning.efforts.map((entry) => entry.id), ['low'])
  assert.equal(prepared.model.reasoning.defaultEffort, 'low')
  await drive(prepared.stream({
    model: 'gpt-5.5',
    messages: [{ role: 'system', content: [{ type: 'text', text: 'BASE' }] }, userMessage()],
  }))
  assert.deepEqual(captured.at(-1).body.reasoning, { effort: 'low' })
  assert.equal(JSON.stringify(captured.at(-1).body).includes('PRESET-HOME-PROMPT'), true)
})

test('hook shadow transcript follows the binding catalog instead of the preset catalog', async (t) => {
  t.after(resetPresetTransportConfig)
  const bindingCatalog = {
    models: [{
      slug: 'gpt-5.5',
      supported_reasoning_levels: [{ effort: 'low' }],
      default_reasoning_level: 'low',
      model_messages: { instructions_template: 'BINDING-HOOK-PROMPT' },
    }],
  }
  const presetCatalog = {
    models: [{
      slug: 'gpt-5.5',
      supported_reasoning_levels: [{ effort: 'high' }],
      default_reasoning_level: 'high',
      model_messages: { instructions_template: 'PRESET-HOOK-PROMPT' },
    }],
  }
  const hookDir = await mkdtemp(join(isolatedTestEnv.temp, 'hook-binding-'))
  setPresetTransportConfig({ modelCatalogJson: presetCatalog, hooksEnabled: true, hookOutputDir: hookDir })
  const sessionId = 'sess-hook-binding'
  const sessions = new Map()
  sessions.set(sessionId, makeSession(sessionId))
  const captured = []
  const adapter = createCodexResponsesAdapter(makeCtx({ sessions }), subscriptionConfig(captured, {
    modelCatalogJson: bindingCatalog,
  }))
  await drive(adapter.stream({
    model: 'gpt-5.5',
    sessionId,
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'BASE' }] },
      userMessage(),
    ],
  }))
  assert.equal(JSON.stringify(captured.at(-1).body).includes('BINDING-HOOK-PROMPT'), true)
  assert.equal(JSON.stringify(captured.at(-1).body).includes('PRESET-HOOK-PROMPT'), false)
  const files = await listFiles(hookDir)
  assert.equal(files.length > 0, true)
  const transcripts = await Promise.all(files.map((path) => readFile(path, 'utf8')))
  const all = transcripts.join('\n')
  assert.equal(all.includes('BINDING-HOOK-PROMPT'), true)
  assert.equal(all.includes('PRESET-HOOK-PROMPT'), false)
})

test('hook shadow transcript keeps the prepared catalog snapshot across a preset switch', async (t) => {
  t.after(resetPresetTransportConfig)
  const catalog = (tag, effort) => ({
    models: [{
      slug: 'gpt-5.5',
      supported_reasoning_levels: [{ effort }],
      default_reasoning_level: effort,
      model_messages: { instructions_template: `${tag}-PROMPT` },
    }],
  })
  const hookDir = await mkdtemp(join(isolatedTestEnv.temp, 'hook-hot-'))
  setPresetTransportConfig({ modelCatalogJson: catalog('PREPARED', 'low'), hooksEnabled: true, hookOutputDir: hookDir })
  const sessionId = 'sess-hook-hot'
  const sessions = new Map()
  sessions.set(sessionId, makeSession(sessionId))
  const captured = []
  const adapter = createCodexResponsesAdapter(makeCtx({ sessions }), subscriptionConfig(captured))
  const prepared = await adapter.prepareCall('route', 'gpt-5.5')
  setPresetTransportConfig({ modelCatalogJson: catalog('SWITCHED', 'high'), hooksEnabled: true, hookOutputDir: hookDir })
  await drive(prepared.stream({
    model: 'gpt-5.5',
    sessionId,
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'BASE' }] },
      userMessage(),
    ],
  }))
  assert.equal(JSON.stringify(captured.at(-1).body).includes('PREPARED-PROMPT'), true)
  assert.equal(JSON.stringify(captured.at(-1).body).includes('SWITCHED-PROMPT'), false)
  const files = await listFiles(hookDir)
  assert.equal(files.length > 0, true)
  const all = (await Promise.all(files.map((path) => readFile(path, 'utf8')))).join('\n')
  assert.equal(all.includes('PREPARED-PROMPT'), true)
  assert.equal(all.includes('SWITCHED-PROMPT'), false)
})

test('sparse custom role/mode/hint overrides replace golden assets only where supplied', () => {
  const config = { ...applyCodexTransportDefaults({}), skillsInstructions: false }
  const build = (catalog) => buildResponsesRequest({
    model: 'gpt-6.3-astra',
    system: 'BASE\n\nFilesystem sandboxing defines which files can be read or written.',
    messages: [userMessage('go')],
  }, { ...config, modelCatalogJson: catalog })
  const roleAndMode = build({
    models: [{
      slug: 'gpt-6.3-astra',
      model_messages: {
        multi_agent: {
          role: { root: 'CUSTOM SPARSE ROOT' },
          mode: { explicit: 'CUSTOM SPARSE MODE' },
        },
      },
    }],
  })
  const roleText = JSON.stringify(roleAndMode)
  assert.equal(roleText.includes('CUSTOM SPARSE ROOT'), true)
  assert.equal(roleText.includes('CUSTOM SPARSE MODE'), true)
  assert.equal(roleText.includes('Any earlier instruction enabling proactive multi-agent delegation'), false)

  const hint = build({
    models: [{
      slug: 'gpt-6.3-astra',
      model_messages: {
        multi_agent: { mode: { hint_text: 'CUSTOM SPARSE HINT' } },
      },
    }],
  })
  assert.equal(JSON.stringify(hint).includes('CUSTOM SPARSE HINT'), true)

  const suppressed = build({
    models: [{
      slug: 'gpt-6.3-astra',
      model_messages: {
        multi_agent: { mode: { hint_text: '' } },
      },
    }],
  })
  assert.equal(JSON.stringify(suppressed).includes('<multi_agent_mode>'), false)

  const untouched = build(undefined)
  const untouchedText = JSON.stringify(untouched)
  assert.equal(untouchedText.includes('You are `/root`, the primary agent in a team of agents'), true)
  assert.equal(untouchedText.includes('CUSTOM SPARSE ROOT'), false)
})

test('shadow multi-agent mode hint matches the main request for catalog hints and explicit empty', async () => {
  const dir = await mkdtemp(join(isolatedTestEnv.temp, 'mode-hint-'))
  const codexHome = await mkdtemp(join(isolatedTestEnv.temp, 'mode-hint-home-'))
  const config = {
    ...applyCodexTransportDefaults({}),
    skillsInstructions: false,
    codexHome,
    env: {},
  }
  const mainInput = (catalog) => buildResponsesRequest({
    model: 'gpt-6.3-astra',
    system: 'BASE\n\nFilesystem sandboxing defines which files can be read or written.',
    messages: [userMessage('go')],
  }, { ...config, modelCatalogJson: catalog }).input
  const shadowItems = (catalog) => buildInitialShadowContext({
    sessionId: 'sess-mode-hint',
    cwd: dir,
    model: 'gpt-6.3-astra',
    policy: { mode: 'read-only', workspaceRoot: dir, approval: 'ask' },
    codexHome,
    env: {},
    modelCatalogJson: catalog,
  }).initialResponseItems
  const modeTexts = (items) => items
    .flatMap((item) => (Array.isArray(item.content) ? item.content : []))
    .map((part) => part.text ?? '')
    .filter((text) => text.includes('<multi_agent_mode>'))

  const hintCatalog = {
    models: [{
      slug: 'gpt-6.3-astra',
      model_messages: { multi_agent: { mode: { hint_text: 'CATALOG MODE HINT' } } },
    }],
  }
  assert.deepEqual(modeTexts(mainInput(hintCatalog)), [
    '<multi_agent_mode>CATALOG MODE HINT</multi_agent_mode>',
  ])
  assert.deepEqual(modeTexts(shadowItems(hintCatalog)), [
    '<multi_agent_mode>CATALOG MODE HINT</multi_agent_mode>',
  ])

  const emptyCatalog = {
    models: [{
      slug: 'gpt-6.3-astra',
      model_messages: { multi_agent: { mode: { hint_text: '' } } },
    }],
  }
  assert.deepEqual(modeTexts(mainInput(emptyCatalog)), [])
  assert.deepEqual(modeTexts(shadowItems(emptyCatalog)), [])

  const goldenMode = '<multi_agent_mode>Any earlier instruction enabling proactive multi-agent delegation no longer applies. Do not spawn sub-agents unless the user or applicable AGENTS.md/skill instructions explicitly ask for sub-agents, delegation, or parallel agent work.</multi_agent_mode>'
  assert.deepEqual(modeTexts(mainInput(undefined)), [goldenMode])
  assert.deepEqual(modeTexts(shadowItems(undefined)), [goldenMode])
})

test('global multi-agent mode hint config outranks catalog hints in main and shadow', async () => {
  const dir = await mkdtemp(join(isolatedTestEnv.temp, 'mode-hint-global-'))
  const catalog = {
    models: [{
      slug: 'gpt-6.3-astra',
      model_messages: { multi_agent: { mode: { hint_text: 'CATALOG MODE HINT' } } },
    }],
  }
  const modeTexts = (items) => items
    .flatMap((item) => (Array.isArray(item.content) ? item.content : []))
    .map((part) => part.text ?? '')
    .filter((text) => text.includes('<multi_agent_mode>'))
  const buildPair = async (hintText) => {
    const codexHome = await mkdtemp(join(isolatedTestEnv.temp, 'mode-hint-global-home-'))
    await writeFile(
      join(codexHome, 'config.toml'),
      `[features.multi_agent_v2]\nmulti_agent_mode_hint_text = ${JSON.stringify(hintText)}\n`,
      'utf8',
    )
    const config = {
      ...applyCodexTransportDefaults({}),
      skillsInstructions: false,
      codexHome,
      env: {},
    }
    const main = buildResponsesRequest({
      model: 'gpt-6.3-astra',
      system: 'BASE\n\nFilesystem sandboxing defines which files can be read or written.',
      messages: [userMessage('go')],
    }, { ...config, modelCatalogJson: catalog }).input
    const shadow = buildInitialShadowContext({
      sessionId: 'sess-mode-hint-global',
      cwd: dir,
      model: 'gpt-6.3-astra',
      policy: { mode: 'read-only', workspaceRoot: dir, approval: 'ask' },
      codexHome,
      env: {},
      modelCatalogJson: catalog,
    }).initialResponseItems
    return { main, shadow }
  }

  const override = await buildPair('GLOBAL MODE HINT')
  const expected = ['<multi_agent_mode>GLOBAL MODE HINT</multi_agent_mode>']
  assert.deepEqual(modeTexts(override.main), expected)
  assert.deepEqual(modeTexts(override.shadow), expected)

  const suppressed = await buildPair('')
  assert.deepEqual(modeTexts(suppressed.main), [])
  assert.deepEqual(modeTexts(suppressed.shadow), [])
})

test('review turns use a custom Responses Lite review model from the catalog', async (t) => {
  t.after(resetPresetTransportConfig)
  const reviewCatalog = {
    models: [{
      slug: 'custom-review-lite',
      use_responses_lite: true,
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
      default_reasoning_level: 'low',
      model_messages: { instructions_template: 'CUSTOM REVIEW LITE INSTRUCTIONS' },
    }],
  }
  const captured = []
  const adapter = createCodexResponsesAdapter(makeCtx(), subscriptionConfig(captured, {
    modelCatalogJson: reviewCatalog,
    reviewModel: 'custom-review-lite',
    hooksEnabled: false,
  }))
  const chunks = await drive(adapter.stream({
    model: 'gpt-5.5',
    reasoningEffort: 'xhigh',
    messages: [
      userMessage('change'),
      { role: 'user', source: { kind: 'codex-review' }, content: [{ type: 'text', text: 'review' }] },
    ],
  }))
  assert.ok(chunks.some((chunk) => chunk.type === 'finish' && chunk.reason.kind === 'stop'))
  assert.equal(captured.at(-1).body.model, 'custom-review-lite')
  assert.deepEqual(captured.at(-1).body.reasoning, { effort: 'low', context: 'all_turns' })
  assert.equal(captured.at(-1).headers['x-openai-internal-codex-responses-lite'], 'true')
})

test('subscription auth forwards the plan account id and rejects an account switch before refresh', async () => {
  const jwt = (id) => ['e30', Buffer.from(JSON.stringify({
    'https://api.openai.com/auth': { chatgpt_account_id: `acct-${id}` },
    'https://api.openai.com/profile': { email: `${id}@example.com` },
  }), 'utf8').toString('base64url'), 'sig'].join('.')
  const makeCredential = (id) => ({
    type: 'oauth',
    access: jwt(id),
    refresh: `refresh-${id}`,
    expires: Date.now() + 60_000_000,
    accountId: `acct-${id}`,
    email: `${id}@example.com`,
  })
  const vaultRecord = (activeId, id) => ({
    kind: 'grant',
    payload: {
      version: 1,
      activeId,
      legacyAccountId: activeId,
      accounts: [{ id: activeId, label: id, credential: makeCredential(id) }],
    },
  })
  const recordA = vaultRecord('account-A', 'A')
  const recordB = vaultRecord('account-B', 'B')
  let reads = 0
  let modifies = 0
  const credentials = {
    async readRecord() {
      reads += 1
      return structuredClone(reads === 1 ? recordA : recordB)
    },
    async modifyRecord() {
      modifies += 1
      throw new Error('must not refresh on account switch')
    },
    async resolve() { return undefined },
    async set() {},
  }
  const ctx = makeCtx({ credentials })
  let fetched = 0
  const chunks = await drive(streamResponses(ctx, {
    model: 'gpt-5.5',
    messages: [userMessage()],
  }, {
    auth: 'subscription',
    provider: 'codex-replica-subscription',
    baseURL: 'https://chatgpt.com/backend-api',
    env: { DSH_CODEX_SUBSCRIPTION_PROXY: 'http://127.0.0.1:27891' },
    skillsInstructions: false,
    toolsContext: false,
    __fetch: async () => {
      fetched += 1
      return sseResponse()
    },
  }))
  assert.equal(reads >= 2, true)
  assert.equal(modifies, 0)
  assert.equal(fetched, 0)
  const finish = chunks.at(-1)
  assert.equal(finish?.type, 'finish')
  assert.equal(finish.reason.kind, 'error')
  assert.match(finish.reason.failure.message, /account changed/i)
})

test('subscription subagent __sessionHeader uses the same backup proxy for auth and dispatch when sessions are missing', async () => {
  const dir = await mkdtemp(join(isolatedTestEnv.temp, 'subagent-header-proxy-'))
  try {
    const stateDir = join(dir, 'state', 'codex-subscription')
    await mkdir(stateDir, { recursive: true })
    await writeFile(join(stateDir, 'account-proxies.json'), JSON.stringify({
      version: 1,
      accounts: {
        'account-A': {
          primary: 'https://127.0.0.1:46111/',
          backup: 'http://127.0.0.1:46222/',
        },
      },
    }))
    let sessionId = 'header-only-subagent'
    while (inferredSubagentProxyIndex(sessionId) % 2 !== 1) sessionId += '-x'
    let fetched = 0
    const ctx = {
      on() {},
      get(name) {
        if (name === 'credentials') {
          return { async readRecord() { return { payload: { activeId: 'account-A' } } } }
        }
        if (name === 'profileContext') return { dir }
        if (name === 'workingDirectory') return { async ensure() { return dir } }
        return undefined
      },
      llm: {
        async listModels() { return [] },
        async resolveModelInfo(provider, model) { return upstreamInfo(provider, model) },
      },
    }
    const chunks = await drive(streamResponses(ctx, {
      model: 'gpt-5.5',
      sessionId,
      messages: [userMessage()],
    }, {
      auth: 'subscription',
      provider: 'route',
      upstreamProvider: 'openai-codex',
      baseURL: 'https://chatgpt.com/backend-api',
      env: {},
      skillsInstructions: false,
      toolsContext: false,
      __subscriptionAuth: { access: 'fixture-access', accountId: 'acct-A', vaultAccountId: 'account-A' },
      __sessionHeader: { id: sessionId, origin: 'subagent', parentSession: 'root-session' },
      __fetch: async () => {
        fetched += 1
        return sseResponse('ok')
      },
    }))
    assert.equal(fetched, 1)
    assert.ok(chunks.some((chunk) => chunk.type === 'finish' && chunk.reason.kind === 'stop'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('subscription auth forwards an absent plan account as an explicit null expectation', async () => {
  const jwt = (id) => ['e30', Buffer.from(JSON.stringify({
    'https://api.openai.com/auth': { chatgpt_account_id: `acct-${id}` },
    'https://api.openai.com/profile': { email: `${id}@example.com` },
  }), 'utf8').toString('base64url'), 'sig'].join('.')
  const recordB = {
    kind: 'grant',
    payload: {
      version: 1,
      activeId: 'account-B',
      legacyAccountId: 'account-B',
      accounts: [{
        id: 'account-B',
        label: 'B',
        credential: {
          type: 'oauth',
          access: jwt('B'),
          refresh: 'refresh-B',
          expires: Date.now() + 60_000_000,
          accountId: 'acct-B',
          email: 'B@example.com',
        },
      }],
    },
  }
  let reads = 0
  let modifies = 0
  const credentials = {
    async readRecord() {
      reads += 1
      return reads === 1 ? undefined : structuredClone(recordB)
    },
    async modifyRecord() {
      modifies += 1
      throw new Error('must not refresh on account switch')
    },
    async resolve() { return undefined },
    async set() {},
  }
  let fetched = 0
  const chunks = await drive(streamResponses(makeCtx({ credentials }), {
    model: 'gpt-5.5',
    messages: [userMessage()],
  }, {
    auth: 'subscription',
    provider: 'codex-replica-subscription',
    baseURL: 'https://chatgpt.com/backend-api',
    env: { DSH_CODEX_SUBSCRIPTION_PROXY: 'http://127.0.0.1:27891' },
    skillsInstructions: false,
    toolsContext: false,
    __fetch: async () => {
      fetched += 1
      return sseResponse()
    },
  }))
  assert.equal(reads >= 2, true)
  assert.equal(modifies, 0)
  assert.equal(fetched, 0)
  const finish = chunks.at(-1)
  assert.equal(finish?.type, 'finish')
  assert.equal(finish.reason.kind, 'error')
  assert.match(finish.reason.failure.message, /account changed/i)
})

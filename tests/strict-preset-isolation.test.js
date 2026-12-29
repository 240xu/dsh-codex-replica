import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createFilteredToolRoot } from '../src/tool-root.js'
import { createCodexForwardingAdapter, filterCodexMessages } from '../src/provider.js'
import { buildResponsesRequest, createCodexResponsesAdapter } from '../src/responses-transport.js'
import { resetPresetTransportConfig, setPresetTransportConfig } from '../src/preset-config.js'
import { registerContext } from '../src/context.js'
import { MODEL_PROFILES, profileFor } from '../src/model-profiles.js'

const OFFICIAL_ASTRA_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']

test('Codex preset tool root admits configured DSH plugin tools while hiding DSH-native internals', () => {
  const root = createFilteredToolRoot({ mcpTools: 'auto' })
  const registry = {
    get(name, scope) {
      return this.getAll(scope).find((tool) => tool.name === name)
    },
    getAll() {
      return [
        { name: 'codex_image_generate', description: 'subscription native image tool' },
        { name: 'codex_subscription_preferences', description: 'subscription preferences' },
        { name: 'timeline_pull', description: 'timeline tool' },
        { name: 'sidebar_open', description: 'sidebar tool' },
        { name: 'exec_command', description: 'official exec' },
        { name: 'image_gen__imagegen', description: 'official imagegen' },
        { name: 'mcp__server__tool', description: 'MCP tool' },
        { name: 'subagent', description: 'DSH native subagent' },
        { name: 'plugin_manager', description: 'DSH native plugin manager' },
        { name: 'team_task_list', description: 'DSH native team tasks' },
        { name: 'bash', description: 'DSH native bash' },
      ]
    },
  }
  root.include(registry)
  // Replica's official image tool takes precedence over the subscription
  // plugin's overlapping codex_image_generate; exact plugin tools (including
  // chatgpt_connector__github, which is not in the exact allowlist) are
  // otherwise admitted only when explicitly listed.
  assert.deepEqual(root.getAll().map((tool) => tool.name), [
    'codex_subscription_preferences',
    'timeline_pull',
    'sidebar_open',
    'exec_command',
    'image_gen__imagegen',
    'mcp__server__tool',
  ])
  assert.equal(root.isAdmitted('codex_image_generate'), false)
  assert.equal(root.isAdmitted('codex_subscription_preferences'), true)
  assert.equal(root.isAdmitted('chatgpt_connector__github'), false)
  assert.equal(root.isAdmitted('image_gen__imagegen'), true)
  assert.equal(root.isAdmitted('subagent'), false)
  assert.equal(root.isAdmitted('plugin_manager'), false)
  assert.equal(root.isAdmitted('team_task_list'), false)
  assert.equal(root.isAdmitted('bash'), false)
  const terms = ['timeline_pull', 'sidebar_open', 'codex_subscription_preferences', 'exec_command', 'mcp__server__tool']
  const withoutImage = createFilteredToolRoot({ mcpTools: 'auto' })
  withoutImage.include({
    get(name) { return this.getAll().find((tool) => tool.name === name) },
    getAll() { return terms.map((name) => ({ name, description: name })) },
  })
  assert.equal(withoutImage.isAdmitted('codex_image_generate'), true)
  assert.equal(withoutImage.isAdmitted('chatgpt_connector__github'), false)
})

test('DSH and subscription plugin prompt contexts are dropped from the Codex transcript', () => {
  const messages = [
    { role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'You are Codex' }] },
    { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'DSH Ultra execution preset guidance' }] },
    { role: 'user', source: { kind: 'dsh-codex-subscription:persistent' }, content: [{ type: 'text', text: 'subscription guidance' }] },
    { role: 'user', source: { kind: 'repeat-tool-reminder' }, content: [{ type: 'text', text: 'DSH reminder' }] },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] },
  ]
  const kept = filterCodexMessages(messages)
  assert.deepEqual(kept.map((message) => message.source.kind), ['system-prompt', 'user'])
  assert.equal(JSON.stringify(kept).includes('DSH Ultra'), false)
  assert.equal(JSON.stringify(kept).includes('subscription guidance'), false)
})

test('Codex pre-step filters required foreign prompt contexts before the model sees them', async () => {
  const listeners = new Map()
  const ctx = {
    on(event, handler) {
      if (event === 'agent/pre-step') listeners.set(event, handler)
    },
    get(name) {
      if (name === 'workingDirectory') return { async ensure() { return process.cwd() } }
      return undefined
    },
  }
  const state = {
    startInjected: new Set(),
    modes: new Map(),
    lastModes: new Map(),
    fingerprints: new Map(),
    snapshots: new Map(),
  }
  registerContext(ctx, state, { rawConfig: {} })
  const agent = {
    id: 'strict-isolation-agent',
    model: { current: () => ({ provider: 'codex-replica-subscription', model: 'gpt-5.5' }) },
    session: { id: 'strict-isolation-session', header: { origin: 'user' }, snapshotEvents: () => [] },
  }
  const messages = [
    { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] },
    { id: 'r1', role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'DSH subscription guidance' }] },
    { id: 'f1', role: 'user', source: { kind: 'dsh-codex-subscription:ultra' }, content: [{ type: 'text', text: 'foreign guidance' }] },
  ]
  const decision = await listeners.get('agent/pre-step')(
    { agent, modelSelection: { provider: 'codex-replica-subscription', model: 'gpt-5.5' }, messages, signal: undefined },
    async () => ({ kind: 'enter', messages }),
  )
  const keptIds = decision.messages.map((message) => message.id).filter(Boolean)
  assert.equal(keptIds.includes('u1'), true)
  assert.equal(keptIds.includes('r1'), false)
  assert.equal(keptIds.includes('f1'), false)
  assert.equal(JSON.stringify(decision.messages).includes('DSH subscription guidance'), false)
  assert.equal(JSON.stringify(decision.messages).includes('foreign guidance'), false)
})

test('known official Codex models ignore subscription runtime reasoning and capability overrides', async () => {
  const upstreamReasoning = {
    efforts: [
      { id: 'turbo', name: 'Turbo' },
      { id: 'high', name: 'High' },
      { id: 'low', name: 'Low' },
    ],
    defaultEffort: 'turbo',
  }
  const upstreamModel = {
    id: 'gpt-6.3-astra',
    provider: 'openai-codex',
    name: 'Subscription Astra',
    contextWindow: 999,
    inputModalities: ['text'],
    supportsImageDetailOriginal: false,
    defaultReasoningSummary: 'auto',
    supportsReasoningSummaryParameter: false,
    reasoning: upstreamReasoning,
  }
  const ctx = {
    get() { return undefined },
    llm: {
      async listModels() { return [structuredClone(upstreamModel)] },
      async resolveModelInfo() { return structuredClone(upstreamModel) },
    },
  }
  const adapter = createCodexResponsesAdapter(ctx, {
    provider: 'codex-replica-subscription',
    upstreamProvider: 'openai-codex',
    auth: 'subscription',
    baseURL: 'https://chatgpt.com/backend-api',
  })
  const models = await adapter.listModels('codex-replica-subscription')
  assert.equal(models.length, 1)
  assert.equal(models[0].provider, 'codex-replica-subscription')
  assert.equal(models[0].name, 'Subscription Astra')
  assert.equal(models[0].id, 'gpt-6.3-astra')
  assert.deepEqual(models[0].reasoning.efforts.map((effort) => effort.id), OFFICIAL_ASTRA_EFFORTS)
  assert.equal(models[0].reasoning.defaultEffort, 'low')
  assert.equal(models[0].contextWindow, 272000)
  assert.deepEqual(models[0].inputModalities, ['text', 'image', 'audio'])
  assert.equal(models[0].supportsImageDetailOriginal, true)
  assert.equal(models[0].defaultReasoningSummary, 'none')
  assert.equal(models[0].supportsReasoningSummaryParameter, true)

  const info = await adapter.resolveModel('codex-replica-subscription', 'gpt-6.3-astra')
  assert.equal(info.provider, 'codex-replica-subscription')
  assert.equal(info.name, 'Subscription Astra')
  assert.deepEqual(info.reasoning.efforts.map((effort) => effort.id), OFFICIAL_ASTRA_EFFORTS)
  assert.equal(info.reasoning.efforts.some((effort) => effort.id === 'turbo'), false)
  assert.equal(info.reasoning.defaultEffort, 'low')
  assert.equal(info.contextWindow, 272000)
  assert.equal(info.context?.contextWindow, 272000)
  assert.deepEqual(info.inputModalities, ['text', 'image', 'audio'])
  assert.equal(info.supportsImageDetailOriginal, true)
  assert.equal(info.defaultReasoningSummary, 'none')
  assert.equal(info.supportsReasoningSummaryParameter, true)
})

function catalogAdapter(id, config = {}) {
  const upstream = { id, name: id, contextWindow: 999, reasoning: { efforts: [{ id: 'turbo', name: 'Turbo' }], defaultEffort: 'turbo' } }
  return createCodexResponsesAdapter({ get() {}, llm: {
    async listModels() { return [upstream] },
    async resolveModelInfo() { return upstream },
  } }, { upstreamProvider: config.auth === 'subscription' ? 'openai-codex' : 'wbcn', ...config })
}

for (const [model, lite] of [['gpt-5.5', false], ['gpt-6.3-astra', true]]) {
  test(`${model} does not manufacture an effort when the catalog has no default`, async () => {
    for (const levels of [[], ['high'], ['medium', 'high']]) {
      const entry = {
        slug: model, use_responses_lite: lite, default_reasoning_level: null,
        supported_reasoning_levels: levels.map(effort => ({ effort })),
      }
      const config = { modelCatalogJson: { models: [entry] } }
      const adapter = catalogAdapter(model, config)
      const [listed] = await adapter.listModels('route')
      const resolved = await adapter.resolveModel('route', model)
      assert.deepEqual(listed.reasoning, resolved.reasoning)
      assert.deepEqual(resolved.reasoning?.efforts.map(e => e.id) ?? [], levels)
      assert.equal(resolved.reasoning?.defaultEffort, undefined)
      const build = (reasoningEffort) => buildResponsesRequest({ model, messages: [], reasoningEffort }, config).reasoning
      assert.deepEqual(build(undefined), lite ? { context: 'all_turns' } : {})
      assert.deepEqual(buildResponsesRequest({ model, purpose: 'session-title', messages: [] }, config).reasoning, {})
      assert.equal(build('high').effort, 'high')
      const bound = await catalogAdapter(model, { ...config, reasoningEffort: 'high' }).resolveModel('route', model)
      assert.equal(bound.reasoning?.defaultEffort, levels.length ? 'high' : undefined)
    }
  })
}

test('a label-only override leaves all bundled capabilities intact', () => {
  for (const [slug, profile] of Object.entries(MODEL_PROFILES)) {
    const config = { modelCatalogJson: { models: [{ slug, description: 'local label' }] } }
    const actual = profileFor(slug, config)
    for (const key of Object.keys(profile)) {
      assert.deepEqual(actual[key], key === 'description' ? 'local label' : profile[key], `${slug}: ${key}`)
    }
  }
})

test('null effort lists never split levels, picker descriptions and defaults', () => {
  const slug = 'gpt-6.3-astra'
  for (const field of ['supported_reasoning_levels', 'supportedReasoningEfforts']) {
    const config = { modelCatalogJson: { models: [{ slug, [field]: null }] } }
    const profile = profileFor(slug, config)
    assert.deepEqual(profile.supportedReasoningLevels, OFFICIAL_ASTRA_EFFORTS)
    assert.deepEqual(profile.supportedReasoningEfforts, MODEL_PROFILES[slug].supportedReasoningEfforts)
    assert.equal(profile.defaultReasoningLevel, 'low')
  }
})

test('a partial catalog override does not erase Astra routing, window or selectable levels', async () => {
  const model = 'gpt-6.3-astra'
  const config = { modelCatalogJson: { models: [{ slug: model, description: 'local label' }] } }
  const info = await catalogAdapter(model, config).resolveModel('route', model)
  assert.deepEqual(info.reasoning?.efforts.map(e => e.id), OFFICIAL_ASTRA_EFFORTS)
  assert.equal(info.reasoning.defaultEffort, 'low')
  assert.equal(info.contextWindow, 272000)
  assert.deepEqual(buildResponsesRequest({ model, messages: [] }, config).reasoning, { effort: 'low', context: 'all_turns' })
})

test('an already registered adapter follows preset catalog changes unless the binding specifies its own', async t => {
  t.after(resetPresetTransportConfig)
  const model = 'gpt-5.5'
  const catalog = effort => ({ models: [{ slug: model, supported_reasoning_levels: [{ effort }] }] })
  const adapter = catalogAdapter(model)
  const pinned = catalogAdapter(model, { modelCatalogJson: catalog('low') })
  setPresetTransportConfig({ modelCatalogJson: catalog('high') })
  for (const [route, expected] of [[adapter, 'high'], [pinned, 'low']]) {
    const [listed] = await route.listModels('route')
    const resolved = await route.resolveModel('route', model)
    assert.deepEqual(listed.reasoning, resolved.reasoning)
    assert.deepEqual(resolved.reasoning.efforts.map(e => e.id), [expected])
    assert.equal(resolved.reasoning.defaultEffort, undefined)
  }
  resetPresetTransportConfig()
  assert.equal((await adapter.resolveModel('route', model)).reasoning.defaultEffort, 'medium')
})

test('a prepared call retains its catalog if the preset changes before dispatch', async t => {
  t.after(resetPresetTransportConfig)
  const model = 'gpt-5.5'
  const sent = []
  const adapter = catalogAdapter(model, {
    auth: 'subscription', __subscriptionAuth: { access: 'fixture', accountId: 'fixture' },
    __proxy: 'http://proxy.test',
    __fetch: async (_, init) => {
      sent.push(JSON.parse(init.body))
      const output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }]
      const event = { type: 'response.completed', response: { status: 'completed', output } }
      return new Response(`data: ${JSON.stringify(event)}\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  setPresetTransportConfig({ modelCatalogJson: { models: [{ slug: model, supported_reasoning_levels: [] }] } })
  const prepared = await adapter.prepareCall('route', model)
  assert.equal(prepared.model.reasoning, undefined)
  resetPresetTransportConfig()
  for (const call of [prepared, adapter]) {
    for await (const chunk of call.stream({ model, messages: [] })) {
      if (chunk.type === 'finish') assert.equal(chunk.reason.kind, 'stop', chunk.reason.failure?.message)
    }
  }
  assert.deepEqual(sent.map(body => body.reasoning), [{}, { effort: 'medium' }])
})

test('auxiliary calls exclude host snapshots without filtering human content or review evidence', async () => {
  const user = text => ({ role: 'user', content: [{ type: 'text', text }] })
  const fact = source => JSON.stringify({
    kind: 'user-message', role: 'fact', source: { kind: source }, content: [{ type: 'text', text: 'snapshot' }],
  }, null, 2)
  const runtime = fact('runtime-context')
  const forwarded = []
  const adapter = createCodexForwardingAdapter({ llm: {
    async *stream(options) { forwarded.push(options.messages); yield { type: 'finish' } },
  } }, { upstreamProvider: 'wbcn' })
  for (const purpose of ['timeline-report', 'session-title', 'auto-review']) {
    const keep = [
      user('ENVIRONMENT\n{\n  "cwd": "/example"\n}'),
      { ...user(runtime), source: { kind: 'user' } },
      user(fact('user')),
      user(JSON.stringify({ kind: 'tool-call', role: 'fact', name: 'read', arguments: runtime })),
      user('{unparsed'),
    ]
    const messages = [
      { ...user('injected'), source: { kind: 'runtime-context' } },
      ...keep,
      user(runtime),
    ]
    const options = { purpose, model: 'gpt-5.5', system: 'task policy', messages }
    const expected = purpose === 'auto-review' ? keep : [...keep, user(runtime)]
    const body = buildResponsesRequest(options)
    assert.deepEqual(body.input.map(i => i.content[0].text), ['task policy', ...expected.map(m => m.content[0].text)])
    for await (const _ of adapter.stream(options)) { /* drain */ }
    assert.deepEqual(forwarded.at(-1), expected)
    assert.equal(messages.length, keep.length + 2)
  }
})

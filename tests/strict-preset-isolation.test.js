import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createFilteredToolRoot } from '../src/tool-root.js'
import { filterCodexMessages } from '../src/provider.js'
import { createCodexResponsesAdapter } from '../src/responses-transport.js'
import { registerContext } from '../src/context.js'

const OFFICIAL_ASTRA_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']

test('Codex preset tool root hides native dsh-codex-subscription tools but keeps official tools and MCP', () => {
  const root = createFilteredToolRoot({ mcpTools: 'auto' })
  const registry = {
    get(name, scope) {
      return this.getAll(scope).find((tool) => tool.name === name)
    },
    getAll() {
      return [
        { name: 'codex_image_generate', description: 'subscription native image tool' },
        { name: 'codex_subscription_preferences', description: 'subscription preferences' },
        { name: 'chatgpt_connector__github', description: 'connector tool' },
        { name: 'exec_command', description: 'official exec' },
        { name: 'image_gen__imagegen', description: 'official imagegen' },
        { name: 'mcp__server__tool', description: 'MCP tool' },
      ]
    },
  }
  root.include(registry)
  assert.deepEqual(root.getAll().map((tool) => tool.name), [
    'exec_command',
    'image_gen__imagegen',
    'mcp__server__tool',
  ])
  assert.equal(root.isAdmitted('codex_image_generate'), false)
  assert.equal(root.isAdmitted('codex_subscription_preferences'), false)
  assert.equal(root.isAdmitted('chatgpt_connector__github'), false)
  assert.equal(root.isAdmitted('image_gen__imagegen'), true)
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

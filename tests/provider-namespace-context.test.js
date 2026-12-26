import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createCodexForwardingAdapter } from '../src/provider.js'
import { normalizeBinding } from '../src/bridge-config.js'

function makeHarness(overrides = {}) {
  const seen = []
  const session = { id: 's-ctx', header: { cwd: '/tmp/legacy' } }
  const ctx = {
    get(name) {
      if (name === 'sessions') return { get: (id) => (id === session.id ? session : undefined) }
      return undefined
    },
    llm: {
      async resolveModelInfo(provider, model) {
        return { provider, id: model, name: model }
      },
      async *stream(options) {
        seen.push(options)
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const adapter = createCodexForwardingAdapter(ctx, {
    provider: 'codex-replica',
    upstreamProvider: 'wbcn',
    skillsInstructions: false,
    toolsContext: true,
    ...overrides,
  })
  return { seen, adapter }
}

async function forward(adapter, tools, extra = {}) {
  const options = {
    provider: 'codex-replica',
    model: 'deepseek-v4.1-flash',
    sessionId: 's-ctx',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    ...(tools === undefined ? {} : { tools }),
    ...extra,
  }
  for await (const _chunk of adapter.stream(options)) { /* drain */ }
}

function developerText(seen) {
  const first = seen.at(-1).messages[0]
  assert.equal(first.role, 'developer')
  return first.content.map((part) => part.text).join('\n\n')
}

test('forward tools context omits <tools> when tools is an empty array', async () => {
  const { seen, adapter } = makeHarness()
  await forward(adapter, [])
  const text = developerText(seen)
  assert.equal(text.includes('<tools>'), false)
  assert.equal(text.includes('Deferred tool namespaces'), false)
  assert.equal(/- (?:goals|message_user|multi_agent_v1):/.test(text), false)
})

test('forward tools context omits <tools> when only local tools are present', async () => {
  const { seen, adapter } = makeHarness()
  await forward(adapter, [
    { name: 'exec_command', description: 'exec' },
    { name: 'write_stdin', description: 'stdin' },
    { name: 'apply_patch', description: 'patch' },
    { name: 'web_search', description: 'search' },
  ])
  const text = developerText(seen)
  assert.equal(text.includes('<tools>'), false)
  assert.equal(text.includes('Deferred tool namespaces'), false)
  assert.equal(/- (?:goals|message_user|multi_agent_v1):/.test(text), false)
})

test('forward tools context lists only namespaces backed by actual tools', async () => {
  const { seen, adapter } = makeHarness()
  await forward(adapter, [
    { name: 'exec_command', description: 'exec' },
    { name: 'get_goal', description: 'goal' },
    { name: 'spawn_agent', description: 'spawn' },
  ])
  const text = developerText(seen)
  assert.ok(text.includes([
    '<tools>',
    'Deferred tool namespaces:',
    '- goals: Tools in the goals namespace.',
    '- multi_agent_v1: Tools for spawning and managing sub-agents.',
    '</tools>',
  ].join('\n')))
  assert.equal(text.includes('message_user'), false)
  assert.equal(text.includes('Ask the user questions.'), false)
})

test('forward tools context emits all three namespaces when all are present', async () => {
  const { seen, adapter } = makeHarness()
  await forward(adapter, [
    { name: 'get_goal', description: 'goal' },
    { name: 'request_user_input', description: 'ask' },
    { name: 'spawn_agent', description: 'spawn' },
    { name: 'send_input', description: 'send' },
  ])
  const text = developerText(seen)
  assert.ok(text.includes([
    '<tools>',
    'Deferred tool namespaces:',
    '- goals: Tools in the goals namespace.',
    '- message_user: Ask the user questions.',
    '- multi_agent_v1: Tools for spawning and managing sub-agents.',
    '</tools>',
  ].join('\n')))
})

test('forward tools context maps RLite message_user tools to message_user only', async () => {
  const { seen, adapter } = makeHarness()
  await forward(adapter, [{ name: 'request_user_input_async', description: 'ask' }])
  const text = developerText(seen)
  assert.ok(text.includes([
    '<tools>',
    'Deferred tool namespaces:',
    '- message_user: Ask the user questions.',
    '</tools>',
  ].join('\n')))
  assert.equal(text.includes('goals'), false)
  assert.equal(text.includes('multi_agent_v1'), false)
})

test('forward tools context honors an explicit namespace field on a tool', async () => {
  const { seen, adapter } = makeHarness()
  await forward(adapter, [
    { name: 'custom_goal_reader', namespace: 'goals', description: 'goal' },
    { name: 'plain_tool', description: 'plain' },
  ])
  const text = developerText(seen)
  assert.ok(text.includes([
    '<tools>',
    'Deferred tool namespaces:',
    '- goals: Tools in the goals namespace.',
    '</tools>',
  ].join('\n')))
  assert.equal(text.includes('message_user'), false)
  assert.equal(text.includes('multi_agent_v1'), false)
})

test('forward tools context stays off unless toolsContext is explicitly true', async () => {
  const { seen: disabled, adapter: disabledAdapter } = makeHarness({ toolsContext: false })
  await forward(disabledAdapter, [{ name: 'get_goal', description: 'goal' }])
  assert.equal(developerText(disabled).includes('<tools>'), false)

  const { seen: omitted, adapter: omittedAdapter } = makeHarness({ toolsContext: undefined })
  await forward(omittedAdapter, [{ name: 'get_goal', description: 'goal' }])
  assert.equal(developerText(omitted).includes('<tools>'), false)
})

test('forward tools context uses toolHistory when DSH omits an empty tools array', async () => {
  const { seen, adapter } = makeHarness()
  await forward(adapter, undefined, { toolHistory: { tools: [], updates: [] } })
  const text = developerText(seen)
  assert.equal(text.includes('<tools>'), false)
  assert.equal(text.includes('Deferred tool namespaces'), false)
})

test('forward bindings keep the toolsContext default and omit empty namespace blocks', async () => {
  const binding = normalizeBinding({
    provider: 'forward-bridge',
    upstreamProvider: 'wbcn',
    transport: 'forward',
    baseURL: 'http://127.0.0.1:1/v1',
    apiKeyEnv: 'TEST_KEY',
  })
  assert.equal(binding.toolsContext, true)
  const { seen, adapter } = makeHarness({ toolsContext: binding.toolsContext })
  await forward(adapter, [])
  assert.equal(developerText(seen).includes('<tools>'), false)
})

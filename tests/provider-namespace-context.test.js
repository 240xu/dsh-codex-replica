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
    messages: [
      { role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'CODEX SYSTEM' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
    ],
    ...(tools === undefined ? {} : { tools }),
    ...extra,
  }
  for await (const _chunk of adapter.stream(options)) { /* drain */ }
}

function contextText(seen) {
  const messages = seen.at(-1).messages
  assert.equal(messages[0].role, 'system')
  return messages[0].content.map((part) => part.text).join('\n\n')
}

test('forwarding delivers Codex context in the system message (not a developer message)', async () => {
  const { seen, adapter } = makeHarness({ skillsInstructions: '<skills_instructions>forward-skills</skills_instructions>' })
  await forward(adapter, [{ name: 'exec_command', description: 'exec' }])
  const messages = seen.at(-1).messages
  assert.equal(messages.some((message) => message.role === 'developer'), false)
  assert.equal(messages[0].role, 'system')
  const text = contextText(seen)
  assert.match(text, /<skills_instructions>forward-skills<\/skills_instructions>/)
  assert.match(text, /<permissions instructions>/)
  assert.equal(text.includes('<tools>'), false)
  assert.equal(text.includes('Deferred tool namespaces'), false)
  assert.equal(messages[1].role, 'user')
})

test('forwarding does not advertise deferred namespaces even with toolsContext enabled', async () => {
  const { seen, adapter } = makeHarness()
  await forward(adapter, [
    { name: 'exec_command', description: 'exec' },
    { name: 'get_goal', description: 'goal' },
    { name: 'request_user_input', description: 'ask' },
    { name: 'spawn_agent', description: 'spawn' },
    { name: 'mcp__open-design__get_file', description: 'mcp' },
  ])
  const text = contextText(seen)
  assert.equal(text.includes('<tools>'), false)
  assert.equal(text.includes('Deferred tool namespaces'), false)
  assert.equal(/- (?:goals|message_user|multi_agent_v1):/.test(text), false)
})

test('forwarding keeps toolsContext off and does not emit empty namespace blocks', async () => {
  const { seen, adapter } = makeHarness({ toolsContext: false })
  await forward(adapter, [])
  assert.equal(contextText(seen).includes('<tools>'), false)
  const binding = normalizeBinding({
    provider: 'forward-bridge',
    upstreamProvider: 'wbcn',
    transport: 'forward',
    baseURL: 'http://127.0.0.1:1/v1',
    apiKeyEnv: 'TEST_KEY',
  })
  assert.equal(binding.toolsContext, true)
})

test('forwarding filters review and subagent blocked tools and sanitizes toolHistory', async () => {
  const seen = []
  const session = { id: 's-ctx', header: { cwd: '/tmp/legacy' } }
  const ctx = {
    get(name) {
      if (name === 'sessions') return { get: (id) => (id === session.id ? session : undefined) }
      return undefined
    },
    llm: {
      async resolveModelInfo(provider, model) { return { provider, id: model, name: model } },
      async *stream(options) {
        seen.push(options)
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const adapter = createCodexForwardingAdapter(ctx, { provider: 'codex-replica', upstreamProvider: 'wbcn' })
  const tools = [
    { name: 'exec_command' }, { name: 'web_search' }, { name: 'spawn_agent' }, { name: 'get_goal' },
    { name: 'exec' }, { name: 'sleep' },
  ]
  await forward(adapter, tools, {
    messages: [{ role: 'user', source: { kind: 'codex-review' }, content: [{ type: 'text', text: '/review' }] }],
    toolHistory: { tools },
  })
  const upstream = seen.at(-1)
  assert.deepEqual(upstream.tools.map((tool) => tool.name), ['exec_command'])
  assert.deepEqual(upstream.toolHistory.tools.map((tool) => tool.name), ['exec_command'])
})

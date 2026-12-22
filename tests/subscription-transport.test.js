import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { streamResponses } from '../src/responses-transport.js'

function sseResponse(events, headers = {}) {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream', ...headers } })
}

const baseOptions = {
  model: 'gpt-6.3-astra',
  system: 'BASE PROMPT',
  messages: [
    { role: 'user', source: { kind: 'codex-context' }, content: [{ type: 'text', text: '<environment_context>ctx</environment_context>' }] },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'do it' }] },
  ],
  tools: [
    { name: 'write_stdin', description: 'write', parameters: { type: 'object', properties: {} } },
    { name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } },
    { name: 'apply_patch', description: 'patch', parameters: { type: 'object', properties: { input: { type: 'string' } } } },
    // Full Codex preset also exposes the Responses Lite top-level aliases and
    // the classic deferred namespaces; additional_tools is filtered against
    // the available tool names.
    ...['exec', 'wait', 'request_user_input_async', 'send_message_to_user_async', 'list_agent_models',
      'sleep', 'followup_task', 'interrupt_agent', 'list_agents', 'send_message', 'spawn_agent', 'wait_agent',
      'get_goal', 'create_goal', 'update_goal', 'request_user_input']
      .map((name) => ({ name, description: name, parameters: { type: 'object', properties: {} } })),
  ],
  sessionId: 'session-sub-test',
}

test('streamResponses subscription mode posts the Codex-shaped body to ChatGPT with subscription headers', async () => {
  const calls = []
  const config = {
    auth: 'subscription',
    provider: 'codex-replica-subscription',
    baseURL: 'https://chatgpt.com/backend-api',
    freeformApplyPatch: true,
    namespaces: true,
    toolSearch: true,
    hostedWebSearch: true,
    toolsContext: true,
    skillsInstructions: true,
    deferTools: true,
    __subscriptionAuth: { access: 'sub-token', accountId: 'acct-sub', fedramp: false },
    __proxy: new URL('http://127.0.0.1:27891'),
    __fetch: async (url, init) => {
      calls.push({ url, init })
      return sseResponse([
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
        { type: 'response.output_text.delta', output_index: 0, delta: 'ok' },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }], status: 'completed' } },
        { type: 'response.done', response: { status: 'completed', output: [] } },
      ])
    },
  }
  const chunks = []
  for await (const chunk of streamResponses({ get() { return undefined } }, baseOptions, config)) chunks.push(chunk)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://chatgpt.com/backend-api/codex/responses')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sub-token')
  assert.equal(calls[0].init.headers['chatgpt-account-id'], 'acct-sub')
  assert.equal(calls[0].init.headers['OpenAI-Beta'], undefined)
  assert.equal(calls[0].init.headers['x-codex-routing-hint'], 'model=gpt-6.3-astra')
  assert.equal(calls[0].init.headers['session-id'], 'session-sub-test')
  assert.equal(calls[0].init.headers['x-openai-internal-codex-responses-lite'], 'true')
  const body = JSON.parse(calls[0].init.body)
  assert.equal(body.model, 'gpt-6.3-astra')
  // gpt-6.3-astra is an official Responses Lite model: tools move into an
  // additional_tools input item and the GPT-6 prompt/multi-agent blocks apply.
  assert.equal(body.tools, undefined)
  assert.equal(body.parallel_tool_calls, false)
  assert.equal(body.tool_choice, 'auto')
  assert.deepEqual(body.reasoning, { effort: 'low', context: 'all_turns' })
  assert.equal(body.input[0].type, 'additional_tools')
  assert.equal(body.input[0].role, 'developer')
  assert.deepEqual(body.input[0].tools.map((namespace) => namespace.name), ['functions', 'clock', 'collaboration'])
  assert.equal(body.input[1].role, 'developer')
  assert.ok(body.input[1].content[0].text.startsWith('You are Codex, an agent based on GPT-6.'))
  assert.equal(body.input[2].role, 'developer')
  assert.ok(body.input[2].content.some((part) => part.text.startsWith('<permissions instructions>')))
  assert.equal(body.input[3].role, 'developer')
  assert.ok(body.input[3].content[0].text.startsWith('<multi_agent_role>'))
  assert.equal(body.input[4].role, 'developer')
  assert.ok(body.input[4].content[0].text.startsWith('<multi_agent_mode>'))
  assert.ok(chunks.some((chunk) => chunk.type === 'finish' && chunk.reason?.kind === 'stop'))
})

test('streamResponses subscription replays x-codex-turn-state within a turn and resets on the next turn', async () => {
  const calls = []
  const okEvents = () => [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, delta: 'ok' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }], status: 'completed' } },
    { type: 'response.completed', response: { id: 'r', status: 'completed', output: [] } },
  ]
  const responses = [
    sseResponse(okEvents(), { 'x-codex-turn-state': 'ts-1' }),
    sseResponse(okEvents(), { 'x-codex-turn-state': 'ts-2' }),
    sseResponse(okEvents(), { 'x-codex-turn-state': 'ts-3' }),
    sseResponse(okEvents()),
  ]
  const config = {
    auth: 'subscription',
    provider: 'codex-replica-subscription',
    baseURL: 'https://chatgpt.com/backend-api',
    __state: { sessions: new Map() },
    __subscriptionAuth: { access: 'sub-token', accountId: 'acct-sub', fedramp: false },
    __proxy: new URL('http://127.0.0.1:27891'),
    __fetch: async (url, init) => {
      calls.push({ url, init })
      return responses.shift()
    },
  }
  const ctx = { get() { return undefined } }
  const first = [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'run' }] }]
  const followUp = [
    ...first,
    { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'tool-call', id: 'call_1', name: 'exec_command', arguments: '{}' }] },
    { role: 'tool', source: { kind: 'tool', callId: 'call_1' }, toolCallId: 'call_1', content: [{ type: 'text', text: 'ok' }] },
  ]
  const nextTurn = [{ role: 'user', source: { kind: 'user' }, id: 'u2', content: [{ type: 'text', text: 'again' }] }]
  const nextFollowUp = [
    ...nextTurn,
    { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'tool-call', id: 'call_2', name: 'exec_command', arguments: '{}' }] },
    { role: 'tool', source: { kind: 'tool', callId: 'call_2' }, toolCallId: 'call_2', content: [{ type: 'text', text: 'ok' }] },
  ]
  const run = async (messages) => {
    for await (const _ of streamResponses(ctx, {
      model: 'gpt-6.3-astra',
      sessionId: 'session-turn-state',
      messages,
      tools: [],
    }, config)) { /* drain */ }
  }
  await run(first)
  await run(followUp)
  await run(nextTurn)
  await run(nextFollowUp)
  assert.equal(calls.length, 4)
  assert.equal(calls[0].init.headers['x-codex-turn-state'], undefined)
  assert.equal(calls[1].init.headers['x-codex-turn-state'], 'ts-1')
  assert.equal(calls[2].init.headers['x-codex-turn-state'], undefined)
  assert.equal(calls[3].init.headers['x-codex-turn-state'], 'ts-3')
})

test('streamResponses subscription mode reports proxy failure before dispatch', async () => {
  const chunks = []
  for await (const chunk of streamResponses({ get() { return undefined } }, baseOptions, {
    auth: 'subscription',
    provider: 'codex-replica-subscription',
    __subscriptionAuth: { access: 'sub-token', accountId: 'acct-sub' },
    env: { DSH_CODEX_SUBSCRIPTION_PROXY: '' },
  })) chunks.push(chunk)
  assert.match(chunks.at(-1).reason.failure.message, /No proxy available/)
  assert.equal(chunks.at(-1).reason.kind, 'error')
})

test('streamResponses subscription auxiliary session-title requests skip RLite headers and Codex prompt shaping', async () => {
  const calls = []
  const chunks = []
  for await (const chunk of streamResponses({ get() { return undefined } }, {
    model: 'gpt-6.3-astra',
    sessionId: 'session-title-sub',
    purpose: 'session-title',
    system: 'Create a concise title for an AI coding-assistant session.',
    messages: [
      { role: 'user', source: { kind: 'dsh-session-title-llm' }, content: [{ type: 'text', text: 'Human asked about mock gateways' }] },
    ],
  }, {
    auth: 'subscription',
    provider: 'codex-replica-subscription',
    baseURL: 'https://chatgpt.com/backend-api',
    __subscriptionAuth: { access: 'sub-token', accountId: 'acct-sub', fedramp: false },
    __proxy: new URL('http://127.0.0.1:27891'),
    __fetch: async (url, init) => {
      calls.push({ url, init })
      return sseResponse([
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
        { type: 'response.output_text.delta', output_index: 0, delta: 'Title' },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Title' }], status: 'completed' } },
        { type: 'response.done', response: { status: 'completed', output: [] } },
      ])
    },
  })) chunks.push(chunk)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].init.headers['x-openai-internal-codex-responses-lite'], undefined)
  const body = JSON.parse(calls[0].init.body)
  assert.deepEqual(body.input.map((item) => item.role), ['developer', 'user'])
  assert.match(body.input[0].content[0].text, /^Create a concise title/)
  assert.equal(body.input[1].content[0].text, 'Human asked about mock gateways')
  assert.equal(JSON.stringify(body).includes('permissions instructions'), false)
  assert.equal(JSON.stringify(body).includes('You are Codex'), false)
  assert.ok(chunks.some((chunk) => chunk.type === 'finish' && chunk.reason?.kind === 'stop'))
})

test('createCodexResponsesAdapter subscription route mirrors subscription models under its own provider id', async () => {
  const { createCodexResponsesAdapter } = await import('../src/responses-transport.js')
  const calls = []
  const ctx = {
    get() { return undefined },
    llm: {
      async listModels(route) {
        calls.push(['listModels', route])
        return [{ id: 'gpt-6.3-astra', provider: 'openai-codex', name: 'GPT-6.3 Astra', reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }] } }]
      },
      async resolveModelInfo(route, model) {
        calls.push(['resolveModelInfo', route, model])
        return { id: model, provider: 'openai-codex', name: 'GPT-6.3 Astra', reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }], defaultEffort: 'low' } }
      },
    },
  }
  const adapter = createCodexResponsesAdapter(ctx, {
    provider: 'codex-replica-subscription',
    upstreamProvider: 'openai-codex',
    displayName: 'Codex Replica (ChatGPT Subscription)',
    auth: 'subscription',
    baseURL: 'https://chatgpt.com/backend-api',
  })
  assert.equal(adapter.providerInfo('codex-replica-subscription').name, 'Codex Replica (ChatGPT Subscription)')
  const models = await adapter.listModels('codex-replica-subscription')
  assert.deepEqual(models.map((model) => [model.provider, model.id]), [['codex-replica-subscription', 'gpt-6.3-astra']])
  assert.deepEqual(calls[0], ['listModels', 'openai-codex'])
  const info = await adapter.resolveModel('codex-replica-subscription', 'gpt-6.3-astra')
  assert.equal(info.provider, 'codex-replica-subscription')
  assert.equal(info.reasoning.defaultEffort, 'low')
  assert.deepEqual(calls[1], ['resolveModelInfo', 'openai-codex', 'gpt-6.3-astra'])
})

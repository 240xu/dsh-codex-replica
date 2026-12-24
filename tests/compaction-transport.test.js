import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { applyCodexTransportDefaults, buildResponsesRequest, createCodexResponsesAdapter } from '../src/responses-transport.js'
import { resetCompactionTriggerMetadataForTests, setCompactionTriggerMetadata } from '../src/compaction-state.js'

function sseResponse(events, status = 200) {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } })
}

function completionEvents(text) {
  return [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text }] } },
    { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } },
  ]
}

async function driveAdapter(adapter, options) {
  for await (const _ of adapter.stream(options)) { /* drain */ }
}

test('mid-turn compaction metadata is shared from the trigger policy and keeps the current turn', async () => {
  resetCompactionTriggerMetadataForTests()
  const previousKey = process.env.WBCN_API_KEY
  process.env.WBCN_API_KEY = 'test-key'
  const previousFetch = globalThis.fetch
  const captured = []
  globalThis.fetch = async (_url, init) => {
    captured.push(JSON.parse(init.body))
    return sseResponse(completionEvents('OK'))
  }
  try {
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      get() { return undefined },
      llm: { async listModels() { return [] }, async resolveModelInfo() { return { provider: 'wbcn', id: 'm' } } },
    }
    const adapter = createCodexResponsesAdapter(ctx, {
      provider: 'codex-replica',
      upstreamProvider: 'wbcn',
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
    })
    const base = {
      model: 'm',
      sessionId: 'sess-mid-transport',
      messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'run' }] }],
    }
    await driveAdapter(adapter, base)
    const turnMeta = JSON.parse(captured.at(-1).client_metadata['x-codex-turn-metadata'])
    setCompactionTriggerMetadata('sess-mid-transport', {
      trigger: 'auto',
      reason: 'context_limit',
      implementation: 'responses',
      phase: 'mid_turn',
      strategy: 'memento',
    })
    await listeners.get('session/event')({ id: 'sess-mid-transport' }, { type: 'compaction/start', data: {} })
    await driveAdapter(adapter, {
      ...base,
      purpose: 'compaction',
      messages: [
        { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'run' }] },
        { role: 'user', content: [{ type: 'text', text: 'You are performing a CONTEXT CHECKPOINT COMPACTION.' }] },
      ],
    })
    const compMeta = JSON.parse(captured.at(-1).client_metadata['x-codex-turn-metadata'])
    assert.deepEqual(compMeta.compaction, {
      trigger: 'auto',
      reason: 'context_limit',
      implementation: 'responses',
      phase: 'mid_turn',
      strategy: 'memento',
    })
    assert.equal(compMeta.request_kind, 'compaction')
    assert.equal(compMeta.turn_id, turnMeta.turn_id)
    assert.equal(compMeta.root_turn_id, turnMeta.root_turn_id)
    assert.equal(compMeta.window_number, 0)
    assert.equal(compMeta.context_window_id, turnMeta.context_window_id)
    assert.equal(compMeta.turn_trigger, 'exec')
    await listeners.get('session/event')({ id: 'sess-mid-transport' }, { type: 'compaction/end', data: {} })
    await driveAdapter(adapter, {
      ...base,
      messages: [
        { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'run' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'OK' }] },
      ],
    })
    const afterMeta = JSON.parse(captured.at(-1).client_metadata['x-codex-turn-metadata'])
    assert.equal(afterMeta.turn_id, turnMeta.turn_id)
    assert.equal(afterMeta.window_number, 1)
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
    resetCompactionTriggerMetadataForTests()
  }
})

test('post-turn compaction metadata keeps the completed turn and marks post_turn phase', () => {
  const state = { sessions: new Map() }
  state.sessions.set('sess-post-transport', {
    windowNumber: 0,
    turnId: 'turn-post',
    rootTurnId: 'turn-post',
    contextWindowId: 'ctx-post',
    lastUserKey: 'u1:hello',
    compactionMetadata: {
      trigger: 'auto',
      reason: 'context_limit',
      implementation: 'responses',
      phase: 'post_turn',
      strategy: 'memento',
    },
  })
  const body = buildResponsesRequest({
    model: 'm',
    sessionId: 'sess-post-transport',
    purpose: 'compaction',
    messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hello' }] }],
  }, { __state: state })
  const meta = JSON.parse(body.client_metadata['x-codex-turn-metadata'])
  assert.equal(meta.request_kind, 'compaction')
  assert.equal(meta.turn_id, 'turn-post')
  assert.equal(meta.root_turn_id, 'turn-post')
  assert.equal(meta.window_number, 0)
  assert.equal(meta.compaction.phase, 'post_turn')
  assert.equal(meta.turn_trigger, 'exec')
})

test('RLite compaction request keeps additional_tools and multi-agent context without tools', () => {
  const tools = [
    'exec', 'wait', 'request_user_input_async', 'send_message_to_user_async',
    'list_agent_models', 'sleep', 'spawn_agent', 'wait_agent', 'followup_task',
    'interrupt_agent', 'list_agents', 'send_message',
  ].map((name) => ({ name, description: name, parameters: { type: 'object', properties: {} } }))
  const body = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    sessionId: 'sess-rlite-compact',
    purpose: 'compaction',
    tools,
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'BASE PROMPT' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] },
      { role: 'user', content: [{ type: 'text', text: 'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary.' }] },
    ],
  }, applyCodexTransportDefaults({}))
  assert.equal(Object.hasOwn(body, 'tools'), false)
  assert.equal(body.input[0].type, 'additional_tools')
  assert.equal(body.parallel_tool_calls, false)
  assert.deepEqual(body.reasoning, { effort: 'low', context: 'all_turns' })
  const texts = body.input
    .filter((item) => item.type === 'message')
    .flatMap((item) => item.content.map((part) => part.text ?? ''))
  assert.equal(texts.some((text) => text.includes('<multi_agent_role>')), true)
  assert.equal(texts.some((text) => text.includes('<multi_agent_mode>')), true)
  assert.equal(texts.some((text) => text.includes('<environment_context>')), false)
  assert.equal(texts.at(-1).startsWith('You are performing a CONTEXT CHECKPOINT COMPACTION.'), true)
})

test('classic-pinned session switching to RLite keeps the V1 deferred multi-agent surface', () => {
  const tools = [
    'exec', 'wait', 'request_user_input_async', 'send_message_to_user_async',
    'list_agent_models', 'sleep', 'spawn_agent', 'wait_agent', 'followup_task',
    'interrupt_agent', 'list_agents', 'send_message', 'get_goal', 'create_goal',
    'update_goal', 'request_user_input',
  ].map((name) => ({ name, description: name === 'list_agent_models'
    ? 'List currently available spawn_agent models, descriptions, supported reasoning efforts, defaults, and any selectable service tiers. No arguments.'
    : name, parameters: { type: 'object', properties: {} } }))
  const state = { sessions: new Map([['sess-v1-pinned', { pinnedMultiAgentVersion: 'v1' }]]) }
  const body = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    sessionId: 'sess-v1-pinned',
    system: 'BASE PROMPT',
    tools,
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
  }, { ...applyCodexTransportDefaults({}), __state: state, toolsContext: true, skillsInstructions: false, __permissionText: 'permissions' })
  const namespaces = body.input[0].tools.map((ns) => [ns.name, ns.tools.map((tool) => tool.name)])
  assert.deepEqual(namespaces, [
    ['functions', ['exec', 'wait', 'request_user_input_async', 'send_message_to_user_async']],
    ['clock', ['sleep']],
  ])
  const texts = body.input
    .filter((item) => item.type === 'message')
    .flatMap((item) => item.content.map((part) => part.text ?? ''))
  assert.equal(texts.some((text) => text.includes('<multi_agent_role>')), false)
  assert.equal(texts.some((text) => text.includes('<multi_agent_mode>')), false)
  assert.equal(texts.some((text) => text.includes('- multi_agent_v1: Tools for spawning and managing sub-agents.')), true)
  const exec = body.input[0].tools[0].tools.find((tool) => tool.name === 'exec')
  assert.equal(exec.description.includes('### `list_agent_models`'), true)
})

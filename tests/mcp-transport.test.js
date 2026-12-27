import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { applyCodexTransportDefaults, buildResponsesRequest, createCodexResponsesAdapter, streamResponses } from '../src/responses-transport.js'

function sseResponse(events, status = 200) {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } })
}

const PERMISSIONS = 'Filesystem sandboxing defines which files can be read or written. `sandbox_mode` is `danger-full-access`: No filesystem sandboxing - all commands are permitted. Network access is enabled.\nApproval policy is currently never.'
const mcpTools = [
  { name: 'mcp__open-design__get_file', description: 'Read a design file', parameters: { type: 'object', properties: { file_id: { type: 'string' } } } },
  { name: 'mcp__open-design__list_files', description: 'List files in a design project', parameters: { type: 'object', properties: {} } },
  { name: 'mcp__chrome-devtools__take_screenshot', description: 'Capture a page screenshot', parameters: { type: 'object', properties: {} } },
]

test('classic deferred MCP tools stay out of top-level tools and appear in deferred context and tool_search_output', () => {
  const config = { ...applyCodexTransportDefaults({}), skillsInstructions: false, __permissionText: PERMISSIONS }
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written.',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'inspect the design' }] },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'tool-call', id: 'ts1', name: 'tool_search', arguments: '{"query":"get_file"}' }] },
      { role: 'tool', source: { kind: 'tool', callId: 'ts1' }, toolCallId: 'ts1', content: [{ type: 'text', text: 'Available deferred tools: mcp__open-design__get_file' }] },
    ],
    tools: [
      { name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } },
      { name: 'tool_search', description: 'search', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
      ...mcpTools,
    ],
  }, config)
  assert.equal(body.tools.some((tool) => tool.name?.startsWith('mcp__')), false)
  assert.equal(body.tools.some((tool) => tool.type === 'namespace'), false)
  const developer = body.input.find((item) => item.role === 'developer' && item.content.some((part) => part.text.startsWith('<tools>')))
  const toolsText = developer.content.find((part) => part.text.startsWith('<tools>')).text
  assert.match(toolsText, /- mcp__chrome_devtools\n/)
  assert.match(toolsText, /- mcp__open_design\n/)
  const output = body.input.find((item) => item.type === 'tool_search_output')
  assert.ok(output)
  const mcpNamespace = output.tools.find((entry) => entry.name === 'mcp__open_design')
  assert.ok(mcpNamespace)
  assert.equal(mcpNamespace.type, 'namespace')
  assert.equal(mcpNamespace.description, 'Tools in the mcp__open_design namespace.')
  const getFile = mcpNamespace.tools.find((entry) => entry.name === 'get_file')
  assert.ok(getFile)
  assert.equal(getFile.defer_loading, true)
  assert.equal(getFile.description, 'Read a design file')
})

test('MCP server instructions drive namespace summaries and tool_search descriptions', () => {
  const config = {
    ...applyCodexTransportDefaults({}),
    skillsInstructions: false,
    __permissionText: PERMISSIONS,
    mcpServerInstructions: { mock: 'Mock server first line.\nSecond line stays in full description.' },
  }
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written.',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'inspect' }] },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'tool-call', id: 'ts1', name: 'tool_search', arguments: '{"query":"echo"}' }] },
      { role: 'tool', source: { kind: 'tool', callId: 'ts1' }, toolCallId: 'ts1', content: [{ type: 'text', text: 'Available deferred tools: mcp__mock__echo' }] },
    ],
    tools: [
      { name: 'tool_search', description: 'search', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
      { name: 'mcp__mock__echo', description: 'Echo', parameters: { type: 'object', properties: { text: { type: 'string', default: 'x' } }, required: ['text'], additionalProperties: false } },
    ],
  }, config)
  const developer = body.input.find((item) => item.role === 'developer' && item.content.some((part) => part.text.startsWith('<tools>')))
  const toolsText = developer.content.find((part) => part.text.startsWith('<tools>')).text
  assert.match(toolsText, /- mcp__mock: Mock server first line\./)
  const output = body.input.find((item) => item.type === 'tool_search_output')
  assert.equal(output.tools[0].description, 'Mock server first line.\nSecond line stays in full description.')
  assert.deepEqual(output.tools[0].tools[0].parameters, {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  })
})

test('classic direct MCP tools serialize as namespace declarations and history round-trips namespace calls', () => {
  const config = {
    ...applyCodexTransportDefaults({}),
    skillsInstructions: false,
    __permissionText: PERMISSIONS,
    deferTools: false,
    toolSearch: false,
    toolSearchOutput: false,
    toolsContext: true,
  }
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written.',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'inspect the design' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_mcp', name: 'mcp__open-design__get_file', arguments: '{"file_id":"f1"}' }],
      },
      { role: 'tool', source: { kind: 'tool', callId: 'call_mcp' }, toolCallId: 'call_mcp', content: [{ type: 'text', text: 'file contents' }] },
    ],
    tools: [
      { name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } },
      ...mcpTools,
    ],
  }, config)
  const namespace = body.tools.find((tool) => tool.name === 'mcp__open_design')
  assert.ok(namespace)
  assert.equal(namespace.type, 'namespace')
  assert.deepEqual(namespace.tools.map((tool) => tool.name), ['get_file', 'list_files'])
  assert.equal(body.tools.some((tool) => tool.name === 'mcp__open-design__get_file'), false)
  assert.equal(body.tools.some((tool) => tool.name === 'mcp__open_design__get_file'), false)
  const call = body.input.find((item) => item.type === 'function_call' && item.call_id === 'call_mcp')
  assert.equal(call.namespace, 'mcp__open_design')
  assert.equal(call.name, 'get_file')
  const output = body.input.find((item) => item.type === 'function_call_output' && item.call_id === 'call_mcp')
  assert.ok(output)
  const toolsText = body.input
    .filter((item) => item.role === 'developer' && Array.isArray(item.content))
    .flatMap((item) => item.content)
    .find((part) => part.text.startsWith('<tools>'))?.text
  assert.ok(toolsText)
  assert.equal(toolsText.includes('- mcp__open_design:'), false)
})

test('RLite MCP tools stay out of additional_tools, appear in deferred namespace context, and replay with namespace', () => {
  const config = {
    ...applyCodexTransportDefaults({}),
    skillsInstructions: false,
    __permissionText: PERMISSIONS,
  }
  const body = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written.',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'inspect' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_mcp', name: 'mcp__open-design__get_file', arguments: '{"file_id":"f1"}' }],
      },
      { role: 'tool', source: { kind: 'tool', callId: 'call_mcp' }, toolCallId: 'call_mcp', content: [{ type: 'text', text: 'file contents' }] },
    ],
    tools: [
      { name: 'exec', description: 'exec', parameters: { type: 'object', properties: {} } },
      { name: 'wait', description: 'wait', parameters: { type: 'object', properties: {} } },
      { name: 'list_agent_models', description: 'models', parameters: { type: 'object', properties: {} } },
      ...mcpTools,
    ],
  }, config)
  const additional = body.input.find((item) => item.type === 'additional_tools')
  const allAdditionalNames = additional.tools.flatMap((namespace) => namespace.tools.map((tool) => tool.name))
  assert.equal(allAdditionalNames.some((name) => name.startsWith('mcp__')), false)
  const developer = body.input.find((item) => item.role === 'developer' && Array.isArray(item.content) && item.content.some((part) => part.text.startsWith('<tools>')))
  const toolsText = developer.content.find((part) => part.text.startsWith('<tools>')).text
  assert.match(toolsText, /- mcp__chrome_devtools\n/)
  assert.match(toolsText, /- mcp__open_design\n/)
  const call = body.input.find((item) => item.type === 'function_call' && item.call_id === 'call_mcp')
  assert.equal(call.namespace, 'mcp__open_design')
  assert.equal(call.name, 'get_file')
})

test('incoming Responses Lite namespace function calls flatten to DSH MCP tool names', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const captured = []
  globalThis.fetch = async (_url, init) => {
    captured.push(JSON.parse(init.body))
    return sseResponse([
      { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'call_mcp', namespace: 'mcp__open_design', name: 'get_file', arguments: '' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"file_id":"f1"}' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', call_id: 'call_mcp', namespace: 'mcp__open_design', name: 'get_file', arguments: '{"file_id":"f1"}' } },
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ])
  }
  try {
    const chunks = []
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'gpt-6.3-astra',
      system: 'BASE',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
      tools: [{ name: 'exec', description: 'exec', parameters: { type: 'object', properties: {} } }, ...mcpTools],
    }, { ...applyCodexTransportDefaults({}), skillsInstructions: false, baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) {
      chunks.push(chunk)
    }
    const ends = chunks.filter((chunk) => chunk.type === 'block-end').map((chunk) => chunk.block)
    assert.equal(ends.length, 1)
    assert.equal(ends[0].name, 'mcp__open-design__get_file')
    assert.deepEqual(JSON.parse(ends[0].arguments), { file_id: 'f1' })
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('RLite additional_tools append opted-in plugin tools while MCP resource tools stay Code Mode-only', () => {
  const config = {
    ...applyCodexTransportDefaults({}),
    skillsInstructions: false,
    extraTools: ['plugin_tool'],
    __permissionText: PERMISSIONS,
  }
  const body = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written.',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    tools: [
      { name: 'exec', description: 'exec', parameters: { type: 'object', properties: {} } },
      { name: 'list_mcp_resources', description: 'List resources', parameters: { type: 'object', properties: {} } },
      { name: 'plugin_tool', description: 'Plugin tool', parameters: { type: 'object', properties: { input: { type: 'string' } } } },
      { name: 'unlisted_tool', description: 'Not opted in', parameters: { type: 'object', properties: {} } },
      ...mcpTools,
    ],
  }, config)
  const additional = body.input.find((item) => item.type === 'additional_tools')
  const functions = additional.tools.find((namespace) => namespace.name === 'functions')
  const names = functions.tools.map((tool) => tool.name)
  assert.equal(names.includes('list_mcp_resources'), false)
  assert.ok(names.includes('plugin_tool'))
  assert.equal(names.includes('unlisted_tool'), false)
  assert.equal(names.some((name) => name.startsWith('mcp__')), false)
})

test('classic tools include opted-in plugin tools and MCP resource tools, while unlisted tools stay hidden from defaults', () => {
  const config = {
    ...applyCodexTransportDefaults({}),
    skillsInstructions: false,
    extraTools: ['plugin_tool'],
    __permissionText: PERMISSIONS,
    toolsContext: false,
  }
  const body = buildResponsesRequest({
    model: 'm',
    system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written.',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    tools: [
      { name: 'list_mcp_resources', description: 'List resources', parameters: { type: 'object', properties: {} } },
      { name: 'plugin_tool', description: 'Plugin tool', parameters: { type: 'object', properties: {} } },
    ],
  }, config)
  assert.ok(body.tools.some((tool) => tool.name === 'list_mcp_resources'))
  assert.ok(body.tools.some((tool) => tool.name === 'plugin_tool'))
})


test('incoming dotted namespace function calls preserve skills and MCP prefixes', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  globalThis.fetch = async () => sseResponse([
    { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'call_skills', name: 'skills.read', arguments: '' } },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', call_id: 'call_skills', name: 'skills.read', arguments: '{"package":"runtime"}' } },
    { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', call_id: 'call_mcp_dot', name: 'mcp__mock.echo', arguments: '' } },
    { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', call_id: 'call_mcp_dot', name: 'mcp__mock.echo', arguments: '{"text":"x"}' } },
    { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ])
  try {
    const chunks = []
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'm', system: 'BASE', messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
      tools: [{ name: 'skills__read', description: 'read', parameters: { type: 'object', properties: {} } }, { name: 'mcp__mock__echo', description: 'echo', parameters: { type: 'object', properties: {} } }],
    }, { ...applyCodexTransportDefaults({}), skillsInstructions: false, baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) chunks.push(chunk)
    const ends = chunks.filter((chunk) => chunk.type === 'block-end').map((chunk) => chunk.block.name)
    assert.deepEqual(ends, ['skills__read', 'mcp__mock__echo'])
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('preset transport switches are read by the provider adapter at stream time', async () => {
  const { resetPresetTransportConfig, setPresetTransportConfig } = await import('../src/preset-config.js')
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const captured = []
  globalThis.fetch = async (_url, init) => {
    captured.push(JSON.parse(init.body))
    return sseResponse([
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ])
  }
  try {
    resetPresetTransportConfig()
    const adapter = createCodexResponsesAdapter({ get() { return undefined } }, {
      provider: 'codex-replica',
      upstreamProvider: 'wbcn',
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
      skillsInstructions: false,
      toolsContext: false,
    })
    setPresetTransportConfig({ mcpTools: 'direct', extraTools: ['plugin_tool'], includeDshSkills: false })
    for await (const _chunk of adapter.stream({
      model: 'm',
      system: 'BASE',
      sessionId: 'sess-preset-config',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
      tools: [
        { name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } },
        { name: 'plugin_tool', description: 'plugin', parameters: { type: 'object', properties: {} } },
        { name: 'mcp__mock__echo', description: 'echo', parameters: { type: 'object', properties: {} } },
      ],
    })) { /* drain */ }
    const body = captured.at(-1)
    assert.ok(body.tools.some((tool) => tool.type === 'namespace' && tool.name === 'mcp__mock'))
    assert.ok(body.tools.some((tool) => tool.name === 'plugin_tool'))
  } finally {
    resetPresetTransportConfig()
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

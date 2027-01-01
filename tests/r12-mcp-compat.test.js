import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isolatedTestEnv } from './helpers/isolated-env.js'
import * as freshCompat from '../src/mcp-compat.js'

// Stand-in for the 0.2.19 src/mcp-tools.js module cached by the host ESM loader
// during an HMR reload. It intentionally exposes only the pre-0.2.20 helpers
// (with their pre-0.2.20 semantics) and none of the new helpers the fresh
// mcp-compat.js delegates to, so importing the new mcp-compat.js against it
// exercises every fallback branch.
const OLD_MCP_TOOLS_0219 = `
const MCP_PREFIX = 'mcp__'
const MCP_LOADER_SUFFIX = '__load_tools'

export function isMcpToolName(name) {
  return typeof name === 'string'
    && name.startsWith(MCP_PREFIX)
    && name.length > MCP_PREFIX.length
    && !name.endsWith(MCP_LOADER_SUFFIX)
}

export function isMcpLoaderName(name) {
  return typeof name === 'string' && name.startsWith(MCP_PREFIX) && name.endsWith(MCP_LOADER_SUFFIX)
}

export function parseMcpLoaderName(name, knownServers = []) {
  if (!isMcpLoaderName(name)) return undefined
  const base = name.slice(0, -MCP_LOADER_SUFFIX.length)
  if (!base.startsWith(MCP_PREFIX) || base.length <= MCP_PREFIX.length) return undefined
  const rest = base.slice(MCP_PREFIX.length)
  const servers = [...new Set((Array.isArray(knownServers) ? knownServers : [])
    .filter((server) => typeof server === 'string' && server.length > 0))]
    .sort((left, right) => right.length - left.length)
  const server = servers.find((candidate) => rest === candidate) ?? rest
  return {
    server,
    namespace: MCP_PREFIX + sanitizeMcpToolNameComponent(server),
    member: 'load_tools',
    rawMember: 'load_tools',
    loader: true,
  }
}

export function sanitizeMcpToolNameComponent(value) {
  const sanitized = String(value ?? '').replace(/[^A-Za-z0-9_]/g, '_')
  return sanitized.length > 0 ? sanitized : '_'
}

export function parseMcpToolName(name, knownServers = []) {
  if (!isMcpToolName(name)) return undefined
  const rest = name.slice(MCP_PREFIX.length)
  const servers = [...new Set((Array.isArray(knownServers) ? knownServers : [])
    .filter((server) => typeof server === 'string' && server.length > 0))]
    .sort((left, right) => right.length - left.length)
  for (const server of servers) {
    if (rest.startsWith(server + '__') && rest.length > server.length + 2) {
      const rawMember = rest.slice(server.length + 2)
      return {
        server,
        namespace: MCP_PREFIX + sanitizeMcpToolNameComponent(server),
        member: sanitizeMcpToolNameComponent(rawMember),
        rawMember,
      }
    }
  }
  const index = rest.indexOf('__')
  if (index <= 0 || index + 2 >= rest.length) return undefined
  const server = rest.slice(0, index)
  const rawMember = rest.slice(index + 2)
  return {
    server,
    namespace: MCP_PREFIX + sanitizeMcpToolNameComponent(server),
    member: sanitizeMcpToolNameComponent(rawMember),
    rawMember,
  }
}

export function mcpModelToolName(name, knownServers = []) {
  const parsed = parseMcpToolName(name, knownServers)
  if (parsed === undefined) return undefined
  return parsed.namespace + '__' + parsed.member
}

export function namespaceForFlatTool(name, knownServers = []) {
  const parsed = parseMcpToolName(name, knownServers)
  return parsed === undefined ? undefined : parsed.namespace
}
`

// Create the cached-0.2.19 simulation in a temporary directory, using the real
// current mcp-compat.js and the old mcp-tools.js stand-in.
const scenarioRoot = mkdtempSync(join(isolatedTestEnv.temp, 'mcp-compat-0219-'))
mkdirSync(join(scenarioRoot, 'src'), { recursive: true })
writeFileSync(
  join(scenarioRoot, 'src', 'mcp-compat.js'),
  readFileSync(new URL('../src/mcp-compat.js', import.meta.url), 'utf8'),
)
writeFileSync(join(scenarioRoot, 'src', 'mcp-tools.js'), OLD_MCP_TOOLS_0219)
const fallbackCompat = await import(pathToFileURL(join(scenarioRoot, 'src', 'mcp-compat.js')).href)

const sortedSet = (value) => [...(value ?? [])].sort()

const tool = (name, description = name, extra = {}) => ({
  name,
  description,
  parameters: { type: 'object', properties: {} },
  ...extra,
})

const loader = (server = 'demo', overrides = {}) => ({
  name: `mcp__${server}__load_tools`,
  description: `Add tools from MCP server ${server} to your tool list. The system prompt lists them under "On-demand tools from MCP server ${server}".`,
  parameters: {
    type: 'object',
    properties: { tools: { type: 'array', items: { type: 'string' } } },
    required: ['tools'],
  },
  guidance: { section: `mcp:${server}:tools` },
  ...overrides,
})

const userMessage = () => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] })
const assistantToolCall = (name, args, id = 'c1') => ({
  role: 'assistant',
  source: { kind: 'model' },
  content: [{
    type: 'tool-call',
    id,
    name,
    arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
  }],
})
const toolResultMessage = (id, text, extra = {}) => ({
  role: 'tool',
  source: { kind: 'tool', callId: id },
  toolCallId: id,
  content: [{ type: 'text', text }],
  ...extra,
})

const demoLoader = loader('demo')
const demoEcho = tool('mcp__demo__echo', 'Echo')
const demoAdd = tool('mcp__demo__add', 'Add')
const execTool = tool('exec_command', 'exec')
const demoLoaderTools = [execTool, demoLoader, demoEcho, demoAdd]

test('mcp-compat fallback matches fresh 0.2.20 loader activation on DSH role:tool histories', () => {
  const resultText = 'Loaded: mcp__demo__echo.'
  const otherPing = tool('mcp__other__ping', 'Ping')
  const cases = [
    {
      label: 'role tool + toolCallId + text array + arguments.tools',
      messages: [userMessage(), assistantToolCall(demoLoader.name, { tools: ['echo'] }), {
        role: 'tool',
        toolCallId: 'c1',
        content: [{ type: 'text', text: resultText }],
      }],
      expected: ['mcp__demo__echo'],
    },
    {
      label: 'role tool + callId only + string content',
      messages: [userMessage(), assistantToolCall(demoLoader.name, { tools: ['echo'] }), {
        role: 'tool',
        callId: 'c1',
        content: resultText,
      }],
      expected: ['mcp__demo__echo'],
    },
    {
      label: 'role tool + source.callId only',
      messages: [userMessage(), assistantToolCall(demoLoader.name, { tools: ['echo'] }), {
        role: 'tool',
        source: { kind: 'tool', callId: 'c1' },
        content: [{ type: 'text', text: resultText }],
      }],
      expected: ['mcp__demo__echo'],
    },
    {
      label: 'isError result suppresses activation',
      messages: [userMessage(), assistantToolCall(demoLoader.name, { tools: ['echo'] }), toolResultMessage('c1', resultText, { isError: true })],
      expected: [],
    },
    {
      label: 'Error-prefixed result suppresses activation',
      messages: [userMessage(), assistantToolCall(demoLoader.name, { tools: ['echo'] }), toolResultMessage('c1', 'Error: failed to load tools')],
      expected: [],
    },
    {
      label: 'MCP server ... does not offer result suppresses activation',
      messages: [userMessage(), assistantToolCall(demoLoader.name, { tools: ['echo'] }), toolResultMessage('c1', 'MCP server demo does not offer tool echo')],
      expected: [],
    },
    {
      label: 'empty result suppresses activation',
      messages: [userMessage(), assistantToolCall(demoLoader.name, { tools: ['echo'] }), toolResultMessage('c1', '')],
      expected: [],
    },
    {
      label: 'loaded arguments are scoped to the loader server',
      tools: [execTool, demoLoader, demoEcho, otherPing],
      messages: [userMessage(), assistantToolCall(demoLoader.name, { tools: ['ping'] }), toolResultMessage('c1', 'mcp__other__ping')],
      expected: [],
    },
    {
      label: 'loaded arguments accept the full flat tool name',
      messages: [userMessage(), assistantToolCall(demoLoader.name, { tools: ['mcp__demo__echo'] }), toolResultMessage('c1', resultText)],
      expected: ['mcp__demo__echo'],
    },
  ]
  for (const entry of cases) {
    const tools = entry.tools ?? demoLoaderTools
    const fresh = sortedSet(freshCompat.loaderActivatedMcpTools(entry.messages, tools, entry.options ?? {}))
    const fallback = sortedSet(fallbackCompat.loaderActivatedMcpTools(entry.messages, tools, entry.options ?? {}))
    assert.deepEqual(fresh, entry.expected, `${entry.label} (fresh)`)
    assert.deepEqual(fallback, fresh, `${entry.label} (fallback parity)`)
  }
})

test('mcp-compat fallback ignores legacy tool-result content blocks like fresh 0.2.20', () => {
  const messages = [
    userMessage(),
    assistantToolCall(demoLoader.name, { tools: ['echo'] }),
    {
      role: 'user',
      source: { kind: 'user' },
      content: [{
        type: 'tool-result',
        call_id: 'c1',
        content: [{ type: 'text', text: 'Loaded: mcp__demo__echo.' }],
      }],
    },
  ]
  const fresh = sortedSet(freshCompat.loaderActivatedMcpTools(messages, demoLoaderTools))
  const fallback = sortedSet(fallbackCompat.loaderActivatedMcpTools(messages, demoLoaderTools))
  assert.deepEqual(fresh, [])
  assert.deepEqual(fallback, fresh)
})

test('mcp-compat fallback matches fresh options.inferLoadedFromScope (RLite scope)', () => {
  const inferOptions = { inferLoadedFromScope: true, knownMcpServers: ['demo'] }
  const knownServerHistory = [
    userMessage(),
    assistantToolCall('mcp__my__server__load_tools', { tools: ['tool'] }),
    toolResultMessage('c1', 'Loaded: mcp__my__server__tool.'),
  ]
  const cases = [
    {
      label: 'on-demand server tools are inferred from the calling scope',
      tools: demoLoaderTools,
      messages: [userMessage()],
      options: inferOptions,
      expected: ['mcp__demo__add', 'mcp__demo__echo'],
    },
    {
      label: 'failed direct loader (isError) suppresses inference',
      tools: demoLoaderTools,
      messages: [userMessage(), assistantToolCall(demoLoader.name, { tools: ['echo'] }), toolResultMessage('c1', '', { isError: true })],
      options: inferOptions,
      expected: [],
    },
    {
      label: '"does not offer" direct loader suppresses inference',
      tools: demoLoaderTools,
      messages: [userMessage(), assistantToolCall(demoLoader.name, { tools: ['echo'] }), toolResultMessage('c1', 'MCP server demo does not offer tool echo')],
      options: inferOptions,
      expected: [],
    },
    {
      label: 'successful direct loader handles its server and does not infer unloaded siblings',
      tools: demoLoaderTools,
      messages: [userMessage(), assistantToolCall(demoLoader.name, { tools: ['echo'] }), toolResultMessage('c1', 'Loaded: mcp__demo__echo.')],
      options: inferOptions,
      expected: ['mcp__demo__echo'],
    },
    {
      label: 'no loader definition disables inference',
      tools: [demoEcho, demoAdd],
      messages: [userMessage()],
      options: inferOptions,
      expected: [],
    },
    {
      label: 'legacy loader description without guidance still infers scope',
      tools: [tool('mcp__legacy__load_tools', 'Load tools'), tool('mcp__legacy__lookup', 'Lookup')],
      messages: [userMessage()],
      options: { inferLoadedFromScope: true },
      expected: ['mcp__legacy__lookup'],
    },
    {
      label: 'knownMcpServers resolves an undefined loader call and matches its server tools',
      tools: [tool('mcp__my__server__tool', 'Tool')],
      messages: knownServerHistory,
      options: { knownMcpServers: ['my__server'] },
      expected: ['mcp__my__server__tool'],
    },
    {
      label: 'without knownMcpServers the same history activates nothing',
      tools: [tool('mcp__my__server__tool', 'Tool')],
      messages: knownServerHistory,
      options: {},
      expected: [],
    },
  ]
  for (const entry of cases) {
    const fresh = sortedSet(freshCompat.loaderActivatedMcpTools(entry.messages, entry.tools, entry.options))
    const fallback = sortedSet(fallbackCompat.loaderActivatedMcpTools(entry.messages, entry.tools, entry.options))
    assert.deepEqual(fresh, entry.expected, `${entry.label} (fresh)`)
    assert.deepEqual(fallback, fresh, `${entry.label} (fallback parity)`)
  }
})

test('mcp-compat fallback matches fresh toolSearchActivatedToolNames', () => {
  const tools = [execTool, tool('tool_search', 'search'), demoEcho, demoAdd]
  const listing = 'Available deferred tools: mcp__demo__echo, mcp__demo__add'
  const cases = [
    {
      label: 'role tool + toolCallId',
      messages: [userMessage(), assistantToolCall('tool_search', { query: 'echo' }), toolResultMessage('c1', listing)],
      expected: ['mcp__demo__add', 'mcp__demo__echo'],
    },
    {
      label: 'role tool + callId only',
      messages: [userMessage(), assistantToolCall('tool_search', { query: 'echo' }), { role: 'tool', callId: 'c1', content: listing }],
      expected: ['mcp__demo__add', 'mcp__demo__echo'],
    },
    {
      label: 'role tool + source.callId only',
      messages: [userMessage(), assistantToolCall('tool_search', { query: 'echo' }), {
        role: 'tool',
        source: { kind: 'tool', callId: 'c1' },
        content: [{ type: 'text', text: listing }],
      }],
      expected: ['mcp__demo__add', 'mcp__demo__echo'],
    },
    {
      label: 'No deferred tools matched activates nothing',
      messages: [userMessage(), assistantToolCall('tool_search', { query: 'zzz' }), toolResultMessage('c1', 'No deferred tools matched.')],
      expected: [],
    },
    {
      label: 'isError result activates nothing',
      messages: [userMessage(), assistantToolCall('tool_search', { query: 'echo' }), toolResultMessage('c1', listing, { isError: true })],
      expected: [],
    },
    {
      label: 'Error-prefixed result activates nothing',
      messages: [userMessage(), assistantToolCall('tool_search', { query: 'echo' }), toolResultMessage('c1', 'Error: tool search failed')],
      expected: [],
    },
    {
      label: 'only names present in request tools activate',
      messages: [userMessage(), assistantToolCall('tool_search', { query: 'echo' }), toolResultMessage('c1', 'Available deferred tools: mcp__demo__echo, mcp__ghost__missing')],
      expected: ['mcp__demo__echo'],
    },
    {
      label: 'legacy tool-result content block is ignored',
      messages: [userMessage(), assistantToolCall('tool_search', { query: 'echo' }), {
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'tool-result', call_id: 'c1', content: [{ type: 'text', text: listing }] }],
      }],
      expected: [],
    },
  ]
  for (const entry of cases) {
    const fresh = sortedSet(freshCompat.toolSearchActivatedToolNames(entry.messages, tools))
    const fallback = sortedSet(fallbackCompat.toolSearchActivatedToolNames(entry.messages, tools))
    assert.deepEqual(fresh, entry.expected, `${entry.label} (fresh)`)
    assert.deepEqual(fallback, fresh, `${entry.label} (fallback parity)`)
  }
})

test('mcp-compat fallback matches fresh 0.2.20 loader identity, classification, and public names', () => {
  for (const server of ['demo', 'my.server', 'a'.repeat(50), '', 'my_server', 'my/server', undefined]) {
    assert.equal(
      fallbackCompat.mcpLoaderPublicName(server),
      freshCompat.mcpLoaderPublicName(server),
      `mcpLoaderPublicName(${JSON.stringify(server)}) parity`,
    )
  }
  assert.equal(freshCompat.mcpLoaderPublicName('demo'), 'mcp__demo__load_tools')
  assert.equal(freshCompat.mcpLoaderPublicName('my.server'), 'mcp__my_server__load_tools_8909dbb22965')
  const longName = freshCompat.mcpLoaderPublicName('a'.repeat(50))
  assert.equal(longName.length, 64)
  assert.equal(longName.endsWith('_865b395bac69'), true)
  assert.equal(freshCompat.mcpLoaderPublicName(''), 'mcp____load_tools')

  const hashedLoader = {
    name: 'mcp__my_server__load_tools_8909dbb22965',
    description: 'Add tools from MCP server my.server to your tool list.',
    parameters: { type: 'object', properties: { tools: { type: 'array', items: { type: 'string' } } } },
    guidance: { section: 'mcp:my.server:tools' },
  }
  assert.equal(freshCompat.mcpLoaderServerFromDefinition(loader('demo')), 'demo')
  assert.equal(freshCompat.mcpLoaderServerFromDefinition(tool('mcp__x__load_tools', 'Add tools from MCP server x to your tool list.')), 'x')
  assert.equal(freshCompat.mcpLoaderServerFromDefinition(tool('mcp__x__load_tools', 'Load tools')), undefined)
  for (const entry of [loader('demo'), hashedLoader, tool('mcp__x__load_tools', 'Add tools from MCP server x to your tool list.'), tool('mcp__x__load_tools', 'Load tools')]) {
    assert.equal(fallbackCompat.mcpLoaderServerFromDefinition(entry), freshCompat.mcpLoaderServerFromDefinition(entry))
  }

  const cases = [
    {
      label: 'clean loader',
      tool: loader('demo'),
      loader: true,
      mcpTool: false,
      parsed: undefined,
    },
    {
      label: 'eager tool named load_tools',
      tool: tool('mcp__eager__load_tools', 'EAGER tool named load_tools'),
      loader: false,
      mcpTool: true,
      parsed: { server: 'eager', namespace: 'mcp__eager', member: 'load_tools', rawMember: 'load_tools' },
    },
    {
      label: 'eager tool ending __load_tools',
      tool: tool('mcp__eager__check__load_tools', 'REAL eager tool ending __load_tools'),
      loader: false,
      mcpTool: true,
      parsed: { server: 'eager', namespace: 'mcp__eager', member: 'check__load_tools', rawMember: 'check__load_tools' },
    },
    {
      label: 'hashed loader with guidance metadata',
      tool: hashedLoader,
      loader: true,
      mcpTool: false,
      parsed: undefined,
    },
    {
      label: 'hashed loader with description only',
      tool: { ...hashedLoader, guidance: undefined },
      loader: true,
      mcpTool: false,
      parsed: undefined,
    },
    {
      label: 'guided explicit non-loader',
      tool: tool('mcp__x__load_tools', 'List resources', { guidance: { section: 'mcp:x:resources' } }),
      loader: false,
      mcpTool: true,
      parsed: { server: 'x', namespace: 'mcp__x', member: 'load_tools', rawMember: 'load_tools' },
    },
    {
      label: 'mismatched guidance is authoritative',
      tool: tool('mcp__demo__load_tools', 'Add tools from MCP server demo to your tool list.', { guidance: { section: 'mcp:other:tools' } }),
      loader: false,
      mcpTool: true,
      parsed: { server: 'demo', namespace: 'mcp__demo', member: 'load_tools', rawMember: 'load_tools' },
    },
    {
      label: 'legacy loader without description',
      tool: tool('mcp__legacy__load_tools', ''),
      loader: true,
      mcpTool: false,
      parsed: undefined,
    },
    {
      label: 'legacy loader with generic loader description',
      tool: tool('mcp__legacy__load_tools', 'Load tools for legacy'),
      loader: true,
      mcpTool: false,
      parsed: undefined,
    },
    {
      label: 'suffix with ordinary description is an MCP tool',
      tool: tool('mcp__legacy__load_tools', 'Not a loader'),
      loader: false,
      mcpTool: true,
      parsed: { server: 'legacy', namespace: 'mcp__legacy', member: 'load_tools', rawMember: 'load_tools' },
    },
    {
      label: 'hash-shaped ordinary tool is not a loader',
      tool: tool('mcp__mock__load_tools_abcdef123456', 'REAL tool whose name looks like a hashed loader'),
      loader: false,
      mcpTool: true,
      parsed: { server: 'mock', namespace: 'mcp__mock', member: 'load_tools_abcdef123456', rawMember: 'load_tools_abcdef123456' },
    },
    {
      label: 'non-MCP tool',
      tool: tool('echo', 'Echo'),
      loader: false,
      mcpTool: false,
      parsed: undefined,
    },
  ]
  for (const entry of cases) {
    const freshIsLoader = freshCompat.isMcpLoaderDefinition(entry.tool, [])
    const fallbackIsLoader = fallbackCompat.isMcpLoaderDefinition(entry.tool, [])
    assert.equal(freshIsLoader, entry.loader, `${entry.label} (fresh isMcpLoaderDefinition)`)
    assert.equal(fallbackIsLoader, freshIsLoader, `${entry.label} (isMcpLoaderDefinition parity)`)

    const freshIsTool = freshCompat.isMcpToolDefinition(entry.tool, [])
    const fallbackIsTool = fallbackCompat.isMcpToolDefinition(entry.tool, [])
    assert.equal(freshIsTool, entry.mcpTool, `${entry.label} (fresh isMcpToolDefinition)`)
    assert.equal(fallbackIsTool, freshIsTool, `${entry.label} (isMcpToolDefinition parity)`)

    const freshParsed = freshCompat.parseMcpToolDefinitionName(entry.tool, [])
    const fallbackParsed = fallbackCompat.parseMcpToolDefinitionName(entry.tool, [])
    assert.deepEqual(freshParsed, entry.parsed, `${entry.label} (fresh parseMcpToolDefinitionName)`)
    assert.deepEqual(fallbackParsed, freshParsed, `${entry.label} (parseMcpToolDefinitionName parity)`)

    assert.equal(
      fallbackCompat.mcpModelToolDefinitionName(entry.tool, []),
      freshCompat.mcpModelToolDefinitionName(entry.tool, []),
      `${entry.label} (mcpModelToolDefinitionName parity)`,
    )
  }
})

test('mcp-compat fallback matches fresh mcpKnownServersFromConfig', () => {
  const hashedLoader = {
    name: 'mcp__my_server__load_tools_8909dbb22965',
    description: 'Add tools from MCP server my.server to your tool list.',
    guidance: { section: 'mcp:my.server:tools' },
  }
  const eagerTool = tool('mcp__eager__load_tools', 'EAGER tool named load_tools')
  const cases = [
    {
      label: 'eager tool does not poison known servers',
      config: {},
      tools: [eagerTool, hashedLoader, loader('demo')],
      expected: ['my.server', 'demo'],
    },
    {
      label: 'explicit equal-length servers keep insertion order',
      config: { knownMcpServers: ['b', 'a'] },
      tools: [],
      expected: ['b', 'a'],
    },
    {
      label: 'explicit and instruction servers are normalized stably',
      config: { knownMcpServers: ['b', 'a'], mcpServerInstructions: { dup: 'x', 'long.server': 'y', z: '' } },
      tools: [],
      expected: ['long.server', 'dup', 'b', 'a', 'z'],
    },
    {
      label: 'knownServers and instructionsByServer aliases work',
      config: { knownServers: ['alias.srv'], instructionsByServer: { 'instr.srv': 'I' } },
      tools: [],
      expected: ['alias.srv', 'instr.srv'],
    },
    {
      label: 'description-only legacy loader contributes its server',
      config: {},
      tools: [tool('mcp__legacy__load_tools', 'Load tools')],
      expected: ['legacy'],
    },
    {
      label: 'hashed loader with guidance contributes its invalid server name',
      config: {},
      tools: [hashedLoader],
      expected: ['my.server'],
    },
    {
      label: 'guided non-loader does not contribute its guidance server',
      config: {},
      tools: [tool('mcp__other__echo', 'Echo', { guidance: { section: 'mcp:fake:tools' } })],
      expected: [],
    },
    {
      label: 'malformed entries are ignored',
      config: { knownMcpServers: ['', 'ok', 7], mcpServerInstructions: null },
      tools: [null, 'x', { name: 42 }],
      expected: ['ok'],
    },
    {
      label: 'missing config and tools default to empty',
      args: [],
      expected: [],
    },
  ]
  for (const entry of cases) {
    const fresh = entry.args === undefined
      ? freshCompat.mcpKnownServersFromConfig(entry.config, entry.tools)
      : freshCompat.mcpKnownServersFromConfig()
    const fallback = entry.args === undefined
      ? fallbackCompat.mcpKnownServersFromConfig(entry.config, entry.tools)
      : fallbackCompat.mcpKnownServersFromConfig()
    assert.deepEqual(fresh, entry.expected, `${entry.label} (fresh)`)
    assert.deepEqual(fallback, fresh, `${entry.label} (fallback parity)`)
  }
})

test('mcp-compat fallback matches fresh collision, namespace, surface, and model-name helpers', () => {
  const tools = [
    loader('demo'),
    tool('mcp__demo__echo', 'Echo'),
    tool('mcp__eager__load_tools', 'EAGER tool named load_tools'),
    tool('mcp__mock__load_tools_abcdef123456', 'REAL tool whose name looks like a hashed loader'),
    tool('mcp__a-b__c', 'A'),
    tool('mcp__a_b__c', 'B'),
    { name: 'skills__read', description: 'Read skill' },
  ]
  for (const knownServers of [[], ['demo'], ['my__server']]) {
    assert.deepEqual(
      fallbackCompat.mcpToolCollisionInfo(tools, knownServers),
      freshCompat.mcpToolCollisionInfo(tools, knownServers),
      `mcpToolCollisionInfo parity with ${JSON.stringify(knownServers)}`,
    )
    for (const entry of tools) {
      assert.deepEqual(
        fallbackCompat.namespaceForToolDefinition(entry, knownServers),
        freshCompat.namespaceForToolDefinition(entry, knownServers),
        `namespaceForToolDefinition parity for ${entry.name}`,
      )
      assert.equal(
        fallbackCompat.mcpModelToolDefinitionName(entry, knownServers),
        freshCompat.mcpModelToolDefinitionName(entry, knownServers),
        `mcpModelToolDefinitionName parity for ${entry.name}`,
      )
    }
  }
  const freshCollision = freshCompat.mcpToolCollisionInfo(tools, [])
  assert.equal(freshCollision.parsedByRaw.has('mcp__eager__load_tools'), true)
  assert.equal(freshCollision.parsedByRaw.get('mcp__eager__load_tools')?.server, 'eager')
  assert.equal(freshCollision.usable.has('mcp__eager__load_tools'), true)
  assert.equal(freshCollision.parsedByRaw.has('mcp__demo__load_tools'), false)
  assert.deepEqual(freshCompat.namespaceForToolDefinition(tool('mcp__eager__load_tools', 'EAGER'), []), { namespace: 'mcp__eager', name: 'load_tools' })
  assert.equal(freshCompat.namespaceForToolDefinition(loader('demo'), []), undefined)
  assert.deepEqual(freshCompat.namespaceForToolDefinition({ name: 'skills__read' }, []), { namespace: 'skills', name: 'read' })

  for (const name of ['mcp__x', 'mcp__', 'foo', 'mcp', undefined]) {
    assert.equal(
      fallbackCompat.isMcpSurfaceName(name),
      freshCompat.isMcpSurfaceName(name),
      `isMcpSurfaceName(${String(name)}) parity`,
    )
  }
})

test('mcp-compat fallback does not treat eager load_tools suffix as a loader during activation', () => {
  const tools = [
    tool('mcp__eager__load_tools', 'EAGER tool named load_tools'),
    tool('mcp__eager__echo', 'Echo'),
  ]
  const messages = [
    userMessage(),
    assistantToolCall('mcp__eager__load_tools', { tools: ['echo'] }),
    toolResultMessage('c1', 'Loaded: mcp__eager__echo.'),
  ]
  const fresh = sortedSet(freshCompat.loaderActivatedMcpTools(messages, tools))
  const fallback = sortedSet(fallbackCompat.loaderActivatedMcpTools(messages, tools))
  assert.deepEqual(fresh, [])
  assert.deepEqual(fallback, fresh)
})

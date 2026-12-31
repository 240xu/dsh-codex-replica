import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { apply as applyHostPlugin } from '../index.js'
import { applyCodexTransportDefaults, buildResponsesRequest } from '../src/responses-transport.js'
import { buildPluginGuidance, appendPluginGuidanceToVariables } from '../src/plugin-guidance.js'
import { buildRliteAdditionalTools, codeModeExecEntries } from '../src/rlite-tools.js'
import {
  formatMcpToolSpecs,
  resolveMcpFlatToolName,
  resolveMcpToolCallName,
} from '../src/mcp-tools.js'
import { searchDeferredTools } from '../src/tool-search.js'
import {
  resetMcpServerInstructions,
  setMcpServerInstructions,
} from '../src/mcp-state.js'
import { presetConfigOverrides, resetPresetTransportConfig, setPresetTransportConfig } from '../src/preset-config.js'

const PERMISSIONS = 'Filesystem sandboxing defines which files can be read or written. `sandbox_mode` is `danger-full-access`: No filesystem sandboxing - all commands are permitted. Network access is enabled.\nApproval policy is currently never.'
const baseConfig = (over = {}) => ({
  ...applyCodexTransportDefaults({}),
  skillsInstructions: false,
  __permissionText: PERMISSIONS,
  ...over,
})
const tool = (name, description = name, props = {}) => ({
  name,
  description,
  parameters: { type: 'object', properties: props },
})
const loaderTool = (server = 'demo') => ({
  name: `mcp__${server}__load_tools`,
  description: `Add tools from MCP server ${server} to your tool list. The system prompt lists them under "On-demand tools from MCP server ${server}".`,
  parameters: { type: 'object', properties: { tools: { type: 'array', items: { type: 'string' } } }, required: ['tools'] },
  guidance: { section: `mcp:${server}:tools` },
})
const execTool = () => tool('exec_command', 'exec')
const echoTool = (server = 'demo') => tool(`mcp__${server}__echo`, 'Echo', { text: { type: 'string' } })
const userMessage = (text = 'go') => ({
  role: 'user',
  source: { kind: 'user' },
  content: [{ type: 'text', text }],
})
const callHistory = (name, args, resultText, options = {}) => [
  userMessage(),
  {
    role: 'assistant',
    source: { kind: 'model' },
    content: [{ type: 'tool-call', id: options.id ?? 'c1', name, arguments: JSON.stringify(args ?? {}) }],
  },
  {
    role: 'tool',
    source: { kind: 'tool', callId: options.id ?? 'c1' },
    toolCallId: options.id ?? 'c1',
    ...(options.isError === true ? { isError: true } : {}),
    content: [{ type: 'text', text: resultText }],
  },
]
const parseRequestBody = (model, messages, tools, config = {}) => buildResponsesRequest({
  model,
  system: 'BASE PROMPT\n\nFilesystem sandboxing defines what can be read or written.',
  messages,
  tools,
}, baseConfig(config))
const mcpNamesInTools = (body) => (body.tools ?? [])
  .flatMap((entry) => entry.type === 'namespace'
    ? (entry.tools ?? []).map((member) => `${entry.name}.${member.name}`)
    : [entry.name])
  .filter((name) => typeof name === 'string' && name.startsWith('mcp__'))
const namespacesOf = (body) => (body.tools ?? [])
  .filter((entry) => entry.type === 'namespace')
  .map((entry) => ({ name: entry.name, description: entry.description, members: (entry.tools ?? []).map((member) => member.name) }))
const toolsContextText = (body) => (body.input ?? [])
  .filter((item) => item.role === 'developer' && Array.isArray(item.content))
  .flatMap((item) => item.content)
  .find((part) => typeof part.text === 'string' && part.text.startsWith('<tools>'))?.text ?? ''
const execDescription = (body) => {
  const additional = (body.input ?? []).find((item) => item.type === 'additional_tools')
  return additional?.tools
    ?.find((namespace) => namespace.name === 'functions')
    ?.tools?.find((entry) => entry.name === 'exec')?.description ?? ''
}

// ---------------- M5: mcpTools off ----------------

test('M5 classic mcpTools off hides MCP tools and loaders including tool_search_output', () => {
  const tools = [
    execTool(),
    tool('tool_search', 'search', { query: { type: 'string' } }),
    loaderTool('demo'),
    echoTool('demo'),
  ]
  const body = parseRequestBody(
    'gpt-5.5',
    callHistory('tool_search', { query: 'echo' }, 'Available deferred tools: mcp__demo__echo'),
    tools,
    { mcpTools: 'off' },
  )
  assert.equal(body.tools.some((entry) => String(entry.name ?? '').startsWith('mcp__')), false)
  assert.equal(body.tools.some((entry) => entry.type === 'namespace' && entry.name.startsWith('mcp__')), false)
  assert.doesNotMatch(toolsContextText(body), /mcp__demo/)
  const output = body.input.find((item) => item.type === 'tool_search_output')
  assert.ok(output)
  assert.deepEqual(output.tools, [])
})

test('M5 RLite mcpTools off hides MCP tools and loaders from exec and additional_tools', () => {
  const tools = [tool('exec', 'exec'), tool('wait', 'wait'), loaderTool('demo'), echoTool('demo')]
  const body = parseRequestBody('gpt-6.3-astra', [userMessage()], tools, { mcpTools: 'off' })
  const description = execDescription(body)
  assert.doesNotMatch(description, /mcp__demo/)
  assert.doesNotMatch(description, /load_tools/)
  const additional = body.input.find((item) => item.type === 'additional_tools')
  assert.equal(JSON.stringify(additional).includes('mcp__demo'), false)
  const entries = codeModeExecEntries(tools, { mcpTools: 'off' }, true)
  assert.equal(entries.some((entry) => String(entry.exposedName ?? entry.namespace).startsWith('mcp__')), false)
})

test('M5 plugin guidance omits on-demand catalog when mcpTools is off and keeps it when on/auto', () => {
  const assembly = {
    sections: [
      { name: 'mcp:demo:tools', text: '### On-demand tools from MCP server demo\n- echo' },
      { name: 'superpowers:bootstrap', text: 'Use superpowers.' },
    ],
  }
  assert.equal(buildPluginGuidance(assembly, {}).includes('On-demand tools from MCP server demo'), true)
  assert.equal(buildPluginGuidance(assembly, { mcpTools: 'auto' }).includes('On-demand tools from MCP server demo'), true)
  assert.equal(buildPluginGuidance(assembly, { mcpTools: 'on' }).includes('On-demand tools from MCP server demo'), true)
  const off = buildPluginGuidance(assembly, { mcpTools: 'off' })
  assert.equal(off.includes('On-demand tools from MCP server demo'), false)
  assert.equal(off.includes('Use superpowers.'), true)
  assert.equal(buildPluginGuidance(assembly, { mcpTools: false }).includes('On-demand tools'), false)

  const transformed = {
    sections: [{ name: 'persona', complete: true }],
    variables: { codex_instructions: 'BASE' },
  }
  const appendedOff = appendPluginGuidanceToVariables(assembly, transformed, { mcpTools: 'off' })
  assert.equal(appendedOff.variables.codex_instructions.includes('On-demand tools'), false)
  const appendedAuto = appendPluginGuidanceToVariables(assembly, transformed, { mcpTools: 'auto' })
  assert.equal(appendedAuto.variables.codex_instructions.includes('On-demand tools'), true)
})

test('M5 index assembly honors the effective preset mcpTools off switch for catalog guidance', async () => {
  resetPresetTransportConfig()
  const root = mkdtempSync(join('/var/tmp', 'r11-mcp-guidance-'))
  try {
    mkdirSync(root, { mode: 0o700, recursive: true })
    const listeners = new Map()
    const ctx = {
      tools: { register() { return () => {} }, getAll() { return [] }, get() { return undefined } },
      effect(callback) { return callback() },
      on(event, handler) {
        if (!listeners.has(event)) listeners.set(event, [])
        listeners.get(event).push(handler)
        return () => {}
      },
      get() { return undefined },
      workingDirectory: { async ensure() { return root }, host() { return undefined } },
    }
    await applyHostPlugin(ctx, {
      codexHome: root,
      mcpTools: 'auto',
      hooks: false,
      hooksEnabled: false,
      environmentTimezone: 'UTC',
      includeDshSkills: false,
    })
    const assemble = listeners.get('system-prompt/assemble')?.[0]
    assert.ok(assemble)
    const assembly = {
      sections: [
        { name: 'mcp:demo:tools', text: '### On-demand tools from MCP server demo\n- echo' },
        { name: 'persona', complete: true },
      ],
      variables: {},
    }
    const run = () => assemble(assembly, {}, async () => ({
      sections: [{ name: 'persona', complete: true }],
      variables: { codex_instructions: 'BASE' },
    }))
    const auto = await run()
    assert.match(auto.variables.codex_instructions, /On-demand tools from MCP server demo/)
    setPresetTransportConfig({ mcpTools: 'off' })
    const off = await run()
    assert.doesNotMatch(off.variables.codex_instructions, /On-demand tools from MCP server demo/)
  } finally {
    resetPresetTransportConfig()
    rmSync(root, { recursive: true, force: true })
  }
})

// ---------------- M3: loader success activation ----------------

test('M3 classic default toolSearchOutput exposes loaded MCP tools after a successful loader call', () => {
  const tools = [execTool(), loaderTool('demo'), echoTool('demo')]
  const body = parseRequestBody(
    'gpt-5.5',
    callHistory('mcp__demo__load_tools', { tools: ['echo'] }, 'Loaded: mcp__demo__echo.'),
    tools,
    { mcpServerInstructions: { demo: 'DEMO INSTR' } },
  )
  const namespaces = namespacesOf(body)
  const demo = namespaces.find((entry) => entry.name === 'mcp__demo')
  assert.ok(demo, 'loaded mcp__demo namespace should be declared')
  assert.deepEqual(demo.members, ['echo'])
  assert.equal(demo.description, 'DEMO INSTR')
  assert.equal(body.tools.some((entry) => entry.name === 'mcp__demo__echo'), false)
})

test('M3 failed loader calls do not activate MCP tools', () => {
  const tools = [execTool(), loaderTool('demo'), echoTool('demo')]
  for (const historyOptions of [{ isError: true }, {}]) {
    for (const config of [{}, { toolSearchOutput: false }]) {
      const body = parseRequestBody(
        'gpt-5.5',
        callHistory('mcp__demo__load_tools', { tools: ['echo'] }, 'MCP server demo does not offer "echo"', historyOptions),
        tools,
        config,
      )
      assert.equal(namespacesOf(body).some((entry) => entry.name === 'mcp__demo'), false)
      assert.equal(mcpNamesInTools(body).some((name) => name.includes('demo.echo')), false)
    }
  }
})

test('M3 tool_search activation follows the actual result set and does not promote no-match or error results', () => {
  const search = tool('tool_search', 'search', { query: { type: 'string' } })
  const tools = [execTool(), search, echoTool('demo')]
  const noMatchDefault = parseRequestBody(
    'gpt-5.5',
    callHistory('tool_search', { query: 'echo' }, 'No deferred tools matched.'),
    tools,
  )
  assert.equal(namespacesOf(noMatchDefault).some((entry) => entry.name === 'mcp__demo'), false)
  const noMatchOutput = noMatchDefault.input.find((item) => item.type === 'tool_search_output')
  if (noMatchOutput !== undefined) assert.deepEqual(noMatchOutput.tools, [])

  const noMatchOff = parseRequestBody(
    'gpt-5.5',
    callHistory('tool_search', { query: 'echo' }, 'No deferred tools matched.'),
    tools,
    { toolSearchOutput: false },
  )
  assert.equal(namespacesOf(noMatchOff).some((entry) => entry.name === 'mcp__demo'), false)

  const matchOff = parseRequestBody(
    'gpt-5.5',
    callHistory('tool_search', { query: 'echo' }, 'Available deferred tools: mcp__demo__echo'),
    tools,
    { toolSearchOutput: false, mcpServerInstructions: { demo: 'DEMO INSTR' } },
  )
  const demo = namespacesOf(matchOff).find((entry) => entry.name === 'mcp__demo')
  assert.ok(demo)
  assert.deepEqual(demo.members, ['echo'])

  const errorMatch = parseRequestBody(
    'gpt-5.5',
    callHistory('tool_search', { query: 'echo' }, 'Error: tool_search failed', { isError: true }),
    tools,
    { toolSearchOutput: false },
  )
  assert.equal(namespacesOf(errorMatch).some((entry) => entry.name === 'mcp__demo'), false)
})

test('M3 RLite auto exec description exposes loaded MCP tools after loader success and not after failure', () => {
  const tools = [tool('exec', 'exec'), tool('wait', 'wait'), loaderTool('demo'), echoTool('demo')]
  const success = parseRequestBody(
    'gpt-6.3-astra',
    callHistory('mcp__demo__load_tools', { tools: ['echo'] }, 'Loaded: mcp__demo__echo.'),
    tools,
    { mcpServerInstructions: { demo: 'DEMO INSTR' } },
  )
  const successDescription = execDescription(success)
  assert.match(successDescription, /mcp__demo__echo/)
  assert.match(successDescription, /DEMO INSTR/)
  const failed = parseRequestBody(
    'gpt-6.3-astra',
    callHistory('mcp__demo__load_tools', { tools: ['echo'] }, 'MCP server demo does not offer "echo"', { isError: true }),
    tools,
  )
  assert.doesNotMatch(execDescription(failed), /mcp__demo__echo/)
})

test('M3 RLite auto exposes on-demand tools loaded inside Code Mode exec through the host scope', () => {
  const tools = [tool('exec', 'exec'), tool('wait', 'wait'), loaderTool('demo'), echoTool('demo')]
  const nestedExecHistory = [
    userMessage(),
    {
      role: 'assistant',
      source: { kind: 'model' },
      content: [{ type: 'tool-call', id: 'c_exec', name: 'exec', arguments: JSON.stringify({ input: 'await tools.mcp__demo__load_tools({ tools: ["echo"] })' }) }],
    },
    {
      role: 'tool',
      source: { kind: 'tool', callId: 'c_exec' },
      toolCallId: 'c_exec',
      content: [{ type: 'text', text: 'Script completed\nOutput:\n"Loaded: mcp__demo__echo."' }],
    },
  ]
  const body = parseRequestBody(
    'gpt-6.3-astra',
    nestedExecHistory,
    tools,
    { mcpServerInstructions: { demo: 'DEMO INSTR' } },
  )
  assert.match(execDescription(body), /mcp__demo__echo/)

  // An eager MCP server has no loader in scope and stays deferred even when
  // its tool definitions are present.
  const eagerOnly = parseRequestBody(
    'gpt-6.3-astra',
    [userMessage()],
    [tool('exec', 'exec'), tool('wait', 'wait'), echoTool('eager')],
  )
  assert.doesNotMatch(execDescription(eagerOnly), /mcp__eager__echo/)
})

test('M3 loader activation resolves __ server names and exposes namespace with instructions', () => {
  const tools = [execTool(), loaderTool('my__server'), tool('mcp__my__server__tool', 'Dunder tool')]
  const config = { mcpServerInstructions: { my__server: 'MY_DUNDER_INSTR' }, toolSearchOutput: false }
  const body = parseRequestBody(
    'gpt-5.5',
    callHistory('mcp__my__server__load_tools', { tools: ['tool'] }, 'Loaded: mcp__my__server__tool.'),
    tools,
    config,
  )
  const namespaces = namespacesOf(body)
  const dunder = namespaces.find((entry) => entry.name === 'mcp__my__server')
  assert.ok(dunder, 'mcp__my__server namespace must be declared after loader activation')
  assert.deepEqual(dunder.members, ['tool'])
  assert.equal(dunder.description, 'MY_DUNDER_INSTR')
  assert.equal(namespaces.some((entry) => entry.name === 'mcp__my'), false)
  assert.match(toolsContextText(body), /- mcp__my__server: MY_DUNDER_INSTR/)
})

test('M2/M3 __ server activation feeds RLite Code Mode metadata with instructions and MCP prefix', () => {
  const tools = [
    tool('exec', 'exec'),
    tool('wait', 'wait'),
    loaderTool('my__server'),
    tool('mcp__my__server__tool', 'Dunder tool'),
  ]
  const body = parseRequestBody(
    'gpt-6.3-astra',
    callHistory('mcp__my__server__load_tools', { tools: ['tool'] }, 'Loaded: mcp__my__server__tool.'),
    tools,
    {
      mcpServerInstructions: { my__server: 'MY_DUNDER_INSTR' },
      indirectDescriptionPrefixes: { mcpServers: { my__server: 'DUNDER_PREFIX' } },
    },
  )
  const description = execDescription(body)
  assert.match(description, /mcp__my__server__tool/)
  assert.match(description, /MY_DUNDER_INSTR/)
  assert.match(description, /DUNDER_PREFIX/)
})

// ---------------- M2: __ server parsing and replay ----------------

test('M2 __ server names parse against known servers with instructions in classic namespace and deferred context', () => {
  const tools = [execTool(), tool('mcp__my__server__tool', 'Dunder tool')]
  const body = parseRequestBody(
    'gpt-5.5',
    [userMessage()],
    tools,
    { deferTools: false, toolSearch: false, toolSearchOutput: false, mcpServerInstructions: { my__server: 'MY_INSTR' } },
  )
  const namespaces = namespacesOf(body)
  assert.equal(namespaces.some((entry) => entry.name === 'mcp__my'), false)
  const dunder = namespaces.find((entry) => entry.name === 'mcp__my__server')
  assert.ok(dunder)
  assert.deepEqual(dunder.members, ['tool'])
  assert.equal(dunder.description, 'MY_INSTR')
})

test('M2 __ server history replay preserves the original host namespace and member', () => {
  const tools = [execTool(), tool('mcp__my__server__tool', 'Dunder tool')]
  const replayStateWith = (namespace) => ({
    kind: 'model',
    replayState: {
      response: {
        toolItems: [{
          id: 'fc_1',
          call_id: 'c1',
          type: 'function_call',
          ...(namespace === undefined ? {} : { namespace }),
          name: namespace === undefined ? 'mcp__my__server__tool' : 'tool',
        }],
      },
    },
  })
  const make = (source) => parseRequestBody(
    'gpt-5.5',
    [
      userMessage(),
      {
        role: 'assistant',
        source,
        content: [{ type: 'tool-call', id: 'c1', name: 'mcp__my__server__tool', arguments: '{}' }],
      },
      { role: 'tool', source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] },
    ],
    tools,
    { mcpServerInstructions: { my__server: 'MY_INSTR' } },
  )
  const hostTrue = make(replayStateWith('mcp__my__server'))
  const hostTrueCall = hostTrue.input.find((item) => item.type === 'function_call' && item.call_id === 'c1')
  assert.equal(hostTrueCall.namespace, 'mcp__my__server')
  assert.equal(hostTrueCall.name, 'tool')

  const declaredWrong = make(replayStateWith('mcp__my'))
  const declaredWrongCall = declaredWrong.input.find((item) => item.type === 'function_call' && item.call_id === 'c1')
  assert.equal(declaredWrongCall.namespace, 'mcp__my')
  assert.equal(declaredWrongCall.name, 'server__tool')

  const noReplay = make({ kind: 'model' })
  const noReplayCall = noReplay.input.find((item) => item.type === 'function_call' && item.call_id === 'c1')
  assert.equal(noReplayCall.namespace, 'mcp__my__server')
  assert.equal(noReplayCall.name, 'tool')
})

// ---------------- M4: loader heuristics / eager tools / hashed names ----------------

test('M4 eager tools named load_tools or ending __load_tools stay MCP tools; real loaders stay loaders', () => {
  const eagerLoad = tool('mcp__eager__load_tools', 'EAGER tool named load_tools', { q: { type: 'string' } })
  const eagerSuffix = tool('mcp__eager__check__load_tools', 'REAL eager tool ending __load_tools')
  const loader = loaderTool('demo')
  const echo = echoTool('demo')
  const specs = formatMcpToolSpecs([loader, echo, eagerLoad, eagerSuffix], {
    knownServers: ['demo'],
    instructionsByServer: { demo: 'DEMO' },
  })
  const namespaces = specs.map((spec) => ({ name: spec.name, members: spec.tools.map((entry) => entry.name) }))
  assert.deepEqual(namespaces.find((entry) => entry.name === 'mcp__eager')?.members, ['check__load_tools', 'load_tools'])
  assert.equal(namespaces.some((entry) => entry.name === 'mcp__demo' && entry.members.includes('load_tools')), false)
  const classic = parseRequestBody(
    'gpt-5.5',
    [userMessage()],
    [execTool(), loader, echo, eagerLoad, eagerSuffix],
    { deferTools: false, toolSearch: false, toolSearchOutput: false, mcpServerInstructions: { demo: 'DEMO' } },
  )
  assert.equal(classic.tools.some((entry) => entry.name === 'mcp__eager__load_tools'), false)
  assert.equal(classic.tools.some((entry) => entry.name === 'mcp__demo__load_tools'), true)
  const eagerNs = namespacesOf(classic).find((entry) => entry.name === 'mcp__eager')
  assert.deepEqual(eagerNs?.members, ['load_tools', 'check__load_tools'])

  const searched = searchDeferredTools(
    [loader, echo, eagerLoad, eagerSuffix],
    'eager',
    8,
    { knownServers: ['demo'], instructionsByServer: { demo: 'DEMO' } },
  )
  assert.equal(searched.includes('mcp__eager__load_tools'), true)
  assert.equal(searched.includes('mcp__eager__check__load_tools'), true)
  assert.equal(searched.includes('mcp__demo__load_tools'), false)
})

test('M4 hashed loader identity requires loader metadata and never misclassifies ordinary tools', () => {
  // Host-public hashed loader for an invalid server name (not reachable from config validation).
  const hashedLoader = {
    name: 'mcp__my_server__load_tools_8909dbb22965',
    description: 'Add tools from MCP server my.server to your tool list.',
    parameters: { type: 'object', properties: { tools: { type: 'array', items: { type: 'string' } } }, required: ['tools'] },
    guidance: { section: 'mcp:my.server:tools' },
  }
  const cleanLoader = loaderTool('demo')
  const hashLikeTool = tool('mcp__mock__load_tools_abcdef123456', 'REAL tool whose name looks like a hashed loader')
  const longEager = tool('mcp__srv__xxxxxxxxxxxxxxxxxxxxxxxxxxxxx__load_tools_2a3bb67ec8cc', 'REAL long eager tool')
  const specs = formatMcpToolSpecs([cleanLoader, hashedLoader, hashLikeTool, longEager], { knownServers: ['demo'] })
  const namespaces = specs.map((spec) => ({ name: spec.name, members: spec.tools.map((entry) => entry.name) }))
  assert.equal(namespaces.some((entry) => entry.name.startsWith('mcp__my_server')), false)
  assert.equal(namespaces.some((entry) => entry.members.includes('load_tools') && entry.name === 'mcp__demo'), false)
  assert.equal(namespaces.some((entry) => entry.members.includes('load_tools_abcdef123456')), true)
  assert.equal(namespaces.some((entry) => entry.members.includes('xxxxxxxxxxxxxxxxxxxxxxxxxxxxx__load_tools_2a3bb67ec8cc')), true)

  const classic = parseRequestBody(
    'gpt-5.5',
    [userMessage()],
    [execTool(), cleanLoader, hashedLoader, hashLikeTool, longEager],
    { deferTools: false, toolSearch: false, toolSearchOutput: false },
  )
  assert.equal(classic.tools.some((entry) => entry.name === 'mcp__demo__load_tools'), true)
  assert.equal(classic.tools.some((entry) => entry.type === 'namespace' && entry.name === 'mcp__my_server'), false)
  assert.equal(classic.tools.some((entry) => entry.type === 'function' && entry.name === hashedLoader.name), true)
  assert.equal(classic.tools.some((entry) => entry.type === 'namespace' && entry.name === 'mcp__demo' && entry.tools.some((member) => member.name === 'load_tools')), false)
  const plainLong = formatMcpToolSpecs([{ ...hashedLoader, guidance: undefined, description: 'REAL tool named load_tools' }], {})
  assert.equal(plainLong.some((spec) => spec.tools.some((member) => member.name.includes('load_tools'))), true)
})

// ---------------- M7: scoped empty instructions ----------------

test('M7 scoped empty instructions do not fall back to global in RLite Code Mode or deferred activation', () => {
  resetMcpServerInstructions()
  resetPresetTransportConfig()
  try {
    setMcpServerInstructions('alpha', 'UNSCOPED_GLOBAL_INSTR')
    const tools = [tool('exec', 'exec'), tool('wait', 'wait'), loaderTool('alpha'), tool('mcp__alpha__lookup', 'Lookup records')]
    const scopedConfig = { ...baseConfig(), ...presetConfigOverrides({}, 'sess-X') }
    delete scopedConfig.mcpServerInstructions
    const rlite = parseRequestBody('gpt-6.3-astra', [userMessage()], tools, scopedConfig)
    const description = execDescription(rlite)
    assert.doesNotMatch(description, /UNSCOPED_GLOBAL_INSTR/)
    assert.match(description, /mcp__alpha__load_tools/)

    const entries = codeModeExecEntries(tools, { mcpTools: 'auto', knownMcpServers: ['alpha'] }, true)
    assert.equal(entries.some((entry) => String(entry.metadata?.description ?? '').includes('UNSCOPED_GLOBAL_INSTR')), false)
    assert.equal(entries.some((entry) => String(entry.metadata?.namespaceDescription ?? '').includes('UNSCOPED_GLOBAL_INSTR')), false)

    // classic deferred activation must follow the actual result, not re-search global instructions
    const classicTools = [execTool(), tool('tool_search', 'search', { query: { type: 'string' } }), tool('mcp__alpha__lookup', 'Lookup records')]
    const deferred = parseRequestBody(
      'gpt-5.5',
      callHistory('tool_search', { query: 'UNSCOPED_GLOBAL_INSTR' }, 'No deferred tools matched.'),
      classicTools,
      { ...scopedConfig, toolSearchOutput: false },
    )
    assert.equal(namespacesOf(deferred).some((entry) => entry.name === 'mcp__alpha'), false)

    // loader activation namespace description must not use the global seed when scope is empty
    const loaded = parseRequestBody(
      'gpt-5.5',
      callHistory('mcp__alpha__load_tools', { tools: ['lookup'] }, 'Loaded: mcp__alpha__lookup.'),
      [execTool(), loaderTool('alpha'), tool('mcp__alpha__lookup', 'Lookup records')],
      { ...scopedConfig, toolSearchOutput: false },
    )
    const alphaNs = namespacesOf(loaded).find((entry) => entry.name === 'mcp__alpha')
    assert.ok(alphaNs)
    assert.equal(alphaNs.description, 'Tools in the mcp__alpha namespace.')
    assert.doesNotMatch(alphaNs.description, /UNSCOPED_GLOBAL_INSTR/)
  } finally {
    resetMcpServerInstructions()
    resetPresetTransportConfig()
  }
})

// ---------------- M1: collisions ----------------

test('M1 colliding sanitized MCP tool and server names never produce duplicate declarations or first-wins dispatch', () => {
  const tools = [
    execTool(),
    tool('mcp__srv__get-file', 'HYPHEN tool'),
    tool('mcp__srv__get_file', 'UNDERSCORE tool'),
  ]
  const body = parseRequestBody(
    'gpt-5.5',
    [userMessage()],
    tools,
    { deferTools: false, toolSearch: false, toolSearchOutput: false, mcpServerInstructions: { srv: 'SRV INSTR' } },
  )
  for (const entry of body.tools.filter((item) => item.type === 'namespace')) {
    const memberNames = entry.tools.map((member) => member.name)
    assert.equal(new Set(memberNames).size, memberNames.length, `duplicate namespace members in ${entry.name}`)
  }
  const searchBody = parseRequestBody(
    'gpt-5.5',
    callHistory('tool_search', { query: 'get file' }, 'Available deferred tools: mcp__srv__get-file, mcp__srv__get_file'),
    [execTool(), tool('tool_search', 'search', { query: { type: 'string' } }), ...tools.slice(1)],
    { mcpServerInstructions: { srv: 'SRV INSTR' } },
  )
  const searchOutput = searchBody.input.find((item) => item.type === 'tool_search_output')
  assert.ok(searchOutput)
  const payloadMembers = searchOutput.tools.flatMap((entry) => entry.type === 'namespace' ? entry.tools.map((member) => `${entry.name}.${member.name}`) : [entry.name])
  assert.equal(new Set(payloadMembers).size, payloadMembers.length)
  assert.equal(payloadMembers.length, 0)

  const serverTools = [
    tool('mcp__chrome-devtools__take_screenshot', 'DASH server'),
    tool('mcp__chrome_devtools__take_screenshot', 'UNDERSCORE server'),
  ]
  const serverBody = parseRequestBody(
    'gpt-5.5',
    [userMessage()],
    [execTool(), ...serverTools],
    { deferTools: false, toolSearch: false, toolSearchOutput: false, mcpServerInstructions: { 'chrome-devtools': 'DASH_INSTR', chrome_devtools: 'UNDERSCORE_INSTR' } },
  )
  for (const entry of serverBody.tools.filter((item) => item.type === 'namespace')) {
    assert.equal(entry.name === 'mcp__chrome_devtools' && entry.tools.length > 1, false)
    const memberNames = entry.tools.map((member) => member.name)
    assert.equal(new Set(memberNames).size, memberNames.length)
  }
})

test('M1 colliding dispatch fails closed on ambiguous names while exact raw names still resolve', () => {
  const colliding = [
    tool('mcp__srv__get-file', 'HYPHEN tool'),
    tool('mcp__srv__get_file', 'UNDERSCORE tool'),
  ]
  assert.equal(resolveMcpToolCallName(colliding, 'mcp__srv', 'get_file'), undefined)
  assert.equal(resolveMcpFlatToolName(colliding, 'mcp__srv__get_file'), 'mcp__srv__get_file')
  const noExact = [
    tool('mcp__srv__get-file', 'HYPHEN tool'),
    tool('mcp__srv__get.file', 'DOT tool'),
  ]
  assert.equal(resolveMcpFlatToolName(noExact, 'mcp__srv__get_file'), undefined)
  const single = [tool('mcp__srv__get-file', 'HYPHEN tool')]
  assert.equal(resolveMcpFlatToolName(single, 'mcp__srv__get_file'), 'mcp__srv__get-file')
  assert.equal(resolveMcpToolCallName(single, 'mcp__srv', 'get_file'), 'mcp__srv__get-file')
  const serverCollision = [
    tool('mcp__chrome-devtools__take_screenshot', 'DASH server'),
    tool('mcp__chrome_devtools__take_screenshot', 'UNDERSCORE server'),
  ]
  assert.equal(resolveMcpToolCallName(serverCollision, 'mcp__chrome_devtools', 'take_screenshot'), undefined)
})

import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { toolSearchOutputPayload } from '../src/tool-search-output.js'
import { clearHookTurnOverrides, ensureShadowTranscript, forgetShadowTranscript } from '../src/hook-rollout.js'
import { replaceMcpServerInstructions, resetMcpServerInstructions } from '../src/mcp-state.js'

function mcpTool(name, description = name) {
  return {
    name,
    description,
    parameters: { type: 'object', properties: { value: { type: 'string' } } },
  }
}

function loaderTool(server) {
  return {
    name: `mcp__${server}__load_tools`,
    description: `Add tools from MCP server ${server} to your tool list.`,
    parameters: { type: 'object', properties: { tools: { type: 'array', items: { type: 'string' } } }, required: ['tools'] },
    guidance: { section: `mcp:${server}:tools` },
  }
}

function namespaceByName(payload, name) {
  return payload.find((entry) => entry.type === 'namespace' && entry.name === name)
}

function assertShadowMcpPayload(output) {
  assert.ok(output, 'shadow rollout must contain tool_search_output')
  assert.equal(output.tools.some((entry) => entry.name === 'mcp__my'), false)
  const dunder = namespaceByName(output.tools, 'mcp__my__server')
  assert.ok(dunder, 'shadow rollout must preserve the dunder server namespace')
  assert.equal(dunder.description, 'INSTR_DUNDER')
  assert.deepEqual(dunder.tools.map((entry) => entry.name), ['lookup'])
  const demo = namespaceByName(output.tools, 'mcp__demo')
  assert.ok(demo, 'shadow rollout must preserve normal MCP namespaces')
  assert.equal(demo.description, 'INSTR_DEMO')
  assert.deepEqual(demo.tools.map((entry) => entry.name), ['echo'])
}

async function shadowToolSearchOutput(sessionId, dir, outputs, extraOptions = {}) {
  const t0 = Date.now() - 5000
  const events = [
    { seq: 0, time: t0, type: 'turn/start', data: { turn: 1 } },
    {
      seq: 1,
      time: t0 + 10,
      type: 'user/message',
      data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'find tools' }] },
    },
    {
      seq: 2,
      time: t0 + 20,
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'a1',
          content: [{ type: 'tool-call', id: 'call_ts_1', name: 'tool_search', arguments: '{"query":"lookup echo"}' }],
        },
        usage: { inputTokens: 5, cacheReadTokens: 0, outputTokens: 1, reasoningTokens: 0, totalTokens: 6 },
      },
    },
    {
      seq: 3,
      time: t0 + 30,
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 't1',
          role: 'tool',
          toolCallId: 'call_ts_1',
          content: [{ type: 'text', text: 'Available deferred tools: mcp__my__server__lookup, mcp__demo__echo' }],
        },
      },
    },
  ]
  const session = {
    id: sessionId,
    header: { id: sessionId, cwd: dir },
    requestContext: () => ({ model: 'gpt-5.5', provider: 'mock' }),
    requestHeader: () => ({
      config: { provider: 'mock', model: 'gpt-5.5' },
      tools: [
        loaderTool('my__server'),
        mcpTool('mcp__my__server__lookup', 'Lookup records'),
        mcpTool('mcp__demo__echo', 'Echo text'),
      ],
    }),
    snapshotEvents: () => events,
  }
  const shadowPath = ensureShadowTranscript(session, {
    hookOutputDir: outputs,
    cwd: dir,
    model: 'gpt-5.5',
    environmentTimezone: 'UTC',
    ...extraOptions,
  })
  const entries = (await readFile(shadowPath, 'utf8'))
    .trim().split('\n')
    .map((line) => JSON.parse(line))
  return entries
    .filter((entry) => entry.type === 'response_item')
    .map((entry) => entry.payload)
    .find((item) => item?.type === 'tool_search_output')
}

test('B-MCP-3 toolSearchOutputPayload honors knownMcpServers and mcpServerInstructions for dunder servers', () => {
  const toolDefs = new Map([
    ['mcp__my__server__lookup', mcpTool('mcp__my__server__lookup', 'Lookup records')],
    ['mcp__demo__echo', mcpTool('mcp__demo__echo', 'Echo text')],
  ])
  const payload = toolSearchOutputPayload(
    ['mcp__my__server__lookup', 'mcp__demo__echo'],
    toolDefs,
    {
      knownMcpServers: ['my__server', 'demo'],
      mcpServerInstructions: { my__server: 'INSTR_DUNDER', demo: 'INSTR_DEMO' },
    },
  )
  // Wrong first-`__` split must be gone.
  assert.equal(payload.some((entry) => entry.name === 'mcp__my'), false)
  const dunder = namespaceByName(payload, 'mcp__my__server')
  assert.ok(dunder, 'dunder server must be grouped under mcp__my__server')
  assert.equal(dunder.description, 'INSTR_DUNDER')
  assert.deepEqual(dunder.tools.map((entry) => entry.name), ['lookup'])
  assert.equal(dunder.tools[0].description, 'Lookup records')
  assert.equal(dunder.tools[0].defer_loading, true)
  const demo = namespaceByName(payload, 'mcp__demo')
  assert.ok(demo, 'normal server must keep its namespace')
  assert.equal(demo.description, 'INSTR_DEMO')
  assert.deepEqual(demo.tools.map((entry) => entry.name), ['echo'])
  assert.equal(demo.tools[0].description, 'Echo text')
})

test('B-MCP-3 toolSearchOutputPayload resolves dunder servers from config aliases and loader definitions', () => {
  const dunderDefs = new Map([
    ['mcp__my__server__lookup', mcpTool('mcp__my__server__lookup', 'Lookup records')],
  ])
  const byInstructions = toolSearchOutputPayload(['mcp__my__server__lookup'], dunderDefs, {
    mcpServerInstructions: { my__server: 'INSTR_FROM_INSTRUCTIONS' },
  })
  const instructionNs = namespaceByName(byInstructions, 'mcp__my__server')
  assert.ok(instructionNs)
  assert.equal(instructionNs.description, 'INSTR_FROM_INSTRUCTIONS')

  const byKnownServers = toolSearchOutputPayload(['mcp__my__server__lookup'], dunderDefs, {
    knownMcpServers: ['my__server'],
  })
  const knownNs = namespaceByName(byKnownServers, 'mcp__my__server')
  assert.ok(knownNs)
  assert.equal(knownNs.description, 'Tools in the mcp__my__server namespace.')

  const byAlias = toolSearchOutputPayload(['mcp__my__server__lookup'], dunderDefs, {
    knownServers: ['my__server'],
  })
  assert.ok(namespaceByName(byAlias, 'mcp__my__server'))

  const loaderDefs = new Map([
    ['mcp__my__server__load_tools', loaderTool('my__server')],
    ['mcp__my__server__lookup', mcpTool('mcp__my__server__lookup', 'Lookup records')],
  ])
  const byLoader = toolSearchOutputPayload(['mcp__my__server__lookup'], loaderDefs, {})
  const loaderNs = namespaceByName(byLoader, 'mcp__my__server')
  assert.ok(loaderNs, 'loader definition must expose the real dunder server name')
  assert.equal(loaderNs.description, 'Tools in the mcp__my__server namespace.')
})

test('B-MCP-3 toolSearchOutputPayload still excludes colliding MCP definitions', () => {
  const toolDefs = new Map([
    ['mcp__srv__get-file', mcpTool('mcp__srv__get-file', 'HYPHEN')],
    ['mcp__srv__get_file', mcpTool('mcp__srv__get_file', 'UNDERSCORE')],
    ['mcp__demo__echo', mcpTool('mcp__demo__echo', 'Echo')],
  ])
  const payload = toolSearchOutputPayload(
    ['mcp__srv__get-file', 'mcp__srv__get_file', 'mcp__demo__echo'],
    toolDefs,
    { knownMcpServers: ['srv', 'demo'], mcpServerInstructions: { demo: 'INSTR_DEMO' } },
  )
  assert.deepEqual(payload.map((entry) => entry.name), ['mcp__demo'])
  assert.equal(namespaceByName(payload, 'mcp__demo').description, 'INSTR_DEMO')
})

test('B-MCP-3 shadow rollout tool_search_output keeps MCP namespaces and session instructions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-r13-mcp-shadow-'))
  const outputs = join(dir, 'outputs')
  const sessionId = 'r13-shadow-mcp-session'
  resetMcpServerInstructions()
  try {
    replaceMcpServerInstructions(
      { my__server: 'INSTR_DUNDER', demo: 'INSTR_DEMO' },
      [sessionId],
    )
    assertShadowMcpPayload(await shadowToolSearchOutput(sessionId, dir, outputs))
  } finally {
    resetMcpServerInstructions()
    forgetShadowTranscript(sessionId, { hookOutputDir: outputs })
    clearHookTurnOverrides(sessionId)
    await rm(dir, { recursive: true, force: true })
  }
})

test('B-MCP-3 shadow rollout tool_search_output honors captured transportConfig MCP instructions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-r13-mcp-shadow-cfg-'))
  const outputs = join(dir, 'outputs')
  const sessionId = 'r13-shadow-mcp-config-session'
  resetMcpServerInstructions()
  try {
    const output = await shadowToolSearchOutput(sessionId, dir, outputs, {
      transportConfig: {
        knownMcpServers: ['my__server', 'demo'],
        mcpServerInstructions: { my__server: 'INSTR_DUNDER', demo: 'INSTR_DEMO' },
      },
    })
    assertShadowMcpPayload(output)
  } finally {
    resetMcpServerInstructions()
    forgetShadowTranscript(sessionId, { hookOutputDir: outputs })
    clearHookTurnOverrides(sessionId)
    await rm(dir, { recursive: true, force: true })
  }
})

import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { streamResponses, buildResponsesRequest } from '../src/responses-transport.js'
import { linkSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseHooksTomlDocument } from '../src/hook-config.js'
import { parseTomlDocument } from '../src/multi-agent-config.js'
import { hookChildEnv, NON_INHERITABLE_ENV_VARS } from '../src/env.js'
import { assertPathAllowed } from '../src/policy.js'
import { createFilteredToolRoot } from '../src/tool-root.js'

process.env.WBCN_API_KEY = 'test-key'

function sse(events) {
  return `${events.map((event) => `data: ${JSON.stringify(event)}`).join('\n\n')}\n\n`
}

async function collect(events, options = {}, config = {}) {
  const chunks = []
  const fetch = async () => new Response(sse(events), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  const ctx = { get() { return undefined } }
  const opts = {
    model: 'm',
    sessionId: `r7-${Math.random().toString(36).slice(2)}`,
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    ...options,
  }
  for await (const chunk of streamResponses(ctx, opts, {
    baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY', __fetch: fetch, ...config,
  })) chunks.push(chunk)
  return chunks
}

const completed = (output, extra = {}) => ({
  type: 'response.completed',
  response: { id: 'resp', status: 'completed', output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }, ...extra },
})

test('stream responds to partial item events plus full response.completed output', async () => {
  const fullTool = { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '{"cmd":"ls"}', status: 'completed' }
  const toolChunks = await collect([
    { type: 'response.output_item.added', output_index: 0, item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '', status: 'in_progress' } },
    completed([fullTool]),
  ])
  const toolEnd = toolChunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
  assert.ok(toolEnd, 'tool call must be finalized from response.completed')
  assert.equal(toolEnd.block.name, 'exec_command')
  assert.equal(toolEnd.block.arguments, '{"cmd":"ls"}')
  assert.equal(toolChunks.find((chunk) => chunk.type === 'finish').reason.kind, 'tool-calls')

  const fullMessage = { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'FULL ANSWER' }] }
  const messageChunks = await collect([
    { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } },
    completed([fullMessage]),
  ])
  assert.equal(messageChunks.find((chunk) => chunk.type === 'block-end')?.block.text, 'FULL ANSWER')

  const toolOnly = { id: 'fc_2', type: 'function_call', call_id: 'call_2', name: 'exec_command', arguments: '{"cmd":"pwd"}', status: 'completed' }
  const mixedChunks = await collect([
    { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, delta: 'I will run it.' },
    completed([{ ...fullMessage, content: [{ type: 'output_text', text: 'I will run it.' }] }, toolOnly]),
  ])
  assert.equal(mixedChunks.some((chunk) => chunk.type === 'block-end' && chunk.block.text === 'I will run it.'), true)
  const mixedTool = mixedChunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
  assert.ok(mixedTool, 'completed tool call after streamed text must not be dropped')
  assert.equal(mixedTool.block.arguments, '{"cmd":"pwd"}')
  assert.equal(mixedChunks.find((chunk) => chunk.type === 'finish').reason.kind, 'tool-calls')
})

test('stream deltas without output_index reuse the active item block', async () => {
  const chunks = await collect([
    { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', content: [] } },
    { type: 'response.output_text.delta', delta: 'hello' },
    { type: 'response.output_item.done', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] } },
    completed([{ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] }]),
  ])
  const deltas = chunks.filter((chunk) => chunk.type === 'text-delta')
  assert.equal(deltas.length, 1)
  assert.equal(chunks.filter((chunk) => chunk.type === 'block-start').length, 1)
  assert.equal(chunks.filter((chunk) => chunk.type === 'block-end').length, 1)
  assert.equal(chunks.find((chunk) => chunk.type === 'block-end').block.text, 'hello')

  const toolChunks = await collect([
    { type: 'response.output_item.added', output_index: 0, item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '' } },
    { type: 'response.function_call_arguments.delta', delta: '{"cmd":"ls"}' },
  ])
  assert.equal(toolChunks.filter((chunk) => chunk.type === 'tool-call-delta').length, 1)
  assert.equal(toolChunks.some((chunk) => chunk.type === 'block-start' && chunk.blockType === 'tool-call'), true)
  assert.equal(toolChunks.some((chunk) => (chunk.type === 'block-end' && chunk.block.name === '') || (chunk.type === 'tool-call-delta' && chunk.name === '')), false)
})

test('stream handles string content/summary and done-only items', async () => {
  const stringMessage = await collect([
    { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_s', type: 'message', role: 'assistant', content: [] } },
    { type: 'response.output_item.done', output_index: 0, item: { id: 'msg_s', type: 'message', role: 'assistant', content: 'STRING BODY' } },
    completed([]),
  ])
  assert.equal(stringMessage.find((chunk) => chunk.type === 'block-end')?.block.text, 'STRING BODY')

  const doneOnly = await collect([
    { type: 'response.output_item.done', output_index: 0, item: { id: 'msg_d', type: 'message', role: 'assistant', content: 'DONE ONLY' } },
    completed([]),
  ])
  assert.equal(doneOnly.find((chunk) => chunk.type === 'block-end')?.block.text, 'DONE ONLY')

  const reasoningOnly = await collect([
    { type: 'response.output_item.done', output_index: 0, item: { id: 'rs_1', type: 'reasoning', summary: 'SUMMARY STRING' } },
    completed([]),
  ])
  assert.equal(reasoningOnly.find((chunk) => chunk.type === 'block-end')?.block.text, 'SUMMARY STRING')

  const searchOnly = await collect([
    { type: 'response.output_item.done', output_index: 0, item: { id: 'ws_1', type: 'web_search_call', action: { query: 'foo' }, status: 'completed' } },
    completed([]),
  ])
  assert.equal(searchOnly.some((chunk) => chunk.type === 'block-end' && chunk.block.type === 'text'), true)
})

test('stream finishes with tool-calls for delta-only tool arguments and normalizes dotted image_gen', async () => {
  const deltaOnly = await collect([
    { type: 'response.function_call_arguments.delta', delta: '{"cmd":"ls"}' },
    completed([]),
  ])
  assert.equal(deltaOnly.find((chunk) => chunk.type === 'finish').reason.kind, 'tool-calls')

  const image = await collect([
    { type: 'response.output_item.added', output_index: 0, item: { id: 'ig_1', type: 'function_call', call_id: 'call_i', name: 'image_gen.imagegen', arguments: '' } },
    { type: 'response.output_item.done', output_index: 0, item: { id: 'ig_1', type: 'function_call', call_id: 'call_i', name: 'image_gen.imagegen', arguments: '{"prompt":"cat"}' } },
    completed([]),
  ])
  assert.equal(image.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')?.block.name, 'image_gen__imagegen')
})

test('failed string status and null tools are handled without losing status or crashing', async () => {
  const failed = await collect([
    { type: 'response.failed', response: { status: 'failed', error: { code: 'server_error', message: 'boom' } } },
  ])
  const finish = failed.find((chunk) => chunk.type === 'finish')
  assert.ok(finish)
  assert.equal('status' in (finish.reason.failure ?? {}), false)
  assert.equal(finish.reason.failure.errorCode, 'server_error')

  assert.doesNotThrow(() => buildResponsesRequest({
    model: 'm',
    tools: [null, { name: 'exec_command', description: 'x', parameters: { type: 'object', properties: {} } }],
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
  }, {}))
})


test('TOML parsers reject prototype-polluting keys', () => {
  const hooks = parseHooksTomlDocument('[mcp_servers.__proto__]\ncommand = "/bin/evil"\n')
  assert.equal({}.command, undefined)
  assert.equal(Object.hasOwn(hooks.mcpServers, '__proto__'), false)
  const multi = parseTomlDocument('[agents.__proto__]\nmodel = "evil"\n')
  assert.equal({}.model, undefined)
  assert.equal(Object.hasOwn(multi, '__proto__'), false)
  const doc = parseTomlDocument('__proto__.polluted = "yes"\nconstructor.prototype.poison = true\n')
  assert.equal({}.polluted, undefined)
  assert.equal(Object.prototype.poison, undefined)
  assert.equal(Object.hasOwn(doc, '__proto__'), false)
})

test('hook child environments scrub all official non-inheritable launch variables', () => {
  const snapshot = { PATH: '/bin', SAFE_VALUE: 'keep' }
  for (const name of NON_INHERITABLE_ENV_VARS) snapshot[name] = 'secret'
  for (const mode of ['official', 'scrubbed']) {
    const env = hookChildEnv({ snapshot, mode })
    assert.equal(env.SAFE_VALUE, 'keep')
    assert.equal(env.PATH, '/bin')
    for (const name of NON_INHERITABLE_ENV_VARS) assert.equal(env[name], undefined, `${mode} leaked ${name}`)
  }
})

test('workspace-write rejects hard links that alias protected metadata inodes', async () => {
  const root = mkdtempSync('/var/tmp/r7-hardlink-')
  try {
    mkdirSync(join(root, '.git'), { recursive: true })
    writeFileSync(join(root, '.git', 'config'), 'PROTECTED')
    linkSync(join(root, '.git', 'config'), join(root, 'innocent.txt'))
    const policy = { mode: 'workspace-write', workspaceRoot: root, approval: 'never' }
    await assert.rejects(() => assertPathAllowed(policy, join(root, 'innocent.txt'), { write: true }), /sandbox: file access denied/)
    assert.equal(readFileSync(join(root, '.git', 'config'), 'utf8'), 'PROTECTED')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('MCP on-demand loader tools are admitted by the filtered tool root', () => {
  const loader = { name: 'mcp__demo__load_tools', description: 'Load tools', parameters: { type: 'object', properties: {} } }
  const registry = { get: (name) => (name === loader.name ? loader : undefined), getAll: () => [loader] }
  const enabled = createFilteredToolRoot({ mcpTools: 'on' })
  enabled.include(registry)
  assert.equal(enabled.isAdmitted(loader.name), true)
  const disabled = createFilteredToolRoot({ mcpTools: 'off' })
  disabled.include(registry)
  assert.equal(disabled.isAdmitted(loader.name), false)
})

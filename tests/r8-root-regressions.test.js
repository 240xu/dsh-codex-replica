import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { streamResponses } from '../src/responses-transport.js'
import { ensureCompactionCarryover, clearCompactionCarryover } from '../src/compaction-state.js'

process.env.WBCN_API_KEY = 'test-key'

function sse(events) {
  return `${events.map((event) => `data: ${JSON.stringify(event)}`).join('\n\n')}\n\n`
}

async function collect(events) {
  const chunks = []
  const fetch = async () => new Response(sse(events), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  const ctx = { get() { return undefined } }
  for await (const chunk of streamResponses(ctx, {
    model: 'm',
    sessionId: `r8-${Math.random().toString(36).slice(2)}`,
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
  }, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY', __fetch: fetch })) chunks.push(chunk)
  return chunks
}

const completed = (output) => ({
  type: 'response.completed',
  response: { id: 'r', status: 'completed', output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
})
const msg = (id, text) => ({ id, type: 'message', role: 'assistant', content: text === undefined ? [] : [{ type: 'output_text', text }] })

test('streaming: items without output_index after closed blocks allocate separate blocks and completed items align without duplicates', async () => {
  const chunks = await collect([
    { type: 'response.output_item.added', output_index: 0, item: msg('m1') },
    { type: 'response.output_text.delta', output_index: 0, delta: 'AAA' },
    { type: 'response.output_item.done', output_index: 0, item: msg('m1', 'AAA') },
    { type: 'response.output_item.added', item: msg('m2') },
    { type: 'response.output_text.delta', delta: 'BBB' },
    { type: 'response.output_item.done', item: msg('m2', 'BBB') },
    completed([]),
  ])
  const ends = chunks.filter((chunk) => chunk.type === 'block-end')
  assert.deepEqual(ends.map((chunk) => chunk.block.text), ['AAA', 'BBB'])
  assert.equal(chunks.filter((chunk) => chunk.type === 'block-start').length, 2)

  const tool = { type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '{"cmd":"ls"}' }
  const toolChunks = await collect([
    { type: 'response.output_item.added', output_index: 2, item: { type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 2, delta: '{"cmd":"ls"}' },
    { type: 'response.output_item.done', output_index: 2, item: tool },
    completed([{ type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls"}' }]),
  ])
  const toolEnds = toolChunks.filter((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
  assert.equal(toolEnds.length, 1)
  assert.equal(toolEnds[0].block.call_id ?? toolEnds[0].block.id, 'call_1')
  assert.equal(toolEnds[0].block.arguments, '{"cmd":"ls"}')
})

test('streaming: empty completed tool fields keep deltas and string reasoning replays', async () => {
  const chunks = await collect([
    { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"cmd":"ls"}' },
    completed([{ type: 'function_call', call_id: 'call_1', name: '', arguments: '' }]),
  ])
  const toolEnd = chunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
  assert.equal(toolEnd.block.name, 'exec_command')
  assert.equal(toolEnd.block.arguments, '{"cmd":"ls"}')

  const reasoning = await collect([
    { type: 'response.output_item.done', output_index: 0, item: { id: 'rs_1', type: 'reasoning', summary: 'STRING SUMMARY' } },
    completed([]),
  ])
  const finish = reasoning.find((chunk) => chunk.type === 'finish')
  assert.deepEqual(finish.replayState?.response?.reasoningItems?.[0]?.summary, [{ type: 'summary_text', text: 'STRING SUMMARY' }])

  const callIdOnly = await collect([
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"cmd":"ls"}' },
    completed([{ type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '{"cmd":"ls"}' }]),
  ])
  const toolItems = callIdOnly.find((chunk) => chunk.type === 'finish').replayState?.response?.toolItems ?? []
  assert.equal(toolItems.length, 1)
  assert.equal(toolItems[0].call_id, 'call_1')
  assert.equal(toolItems[0].name, 'exec_command')
})

test('cold compaction carryover keeps checkpoint-shadowed users but drops non-checkpoint replacements', () => {
  const events = [
    { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'OLD USER' }] } },
    { type: 'user/message', seq: 2, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'REPLACED USER' }] } },
    { type: 'system/message', seq: 3, sourceEventSeqs: [2], data: { source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'MODEL SWITCH' }] } },
    { type: 'user/message', seq: 4, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'SECOND OLD USER' }] } },
    {
      type: 'user/message', seq: 5,
      sourceEventSeqs: [1, 4],
      data: { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'CHECKPOINT' }] },
    },
    { type: 'user/message', seq: 6, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'AFTER CHECKPOINT' }] } },
  ]
  clearCompactionCarryover('r8-carryover')
  try {
    const carry = ensureCompactionCarryover('r8-carryover', events)
    assert.deepEqual(carry.map((message) => message.text), ['OLD USER', 'SECOND OLD USER'])
  } finally {
    clearCompactionCarryover('r8-carryover')
  }
})

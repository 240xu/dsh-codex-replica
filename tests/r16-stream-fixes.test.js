import './helpers/isolated-env.js'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { streamResponses } from '../src/responses-transport.js'

const previousKey = process.env.WBCN_API_KEY
process.env.WBCN_API_KEY = 'test-key'
after(() => {
  if (previousKey === undefined) delete process.env.WBCN_API_KEY
  else process.env.WBCN_API_KEY = previousKey
})

function sseResponse(events) {
  return new Response(
    events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join(''),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
}

async function collect(events) {
  const chunks = []
  for await (const chunk of streamResponses({ get() { return undefined } }, {
    model: 'gpt-5.5',
    sessionId: `r16-${Math.random().toString(36).slice(2)}`,
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
  }, {
    baseURL: 'http://mock.invalid/v1',
    apiKeyEnv: 'WBCN_API_KEY',
    __fetch: async () => sseResponse(events),
  })) chunks.push(chunk)
  return chunks
}

function completed(output = []) {
  return {
    type: 'response.completed',
    response: { id: 'r', status: 'completed', output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
  }
}
function addedEvent(item, outputIndex) {
  return {
    type: 'response.output_item.added',
    ...(outputIndex === undefined ? {} : { output_index: outputIndex }),
    item,
  }
}
function doneEvent(item, outputIndex) {
  return {
    type: 'response.output_item.done',
    ...(outputIndex === undefined ? {} : { output_index: outputIndex }),
    item,
  }
}
function msgItem(text, id = 'msg_1') {
  return {
    ...(id === null ? {} : { id }),
    type: 'message',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [] }],
  }
}
function webSearchItem(query = 'q', id = 'ws_1') {
  return {
    ...(id === null ? {} : { id }),
    type: 'web_search_call',
    status: 'completed',
    action: { type: 'search', query },
  }
}
function toolBlocks(chunks) {
  return chunks.filter((chunk) => chunk.type === 'block-end' && chunk.block?.type === 'tool-call')
}
function textBlocks(chunks) {
  return chunks.filter((chunk) => chunk.type === 'block-end' && chunk.block?.type === 'text')
}

// ---------------------------------------------------------------------------
// R16-1: added-only tool-call items (non-conforming endpoints that never send
// output_item.done or completed.output) must still emit an executable
// block-end and preserve the streamed arguments in replay state.
// ---------------------------------------------------------------------------

const ADDED_ONLY_TOOL_CASES = [
  {
    label: 'function_call',
    added: {
      id: 'fc_1',
      call_id: 'call_1',
      type: 'function_call',
      status: 'in_progress',
      name: 'exec_command',
      arguments: '',
    },
    delta: { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_1', delta: '{"cmd":"ls"}' },
    expected: {
      id: 'call_1',
      call_id: 'call_1',
      itemId: 'fc_1',
      type: 'function_call',
      name: 'exec_command',
      arguments: '{"cmd":"ls"}',
    },
  },
  {
    label: 'custom_tool_call',
    added: {
      id: 'ctc_1',
      call_id: 'call_2',
      type: 'custom_tool_call',
      status: 'in_progress',
      name: 'apply_patch',
      input: '',
    },
    delta: { type: 'response.custom_tool_call_input.delta', output_index: 0, item_id: 'ctc_1', delta: '*** Begin Patch\n*** End Patch' },
    expected: {
      id: 'call_2',
      call_id: 'call_2',
      itemId: 'ctc_1',
      type: 'custom_tool_call',
      name: 'apply_patch',
      arguments: JSON.stringify({ input: '*** Begin Patch\n*** End Patch' }),
    },
  },
  {
    label: 'tool_search_call',
    added: {
      id: 'tsc_1',
      call_id: 'call_3',
      type: 'tool_search_call',
      status: 'in_progress',
      name: 'tool_search',
      arguments: {},
    },
    delta: { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'tsc_1', delta: '{"query":"goal"}' },
    expected: {
      id: 'call_3',
      call_id: 'call_3',
      itemId: 'tsc_1',
      type: 'tool_search_call',
      name: 'tool_search',
      arguments: '{"query":"goal"}',
    },
  },
]

for (const entry of ADDED_ONLY_TOOL_CASES) {
  for (const terminator of [completed([]), '[DONE]']) {
    const terminatorLabel = terminator === '[DONE]' ? '[DONE]' : 'completed([])'
    test(`R16-1 added-only ${entry.label} finalizes at ${terminatorLabel}`, async () => {
      const chunks = await collect([
        addedEvent(entry.added, 0),
        entry.delta,
        terminator,
      ])
      const ends = toolBlocks(chunks)
      assert.equal(ends.length, 1, `${entry.label}/${terminatorLabel}: executable tool block emitted once`)
      assert.deepEqual(ends[0].block, {
        type: 'tool-call',
        id: entry.expected.id,
        name: entry.expected.name,
        arguments: entry.expected.arguments,
      })
      const finish = chunks.find((chunk) => chunk.type === 'finish')
      assert.equal(finish?.reason?.kind, 'tool-calls')
      assert.equal(finish?.reason?.failure, undefined)
      const toolItems = finish?.replayState?.response?.toolItems
      assert.equal(toolItems?.length, 1, `${entry.label}/${terminatorLabel}: replay toolItems entry`)
      assert.equal(toolItems[0].id, entry.expected.itemId)
      assert.equal(toolItems[0].call_id, entry.expected.call_id)
      assert.equal(toolItems[0].type, entry.expected.type)
      assert.equal(toolItems[0].name, entry.expected.name)
      assert.equal(toolItems[0].arguments, entry.expected.arguments, 'streamed arguments preserved in replayState')
    })
  }
}

test('R16-1 added-only function_call preserves arguments across replayState and emitted blocks', async () => {
  const chunks = await collect([
    addedEvent({
      id: 'fc_9',
      call_id: 'call_9',
      type: 'function_call',
      status: 'in_progress',
      name: 'exec_command',
      arguments: '',
    }, 0),
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_9', delta: '{"cmd":"pwd"}' },
    completed([]),
  ])
  const ends = toolBlocks(chunks)
  assert.equal(ends.length, 1)
  assert.equal(ends[0].block.arguments, '{"cmd":"pwd"}')
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  assert.deepEqual(finish.replayState.response.toolItems, [{
    id: 'fc_9',
    call_id: 'call_9',
    type: 'function_call',
    name: 'exec_command',
    arguments: '{"cmd":"pwd"}',
  }])
  assert.equal(chunks.some((chunk) => chunk.type === 'block-end' && chunk.block?.type === 'tool-call' && chunk.index === 0), true)
})

// ---------------------------------------------------------------------------
// R16-2: closed-index identity relation. An identified done item at a closed
// anonymous index must emit its own block; an anonymous done item at a closed
// identified index must be idempotent when the family matches.
// ---------------------------------------------------------------------------

test('R16-2 identified done at closed anonymous index emits its block', async () => {
  const chunks = await collect([
    doneEvent(msgItem('ANON', null), 0),
    doneEvent(msgItem('SECOND', 'msg_2'), 0),
    completed([]),
  ])
  assert.deepEqual(textBlocks(chunks).map((chunk) => chunk.block.text), ['ANON', 'SECOND'])
  assert.equal(chunks.filter((chunk) => chunk.type === 'block-start').length, 2)
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  assert.equal(finish?.reason?.kind, 'stop')
  assert.deepEqual(finish?.replayState?.response?.messageItems, [{ id: 'msg_2', text: 'SECOND' }])
})

test('R16-2 identified done after added+done anonymous item at closed index emits its block', async () => {
  const chunks = await collect([
    addedEvent({ type: 'message', role: 'assistant', status: 'in_progress', content: [] }, 0),
    doneEvent(msgItem('ANON', null), 0),
    doneEvent(msgItem('SECOND', 'msg_2'), 0),
    completed([]),
  ])
  assert.deepEqual(textBlocks(chunks).map((chunk) => chunk.block.text), ['ANON', 'SECOND'])
  assert.equal(chunks.filter((chunk) => chunk.type === 'block-start').length, 2)
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  assert.deepEqual(finish?.replayState?.response?.messageItems, [{ id: 'msg_2', text: 'SECOND' }])
})

test('R16-2 identified done then anonymous done at same closed index does not duplicate the block', async () => {
  const chunks = await collect([
    doneEvent(msgItem('FIRST', 'msg_1'), 0),
    doneEvent(msgItem('LATE', null), 0),
    completed([]),
  ])
  assert.deepEqual(textBlocks(chunks).map((chunk) => chunk.block.text), ['FIRST'])
  assert.equal(chunks.filter((chunk) => chunk.type === 'block-start').length, 1)
  assert.equal(textBlocks(chunks).length, 1)
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  assert.equal(finish?.reason?.kind, 'stop')
  assert.deepEqual(finish?.replayState?.response?.messageItems, [{ id: 'msg_1', text: 'FIRST' }])
})

test('R16-2 anonymous done at closed identified index still emits when the family differs', async () => {
  const chunks = await collect([
    doneEvent(msgItem('FIRST', 'msg_1'), 0),
    doneEvent(webSearchItem('q', null), 0),
    completed([]),
  ])
  assert.deepEqual(textBlocks(chunks).map((chunk) => chunk.block.text), ['FIRST', 'Web search: q'])
  assert.equal(chunks.filter((chunk) => chunk.type === 'block-start').length, 2)
})

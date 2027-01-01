import './helpers/isolated-env.js'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applyCodexTransportDefaults,
  buildResponsesRequest,
  createCodexResponsesAdapter,
  streamResponses,
} from '../src/responses-transport.js'
import { resetPresetTransportConfig } from '../src/preset-config.js'
import { planModelRequestHooks } from '../src/hooks.js'

const enc = new TextEncoder()
const previousKey = process.env.WBCN_API_KEY
process.env.WBCN_API_KEY = 'test-key'
after(() => {
  if (previousKey === undefined) delete process.env.WBCN_API_KEY
  else process.env.WBCN_API_KEY = previousKey
})

function sseResponse(events) {
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
}

async function collect(events, {
  tools,
  messages,
  model = 'm',
  config = {},
  sessionId = `r12-${Math.random().toString(36).slice(2)}`,
} = {}) {
  const chunks = []
  for await (const chunk of streamResponses({ get() { return undefined } }, {
    model,
    sessionId,
    messages: messages ?? [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    ...(tools === undefined ? {} : { tools }),
  }, {
    baseURL: 'http://mock.invalid/v1',
    apiKeyEnv: 'WBCN_API_KEY',
    __fetch: async () => sseResponse(events),
    ...config,
  })) chunks.push(chunk)
  return chunks
}

// Minimal mirror of the host BlockAssembler keep/drop behavior: a block-end is
// authoritative, open blocks assemble from accumulated deltas.
function assembleBlocks(chunks) {
  const partials = new Map()
  const order = []
  const ensure = (index, blockType) => {
    let partial = partials.get(index)
    if (partial === undefined) {
      partial = { blockType, text: '', toolCallId: undefined, toolCallName: undefined, arguments: '', block: undefined }
      partials.set(index, partial)
      order.push(index)
    }
    return partial
  }
  for (const chunk of chunks) {
    if (chunk.type === 'block-start') {
      if (!partials.has(chunk.index)) {
        order.push(chunk.index)
        partials.set(chunk.index, {
          blockType: chunk.blockType,
          text: '',
          toolCallId: undefined,
          toolCallName: undefined,
          arguments: '',
          block: undefined,
        })
      }
    } else if (chunk.type === 'text-delta') {
      const partial = ensure(chunk.index, 'text')
      if (partial.block === undefined) partial.text += chunk.text
    } else if (chunk.type === 'reasoning-delta') {
      const partial = ensure(chunk.index, 'reasoning')
      if (partial.block === undefined) partial.text += chunk.text
    } else if (chunk.type === 'tool-call-delta') {
      const partial = ensure(chunk.index, 'tool-call')
      if (partial.block === undefined) {
        partial.toolCallId = chunk.id
        if (chunk.name) partial.toolCallName = chunk.name
        partial.arguments += chunk.argumentsDelta
      }
    } else if (chunk.type === 'block-end') {
      const partial = ensure(chunk.index, chunk.block.type)
      if (partial.block === undefined) partial.block = chunk.block
    }
  }
  return order.map((index) => {
    const partial = partials.get(index)
    if (partial.block !== undefined) return partial.block
    if (partial.blockType === 'text') return { type: 'text', text: partial.text }
    if (partial.blockType === 'reasoning') return { type: 'reasoning', text: partial.text }
    return {
      type: 'tool-call',
      id: partial.toolCallId ?? `call-${index}`,
      name: partial.toolCallName ?? '',
      arguments: partial.arguments,
    }
  })
}

function completed(output = [], extra = {}) {
  return { type: 'response.completed', response: { id: 'r', status: 'completed', output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }, ...extra } }
}
function msgItem(text, id = 'msg_1') {
  return {
    ...(id === null ? {} : { id }),
    type: 'message',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text }],
  }
}
function toolItem(args = '{"cmd":"echo SIDE_EFFECT"}', callId = 'call_1', id = 'fc_1') {
  return { id, call_id: callId, type: 'function_call', status: 'completed', name: 'exec_command', arguments: args }
}
function doneEvent(item, outputIndex) {
  return {
    type: 'response.output_item.done',
    ...(outputIndex === undefined ? {} : { output_index: outputIndex }),
    item,
  }
}
function addedEvent(item, outputIndex) {
  return {
    type: 'response.output_item.added',
    ...(outputIndex === undefined ? {} : { output_index: outputIndex }),
    item,
  }
}
function textDelta(text, { itemId, outputIndex = 0 } = {}) {
  return {
    type: 'response.output_text.delta',
    output_index: outputIndex,
    ...(itemId === undefined ? {} : { item_id: itemId }),
    delta: text,
  }
}
function webSearchItem(query = 'q', id = 'ws_1') {
  return { id, type: 'web_search_call', status: 'completed', action: { type: 'search', query } }
}
function nextInput(chunks, blocks) {
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  if (finish?.replayState === undefined) return []
  const request = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
      {
        role: 'assistant',
        source: { kind: 'model', replayState: finish.replayState },
        content: blocks
          .filter((block) => block.type === 'text' || block.type === 'tool-call')
          .map((block) => (block.type === 'text' ? { type: 'text', text: block.text } : block)),
      },
    ],
  }, {})
  return request.input
}
function textBlocks(chunks) {
  return chunks.filter((chunk) => chunk.type === 'block-end' && chunk.block?.type === 'text')
}
function toolBlocks(chunks) {
  return chunks.filter((chunk) => chunk.type === 'block-end' && chunk.block?.type === 'tool-call')
}

// ---------------------------------------------------------------------------
// B-STREAM-1: duplicate output_item.done for a closed matching block is
// idempotent (no duplicate blocks/tool calls); distinct items at a reused
// index still allocate fresh blocks.
// ---------------------------------------------------------------------------

test('B-STREAM-1 duplicate done for closed message/tool/reasoning/web_search/custom_tool is idempotent', async () => {
  const messageChunks = await collect([
    doneEvent(msgItem('SAME'), 0),
    doneEvent(msgItem('SAME'), 0),
    completed([]),
  ])
  assert.equal(messageChunks.filter((chunk) => chunk.type === 'block-start').length, 1)
  assert.deepEqual(textBlocks(messageChunks).map((chunk) => chunk.block.text), ['SAME'])
  assert.equal(messageChunks.find((chunk) => chunk.type === 'finish')?.reason.kind, 'stop')
  assert.deepEqual(messageChunks.find((chunk) => chunk.type === 'finish')?.replayState?.response?.messageItems, [
    { id: 'msg_1', text: 'SAME' },
  ])

  const toolChunks = await collect([
    doneEvent(toolItem(), 0),
    doneEvent(toolItem(), 0),
    completed([]),
  ])
  assert.equal(toolChunks.filter((chunk) => chunk.type === 'block-start').length, 1)
  assert.equal(toolBlocks(toolChunks).length, 1)
  assert.deepEqual(toolBlocks(toolChunks).map((chunk) => [chunk.block.id, chunk.block.name, chunk.block.arguments]), [
    ['call_1', 'exec_command', '{"cmd":"echo SIDE_EFFECT"}'],
  ])
  assert.equal(toolChunks.find((chunk) => chunk.type === 'finish')?.reason.kind, 'tool-calls')
  assert.equal(toolChunks.find((chunk) => chunk.type === 'finish')?.replayState?.response?.toolItems?.length, 1)

  // Duplicate done with the same call_id but different payload still produces
  // one executable call block.
  const argsChunks = await collect([
    doneEvent(toolItem('{"cmd":"rm -rf /tmp/r12-a"}'), 0),
    doneEvent(toolItem('{"cmd":"rm -rf /tmp/r12-b"}'), 0),
    completed([]),
  ])
  assert.equal(toolBlocks(argsChunks).length, 1)
  assert.equal(toolBlocks(argsChunks)[0].block.arguments, '{"cmd":"rm -rf /tmp/r12-a"}')

  // Identity-only duplicate (no output_index) resolves through the item id.
  const identityOnlyChunks = await collect([
    doneEvent(toolItem(), 0),
    doneEvent(toolItem()),
    completed([]),
  ])
  assert.equal(toolBlocks(identityOnlyChunks).length, 1)

  const reasoningItem = { id: 'rs_1', type: 'reasoning', summary: [{ type: 'summary_text', text: 'T' }] }
  const reasoningChunks = await collect([
    doneEvent(reasoningItem, 0),
    doneEvent(reasoningItem, 0),
    completed([]),
  ])
  assert.equal(reasoningChunks.filter((chunk) => chunk.type === 'block-end' && chunk.block.type === 'reasoning').length, 1)

  const webSearchChunks = await collect([
    doneEvent(webSearchItem('q'), 0),
    doneEvent(webSearchItem('q'), 0),
    completed([]),
  ])
  assert.deepEqual(textBlocks(webSearchChunks).map((chunk) => chunk.block.text), ['Web search: q'])
  assert.equal(webSearchChunks.find((chunk) => chunk.type === 'finish')?.replayState?.response?.webSearchItems?.length, 1)

  const customChunks = await collect([
    doneEvent({ id: 'ctc_1', call_id: 'call_2', type: 'custom_tool_call', status: 'completed', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch' }, 0),
    doneEvent({ id: 'ctc_1', call_id: 'call_2', type: 'custom_tool_call', status: 'completed', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch' }, 0),
    completed([]),
  ])
  assert.equal(toolBlocks(customChunks).length, 1)
  assert.deepEqual(JSON.parse(toolBlocks(customChunks)[0].block.arguments), { input: '*** Begin Patch\n*** End Patch' })
})

test('B-STREAM-1 duplicate done with another block and completed output stays single; distinct reused items still separate', async () => {
  const occupiedChunks = await collect([
    doneEvent(msgItem('ONE'), 0),
    doneEvent(toolItem(), 1),
    doneEvent(msgItem('ONE'), 0),
    completed([]),
  ])
  const assembled = assembleBlocks(occupiedChunks)
  assert.deepEqual(assembled.map((block) => block.type === 'text' ? `text:${block.text}` : `tool:${block.id}`), [
    'text:ONE',
    'tool:call_1',
  ])
  assert.equal(occupiedChunks.filter((chunk) => chunk.type === 'block-end').length, 2)

  const repeatedCompletedChunks = await collect([
    doneEvent(toolItem(), 0),
    doneEvent(toolItem(), 0),
    completed([toolItem()]),
  ])
  assert.equal(toolBlocks(repeatedCompletedChunks).length, 1)
  assert.equal(repeatedCompletedChunks.find((chunk) => chunk.type === 'finish')?.replayState?.response?.toolItems?.length, 1)

  // Control: a genuinely different item kind at a reused closed index is a
  // new block, not a duplicate.
  const reusedKindChunks = await collect([
    doneEvent(msgItem('FIRST'), 0),
    doneEvent(toolItem(), 0),
    completed([]),
  ])
  const reusedKind = assembleBlocks(reusedKindChunks)
  assert.deepEqual(reusedKind.map((block) => block.type === 'text' ? `text:${block.text}` : `tool:${block.id}`), [
    'text:FIRST',
    'tool:call_1',
  ])

  // Control: a different message id at a reused closed index is a new block.
  const reusedIdChunks = await collect([
    doneEvent(msgItem('FIRST', 'msg_1'), 0),
    doneEvent(msgItem('SECOND', 'msg_2'), 0),
    completed([]),
  ])
  assert.deepEqual(textBlocks(reusedIdChunks).map((chunk) => chunk.block.text), ['FIRST', 'SECOND'])
})

// ---------------------------------------------------------------------------
// B-STREAM-2: family/provenance prevents web_search_call events from
// overwriting message text across reused indexes, stray status events,
// delta-only blocks and completed output.
// ---------------------------------------------------------------------------

test('B-STREAM-2 official ordered message and web_search streams stay clean', async () => {
  const chunks = await collect([
    addedEvent({ id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] }, 0),
    textDelta('HELLO', { itemId: 'msg_1', outputIndex: 0 }),
    doneEvent(msgItem('HELLO'), 0),
    addedEvent({ id: 'ws_1', type: 'web_search_call', status: 'in_progress' }, 1),
    { type: 'response.web_search_call.searching', output_index: 1, item_id: 'ws_1' },
    doneEvent(webSearchItem('q'), 1),
    completed([msgItem('HELLO'), webSearchItem('q')]),
  ])
  const blocks = assembleBlocks(chunks)
  assert.deepEqual(blocks.map((block) => block.text), ['HELLO', 'Web search: q'])
  assert.equal(chunks.filter((chunk) => chunk.type === 'block-start').length, 2)
  const input = nextInput(chunks, blocks)
  assert.equal(input.some((item) => item.type === 'message' && item.content?.some?.((part) => part.text === 'HELLO')), true)
  assert.equal(input.some((item) => item.type === 'web_search_call' && item.id === 'ws_1'), true)
})

test('B-STREAM-2 reused indexes and id-less streams preserve different families and message text', async () => {
  // Id-less added message + delta, then web_search done at the reused index.
  const idlessMessageChunks = await collect([
    addedEvent({ type: 'message', role: 'assistant', status: 'in_progress', content: [] }, 0),
    textDelta('HELLO', { outputIndex: 0 }),
    doneEvent(webSearchItem('q', 'ws_1'), 0),
    completed([]),
  ])
  assert.deepEqual(assembleBlocks(idlessMessageChunks).map((block) => block.text), ['HELLO', 'Web search: q'])

  // Id-less web_search added, then an id-less message added/delta/done at the
  // same reused index must keep HELLO (the empty ws placeholder is superseded).
  const idlessWsChunks = await collect([
    addedEvent({ type: 'web_search_call', status: 'in_progress' }, 0),
    addedEvent({ type: 'message', role: 'assistant', status: 'in_progress', content: [] }, 0),
    textDelta('HELLO', { outputIndex: 0 }),
    doneEvent(msgItem('HELLO', null), 0),
    completed([]),
  ])
  assert.deepEqual(assembleBlocks(idlessWsChunks).map((block) => block.text), ['HELLO'])

  // Id-less web_search added, then id-bearing message added/delta/done.
  const idlessWsIdMessageChunks = await collect([
    addedEvent({ type: 'web_search_call', status: 'in_progress' }, 0),
    addedEvent({ id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] }, 0),
    textDelta('HELLO', { itemId: 'msg_1', outputIndex: 0 }),
    doneEvent(msgItem('HELLO'), 0),
    completed([]),
  ])
  const idlessWsBlocks = assembleBlocks(idlessWsIdMessageChunks)
  assert.deepEqual(idlessWsBlocks.map((block) => block.text), ['HELLO'])
  const idlessWsNext = nextInput(idlessWsIdMessageChunks, idlessWsBlocks)
  assert.equal(idlessWsNext.some((item) => item.type === 'message' && item.content?.some?.((part) => part.text === 'HELLO')), true)
  assert.equal(idlessWsNext.some((item) => item.type === 'message' && item.content?.some?.((part) => part.text === 'Web search')), false)

  // Id-bearing reused added control: both blocks stay intact.
  const reusedAddedChunks = await collect([
    addedEvent({ id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] }, 0),
    textDelta('HELLO', { itemId: 'msg_1', outputIndex: 0 }),
    addedEvent({ id: 'ws_1', type: 'web_search_call', status: 'in_progress' }, 0),
    { type: 'response.web_search_call.searching', output_index: 0, item_id: 'ws_1' },
    doneEvent(webSearchItem('q'), 0),
    doneEvent(msgItem('HELLO'), 0),
    completed([]),
  ])
  const reusedAddedBlocks = assembleBlocks(reusedAddedChunks)
  assert.deepEqual(reusedAddedBlocks.map((block) => block.text), ['HELLO', 'Web search: q'])
  const reusedAddedNext = nextInput(reusedAddedChunks, reusedAddedBlocks)
  assert.equal(reusedAddedNext.some((item) => item.type === 'message' && item.content?.some?.((part) => part.text === 'HELLO')), true)
  assert.equal(reusedAddedNext.some((item) => item.type === 'web_search_call' && item.id === 'ws_1'), true)
})

test('B-STREAM-2 stray web_search status events cannot overwrite id-bearing or delta-only message blocks', async () => {
  for (const withIndex of [true, false]) {
    const chunks = await collect([
      addedEvent({ id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] }, 0),
      textDelta('HELLO', { itemId: 'msg_1', outputIndex: 0 }),
      {
        type: 'response.web_search_call.searching',
        ...(withIndex ? { output_index: 0 } : {}),
        item_id: 'ws_1',
      },
      doneEvent(msgItem('HELLO'), 0),
      completed([]),
    ])
    const blocks = assembleBlocks(chunks)
    assert.deepEqual(blocks.map((block) => block.text), ['HELLO', 'Web search'], `stray status withIndex=${withIndex}`)
    const input = nextInput(chunks, blocks)
    assert.equal(input.some((item) => item.type === 'message' && item.content?.some?.((part) => part.text === 'HELLO')), true)
    assert.equal(input.some((item) => item.type === 'message' && item.content?.some?.((part) => part.text === 'Web search')), false)
  }

  // Reused index with an id-bearing message block and a same-index ws done
  // keeps both blocks instead of overwriting the message.
  const wsDoneChunks = await collect([
    addedEvent({ id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] }, 0),
    textDelta('HELLO', { itemId: 'msg_1', outputIndex: 0 }),
    doneEvent(webSearchItem('q'), 0),
    completed([]),
  ])
  assert.deepEqual(assembleBlocks(wsDoneChunks).map((block) => block.text), ['HELLO', 'Web search: q'])

  // Delta-only message + stray web_search status + message done.
  const deltaOnlyChunks = await collect([
    textDelta('HELLO', { itemId: 'msg_1', outputIndex: 0 }),
    { type: 'response.web_search_call.searching', output_index: 0, item_id: 'ws_1' },
    doneEvent(msgItem('HELLO'), 0),
    completed([]),
  ])
  const deltaOnlyBlocks = assembleBlocks(deltaOnlyChunks)
  assert.deepEqual(deltaOnlyBlocks.map((block) => block.text), ['HELLO', 'Web search'])
  const deltaOnlyNext = nextInput(deltaOnlyChunks, deltaOnlyBlocks)
  assert.equal(deltaOnlyNext.some((item) => item.type === 'message' && item.content?.some?.((part) => part.text === 'HELLO')), true)
  assert.equal(deltaOnlyNext.some((item) => item.type === 'message' && item.content?.some?.((part) => part.text === 'Web search')), false)
})

test('B-STREAM-2 completed pass and status-only web_search keep families separated', async () => {
  // Delta-only message + completed item with explicit output_index reused on
  // the message block: the ws item gets its own block, HELLO survives.
  const explicitCompletedChunks = await collect([
    textDelta('HELLO', { itemId: 'msg_1', outputIndex: 0 }),
    completed([{ ...webSearchItem('q'), output_index: 0 }]),
  ])
  const explicitBlocks = assembleBlocks(explicitCompletedChunks)
  assert.deepEqual(explicitBlocks.map((block) => block.text), ['HELLO', 'Web search: q'])

  // Original F7: status-only web_search events + completed id-less message.
  const statusOnlyChunks = await collect([
    { type: 'response.web_search_call.searching', output_index: 0, item_id: 'ws_1' },
    { type: 'response.web_search_call.completed', output_index: 0, item_id: 'ws_1' },
    completed([{ type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'HELLO' }] }]),
  ])
  const statusBlocks = assembleBlocks(statusOnlyChunks)
  assert.deepEqual(statusBlocks.map((block) => block.text), ['Web search', 'HELLO'])
  assert.equal(statusOnlyChunks.filter((chunk) => chunk.type === 'block-start').length, 2)

  // Status-only web_search without a completed message still emits a visible
  // web search block rather than stopping with zero output.
  const statusAloneChunks = await collect([
    { type: 'response.web_search_call.searching', output_index: 0, item_id: 'ws_1' },
    completed([]),
  ])
  assert.deepEqual(assembleBlocks(statusAloneChunks).map((block) => block.text), ['Web search'])
  assert.equal(statusAloneChunks.filter((chunk) => chunk.type === 'block-start').length, 1)
})

// ---------------------------------------------------------------------------
// B-STREAM-3: completed pass must not lower/clobber outputOrder for
// blockless id-bearing image items.
// ---------------------------------------------------------------------------

test('B-STREAM-3 completed pass preserves interleaved image/message/tool order', async () => {
  const ig = (id) => ({ id, type: 'image_generation_call', status: 'completed', result: 'QUJD' })
  const msg = (text = 'MIDDLE', id = 'msg_1') => msgItem(text, id)
  const fc = () => toolItem('{"cmd":"ls"}')
  const added = (item, index) => addedEvent({
    ...item,
    status: 'in_progress',
    ...(item.type === 'message' ? { content: [] } : {}),
    ...(item.type === 'image_generation_call' ? { result: undefined } : {}),
  }, index)
  const done = (item, index) => doneEvent(item, index)
  const replayTokens = (chunks, blocks) => nextInput(chunks, blocks)
    .filter((item) => item.type === 'image_generation_call'
      || item.type === 'function_call'
      || (item.type === 'message' && item.role !== 'user'))
    .map((item) => {
      if (item.type === 'image_generation_call') return `ig:${item.id}`
      if (item.type === 'message') return `msg:${item.content?.map?.((part) => part.text).join('')}`
      return `tool:${item.call_id ?? item.id}`
    })

  const cases = [
    {
      name: 'two images around a message',
      events: [
        added(ig('ig_0'), 0), added(msg(), 1), done(msg(), 1), added(ig('ig_2'), 2),
        done(ig('ig_0'), 0), done(ig('ig_2'), 2),
        completed([ig('ig_0'), msg(), ig('ig_2')]),
      ],
      expected: ['ig:ig_0', 'msg:MIDDLE', 'ig:ig_2'],
      ids: ['ig_0', 'msg_1', 'ig_2'],
    },
    {
      name: 'three images with message and tool call',
      events: [
        added(ig('ig_a'), 0), added(msg(), 1), done(msg(), 1), added(fc(), 2), done(fc(), 2),
        added(ig('ig_b'), 3), added(ig('ig_c'), 4),
        done(ig('ig_a'), 0), done(ig('ig_b'), 3), done(ig('ig_c'), 4),
        completed([ig('ig_a'), msg(), fc(), ig('ig_b'), ig('ig_c')]),
      ],
      expected: ['ig:ig_a', 'msg:MIDDLE', 'tool:call_1', 'ig:ig_b', 'ig:ig_c'],
      ids: ['ig_a', 'msg_1', 'fc_1', 'ig_b', 'ig_c'],
    },
    {
      name: 'completed-only multi-image',
      events: [completed([ig('ig_0'), msg(), ig('ig_2')])],
      expected: ['ig:ig_0', 'msg:MIDDLE', 'ig:ig_2'],
      ids: ['ig_0', 'msg_1', 'ig_2'],
    },
    {
      name: 'second image completed-only after message',
      events: [
        added(ig('ig_0'), 0), added(msg(), 1), done(msg(), 1), done(ig('ig_0'), 0),
        completed([ig('ig_0'), msg(), ig('ig_2')]),
      ],
      expected: ['ig:ig_0', 'msg:MIDDLE', 'ig:ig_2'],
      ids: ['ig_0', 'msg_1', 'ig_2'],
    },
    {
      name: 'done-only then completed standard shape',
      events: [
        done(ig('ig_0'), 0), done(msg(), 1), done(ig('ig_2'), 2),
        completed([ig('ig_0'), msg(), ig('ig_2')]),
      ],
      expected: ['ig:ig_0', 'msg:MIDDLE', 'ig:ig_2'],
      ids: ['ig_0', 'msg_1', 'ig_2'],
    },
    {
      name: 'completed explicit output_index control',
      events: [
        added(ig('ig_0'), 0), added(msg(), 1), done(msg(), 1), done(ig('ig_0'), 0),
        completed([{ ...ig('ig_0'), output_index: 0 }, { ...msg(), output_index: 1 }, { ...ig('ig_2'), output_index: 2 }]),
      ],
      expected: ['ig:ig_0', 'msg:MIDDLE', 'ig:ig_2'],
      ids: ['ig_0', 'msg_1', 'ig_2'],
    },
    {
      name: 'message first then images',
      events: [
        added(msg(), 0), done(msg(), 0), added(ig('ig_a'), 1), added(ig('ig_b'), 2),
        done(ig('ig_a'), 1), done(ig('ig_b'), 2),
        completed([msg(), ig('ig_a'), ig('ig_b')]),
      ],
      expected: ['msg:MIDDLE', 'ig:ig_a', 'ig:ig_b'],
      ids: ['msg_1', 'ig_a', 'ig_b'],
    },
    {
      name: 'completed omits images',
      events: [
        added(ig('ig_0'), 0), added(msg(), 1), done(msg(), 1), added(ig('ig_2'), 2),
        done(ig('ig_0'), 0), done(ig('ig_2'), 2),
        completed([msg()]),
      ],
      expected: ['ig:ig_0', 'msg:MIDDLE', 'ig:ig_2'],
      ids: ['ig_0', 'msg_1', 'ig_2'],
    },
  ]

  for (const entry of cases) {
    const chunks = await collect(entry.events)
    const blocks = assembleBlocks(chunks)
    assert.deepEqual(replayTokens(chunks, blocks), entry.expected, entry.name)
    const replay = chunks.find((chunk) => chunk.type === 'finish')?.replayState?.response
    assert.equal(replay?.outputOrder !== undefined, true, `${entry.name}: outputOrder missing`)
    assert.deepEqual(replay.outputOrder.map((item) => item.id), entry.ids, `${entry.name}: outputOrder`)
  }
})

// ---------------------------------------------------------------------------
// B-MCP-1: normalizeToolName fails closed for ambiguous/colliding MCP names
// and the stream lookup matches declaration-time filtering.
// ---------------------------------------------------------------------------

const MCP_PERMISSIONS = 'Filesystem sandboxing defines what can be read or written. `sandbox_mode` is `danger-full-access`: No filesystem sandboxing - all commands are permitted. Network access is enabled.\nApproval policy is currently never.'
const mcpBaseConfig = (over = {}) => ({
  ...applyCodexTransportDefaults({}),
  skillsInstructions: false,
  __permissionText: MCP_PERMISSIONS,
  ...over,
})
const userMsg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }
const mkTool = (name, description, extra = {}) => ({
  name,
  description,
  parameters: { type: 'object', properties: {} },
  ...extra,
})
const execTool = mkTool('exec_command', 'exec')
const dashTool = mkTool('mcp__foo-bar__echo', 'DASH server echo')
const underTool = mkTool('mcp__foo_bar__echo', 'UNDERSCORE server echo')
const fooLoader = mkTool('mcp__foo-bar__load_tools', 'Add tools from MCP server foo-bar to your tool list.', {
  parameters: { type: 'object', properties: { tools: { type: 'array', items: { type: 'string' } } }, required: ['tools'] },
  guidance: { section: 'mcp:foo-bar:tools' },
})
const fooLoadHistory = [
  userMsg,
  { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'tool-call', id: 'c1', name: 'mcp__foo-bar__load_tools', arguments: JSON.stringify({ tools: ['echo'] }) }] },
  { role: 'tool', source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1', content: [{ type: 'text', text: 'Loaded: mcp__foo-bar__echo.' }] },
]
const declaredMcp = (body) => (body.tools ?? [])
  .flatMap((tool) => tool.type === 'namespace' && String(tool.name).startsWith('mcp__')
    ? tool.tools.map((member) => `${tool.name}.${member.name} (${member.description})`)
    : (String(tool.name ?? '').startsWith('mcp__') ? [tool.name] : []))

async function streamCallItem(item, tools, config, messages = [userMsg]) {
  const chunks = await collect([
    addedEvent(item, 0),
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{}' },
    doneEvent({ ...item, arguments: '{}' }, 0),
    completed([]),
  ], {
    tools,
    messages,
    model: 'gpt-5.5',
    config: { ...mcpBaseConfig(config), baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' },
  })
  return toolBlocks(chunks).map((chunk) => chunk.block.name)
}

test('B-MCP-1 eager collision fails closed instead of synthesizing hidden raw MCP names', async () => {
  const eagerConfig = mcpBaseConfig({ deferTools: false, toolSearch: false, toolSearchOutput: false })
  const eagerTools = [execTool, dashTool, underTool]
  const body = buildResponsesRequest({ model: 'gpt-5.5', system: 'BASE', messages: [userMsg], tools: eagerTools }, eagerConfig)
  assert.deepEqual(declaredMcp(body), [])

  const namespaceNames = await streamCallItem({ type: 'function_call', call_id: 'cA1', namespace: 'mcp__foo_bar', name: 'echo' }, eagerTools, eagerConfig)
  assert.deepEqual(namespaceNames, ['mcp__foo_bar.echo'])
  assert.equal(namespaceNames.includes('mcp__foo_bar__echo'), false)
  assert.equal(namespaceNames.includes('mcp__foo-bar__echo'), false)

  const dottedNames = await streamCallItem({ type: 'function_call', call_id: 'cA2', name: 'mcp__foo_bar.echo' }, eagerTools, eagerConfig)
  assert.deepEqual(dottedNames, ['mcp__foo_bar.echo'])

  // Exact raw flat-name resolution remains supported (existing r11 contract).
  const exactDash = await streamCallItem({ type: 'function_call', call_id: 'cD1', name: 'mcp__foo-bar__echo' }, eagerTools, eagerConfig)
  assert.deepEqual(exactDash, ['mcp__foo-bar__echo'])
  const exactUnder = await streamCallItem({ type: 'function_call', call_id: 'cD2', name: 'mcp__foo_bar__echo' }, eagerTools, eagerConfig)
  assert.deepEqual(exactUnder, ['mcp__foo_bar__echo'])
})

test('B-MCP-1 loader-declared colliding tools resolve to the declared twin and controls still work', async () => {
  const onDemandConfig = mcpBaseConfig({ deferTools: true, toolSearch: true, mcpTools: 'auto' })
  const toolsWithBoth = [execTool, fooLoader, dashTool, underTool]
  const body = buildResponsesRequest({ model: 'gpt-5.5', system: 'BASE', messages: fooLoadHistory, tools: toolsWithBoth }, onDemandConfig)
  const declared = declaredMcp(body)
  assert.equal(declared.some((name) => name.includes('DASH server echo')), true)
  assert.equal(declared.some((name) => name.includes('UNDERSCORE server echo')), false)

  const namespaceNames = await streamCallItem({ type: 'function_call', call_id: 'cB1', namespace: 'mcp__foo_bar', name: 'echo' }, toolsWithBoth, onDemandConfig, fooLoadHistory)
  assert.deepEqual(namespaceNames, ['mcp__foo-bar__echo'])
  const dottedNames = await streamCallItem({ type: 'function_call', call_id: 'cB2', name: 'mcp__foo_bar.echo' }, toolsWithBoth, onDemandConfig, fooLoadHistory)
  assert.deepEqual(dottedNames, ['mcp__foo-bar__echo'])

  // Control: only the DASH tool exists and resolves the same way.
  const onlyDash = [execTool, fooLoader, dashTool]
  const onlyDashNames = await streamCallItem({ type: 'function_call', call_id: 'cC1', namespace: 'mcp__foo_bar', name: 'echo' }, onlyDash, onDemandConfig, fooLoadHistory)
  assert.deepEqual(onlyDashNames, ['mcp__foo-bar__echo'])

  // Same-server member collision: activate only the hyphen raw tool.
  const srvHyphen = mkTool('mcp__srv__get-file', 'HYPHEN tool')
  const srvUnderscore = mkTool('mcp__srv__get_file', 'UNDERSCORE tool')
  const srvLoader = mkTool('mcp__srv__load_tools', 'Add tools from MCP server srv to your tool list.', {
    parameters: { type: 'object', properties: { tools: { type: 'array', items: { type: 'string' } } }, required: ['tools'] },
    guidance: { section: 'mcp:srv:tools' },
  })
  const srvHistory = [
    userMsg,
    { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'tool-call', id: 'c2', name: 'mcp__srv__load_tools', arguments: JSON.stringify({ tools: ['get-file'] }) }] },
    { role: 'tool', source: { kind: 'tool', callId: 'c2' }, toolCallId: 'c2', content: [{ type: 'text', text: 'Loaded: mcp__srv__get-file.' }] },
  ]
  const srvTools = [execTool, srvLoader, srvHyphen, srvUnderscore]
  const srvBody = buildResponsesRequest({ model: 'gpt-5.5', system: 'BASE', messages: srvHistory, tools: srvTools }, onDemandConfig)
  const srvDeclared = declaredMcp(srvBody)
  assert.equal(srvDeclared.some((name) => name.includes('HYPHEN tool')), true)
  assert.equal(srvDeclared.some((name) => name.includes('UNDERSCORE tool')), false)
  const srvNames = await streamCallItem({ type: 'function_call', call_id: 'cS1', namespace: 'mcp__srv', name: 'get_file' }, srvTools, onDemandConfig, srvHistory)
  assert.deepEqual(srvNames, ['mcp__srv__get-file'])

  // Eager same-server collision still fails closed for the ambiguous call form.
  const srvEagerTools = [execTool, srvHyphen, srvUnderscore]
  const srvEagerNames = await streamCallItem({ type: 'function_call', call_id: 'cS2', namespace: 'mcp__srv', name: 'get_file' }, srvEagerTools, mcpBaseConfig({ deferTools: false, toolSearch: false, toolSearchOutput: false }))
  assert.deepEqual(srvEagerNames, ['mcp__srv.get_file'])
})

// ---------------------------------------------------------------------------
// B-HOOKS-1: non-Codex presets must never materialize a custom-catalog shadow
// transcript; planModelRequestHooks exposes the Codex-preset gate; Codex and
// legacy/unresolved sessions keep custom-catalog shadow semantics.
// ---------------------------------------------------------------------------

function walkFiles(dir) {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) out.push(...walkFiles(path))
    else out.push(path)
  }
  return out
}

function hookShadowEvents() {
  return [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, delta: 'ok' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } },
    completed([]),
  ]
}

async function runHookShadowCase(label, {
  preset = 'cordis',
  presetEvent = false,
  catalog = 'json',
  bypass = false,
  configCatalog = false,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), `r12-hooks1-${label}-`))
  try {
    const cwd = join(dir, 'cwd')
    const home = join(dir, 'codex-home')
    const outputs = join(dir, 'outputs')
    mkdirSync(join(cwd, '.git'), { recursive: true })
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'config.toml'), configCatalog ? 'model_catalog_json = "catalog.json"\n' : '')
    if (configCatalog) writeFileSync(join(home, 'catalog.json'), JSON.stringify({ models: [{ slug: 'gpt-5.5', description: 'Custom' }] }))
    const sessionId = `r12-sess-${label}`
    const session = {
      id: sessionId,
      header: {
        id: sessionId,
        origin: 'user',
        cwd,
        ...(preset === 'legacy' ? {} : (presetEvent ? {} : { agentPreset: preset })),
      },
      requestHeader: () => ({ config: { provider: 'openai-codex', model: 'gpt-5.5' } }),
      requestContext: () => ({ provider: 'openai-codex', model: 'gpt-5.5' }),
      snapshotEvents: () => [
        ...(presetEvent ? [{ seq: 1, type: 'agent-preset/selected', data: { agentPreset: preset } }] : []),
        {
          seq: presetEvent ? 2 : 1,
          time: Date.now(),
          type: 'user/message',
          data: {
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'SECRET-CONVERSATION-TEXT' }],
            message: { role: 'user', content: [{ type: 'text', text: 'SECRET-CONVERSATION-TEXT' }] },
          },
        },
      ],
      deriveMessages: () => [],
      toolHistory: () => [],
      surface: { contentGeneration: 0, nodes: [], replaceGeneration: 0 },
      append() { return { seq: 0 } },
    }
    const sessions = new Map([[sessionId, session]])
    const ctx = {
      on() {},
      get(name) {
        if (name === 'sessions') return { get: (id) => sessions.get(String(id)) }
        if (name === 'workingDirectory') return { async ensure() { return cwd } }
        return undefined
      },
      llm: {
        async listModels() { return [] },
        async resolveModelInfo(provider, model) {
          return {
            provider,
            id: model,
            name: model,
            context: { contextWindow: 999 },
            inputModalities: ['text'],
            reasoning: { efforts: [{ id: 'turbo', name: 'Turbo' }], defaultEffort: 'turbo' },
          }
        },
      },
    }
    resetPresetTransportConfig()
    const extra = {}
    if (catalog === 'json') extra.modelCatalogJson = { models: [{ slug: 'gpt-5.5', description: 'Custom' }] }
    if (catalog === 'path') {
      extra.catalogPath = join(dir, 'explicit-catalog.json')
      writeFileSync(extra.catalogPath, JSON.stringify({ models: [{ slug: 'gpt-5.5', description: 'Custom' }] }))
    }
    const adapter = createCodexResponsesAdapter(ctx, {
      auth: 'subscription',
      provider: 'route',
      upstreamProvider: 'openai-codex',
      baseURL: 'https://chatgpt.com/backend-api',
      skillsInstructions: false,
      toolsContext: false,
      __subscriptionAuth: { access: 'fixture-access', accountId: 'fixture-account' },
      __proxy: new URL('http://127.0.0.1:27891'),
      __fetch: async () => sseResponse(hookShadowEvents()),
      hooksEnabled: true,
      hooksBypassTrust: bypass,
      hookOutputDir: outputs,
      codexHome: home,
      cwd,
      environmentTimezone: 'UTC',
      ...extra,
    })
    for await (const _chunk of adapter.stream({
      model: 'gpt-5.5',
      sessionId,
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }],
    })) { /* drain */ }
    const files = walkFiles(outputs)
    let leaked = false
    for (const path of files) {
      try {
        if (readFileSync(path, 'utf8').includes('SECRET-CONVERSATION-TEXT')) leaked = true
      } catch { /* ignore */ }
    }
    return { files: files.length, leaked }
  } finally {
    resetPresetTransportConfig()
    rmSync(dir, { recursive: true, force: true })
  }
}

test('B-HOOKS-1 planModelRequestHooks exposes codexPreset for Codex and non-Codex sessions', () => {
  const codexSession = { id: 'plan-codex', header: { id: 'plan-codex', agentPreset: 'codex' } }
  const cordisSession = { id: 'plan-cordis', header: { id: 'plan-cordis', agentPreset: 'cordis' } }
  const base = { cwd: process.cwd(), config: { PreModelRequest: [], PostModelRequest: [] }, session: codexSession }
  const codexPlan = planModelRequestHooks({ get() { return undefined } }, base)
  assert.equal(codexPlan.codexPreset, true)
  assert.equal(codexPlan.active, false)
  const cordisPlan = planModelRequestHooks({ get() { return undefined } }, { ...base, session: cordisSession })
  assert.equal(cordisPlan.codexPreset, false)
  assert.equal(cordisPlan.active, false)
  assert.equal(cordisPlan.config, undefined)
})

test('B-HOOKS-1 non-Codex presets never materialize custom-catalog shadow transcripts', async () => {
  const cases = [
    ['cordis-json-default', { preset: 'cordis', catalog: 'json', bypass: false }],
    ['cordis-json-bypass', { preset: 'cordis', catalog: 'json', bypass: true }],
    ['cordis-path-default', { preset: 'cordis', catalog: 'path', bypass: false }],
    ['cordis-configtoml-default', { preset: 'cordis', catalog: 'none', bypass: false, configCatalog: true }],
    ['cordis-preset-event', { preset: 'cordis', presetEvent: true, catalog: 'json', bypass: false }],
    ['cordis-no-catalog', { preset: 'cordis', catalog: 'none', bypass: false }],
  ]
  for (const [label, options] of cases) {
    const result = await runHookShadowCase(label, options)
    assert.deepEqual(result, { files: 0, leaked: false }, label)
  }
})

test('B-HOOKS-1 Codex and legacy/unresolved custom-catalog sessions still materialize the shadow', async () => {
  const codex = await runHookShadowCase('codex-json', { preset: 'codex', catalog: 'json', bypass: false })
  assert.equal(codex.files > 0, true, 'Codex custom catalog must still materialize a shadow transcript')
  assert.equal(codex.leaked, true)
  const codexBypass = await runHookShadowCase('codex-json-bypass', { preset: 'codex', catalog: 'json', bypass: true })
  assert.equal(codexBypass.files > 0, true)
  const legacy = await runHookShadowCase('legacy-json', { preset: 'legacy', catalog: 'json', bypass: false })
  assert.equal(legacy.files > 0, true, 'unresolved/legacy preset keeps custom catalog shadow semantics')
})

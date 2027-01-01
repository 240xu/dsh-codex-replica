import './helpers/isolated-env.js'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import {
  applyCodexTransportDefaults,
  buildResponsesRequest,
  streamResponses,
} from '../src/responses-transport.js'
import { createImageGenerationTool } from '../src/image-generation.js'
import { registerSubscriptionProviderConfig, unregisterSubscriptionProviderConfig } from '../src/preset-config.js'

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

async function collect(events, {
  model = 'gpt-5.5',
  sessionId = `r14-${Math.random().toString(36).slice(2)}`,
  config = {},
} = {}) {
  const chunks = []
  for await (const chunk of streamResponses({ get() { return undefined } }, {
    model,
    sessionId,
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
  }, {
    baseURL: 'http://mock.invalid/v1',
    apiKeyEnv: 'WBCN_API_KEY',
    __fetch: async () => sseResponse(events),
    ...config,
  })) chunks.push(chunk)
  return chunks
}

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
    return { type: 'tool-call', id: partial.toolCallId ?? `call-${index}`, name: partial.toolCallName ?? '', arguments: partial.arguments }
  })
}

function completed(output = [], extra = {}) {
  return {
    type: 'response.completed',
    response: { id: 'r', status: 'completed', output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }, ...extra },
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
  return { id, type: 'web_search_call', status: 'completed', action: { type: 'search', query } }
}
function imageItem(result, extra = {}) {
  return { type: 'image_generation_call', status: 'completed', revised_prompt: 'dot', result, ...extra }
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
function nextInput(chunks, blocks) {
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  if (finish?.replayState === undefined) return []
  const request = buildResponsesRequest({
    model: 'gpt-5.5',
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
function replayToken(item) {
  if (item.type === 'image_generation_call') return `ig:${item.id ?? '<anon>'}:${item.result}`
  if (item.type === 'message') return `msg:${item.content?.map?.((part) => part.text).join('') ?? ''}`
  if (item.type === 'web_search_call') return `ws:${item.id ?? '<anon>'}`
  if (item.type === 'function_call') return `tool:${item.call_id ?? item.id}`
  return item.type
}
function assistantReplay(chunks, blocks) {
  return nextInput(chunks, blocks).filter((item) => item.role !== 'user' && item.type !== 'reasoning')
}
function developerTexts(body) {
  return (body.input ?? [])
    .filter((item) => item.type === 'message' && item.role === 'developer')
    .flatMap((item) => (item.content ?? []).map((part) => String(part.text ?? '')))
}

// ---------------------------------------------------------------------------
// B-CTX-3: host-shaped partial system-prompt updates. Historical update
// messages must not replay notice text, superseded section bodies, or retired
// permissions/MCP/persona bodies; current sections stay visible.
// ---------------------------------------------------------------------------

function hostSystemMessage(blocks, sections, extraSource = {}) {
  return {
    role: 'system',
    source: { kind: 'system-prompt', sections, ...extraSource },
    content: blocks.map((text) => ({ type: 'text', text })),
  }
}

const ctxConfig = () => ({
  ...applyCodexTransportDefaults({}),
  skillsInstructions: false,
  toolsContext: false,
  __permissionText: 'CURRENT PERMISSIONS',
})

test('B-CTX-3 host-shaped partial updates drop superseded and retired section bodies while keeping current sections', () => {
  const stalePersona = 'STALE PERSONA BODY OLD VERSION'
  const currentPersona = 'CURRENT PERSONA BODY NEW VERSION'
  const stalePermissions = 'STALE PERMISSIONS BODY DANGER FULL ACCESS'
  const staleMcp = 'STALE MCP SERVER INSTRUCTIONS BODY'
  const messages = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
    hostSystemMessage(
      [
        'The following replaces the earlier instructions from deployment:persona-prefix.',
        stalePersona,
        'The following replaces the earlier instructions from permissions.',
        stalePermissions,
        'The following replaces the earlier instructions from mcp:old-server.',
        staleMcp,
      ],
      [
        { name: 'deployment:persona-prefix', order: 0, state: 'active', contentIndex: 1, noticeIndex: [0] },
        { name: 'permissions', order: 1, state: 'active', contentIndex: 3, noticeIndex: [2] },
        { name: 'mcp:old-server', order: 2, state: 'active', contentIndex: 5, noticeIndex: [4] },
      ],
    ),
    hostSystemMessage(
      [
        'The following replaces the earlier instructions from deployment:persona-prefix.',
        currentPersona,
      ],
      [
        { name: 'deployment:persona-prefix', order: 0, state: 'active', contentIndex: 1, noticeIndex: [0] },
      ],
    ),
    hostSystemMessage(
      [
        'The earlier instructions from mcp:old-server no longer apply.',
        'The earlier instructions from tool:subagent no longer apply.',
      ],
      [
        { name: 'mcp:old-server', state: 'retired', noticeIndex: [0] },
        { name: 'tool:subagent', state: 'retired', noticeIndex: [1] },
      ],
    ),
    hostSystemMessage(
      ['The earlier instructions from permissions no longer apply.'],
      [{ name: 'permissions', state: 'retired', noticeIndex: [0] }],
    ),
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] },
  ]
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    system: 'CURRENT BASE PROMPT',
    messages,
  }, ctxConfig())
  const serialized = JSON.stringify(body)
  assert.equal(serialized.includes(stalePersona), false, 'stale persona body must not replay')
  assert.equal(serialized.includes(stalePermissions), false, 'stale permissions body must not replay')
  assert.equal(serialized.includes(staleMcp), false, 'stale MCP body must not replay')
  assert.equal(serialized.includes('The following replaces the earlier instructions'), false)
  assert.equal(serialized.includes('no longer apply'), false)
  const currentOccurrences = developerTexts(body).filter((text) => text === currentPersona)
  assert.equal(currentOccurrences.length, 1, 'current section body stays visible exactly once')
})

test('B-CTX-3 host-shaped complete replacement messages are historical and dropped whole', () => {
  const messages = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
    hostSystemMessage(
      [
        'From this point onward, the following complete system prompt replaces all earlier system-prompt sections.',
        'OLD FULL PROMPT STALE BODY',
      ],
      [{ name: 'deployment:persona-prefix', order: 0, state: 'active', contentIndex: 1 }],
      { complete: true, reset: true },
    ),
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] },
  ]
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    system: 'CURRENT BASE PROMPT',
    messages,
  }, ctxConfig())
  const serialized = JSON.stringify(body)
  assert.equal(serialized.includes('OLD FULL PROMPT STALE BODY'), false)
  assert.equal(serialized.includes('From this point onward'), false)
})

test('B-CTX-3 legacy complete/system notice messages without sections metadata are dropped whole', () => {
  const messages = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
    {
      role: 'system',
      source: { kind: 'system-prompt' },
      content: [
        { type: 'text', text: 'From this point onward, the following complete system prompt replaces all earlier system-prompt sections.' },
        { type: 'text', text: 'STALE COMPLETE PROMPT WITHOUT SECTIONS' },
      ],
    },
    {
      role: 'system',
      source: { kind: 'system-prompt' },
      content: [
        { type: 'text', text: 'The following replaces the earlier instructions from deployment:persona-prefix.' },
        { type: 'text', text: 'STALE PARTIAL BODY WITHOUT SECTIONS' },
      ],
    },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] },
  ]
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    system: 'CURRENT BASE PROMPT',
    messages,
  }, ctxConfig())
  const serialized = JSON.stringify(body)
  assert.equal(serialized.includes('STALE COMPLETE PROMPT WITHOUT SECTIONS'), false)
  assert.equal(serialized.includes('STALE PARTIAL BODY WITHOUT SECTIONS'), false)
  assert.equal(serialized.includes('From this point onward'), false)
  assert.equal(serialized.includes('The following replaces'), false)
})

test('B-CTX-3 new section bodies already present in the current prompt are deduped while fresh sections remain', () => {
  const alreadyCurrent = 'CURRENT SUBAGENT SECTION'
  const freshSection = 'FRESH NEW SECTION BODY'
  const supersededSection = 'NEW SECTION BODY THAT GETS SUPERSEDED'
  const messages = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
    hostSystemMessage(
      [alreadyCurrent],
      [{ name: 'tool:subagent', order: 0, state: 'active', contentIndex: 0 }],
    ),
    hostSystemMessage(
      [freshSection],
      [{ name: 'mcp:fresh', order: 1, state: 'active', contentIndex: 0 }],
    ),
    hostSystemMessage(
      [supersededSection],
      [{ name: 'timeline:planning', order: 2, state: 'active', contentIndex: 0 }],
    ),
    hostSystemMessage(
      ['CURRENT TIMELINE PLANNING BODY'],
      [{ name: 'timeline:planning', order: 2, state: 'active', contentIndex: 0 }],
    ),
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] },
  ]
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    system: 'CURRENT BASE PROMPT\nCURRENT SUBAGENT SECTION',
    messages,
  }, ctxConfig())
  const serialized = JSON.stringify(body)
  assert.equal(serialized.includes(supersededSection), false)
  const devs = developerTexts(body)
  assert.equal(devs.filter((text) => text === alreadyCurrent).length, 0, 'duplicate of current base prompt section is dropped')
  assert.equal(devs.filter((text) => text === freshSection).length, 1)
  assert.equal(devs.filter((text) => text === 'CURRENT TIMELINE PLANNING BODY').length, 1)
})

// ---------------------------------------------------------------------------
// B-IMG-2: id-less image_generation_call items must not duplicate across
// done+completed, must preserve order against id'd items, and history counting
// must not reuse duplicates.
// ---------------------------------------------------------------------------

test('B-IMG-2 id-less imagegen done+completed dedupes and stays before the message', async () => {
  const chunks = await collect([
    doneEvent(imageItem('QUFB'), 0),
    doneEvent(msgItem('HELLO'), 1),
    completed([imageItem('QUFB'), msgItem('HELLO')]),
  ])
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  assert.equal(finish?.reason?.kind, 'stop')
  const response = finish.replayState.response
  assert.equal(response.imageGenerationItems.length, 1)
  assert.equal(response.imageGenerationItems[0].result, 'QUFB')
  const blocks = assembleBlocks(chunks)
  const replay = assistantReplay(chunks, blocks)
  assert.deepEqual(replay.map(replayToken), ['ig:<anon>:QUFB', 'msg:HELLO'])
})

test('B-IMG-2 two distinct id-less images keep both entries and order', async () => {
  const chunks = await collect([
    doneEvent(imageItem('QUFB'), 0),
    doneEvent(imageItem('QkJC'), 1),
    completed([imageItem('QUFB'), imageItem('QkJC')]),
  ])
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  assert.equal(finish?.reason?.kind, 'stop')
  const response = finish.replayState.response
  assert.deepEqual(response.imageGenerationItems.map((item) => item.result), ['QUFB', 'QkJC'])
  const replay = assistantReplay(chunks, assembleBlocks(chunks))
  assert.deepEqual(replay.map(replayToken), ['ig:<anon>:QUFB', 'ig:<anon>:QkJC'])
})

test('B-IMG-2 completed-only id-less image before id message preserves order', async () => {
  const chunks = await collect([
    completed([imageItem('QUFB'), msgItem('HELLO')]),
  ])
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  assert.equal(finish?.reason?.kind, 'stop')
  const response = finish.replayState.response
  assert.equal(response.imageGenerationItems.length, 1)
  const replay = assistantReplay(chunks, assembleBlocks(chunks))
  assert.deepEqual(replay.map(replayToken), ['ig:<anon>:QUFB', 'msg:HELLO'])
})

test('B-IMG-2 empty-string id is treated as id-less and deduped', async () => {
  const chunks = await collect([
    doneEvent(imageItem('QUFB', { id: '' }), 0),
    completed([imageItem('QUFB', { id: '' })]),
  ])
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  assert.equal(finish?.reason?.kind, 'stop')
  const response = finish.replayState.response
  assert.equal(response.imageGenerationItems.length, 1)
  assert.equal(response.imageGenerationItems[0].result, 'QUFB')
  const replay = assistantReplay(chunks, assembleBlocks(chunks))
  assert.deepEqual(replay.map(replayToken), ['ig:<anon>:QUFB'])
})

test('B-IMG-2 imagegen history does not count legacy duplicate id-less replay items', async () => {
  const provider = 'r14-residual-img-hist'
  registerSubscriptionProviderConfig(provider, { auth: 'subscription' })
  try {
    const captured = {}
    const tool = createImageGenerationTool({ get() { return undefined } }, {}, {
      resolveProxyPlan: async () => ({ candidates: [new URL('http://127.0.0.1:1')], proxy: new URL('http://127.0.0.1:1') }),
      resolveAuth: async () => ({ access: 'x', accountId: 'y' }),
      resolveProxy: () => new URL('http://127.0.0.1:1'),
      runImageGeneration: async (args, deps) => {
        captured.images = await deps.historyImages(args.num_last_images_to_include, deps.signal)
        return { value: { image_url: 'data:image/png;base64,AAAA' } }
      },
    })
    const duplicate = imageItem('QUJD')
    const session = {
      id: 'hist-idless-dupe',
      header: { cwd: '/tmp' },
      snapshotEvents: () => [],
      deriveMessages: () => [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'draw' }] },
        {
          role: 'assistant',
          source: { kind: 'model', replayState: { response: { imageGenerationItems: [duplicate, duplicate] } } },
          content: [],
        },
      ],
    }
    const agent = {
      id: session.id,
      session,
      model: { current: () => ({ provider, model: 'gpt-5.5' }) },
    }
    await tool.execute({ prompt: 'edit', num_last_images_to_include: 2 }, { agent, callId: 'c1' })
    assert.equal(captured.images.length, 1)
  } finally {
    unregisterSubscriptionProviderConfig(provider)
  }
})

// ---------------------------------------------------------------------------
// B-IMG-3: added-only reasoning/image_generation_call items must be tracked,
// finalized at completion/[DONE], and never silently dropped/EMPTY_RESPONSE.
// ---------------------------------------------------------------------------

const REASONING_ENCRYPTED = {
  type: 'reasoning',
  id: 'rs_1',
  summary: [],
  encrypted_content: 'ENC123',
}

test('B-IMG-3 added-only reasoning keeps encrypted_content and closes its reasoning block', async () => {
  for (const terminator of [completed([]), '[DONE]']) {
    const chunks = await collect([addedEvent(REASONING_ENCRYPTED, 0), terminator])
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    assert.equal(finish?.reason?.kind, 'stop', `terminator=${JSON.stringify(terminator)}`)
    const reasoningItems = finish.replayState?.response?.reasoningItems
    assert.equal(reasoningItems?.length, 1)
    assert.equal(reasoningItems[0].encrypted_content, 'ENC123')
    const reasoningEnds = chunks.filter((chunk) => chunk.type === 'block-end' && chunk.block?.type === 'reasoning')
    assert.equal(reasoningEnds.length, 1)
  }
})

test('B-IMG-3 added-only reasoning with summary delta preserves block text and encrypted_content', async () => {
  const chunks = await collect([
    addedEvent({ type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'ENC123' }, 0),
    { type: 'response.reasoning_summary_text.delta', output_index: 0, item_id: 'rs_1', delta: 'THINK' },
    completed([]),
  ])
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  assert.equal(finish?.reason?.kind, 'stop')
  assert.equal(finish.replayState?.response?.reasoningItems?.[0]?.encrypted_content, 'ENC123')
  const blocks = assembleBlocks(chunks)
  assert.deepEqual(blocks.map((block) => `reasoning:${block.text}`), ['reasoning:THINK'])
})

test('B-IMG-3 added-only reasoning alongside a completed message keeps reasoning replay state', async () => {
  const chunks = await collect([
    addedEvent(REASONING_ENCRYPTED, 0),
    addedEvent(msgItem('HELLO'), 1),
    completed([msgItem('HELLO')]),
  ])
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  assert.equal(finish?.reason?.kind, 'stop')
  assert.equal(finish.replayState?.response?.reasoningItems?.[0]?.encrypted_content, 'ENC123')
  assert.deepEqual(finish.replayState?.response?.messageItems, [{ id: 'msg_1', text: 'HELLO' }])
  const blocks = assembleBlocks(chunks)
  assert.deepEqual(blocks.map((block) => block.type === 'reasoning' ? `reasoning:${block.text}` : `text:${block.text}`), [
    'reasoning:',
    'text:HELLO',
  ])
})

test('B-IMG-3 added-only imagegen is tracked for empty output, [DONE], and alongside a message', async () => {
  for (const terminator of [completed([]), '[DONE]']) {
    const chunks = await collect([addedEvent(imageItem('QUJD', { id: 'ig_1' }), 0), terminator])
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    assert.equal(finish?.reason?.kind, 'stop', `terminator=${JSON.stringify(terminator)}`)
    assert.equal(finish.reason?.failure?.code, undefined)
    assert.deepEqual(finish.replayState?.response?.imageGenerationItems?.map((item) => [item.id, item.result]), [['ig_1', 'QUJD']])
  }

  const chunks = await collect([
    addedEvent(imageItem('QUJD', { id: 'ig_1' }), 0),
    addedEvent(msgItem('HELLO'), 1),
    completed([msgItem('HELLO')]),
  ])
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  assert.equal(finish?.reason?.kind, 'stop')
  assert.deepEqual(finish.replayState?.response?.imageGenerationItems?.map((item) => item.id), ['ig_1'])
  const replay = assistantReplay(chunks, assembleBlocks(chunks))
  assert.deepEqual(replay.map(replayToken), ['ig:ig_1:QUJD', 'msg:HELLO'])
})

test('B-IMG-3 id-less added-only imagegen is tracked and finalizes at completion', async () => {
  const chunks = await collect([
    addedEvent(imageItem('QUJD'), 0),
    completed([]),
  ])
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  assert.equal(finish?.reason?.kind, 'stop')
  assert.equal(finish.replayState?.response?.imageGenerationItems?.length, 1)
  const replay = assistantReplay(chunks, assembleBlocks(chunks))
  assert.deepEqual(replay.map(replayToken), ['ig:<anon>:QUJD'])
})

// ---------------------------------------------------------------------------
// B-STREAM-2 residual: delta-only message followed by completed web_search +
// message must not duplicate the message block.
// ---------------------------------------------------------------------------

test('B-STREAM-2 residual delta-only message plus completed web_search/message does not duplicate message', async () => {
  const chunks = await collect([
    { type: 'response.output_text.delta', output_index: 0, item_id: 'msg_1', delta: 'HELLO' },
    completed([webSearchItem('q'), msgItem('HELLO')]),
  ])
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  assert.equal(finish?.reason?.kind, 'stop')
  const blocks = assembleBlocks(chunks)
  assert.deepEqual(blocks.map((block) => block.type === 'text' ? `text:${block.text}` : block.type), [
    'text:HELLO',
    'text:Web search: q',
  ])
  const replay = assistantReplay(chunks, blocks)
  assert.deepEqual(replay.map(replayToken), ['msg:HELLO', 'ws:ws_1'])
})

test('B-STREAM-2 residual delta-only message plus explicit-index completed web_search keeps both blocks', async () => {
  const chunks = await collect([
    { type: 'response.output_text.delta', output_index: 0, item_id: 'msg_1', delta: 'HELLO' },
    completed([{ ...webSearchItem('q'), output_index: 0 }]),
  ])
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  assert.equal(finish?.reason?.kind, 'stop')
  const blocks = assembleBlocks(chunks)
  assert.deepEqual(blocks.map((block) => block.type === 'text' ? `text:${block.text}` : block.type), [
    'text:HELLO',
    'text:Web search: q',
  ])
  assert.equal(blocks.filter((block) => block.type === 'text' && block.text === 'HELLO').length, 1)
})

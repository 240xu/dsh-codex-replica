import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { streamResponses } from '../src/responses-transport.js'
import { lookupResponseToolItem, resetForkHistoryForTests } from '../src/fork-history.js'

const API_KEY_ENV = 'CODEX_REPLICA_AUXILIARY_TOOL_CACHE_KEY'
const SESSION_ID = 'aux-tool-cache-session'
const AUXILIARY_PURPOSES = ['session-title', 'auto-review', 'timeline-report']

function sseResponse(events) {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function toolItem(id, callId, argumentsText = '{}') {
  return {
    type: 'function_call',
    id,
    call_id: callId,
    name: 'exec_command',
    arguments: argumentsText,
  }
}

function completedToolResponse(item, responseId = 'resp_tool') {
  return sseResponse([
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: responseId, status: 'completed', output: [item] } },
  ])
}

function doneTerminatedToolResponse(item) {
  return new Response([
    `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item })}`,
    `data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item })}`,
    'data: [DONE]',
    '',
  ].join('\n\n'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function makeCtx() {
  return {
    get(service) {
      if (service === 'credentials') {
        return {
          async resolve(ref) {
            return ref === API_KEY_ENV ? { value: 'test-key' } : undefined
          },
        }
      }
      return undefined
    },
  }
}

function mainOptions(extra = {}) {
  return {
    model: 'gpt-5.5',
    sessionId: SESSION_ID,
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'run the command' }] },
    ],
    tools: [
      { name: 'exec_command', description: 'run command', parameters: { type: 'object', properties: {} } },
    ],
    ...extra,
  }
}

function auxiliaryOptions(purpose) {
  return {
    model: 'gpt-5.5',
    sessionId: SESSION_ID,
    purpose,
    system: 'AUXILIARY',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'summarize this session' }] },
    ],
  }
}

async function runStream(options, responseFactory) {
  const requests = []
  const chunks = []
  for await (const chunk of streamResponses(makeCtx(), options, {
    baseURL: 'http://mock.invalid/v1',
    apiKeyEnv: API_KEY_ENV,
    __state: { sessions: new Map() },
    __fetch: async (_url, init) => {
      requests.push(JSON.parse(init.body))
      return responseFactory()
    },
  })) {
    chunks.push(chunk)
  }
  return { chunks, requests }
}

function finishChunks(chunks) {
  return chunks.filter((chunk) => chunk.type === 'finish')
}

async function seedMainToolItem() {
  const item = toolItem('fc_main_1', 'main_call_1', '{"cmd":"main"}')
  const { chunks } = await runStream(mainOptions(), () => completedToolResponse(item, 'resp_main'))
  assert.equal(lookupResponseToolItem(SESSION_ID, 'main_call_1')?.id, 'fc_main_1')
  assert.equal(finishChunks(chunks).at(-1)?.reason?.kind, 'tool-calls')
}

test.beforeEach(() => {
  resetForkHistoryForTests()
})

test('auxiliary tool-call responses do not evict the main response tool item cache', async () => {
  await seedMainToolItem()
  for (const [index, purpose] of AUXILIARY_PURPOSES.entries()) {
    const auxId = `aux_call_${index}`
    const auxItem = toolItem(`fc_aux_${index}`, auxId, '{"cmd":"auxiliary-fragment"}')
    const { chunks } = await runStream(
      auxiliaryOptions(purpose),
      () => completedToolResponse(auxItem, `resp_aux_${index}`),
    )
    assert.equal(finishChunks(chunks).at(-1)?.reason?.kind, 'tool-calls', `${purpose}: stream remains usable`)
    assert.equal(lookupResponseToolItem(SESSION_ID, 'main_call_1')?.call_id, 'main_call_1', `${purpose}: main cache survives`)
    assert.equal(
      lookupResponseToolItem(SESSION_ID, auxId),
      undefined,
      `${purpose}: auxiliary tool item must not be cached`,
    )
  }
})

test('auxiliary [DONE]-terminated tool-call responses do not evict the main cache', async () => {
  await seedMainToolItem()
  for (const [index, purpose] of AUXILIARY_PURPOSES.entries()) {
    const auxId = `aux_done_call_${index}`
    const auxItem = toolItem(`fc_aux_done_${index}`, auxId, '{"cmd":"auxiliary-done-fragment"}')
    const { chunks } = await runStream(
      auxiliaryOptions(purpose),
      () => doneTerminatedToolResponse(auxItem),
    )
    assert.equal(finishChunks(chunks).at(-1)?.reason?.kind, 'tool-calls', `${purpose}: [DONE] stream remains usable`)
    assert.equal(lookupResponseToolItem(SESSION_ID, 'main_call_1')?.call_id, 'main_call_1', `${purpose}: main cache survives`)
    assert.equal(
      lookupResponseToolItem(SESSION_ID, auxId),
      undefined,
      `${purpose}: [DONE] auxiliary tool item must not be cached`,
    )
  }
})

test('ordinary main turns still update the response tool item cache', async () => {
  await seedMainToolItem()
  for (const [index, purpose] of AUXILIARY_PURPOSES.entries()) {
    const auxItem = toolItem(`fc_aux_before_${index}`, `aux_before_${index}`)
    await runStream(auxiliaryOptions(purpose), () => completedToolResponse(auxItem, `resp_aux_before_${index}`))
  }
  const nextMain = toolItem('fc_main_2', 'main_call_2', '{"cmd":"next"}')
  const { chunks } = await runStream(mainOptions(), () => completedToolResponse(nextMain, 'resp_main_2'))
  assert.equal(finishChunks(chunks).at(-1)?.reason?.kind, 'tool-calls')
  assert.deepEqual(lookupResponseToolItem(SESSION_ID, 'main_call_2'), nextMain)
})

test('cache writes follow the request purpose, not tool text or user data', async () => {
  const markerText = 'auto-review session-title timeline-report REVIEW_POLICY'
  const mainItem = toolItem('fc_marker_main', 'marker_main_call', JSON.stringify({ cmd: markerText }))
  const mainRun = await runStream(
    mainOptions({
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: markerText }] },
      ],
    }),
    () => completedToolResponse(mainItem, 'resp_marker_main'),
  )
  assert.equal(finishChunks(mainRun.chunks).at(-1)?.reason?.kind, 'tool-calls')
  assert.deepEqual(lookupResponseToolItem(SESSION_ID, 'marker_main_call'), mainItem)

  const auxItem = toolItem('fc_plain_aux', 'plain_aux_call')
  const auxRun = await runStream(
    auxiliaryOptions('auto-review'),
    () => completedToolResponse(auxItem, 'resp_plain_aux'),
  )
  assert.equal(finishChunks(auxRun.chunks).at(-1)?.reason?.kind, 'tool-calls')
  assert.deepEqual(lookupResponseToolItem(SESSION_ID, 'marker_main_call'), mainItem)
  assert.equal(lookupResponseToolItem(SESSION_ID, 'plain_aux_call'), undefined)
})

test('auxiliary stream failures are still reported and leave the cache untouched', async () => {
  await seedMainToolItem()
  const { chunks } = await runStream(auxiliaryOptions('auto-review'), () => sseResponse([
    { type: 'response.failed', response: { id: 'resp_aux_fail', status: 'failed', error: { code: 'server_error', message: 'auxiliary upstream failed' } } },
  ]))
  const finishes = finishChunks(chunks)
  assert.equal(finishes.length, 1)
  assert.equal(finishes[0].reason?.kind, 'error')
  assert.match(finishes[0].reason?.failure?.message ?? '', /auxiliary upstream failed/)
  assert.equal(lookupResponseToolItem(SESSION_ID, 'main_call_1')?.call_id, 'main_call_1')
})

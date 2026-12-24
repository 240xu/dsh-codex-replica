import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { streamResponses } from '../src/responses-transport.js'

const AUXILIARY_PURPOSES = ['session-title', 'auto-review', 'timeline-report']
const API_KEY_ENV = 'CODEX_REPLICA_AUXILIARY_ISOLATION_KEY'

function sseResponse(events, status = 200) {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } })
}

function incompleteEvents(reason, partialText) {
  const events = [{ type: 'response.created', response: { id: 'r-incomplete', status: 'in_progress', output: [] } }]
  const output = []
  if (partialText !== undefined) {
    const item = {
      id: 'msg_partial',
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: partialText, annotations: [] }],
    }
    events.push({
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...item, status: 'in_progress', content: [] },
    })
    events.push({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: partialText })
    events.push({ type: 'response.output_item.done', output_index: 0, item })
    output.push(item)
  }
  events.push({
    type: 'response.incomplete',
    response: {
      id: 'r-incomplete',
      status: 'incomplete',
      incomplete_details: { reason },
      output,
      usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
    },
  })
  return events
}

function createSession() {
  const appended = []
  const session = {
    id: 'session',
    header: {},
    snapshotEvents() {
      return [{ type: 'step/start', data: { turn: 7, step: 3 } }]
    },
    append(type, data, options) {
      appended.push({ type, data, options })
    },
  }
  return { session, appended }
}

function createCtx(session) {
  return {
    get(service) {
      if (service === 'sessions') {
        return {
          get(id) {
            return String(id) === 'session' ? session : undefined
          },
        }
      }
      return undefined
    },
  }
}

async function runIncomplete({ purpose, reason, partialText }) {
  const { session, appended } = createSession()
  const ctx = createCtx(session)
  const requests = []
  globalThis.fetch = async (url, init) => {
    requests.push({
      url: String(url),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body,
    })
    return sseResponse(incompleteEvents(reason, partialText))
  }
  const chunks = []
  const options = {
    model: 'm',
    sessionId: 'session',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
  }
  if (purpose !== undefined) options.purpose = purpose
  for await (const chunk of streamResponses(ctx, options, {
    baseURL: 'http://mock.invalid/v1',
    apiKeyEnv: API_KEY_ENV,
  })) {
    chunks.push(chunk)
  }
  return { chunks, appended, requests }
}

function expectedFailure(reason) {
  if (reason === 'content_filter') {
    return {
      kind: 'error',
      code: 'TRANSPORT',
      message: 'stream disconnected before completion: Incomplete response returned, reason: content_filter',
    }
  }
  return {
    kind: 'error',
    code: 'PI_AI_ERROR',
    message: `Incomplete response returned, reason: ${reason}`,
  }
}

test('auxiliary content_filter never appends history', async () => {
  const previousKey = process.env[API_KEY_ENV]
  const previousFetch = globalThis.fetch
  process.env[API_KEY_ENV] = 'test-key'
  try {
    const reasons = ['content_filter', 'max_output_tokens']
    const partialVariants = [['with partial output', 'PARTIAL'], ['without partial output', undefined]]
    for (const purpose of AUXILIARY_PURPOSES) {
      for (const reason of reasons) {
        for (const [label, partialText] of partialVariants) {
          const { chunks, appended } = await runIncomplete({ purpose, reason, partialText })
          const context = `${purpose} / ${reason} / ${label}`
          assert.deepEqual(appended, [], `${context}: auxiliary request must not append session history`)
          const finishes = chunks.filter((chunk) => chunk.type === 'finish')
          assert.equal(finishes.length, 1, `${context}: expected exactly one finish chunk`)
          const expected = expectedFailure(reason)
          assert.equal(finishes[0].reason?.kind, expected.kind, `${context}: failure kind`)
          assert.equal(finishes[0].reason?.failure?.code, expected.code, `${context}: failure code`)
          assert.equal(finishes[0].reason?.failure?.message, expected.message, `${context}: failure message`)
        }
      }
    }
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env[API_KEY_ENV]
    else process.env[API_KEY_ENV] = previousKey
  }
})

test('main content_filter still appends partial assistant and guidance history', async () => {
  const previousKey = process.env[API_KEY_ENV]
  const previousFetch = globalThis.fetch
  process.env[API_KEY_ENV] = 'test-key'
  try {
    const { chunks, appended } = await runIncomplete({
      purpose: undefined,
      reason: 'content_filter',
      partialText: 'PARTIAL',
    })
    const types = appended.map((entry) => entry.type)
    assert.deepEqual(types, ['assistant/message', 'user/message'])
    assert.equal(appended[0].data.turn, 7)
    assert.equal(appended[0].data.step, 3)
    assert.equal(appended[0].data.message.content[0].text, 'PARTIAL')
    assert.equal(appended[1].data.source.kind, 'codex-content-filter')
    const finishes = chunks.filter((chunk) => chunk.type === 'finish')
    assert.equal(finishes.length, 1)
    assert.equal(finishes[0].reason?.kind, 'error')
    assert.equal(finishes[0].reason?.failure?.code, 'TRANSPORT')
    assert.equal(
      finishes[0].reason?.failure?.message,
      'stream disconnected before completion: Incomplete response returned, reason: content_filter',
    )
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env[API_KEY_ENV]
    else process.env[API_KEY_ENV] = previousKey
  }
})

test('failed compaction never appends retry history and keeps request, error and ordinary sampling', async () => {
  const previousKey = process.env[API_KEY_ENV]
  const previousFetch = globalThis.fetch
  process.env[API_KEY_ENV] = 'test-key'
  try {
    const reasons = ['content_filter', 'max_output_tokens']
    const partialVariants = [['with partial output', 'PARTIAL'], ['without partial output', undefined]]
    for (const reason of reasons) {
      for (const [label, partialText] of partialVariants) {
        const context = `compaction / ${reason} / ${label}`
        const { chunks, appended, requests } = await runIncomplete({ purpose: 'compaction', reason, partialText })
        assert.deepEqual(appended, [], `${context}: failed compaction must not append session history`)
        assert.equal(requests.length, 1, `${context}: expected exactly one upstream request`)
        const body = requests[0].body
        assert.equal(body.model, 'm', `${context}: request model`)
        assert.equal(body.stream, true, `${context}: request stream flag`)
        assert.equal(body.parallel_tool_calls, false, `${context}: compaction keeps parallel_tool_calls disabled`)
        assert.deepEqual(body.tools, [], `${context}: classic compaction keeps empty tools`)
        assert.equal(
          body.input.some((item) => item.role === 'user' && item.content?.some((part) => part.text === 'go')),
          true,
          `${context}: request keeps user input`,
        )
        const finishes = chunks.filter((chunk) => chunk.type === 'finish')
        assert.equal(finishes.length, 1, `${context}: expected exactly one finish chunk`)
        const expected = expectedFailure(reason)
        assert.equal(finishes[0].reason?.kind, expected.kind, `${context}: failure kind`)
        assert.equal(finishes[0].reason?.failure?.code, expected.code, `${context}: failure code`)
        assert.equal(finishes[0].reason?.failure?.message, expected.message, `${context}: failure message`)
      }
    }
    const sampling = await runIncomplete({ purpose: undefined, reason: 'content_filter', partialText: 'PARTIAL' })
    assert.deepEqual(
      sampling.appended.map((entry) => entry.type),
      ['assistant/message', 'user/message'],
      'ordinary sampling content_filter must still append partial assistant and guidance history',
    )
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env[API_KEY_ENV]
    else process.env[API_KEY_ENV] = previousKey
  }
})

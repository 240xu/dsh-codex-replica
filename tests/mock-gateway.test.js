import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMockGateway } from '../scripts/mock-responses-gateway.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const gatewayScript = join(root, 'scripts', 'mock-responses-gateway.js')
const sdkDriveScript = join(root, 'scripts', 'sdk-drive.js')

const titleBody = {
  model: 'gpt-6.3-astra',
  stream: true,
  input: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Create a concise title for an AI coding-assistant session from the supplied human messages.' }] }],
}

function messageOutput(text, id = 'msg_mock') {
  return [{
    id,
    type: 'message',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [] }],
  }]
}

async function postJson(gateway, body, { headers = {}, path = '/v1/responses' } = {}) {
  return fetch(`${gateway.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

async function outputText(response) {
  const json = await response.json()
  return json.output?.[0]?.content?.[0]?.text
}

function parseSse(text) {
  const frames = []
  let done = false
  for (const block of text.split(/\n\n/)) {
    if (block.trim() === '') continue
    let event
    const dataLines = []
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
    }
    const data = dataLines.join('\n')
    if (data === '[DONE]') {
      done = true
      continue
    }
    if (data.trim() === '') continue
    frames.push({ event, data: JSON.parse(data) })
  }
  return { frames, done }
}

test('mock gateway matches title and sequential fixtures and records requests', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mock-gateway-'))
  const capture = join(dir, 'capture.jsonl')
  const gateway = await startMockGateway({
    captureFile: capture,
    detailed: true,
    fixture: {
      responses: [
        { when: { title: true }, output: messageOutput('Mock title', 'msg_title') },
        { output: messageOutput('ONE', 'msg_one') },
        { output: messageOutput('TWO', 'msg_two') },
      ],
    },
  })
  try {
    const post = async (body) => {
      const response = await postJson(gateway, body)
      assert.equal(response.status, 200)
      return await response.text()
    }
    const first = await post({ model: 'gpt-6.3-astra', stream: true, input: [] })
    assert.match(first, /ONE/)
    const title = await post(titleBody)
    assert.match(title, /Mock title/)
    const third = await post({ model: 'gpt-6.3-astra', stream: true, input: [] })
    assert.match(third, /TWO/)
    assert.equal(gateway.requests.length, 3)
    assert.equal(gateway.requests[1].body.input[0].role, 'developer')
    const lines = (await readFile(capture, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(lines.length, 3)
    assert.equal(lines[1].path, '/v1/responses')
    assert.equal(lines[1].body.input[0].role, 'developer')
    assert.ok(lines[1].headers['content-type'])
  } finally {
    await gateway.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('mock gateway returns fixture exhaustion and records maxRequests rejections', async () => {
  const exhausted = await startMockGateway({
    fixture: { responses: [{ output: [] }] },
  })
  try {
    const first = await postJson(exhausted, { model: 'gpt-5.5', stream: true, input: [] })
    assert.equal(first.status, 200)
    await first.text()
    const second = await postJson(exhausted, { model: 'gpt-5.5', stream: true, input: [] })
    assert.equal(second.status, 500)
    const error = await second.json()
    assert.equal(error.error.code, 'fixture_exhausted')
    const models = await fetch(`${exhausted.url}/v1/models`)
    assert.equal(models.status, 200)
  } finally {
    await exhausted.close()
  }

  const dir = await mkdtemp(join(tmpdir(), 'mock-gateway-max-'))
  const capture = join(dir, 'capture.jsonl')
  const gateway = await startMockGateway({
    captureFile: capture,
    detailed: true,
    fixture: { maxRequests: 1, responses: [{ output: [] }] },
  })
  try {
    const first = await postJson(gateway, { model: 'gpt-5.5', stream: true, input: [] })
    assert.equal(first.status, 200)
    await first.text()
    const second = await postJson(gateway, { model: 'gpt-5.5', stream: true, input: [{ type: 'message', role: 'user', content: [] }] })
    assert.equal(second.status, 429)
    assert.equal((await second.json()).error.code, 'fixture_limit')
    assert.equal(gateway.requests.length, 2)
    assert.equal(gateway.state.requestCount, 1)
    assert.equal(gateway.state.acceptedRequests, 1)
    assert.equal(gateway.state.rejectedRequests, 1)
    assert.equal(gateway.requests[0].accepted, true)
    assert.equal(gateway.requests[1].accepted, false)
    assert.equal(gateway.requests[1].rejection, 'maxRequests')
    assert.equal(gateway.requests[1].status, 429)
    assert.equal(gateway.requests[1].body.input[0].role, 'user')
    const lines = (await readFile(capture, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(lines.length, 2)
    assert.equal(lines[0].accepted, true)
    assert.equal(lines[1].accepted, false)
    assert.equal(lines[1].rejection, 'maxRequests')
    assert.equal(lines[1].body.input[0].role, 'user')
  } finally {
    await gateway.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('mock gateway decodes multi-byte UTF-8 request bodies split across chunks', async () => {
  const gateway = await startMockGateway({
    fixture: { responses: [{ output: messageOutput('你好🙂') }] },
  })
  try {
    const bodyText = JSON.stringify({
      model: 'gpt-5.5',
      stream: false,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '多字节🙂内容' }] }],
    })
    const bodyBuffer = Buffer.from(bodyText, 'utf8')
    const splitAt = bodyBuffer.indexOf(Buffer.from('多', 'utf8')) + 1
    assert.ok(splitAt > 0 && splitAt < bodyBuffer.length)
    const response = await new Promise((resolvePromise, rejectPromise) => {
      const req = httpRequest(`${gateway.url}/v1/responses`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': bodyBuffer.length,
        },
      }, (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => resolvePromise({
          status: res.statusCode,
          text: Buffer.concat(chunks).toString('utf8'),
        }))
      })
      req.on('error', rejectPromise)
      req.write(bodyBuffer.subarray(0, splitAt))
      setTimeout(() => req.end(bodyBuffer.subarray(splitAt)), 10)
    })
    assert.equal(response.status, 200)
    assert.match(response.text, /你好🙂/)
    assert.equal(gateway.requests[0].body.input[0].content[0].text, '多字节🙂内容')
  } finally {
    await gateway.close()
  }
})

test('mock gateway streams spec-compliant SSE events with 0-based sequence numbers', async () => {
  const output = [
    { id: 'rs_1', type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: 'think plan' }], encrypted_content: 'ENC1' },
    { id: 'msg_1', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'Hello', annotations: [] }] },
    { id: 'fc_1', type: 'function_call', status: 'completed', call_id: 'call_fc', name: 'exec_command', arguments: '{"cmd":"echo hi"}' },
    { id: 'ctc_1', type: 'custom_tool_call', status: 'completed', call_id: 'call_ctc', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch' },
    { id: 'tsc_1', type: 'tool_search_call', status: 'completed', call_id: 'call_ts', execution: 'client', arguments: { query: 'spawn_agent' } },
  ]
  const gateway = await startMockGateway({
    fixture: { responses: [{ output }] },
  })
  try {
    const response = await postJson(gateway, { model: 'gpt-5.5', stream: true, input: [] })
    assert.equal(response.status, 200)
    const text = await response.text()
    const { frames, done } = parseSse(text)
    assert.equal(done, true)
    assert.deepEqual(frames.map((frame) => frame.data.sequence_number), frames.map((_, index) => index))
    for (const frame of frames) assert.equal(frame.event, frame.data.type)

    const indexOf = (type, outputIndex) => frames.findIndex((frame) =>
      frame.data.type === type && frame.data.output_index === outputIndex)
    const frameOf = (type, outputIndex) => frames.find((frame) =>
      frame.data.type === type && frame.data.output_index === outputIndex)

    assert.equal(frames[0].data.type, 'response.created')
    assert.equal(frames[0].data.response.status, 'in_progress')
    assert.equal(frames[0].data.response.usage, null)
    assert.deepEqual(frames[0].data.response.output, [])

    // Reasoning summary delta chain.
    assert.ok(indexOf('response.output_item.added', 0) < indexOf('response.reasoning_summary_part.added', 0))
    assert.ok(indexOf('response.reasoning_summary_part.added', 0) < indexOf('response.reasoning_summary_text.delta', 0))
    assert.ok(indexOf('response.reasoning_summary_text.delta', 0) < indexOf('response.reasoning_summary_text.done', 0))
    assert.ok(indexOf('response.reasoning_summary_text.done', 0) < indexOf('response.reasoning_summary_part.done', 0))
    assert.ok(indexOf('response.reasoning_summary_part.done', 0) < indexOf('response.output_item.done', 0))
    const reasoningAdded = frameOf('response.output_item.added', 0).data.item
    assert.equal(reasoningAdded.type, 'reasoning')
    assert.equal(reasoningAdded.status, 'in_progress')
    assert.deepEqual(reasoningAdded.summary, [])
    assert.equal(frameOf('response.reasoning_summary_part.added', 0).data.part.text, '')
    assert.equal(frameOf('response.reasoning_summary_text.delta', 0).data.delta, 'think plan')
    assert.equal(frameOf('response.reasoning_summary_text.done', 0).data.text, 'think plan')
    assert.deepEqual(frameOf('response.reasoning_summary_part.done', 0).data.part, { type: 'summary_text', text: 'think plan' })
    assert.deepEqual(frameOf('response.output_item.done', 0).data.item, output[0])

    // Message content delta chain.
    assert.ok(indexOf('response.output_item.added', 1) < indexOf('response.content_part.added', 1))
    assert.ok(indexOf('response.content_part.added', 1) < indexOf('response.output_text.delta', 1))
    assert.ok(indexOf('response.output_text.delta', 1) < indexOf('response.output_text.done', 1))
    assert.ok(indexOf('response.output_text.done', 1) < indexOf('response.content_part.done', 1))
    assert.ok(indexOf('response.content_part.done', 1) < indexOf('response.output_item.done', 1))
    const messageAdded = frameOf('response.output_item.added', 1).data.item
    assert.equal(messageAdded.status, 'in_progress')
    assert.deepEqual(messageAdded.content, [])
    assert.equal(frameOf('response.output_text.delta', 1).data.delta, 'Hello')
    assert.equal(frameOf('response.output_text.done', 1).data.text, 'Hello')
    assert.equal(frameOf('response.content_part.done', 1).data.part.text, 'Hello')
    assert.deepEqual(frameOf('response.output_item.done', 1).data.item, output[1])

    // Function call: added(empty) -> arguments delta -> done(full).
    assert.ok(indexOf('response.output_item.added', 2) < indexOf('response.function_call_arguments.delta', 2))
    assert.ok(indexOf('response.function_call_arguments.delta', 2) < indexOf('response.output_item.done', 2))
    assert.equal(frameOf('response.output_item.added', 2).data.item.arguments, '')
    assert.equal(frameOf('response.output_item.added', 2).data.item.status, 'in_progress')
    assert.equal(frameOf('response.function_call_arguments.delta', 2).data.delta, '{"cmd":"echo hi"}')
    assert.deepEqual(frameOf('response.output_item.done', 2).data.item, output[2])

    // Custom tool call: added(empty) -> input delta -> done(full).
    assert.ok(indexOf('response.output_item.added', 3) < indexOf('response.custom_tool_call_input.delta', 3))
    assert.ok(indexOf('response.custom_tool_call_input.delta', 3) < indexOf('response.output_item.done', 3))
    assert.equal(frameOf('response.output_item.added', 3).data.item.input, '')
    assert.equal(frameOf('response.custom_tool_call_input.delta', 3).data.delta, '*** Begin Patch\n*** End Patch')
    assert.deepEqual(frameOf('response.output_item.done', 3).data.item, output[3])

    // Tool search call: added(empty args) -> arguments delta -> done(full item).
    assert.ok(indexOf('response.output_item.added', 4) < indexOf('response.function_call_arguments.delta', 4))
    assert.ok(indexOf('response.function_call_arguments.delta', 4) < indexOf('response.output_item.done', 4))
    assert.deepEqual(frameOf('response.output_item.added', 4).data.item.arguments, {})
    assert.equal(frameOf('response.output_item.added', 4).data.item.status, 'in_progress')
    assert.equal(frameOf('response.function_call_arguments.delta', 4).data.delta, '{"query":"spawn_agent"}')
    assert.deepEqual(frameOf('response.output_item.done', 4).data.item, output[4])

    const last = frames.at(-1)
    assert.equal(last.data.type, 'response.completed')
    assert.equal(last.data.response.status, 'completed')
    assert.deepEqual(last.data.response.output, output)
    assert.equal(last.data.response.usage.total_tokens, 12)
  } finally {
    await gateway.close()
  }
})

test('mock gateway failed responses stream response.failed without fabricated usage', async () => {
  const gateway = await startMockGateway({
    fixture: {
      responses: [
        { status: 'failed', error: { code: 'server_error', message: 'boom' } },
        { status: 'failed', error: { code: 'rate_limit_exceeded', message: 'slow down' } },
      ],
    },
  })
  try {
    const streamed = await postJson(gateway, { model: 'gpt-5.5', stream: true, input: [] })
    assert.equal(streamed.status, 200)
    const { frames, done } = parseSse(await streamed.text())
    assert.equal(done, true)
    assert.deepEqual(frames.map((frame) => frame.data.type), ['response.created', 'response.failed'])
    assert.deepEqual(frames.map((frame) => frame.data.sequence_number), [0, 1])
    assert.equal(frames[0].data.response.usage, null)
    assert.equal(frames[1].data.response.status, 'failed')
    assert.equal(frames[1].data.response.usage, null)
    assert.deepEqual(frames[1].data.response.error, { code: 'server_error', message: 'boom' })

    const nonStream = await postJson(gateway, { model: 'gpt-5.5', stream: false, input: [] })
    assert.equal(nonStream.status, 500)
    assert.deepEqual((await nonStream.json()).error, { code: 'rate_limit_exceeded', message: 'slow down' })
  } finally {
    await gateway.close()
  }
})

test('mock gateway supports custom SSE, explicit done options and non-stream responses', async () => {
  const gateway = await startMockGateway({
    fixture: {
      done: false,
      responses: [
        {
          sse: [
            { type: 'response.created', response: { id: 'custom_1', status: 'in_progress', output: [], usage: null } },
            { type: 'response.output_item.done', output_index: 0, item: { id: 'm1', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'CUSTOM-SSE', annotations: [] }] } },
            { type: 'response.completed', response: { id: 'custom_1', status: 'completed', output: [], usage: null } },
          ],
        },
        {
          sse: [
            { type: 'response.created', sequence_number: 5, response: { id: 'custom_2', status: 'in_progress', output: [], usage: null } },
            { type: 'response.completed', response: { id: 'custom_2', status: 'completed', output: [], usage: null } },
          ],
          done: true,
        },
        { output: messageOutput('NONSTREAM') },
        { status: 'failed', error: { code: 'server_error', message: 'failed-non-stream' } },
        { sse: [{ type: 'response.completed', response: { id: 'sse_only', status: 'completed', output: [], usage: null } }] },
      ],
    },
  })
  try {
    const customFirst = await postJson(gateway, { model: 'gpt-5.5', stream: true, input: [] })
    const firstParsed = parseSse(await customFirst.text())
    assert.deepEqual(firstParsed.frames.map((frame) => frame.data.type), ['response.created', 'response.output_item.done', 'response.completed'])
    assert.deepEqual(firstParsed.frames.map((frame) => frame.data.sequence_number), [0, 1, 2])
    assert.equal(firstParsed.done, false)

    const customSecond = await postJson(gateway, { model: 'gpt-5.5', stream: true, input: [] })
    const secondParsed = parseSse(await customSecond.text())
    assert.deepEqual(secondParsed.frames.map((frame) => frame.data.sequence_number), [5, 6])
    assert.equal(secondParsed.done, true)

    const nonStream = await postJson(gateway, { model: 'gpt-5.5', stream: false, input: [] })
    assert.equal(nonStream.status, 200)
    assert.match(nonStream.headers.get('content-type'), /application\/json/)
    const nonStreamBody = await nonStream.json()
    assert.equal(nonStreamBody.status, 'completed')
    assert.equal(nonStreamBody.output[0].content[0].text, 'NONSTREAM')
    assert.equal(nonStreamBody.usage.total_tokens, 12)

    const failedNonStream = await postJson(gateway, { model: 'gpt-5.5', stream: false, input: [] })
    assert.equal(failedNonStream.status, 500)
    assert.equal((await failedNonStream.json()).error.message, 'failed-non-stream')

    const sseNonStream = await postJson(gateway, { model: 'gpt-5.5', stream: false, input: [] })
    assert.equal(sseNonStream.status, 400)
    assert.match((await sseNonStream.json()).error.message, /requires stream:true/)
  } finally {
    await gateway.close()
  }

  const generated = await startMockGateway({
    fixture: {
      done: false,
      responses: [
        { output: messageOutput('NO-DONE-BY-DEFAULT') },
        { output: messageOutput('ENTRY-DONE-TRUE'), done: true },
      ],
    },
  })
  try {
    const first = parseSse(await (await postJson(generated, { model: 'gpt-5.5', stream: true, input: [] })).text())
    assert.equal(first.done, false)
    const second = parseSse(await (await postJson(generated, { model: 'gpt-5.5', stream: true, input: [] })).text())
    assert.equal(second.done, true)
  } finally {
    await generated.close()
  }

  const optionNoDone = await startMockGateway({
    sseDone: false,
    fixture: { responses: [{ output: messageOutput('OPTION-NO-DONE') }] },
  })
  try {
    const response = await postJson(optionNoDone, { model: 'gpt-5.5', stream: true, input: [] })
    const text = await response.text()
    assert.match(text, /OPTION-NO-DONE/)
    assert.equal(text.includes('data: [DONE]'), false)
  } finally {
    await optionNoDone.close()
  }
})

test('fixture placeholders resolve values from prior function_call_output items', async () => {
  const gateway = await startMockGateway({
    fixture: {
      maxRequests: 4,
      responses: [
        {
          output: [{
            id: 'fc_dynamic_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_1',
            name: 'spawn_agent', namespace: 'multi_agent_v1', arguments: '{}',
          }],
        },
        {
          when: { contains: 'call_spawn_1' },
          output: [{
            id: 'fc_dynamic_2', type: 'function_call', status: 'completed', call_id: 'call_wait_1',
            name: 'wait_agent', namespace: 'multi_agent_v1',
            arguments: '{"targets":["{{call_output:call_spawn_1:agent_id}}"],"timeout_ms":30000}',
          }],
        },
      ],
    },
  })
  try {
    const first = await postJson(gateway, { model: 'gpt-5.5', stream: false, input: [] })
    assert.equal(first.status, 200)
    const second = await postJson(gateway, {
      model: 'gpt-5.5',
      stream: false,
      input: [{ type: 'function_call_output', call_id: 'call_spawn_1', output: '{"agent_id":"agent-xyz"}' }],
    })
    assert.equal(second.status, 200)
    const json = await second.json()
    assert.equal(json.output[0].arguments, '{"targets":["agent-xyz"],"timeout_ms":30000}')
    const missing = await postJson(gateway, { model: 'gpt-5.5', stream: false, input: [] })
    assert.equal(missing.status, 500)
  } finally {
    await gateway.close()
  }
})

test('when contains/notContains match raw string values with newlines quotes and backslashes', async () => {
  const gateway = await startMockGateway({
    fixture: {
      responses: [
        { when: { contains: ['alpha\nbeta'] }, output: messageOutput('NEWLINE') },
        { when: { contains: ['say "quoted"'] }, output: messageOutput('QUOTED') },
        { when: { contains: ['C:\\data\\file.txt'] }, output: messageOutput('BACKSLASH') },
        { when: { contains: ['"role":"user"'] }, output: messageOutput('SERIALIZED') },
      ],
    },
  })
  const rawText = 'alpha\nbeta\nsay "quoted"\nC:\\data\\file.txt'
  const bodyWith = (text) => ({
    model: 'gpt-5.5',
    stream: false,
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }],
  })
  try {
    for (const expected of ['NEWLINE', 'QUOTED', 'BACKSLASH', 'SERIALIZED']) {
      const response = await postJson(gateway, bodyWith(rawText))
      assert.equal(response.status, 200)
      assert.equal(await outputText(response), expected)
    }
  } finally {
    await gateway.close()
  }

  const notContains = await startMockGateway({
    fixture: {
      responses: [
        { when: { notContains: ['blocked\nword'] }, output: messageOutput('NOT-BLOCKED') },
      ],
    },
  })
  try {
    const blocked = await postJson(notContains, {
      model: 'gpt-5.5',
      stream: false,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'blocked\nword' }] }],
    })
    assert.equal(blocked.status, 500)
    assert.equal((await blocked.json()).error.code, 'fixture_exhausted')
    const clean = await postJson(notContains, {
      model: 'gpt-5.5',
      stream: false,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'C:\\safe\\path' }] }],
    })
    assert.equal(clean.status, 200)
    assert.equal(await outputText(clean), 'NOT-BLOCKED')
  } finally {
    await notContains.close()
  }
})

test('when predicates match title model hasTools and when:null preserves sequential order', async () => {
  const gateway = await startMockGateway({
    fixture: {
      responses: [
        { when: { title: false }, output: messageOutput('NOT-TITLE') },
        { when: { title: true }, output: messageOutput('TITLE') },
        { when: { model: 'gpt-6.3-astra', hasTools: true }, output: messageOutput('MODEL-TOOLS') },
        { when: { model: 'gpt-5.5', hasTools: false }, output: messageOutput('NO-TOOLS') },
        { when: { model: 'other' }, output: messageOutput('OTHER') },
      ],
    },
  })
  try {
    const notTitle = await postJson(gateway, { model: 'gpt-5.5', stream: false, input: [] })
    assert.equal(await outputText(notTitle), 'NOT-TITLE')
    const title = await postJson(gateway, { ...titleBody, stream: false })
    assert.equal(title.status, 200)
    assert.equal(await outputText(title), 'TITLE')
    const noTools = await postJson(gateway, { model: 'gpt-5.5', stream: false, input: [] })
    assert.equal(await outputText(noTools), 'NO-TOOLS')
    const modelTools = await postJson(gateway, { model: 'gpt-6.3-astra', stream: false, input: [], tools: [{ type: 'function', name: 'x' }] })
    assert.equal(await outputText(modelTools), 'MODEL-TOOLS')
    const other = await postJson(gateway, { model: 'other', stream: false, input: [] })
    assert.equal(await outputText(other), 'OTHER')
  } finally {
    await gateway.close()
  }

  const sequential = await startMockGateway({
    fixture: {
      responses: [
        { when: { model: 'never-match' }, output: messageOutput('SKIP') },
        { when: null, output: messageOutput('NULL-SEQ-1') },
        { when: null, output: messageOutput('NULL-SEQ-2') },
      ],
    },
  })
  try {
    const first = await postJson(sequential, { model: 'gpt-5.5', stream: false, input: [] })
    assert.equal(await outputText(first), 'NULL-SEQ-1')
    const second = await postJson(sequential, { model: 'gpt-5.5', stream: false, input: [] })
    assert.equal(await outputText(second), 'NULL-SEQ-2')
  } finally {
    await sequential.close()
  }
})

test('mock gateway resolves toolOutputRegex captures into fixture templates', async () => {
  const gateway = await startMockGateway({
    fixture: {
      responses: [
        {
          when: { toolOutputRegex: 'Process running with session ID (\\d+)' },
          output: [{
            id: 'fc_dynamic',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_dynamic',
            name: 'write_stdin',
            arguments: '{"session_id":{{match.1}},"chars":"hello\\n","yield_time_ms":500}',
          }],
        },
      ],
    },
  })
  try {
    const response = await postJson(gateway, {
      model: 'gpt-5.5',
      stream: false,
      input: [
        { type: 'function_call', call_id: 'call_exec', name: 'exec_command', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_exec', output: 'Chunk ID: abcdef\nWall time: 0.3000 seconds\nProcess running with session ID 12345\nOriginal token count: 0\nOutput:\n' },
      ],
    })
    assert.equal(response.status, 200)
    const json = await response.json()
    assert.equal(json.output[0].arguments, '{"session_id":12345,"chars":"hello\\n","yield_time_ms":500}')
  } finally {
    await gateway.close()
  }
})

test('mock gateway validates fixture structure predicates and option types', async () => {
  const invalidFixtures = [
    null,
    { responses: 'not-an-array' },
    { responses: [], maxRequests: -1 },
    { responses: [], maxRequests: 1.5 },
    { responses: [], done: 'yes' },
    { responses: [], extra: true },
    { responses: [null] },
    { responses: [{}], when: true },
    { responses: [{ when: true }] },
    { responses: [{ when: { unknown: true } }] },
    { responses: [{ when: { title: 'yes' } }] },
    { responses: [{ when: { hasTools: 1 } }] },
    { responses: [{ when: { model: 42 } }] },
    { responses: [{ when: { contains: 42 } }] },
    { responses: [{ when: { contains: ['ok', 42] } }] },
    { responses: [{ when: { notContains: { needle: 'x' } } }] },
    { responses: [{ foo: true }] },
    { responses: [{ done: 'no' }] },
    { responses: [{ status: 500 }] },
    { responses: [{ error: 'boom' }] },
    { responses: [{ error: { code: 1 } }] },
    { responses: [{ usage: 'bad' }] },
    { responses: [{ output: 'bad' }] },
    { responses: [{ output: [null] }] },
    { responses: [{ output: [{}] }] },
    { responses: [{ output: [{ type: 'function_call', arguments: 1 }] }] },
    { responses: [{ output: [{ type: 'custom_tool_call', input: 1 }] }] },
    { responses: [{ output: [{ type: 'tool_search_call', arguments: 1 }] }] },
    { responses: [{ output: [{ type: 'message', content: 'bad' }] }] },
    { responses: [{ sse: 'bad' }] },
    { responses: [{ sse: [null] }] },
    { responses: [{ sse: [{}] }] },
    { responses: [{ sse: [{ type: 'response.created', sequence_number: -1 }] }] },
  ]
  for (const fixture of invalidFixtures) {
    await assert.rejects(() => startMockGateway({ fixture }), /invalid fixture/)
  }

  const invalidOptions = [
    [{ detailed: 'yes' }, /detailed/],
    [{ sseDone: 1 }, /sseDone/],
    [{ captureFile: 5 }, /captureFile/],
    [{ host: 5 }, /host/],
    [{ port: 70000 }, /port/],
    [{ port: 1.5 }, /port/],
    [{ maxRequests: -1 }, /maxRequests/],
    [{ maxRequests: '2' }, /maxRequests/],
    [{ closeTimeoutMs: -1 }, /closeTimeoutMs/],
    [null, /options/],
  ]
  for (const [options, pattern] of invalidOptions) {
    await assert.rejects(() => startMockGateway(options), pattern)
  }
})

test('mock gateway redacts detailed capture headers and tightens existing capture permissions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mock-gateway-capture-'))
  const capture = join(dir, 'capture.jsonl')
  try {
    await writeFile(capture, '', 'utf8')
    await chmod(capture, 0o644)
    const gateway = await startMockGateway({
      captureFile: capture,
      detailed: true,
      fixture: { responses: [{ output: messageOutput('CAPTURED') }] },
    })
    try {
      const response = await postJson(gateway, { model: 'gpt-5.5', stream: false, input: [] }, {
        headers: {
          authorization: 'Bearer secret-token',
          cookie: 'sid=secret-cookie',
          'x-api-key': 'secret-api-key',
          'x-custom': 'visible',
        },
      })
      assert.equal(response.status, 200)
      assert.equal((await stat(capture)).mode & 0o777, 0o600)
      const lines = (await readFile(capture, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
      assert.equal(lines.length, 1)
      assert.equal(lines[0].headers.authorization, '[REDACTED]')
      assert.equal(lines[0].headers.cookie, '[REDACTED]')
      assert.equal(lines[0].headers['x-api-key'], '[REDACTED]')
      assert.equal(lines[0].headers['x-custom'], 'visible')
      assert.equal(lines[0].headers['content-type'], 'application/json')
      assert.equal(gateway.requests[0].headers.authorization, 'Bearer secret-token')
    } finally {
      await gateway.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('mock gateway catches capture write failures and keeps serving', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mock-gateway-capture-error-'))
  try {
    const blocker = join(dir, 'blocker')
    await writeFile(blocker, 'not a directory', 'utf8')
    const gateway = await startMockGateway({
      captureFile: join(blocker, 'capture.jsonl'),
      fixture: { responses: [{ output: [] }, { output: [] }] },
    })
    try {
      const first = await postJson(gateway, { model: 'gpt-5.5', stream: false, input: [] })
      assert.equal(first.status, 500)
      assert.equal((await first.json()).error.code, 'mock_gateway_error')
      const second = await postJson(gateway, { model: 'gpt-5.5', stream: false, input: [] })
      assert.equal(second.status, 500)
      assert.equal((await second.json()).error.code, 'mock_gateway_error')
      const models = await fetch(`${gateway.url}/v1/models`)
      assert.equal(models.status, 200)
    } finally {
      await gateway.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('mock gateway close does not hang on half-open or idle connections', async () => {
  const gateway = await startMockGateway({
    closeTimeoutMs: 50,
    fixture: { responses: [{ output: [] }] },
  })
  const halfOpen = connect(gateway.port, '127.0.0.1')
  const idle = connect(gateway.port, '127.0.0.1')
  try {
    await Promise.all([
      new Promise((resolvePromise, rejectPromise) => {
        halfOpen.once('connect', resolvePromise)
        halfOpen.once('error', rejectPromise)
      }),
      new Promise((resolvePromise, rejectPromise) => {
        idle.once('connect', resolvePromise)
        idle.once('error', rejectPromise)
      }),
    ])
    halfOpen.on('error', () => {})
    idle.on('error', () => {})
    halfOpen.write('POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"model":')
    idle.write('GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n')
    idle.on('data', () => {})
    const halfOpenClosed = new Promise((resolvePromise) => halfOpen.once('close', resolvePromise))
    const idleClosed = new Promise((resolvePromise) => idle.once('close', resolvePromise))
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20))
    const started = Date.now()
    await gateway.close()
    const elapsed = Date.now() - started
    assert.ok(elapsed < 2000, `gateway.close() took ${elapsed}ms`)
    await Promise.race([
      Promise.all([halfOpenClosed, idleClosed]),
      new Promise((_, rejectPromise) => setTimeout(() => rejectPromise(new Error('client sockets did not close')), 1000)),
    ])
    await gateway.close()
    assert.equal(halfOpen.destroyed, true)
    assert.equal(idle.destroyed, true)
  } finally {
    halfOpen.destroy()
    idle.destroy()
  }
})

test('mock gateway CLI validates arguments and serves fixtures with --no-done', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mock-gateway-cli-'))
  let child
  try {
    const invalidCases = [
      ['--unknown'],
      ['--port'],
      ['--port', '-1'],
      ['--port', '70000'],
      ['--max-requests', '0'],
      ['--max-requests', 'abc'],
      ['--fixture'],
      ['--fixture', join(dir, 'missing.json')],
      ['extra-positional'],
    ]
    for (const args of invalidCases) {
      const result = spawnSync(process.execPath, [gatewayScript, ...args], {
        encoding: 'utf8',
        timeout: 5000,
      })
      assert.notEqual(result.status, 0, `expected ${JSON.stringify(args)} to fail`)
      assert.match(result.stderr, /mock-responses-gateway:/)
    }

    const fixturePath = join(dir, 'fixture.json')
    const capture = join(dir, 'cli-capture.jsonl')
    await writeFile(fixturePath, JSON.stringify({ responses: [{ output: messageOutput('CLI-OK') }] }), 'utf8')
    child = spawn(process.execPath, [
      gatewayScript,
      '--port', '0',
      '--fixture', fixturePath,
      '--capture', capture,
      '--no-done',
    ], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    const url = await new Promise((resolvePromise, rejectPromise) => {
      let stdout = ''
      let stderr = ''
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        rejectPromise(new Error(`CLI did not start: stdout=${stdout} stderr=${stderr}`))
      }, 5000)
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fn(value)
      }
      child.stdout.on('data', (chunk) => {
        stdout += chunk
        const match = stdout.match(/mock-responses-gateway listening on (http:\/\/[^\s]+)/)
        if (match) finish(resolvePromise, match[1])
      })
      child.stderr.on('data', (chunk) => { stderr += chunk })
      child.once('error', (error) => finish(rejectPromise, error))
      child.once('exit', (code) => finish(rejectPromise, new Error(`CLI exited ${code}: ${stderr}`)))
    })
    const models = await fetch(`${url}/v1/models`)
    assert.equal(models.status, 200)
    const response = await postJson({ url }, { model: 'gpt-5.5', stream: true, input: [] })
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.match(text, /CLI-OK/)
    assert.equal(text.includes('data: [DONE]'), false)
    assert.equal((await stat(capture)).mode & 0o777, 0o600)
  } finally {
    if (child !== undefined && child.exitCode === null) {
      child.kill('SIGTERM')
      await Promise.race([
        new Promise((resolvePromise) => child.once('close', resolvePromise)),
        new Promise((resolvePromise) => setTimeout(resolvePromise, 1000)),
      ])
      if (child.exitCode === null) child.kill('SIGKILL')
    }
    await rm(dir, { recursive: true, force: true })
  }
})

async function writeFakeDsh(dir, source) {
  const binDir = join(dir, 'bin')
  await mkdir(binDir, { recursive: true })
  const scriptPath = join(dir, 'fake-dsh.mjs')
  const wrapperPath = join(binDir, 'dsh')
  await writeFile(scriptPath, source, 'utf8')
  await writeFile(wrapperPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`, 'utf8')
  await chmod(wrapperPath, 0o755)
  return binDir
}

function runSdkDriveWithFake(args, env, cwd) {
  return new Promise((resolvePromise) => {
    const started = Date.now()
    const child = spawn(process.execPath, [sdkDriveScript, ...args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
    }, 8000)
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      resolvePromise({ code, signal, stdout, stderr, elapsed: Date.now() - started, timedOut: Date.now() - started >= 7900 })
    })
  })
}

async function waitForProcessGone(pid) {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if (error?.code === 'ESRCH') return true
      throw error
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25))
  }
  return false
}

test('sdk-drive rejects pending requests promptly when dsh exits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sdk-drive-exit-'))
  try {
    const binDir = await writeFakeDsh(dir, 'process.stdin.once("data", () => process.exit(7))\n')
    const env = {
      PATH: `${binDir}:${process.env.PATH}`,
      HOME: dir,
      TMPDIR: dir,
      CODEX_SDK_PROFILE: 'codesdk',
      CODEX_SDK_CWD: dir,
      CODEX_SDK_TIMEOUT_MS: '5000',
      CODEX_SDK_SETTLE_MS: '0',
    }
    const result = await runSdkDriveWithFake(['work'], env, dir)
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 1)
    assert.ok(result.elapsed < 3000, `sdk-drive took ${result.elapsed}ms`)
    assert.match(result.stderr, /sdk-drive failed/)
    assert.match(result.stderr, /dsh exited before completing request/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('sdk-drive escalates shutdown to SIGKILL when dsh ignores SIGTERM', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sdk-drive-kill-'))
  try {
    const pidFile = join(dir, 'child.pid')
    const binDir = await writeFakeDsh(dir, `
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
writeFileSync(process.env.FAKE_PID_FILE, String(process.pid))
process.on('SIGTERM', () => {})
const rl = createInterface({ input: process.stdin })
const respond = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
rl.on('line', (line) => {
  let frame
  try { frame = JSON.parse(line) } catch { return }
  if (frame.method === 'initialize') respond({ id: frame.id, result: {} })
  else if (frame.method === 'session/query') respond({ id: frame.id, result: { messageId: 'm1' } })
  else if (frame.method === 'session/wait') respond({ id: frame.id, result: {} })
})
setInterval(() => {}, 1000)
`)
    const env = {
      PATH: `${binDir}:${process.env.PATH}`,
      HOME: dir,
      TMPDIR: dir,
      FAKE_PID_FILE: pidFile,
      CODEX_SDK_PROFILE: 'codesdk',
      CODEX_SDK_CWD: dir,
      CODEX_SDK_TIMEOUT_MS: '8000',
      CODEX_SDK_SHUTDOWN_TIMEOUT_MS: '100',
      CODEX_SDK_EXIT_GRACE_MS: '100',
      CODEX_SDK_TERM_GRACE_MS: '100',
      CODEX_SDK_KILL_GRACE_MS: '1000',
      CODEX_SDK_SETTLE_MS: '0',
    }
    const result = await runSdkDriveWithFake(['Reply with exactly OK.'], env, dir)
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 0, result.stderr)
    assert.ok(result.elapsed < 4000, `sdk-drive took ${result.elapsed}ms`)
    const pid = Number((await readFile(pidFile, 'utf8')).trim())
    assert.ok(Number.isInteger(pid) && pid > 0)
    assert.equal(await waitForProcessGone(pid), true, `fake dsh pid ${pid} is still alive`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('sdk-drive can disable or script async user-question auto answers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sdk-drive-questions-'))
  try {
    const replyFile = join(dir, 'replies.jsonl')
    const binDir = await writeFakeDsh(dir, `
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const respond = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
rl.on('line', (line) => {
  let frame
  try { frame = JSON.parse(line) } catch { return }
  if (frame.id === 900) {
    appendFileSync(process.env.REPLY_FILE, JSON.stringify(frame) + '\\n')
    return
  }
  if (frame.method === 'initialize') respond({ id: frame.id, result: {} })
  else if (frame.method === 'session/query') {
    respond({ id: frame.id, result: { messageId: 'm1' } })
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 900, method: 'user-question/ask', params: { questions: [{ id: 'q1', title: 'Pick?', options: [{ label: 'A' }, { label: 'B' }] }] } }) + '\\n')
  } else if (frame.method === 'session/wait' || frame.method === 'shutdown') respond({ id: frame.id, result: {} })
})
`)
    const baseEnv = {
      PATH: `${binDir}:${process.env.PATH}`,
      HOME: dir,
      TMPDIR: dir,
      REPLY_FILE: replyFile,
      CODEX_SDK_PROFILE: 'codesdk',
      CODEX_SDK_CWD: dir,
      CODEX_SDK_TIMEOUT_MS: '5000',
      CODEX_SDK_SETTLE_MS: '0',
    }
    const pending = await runSdkDriveWithFake(['work'], { ...baseEnv, CODEX_SDK_AUTO_ANSWER_QUESTIONS: 'none' }, dir)
    assert.equal(pending.code, 0, pending.stderr)
    let replies = ''
    try { replies = await readFile(replyFile, 'utf8') } catch { replies = '' }
    assert.equal(replies.trim(), '')
    const scripted = await runSdkDriveWithFake(['work'], {
      ...baseEnv,
      CODEX_SDK_AUTO_ANSWER_QUESTIONS: 'script',
      CODEX_SDK_QUESTION_ANSWERS: JSON.stringify({ q1: ['B'] }),
    }, dir)
    assert.equal(scripted.code, 0, scripted.stderr)
    const frames = (await readFile(replyFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.deepEqual(frames.at(-1).result, { answers: [{ id: 'q1', selected: ['B'] }] })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('sdk-drive delays scripted async question answers when configured', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sdk-drive-question-delay-'))
  try {
    const logFile = join(dir, 'events.jsonl')
    const binDir = await writeFakeDsh(dir, String.raw`
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const respond = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
let waitFrame
let replied = false
const maybeFinish = () => {
  if (replied && waitFrame !== undefined) {
    const frame = waitFrame
    waitFrame = undefined
    respond({ id: frame.id, result: {} })
  }
}
rl.on('line', (line) => {
  let frame
  try { frame = JSON.parse(line) } catch { return }
  if (frame.id === 900) {
    appendFileSync(process.env.LOG_FILE, JSON.stringify({ type: 'reply', time: Date.now(), frame }) + '\n')
    replied = true
    maybeFinish()
    return
  }
  if (frame.method === 'initialize') respond({ id: frame.id, result: {} })
  else if (frame.method === 'session/query') {
    respond({ id: frame.id, result: { messageId: 'm1' } })
    appendFileSync(process.env.LOG_FILE, JSON.stringify({ type: 'ask', time: Date.now() }) + '\n')
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 900, method: 'user-question/ask', params: { questions: [{ id: 'q1', title: 'Pick?', options: [{ label: 'A' }, { label: 'B' }] }] } }) + '\n')
  } else if (frame.method === 'session/wait') {
    waitFrame = frame
    maybeFinish()
    setTimeout(() => { if (waitFrame === frame) { waitFrame = undefined; respond({ id: frame.id, result: {} }) } }, 2000).unref?.()
  } else if (frame.method === 'shutdown') respond({ id: frame.id, result: {} })
})
`)
    const env = {
      PATH: `${binDir}:${process.env.PATH}`,
      HOME: dir,
      TMPDIR: dir,
      LOG_FILE: logFile,
      CODEX_SDK_PROFILE: 'codesdk',
      CODEX_SDK_CWD: dir,
      CODEX_SDK_TIMEOUT_MS: '5000',
      CODEX_SDK_SETTLE_MS: '0',
      CODEX_SDK_AUTO_ANSWER_QUESTIONS: 'script',
      CODEX_SDK_QUESTION_ANSWERS: JSON.stringify({ q1: ['B'] }),
      CODEX_SDK_AUTO_ANSWER_DELAY_MS: '120',
    }
    const result = await runSdkDriveWithFake(['work'], env, dir)
    assert.equal(result.code, 0, result.stderr)
    const entries = (await readFile(logFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    const ask = entries.find((entry) => entry.type === 'ask')
    const reply = entries.find((entry) => entry.type === 'reply')
    assert.ok(ask !== undefined && reply !== undefined)
    assert.ok(reply.time - ask.time >= 80, `answer arrived after ${reply.time - ask.time}ms`)
    assert.deepEqual(reply.frame.result, { answers: [{ id: 'q1', selected: ['B'] }] })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('sdk-drive reports turn errors with official ERROR text, usage and exit code', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sdk-drive-turn-error-'))
  try {
    const binDir = await writeFakeDsh(dir, `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const respond = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
const event = (e) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session.event', params: { event: e } }) + '\\n')
rl.on('line', (line) => {
  let frame
  try { frame = JSON.parse(line) } catch { return }
  if (frame.method === 'initialize') respond({ id: frame.id, result: {} })
  else if (frame.method === 'session/query') {
    respond({ id: frame.id, result: { messageId: 'm1' } })
    event({ seq: 1, type: 'assistant/message', data: { usage: { inputTokens: 10, outputTokens: 2 }, message: { role: 'assistant', content: [{ type: 'text', text: 'PARTIAL' }] } } })
    event({ seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: 'Incomplete response returned, reason: max_output_tokens', code: 'PI_AI_ERROR' } } } })
  } else if (frame.method === 'session/wait' || frame.method === 'shutdown') respond({ id: frame.id, result: {} })
})
`)
    const env = {
      PATH: `${binDir}:${process.env.PATH}`,
      HOME: dir,
      TMPDIR: dir,
      CODEX_SDK_PROFILE: 'codesdk',
      CODEX_SDK_CWD: dir,
      CODEX_SDK_TIMEOUT_MS: '5000',
      CODEX_SDK_SETTLE_MS: '0',
    }
    const result = await runSdkDriveWithFake(['work'], env, dir)
    assert.equal(result.code, 1, result.stderr)
    assert.match(result.stderr, /^ERROR: Incomplete response returned, reason: max_output_tokens$/m)
    assert.match(result.stdout, /^tokens used\n12$/m)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('sdk-drive overall timeout SIGKILLs the process group and exits 124', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sdk-drive-timeout-'))
  try {
    const pidFile = join(dir, 'child.pid')
    const binDir = await writeFakeDsh(dir, `
import { writeFileSync } from 'node:fs'
writeFileSync(process.env.FAKE_PID_FILE, String(process.pid))
process.on('SIGTERM', () => {})
process.stdin.resume()
setInterval(() => {}, 1000)
`)
    const env = {
      PATH: `${binDir}:${process.env.PATH}`,
      HOME: dir,
      TMPDIR: dir,
      FAKE_PID_FILE: pidFile,
      CODEX_SDK_PROFILE: 'codesdk',
      CODEX_SDK_CWD: dir,
      CODEX_SDK_TIMEOUT_MS: '1500',
      CODEX_SDK_SETTLE_MS: '0',
    }
    const result = await runSdkDriveWithFake(['work'], env, dir)
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 124)
    assert.ok(result.elapsed < 6000, `sdk-drive took ${result.elapsed}ms`)
    assert.match(result.stderr, /sdk-drive timed out/)
    const pid = Number((await readFile(pidFile, 'utf8')).trim())
    assert.ok(Number.isInteger(pid) && pid > 0)
    assert.equal(await waitForProcessGone(pid), true, `fake dsh pid ${pid} is still alive`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

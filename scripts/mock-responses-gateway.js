#!/usr/bin/env node
// Deterministic local Responses gateway for Codex Replica tests and golden
// capture. It records incoming requests, matches fixture entries by predicate
// (or sequentially), and streams scripted Responses events.
//
// Fixture shape:
//   {
//     "maxRequests": 20,
//     "responses": [
//       { "when": { "title": true }, "output": [ ... ] },
//       { "when": { "contains": ["<environment_context>"] }, "output": [ ... ] },
//       { "output": [ ... ] },
//       { "sse": [ ... ] },
//       { "status": "failed", "error": { "code": "server_error", "message": "boom" } }
//     ]
//   }
//
// `when` supports: title (boolean), model, hasTools, contains, notContains.
// Entries without `when` are consumed sequentially; entries with `when` are
// matched in order and do not disturb the sequential cursor.

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'

const TITLE_MARKER = 'Create a concise title for an AI coding-assistant session'

export function isTitleRequestBody(body) {
  const input = Array.isArray(body?.input) ? body.input : []
  for (const item of input) {
    if (item?.role !== 'developer' && item?.role !== 'system') continue
    const content = item?.content
    const texts = Array.isArray(content)
      ? content.map((part) => (typeof part === 'string' ? part : part?.text ?? ''))
      : [typeof content === 'string' ? content : '']
    if (texts.some((text) => text.includes(TITLE_MARKER))) return true
  }
  return false
}

function matchesWhen(when, body) {
  if (when === undefined || when === null) return false
  if (typeof when !== 'object' || Array.isArray(when)) return false
  if (when.title !== undefined && isTitleRequestBody(body) !== (when.title === true)) return false
  if (when.model !== undefined && body?.model !== when.model) return false
  if (when.hasTools !== undefined) {
    const hasTools = Array.isArray(body?.tools) && body.tools.length > 0
    if (hasTools !== (when.hasTools === true)) return false
  }
  const serialized = JSON.stringify(body ?? {})
  if (when.contains !== undefined) {
    const needles = Array.isArray(when.contains) ? when.contains : [when.contains]
    for (const needle of needles) if (!serialized.includes(String(needle))) return false
  }
  if (when.notContains !== undefined) {
    const needles = Array.isArray(when.notContains) ? when.notContains : [when.notContains]
    for (const needle of needles) if (serialized.includes(String(needle))) return false
  }
  return true
}

function responseObject(model, output, id, usage) {
  return {
    id,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    error: null,
    incomplete_details: null,
    instructions: null,
    max_output_tokens: null,
    model,
    output,
    parallel_tool_calls: true,
    previous_response_id: null,
    reasoning: { effort: null, summary: null },
    store: false,
    temperature: 1,
    text: { format: { type: 'text' } },
    tool_choice: 'auto',
    tools: [],
    top_p: 1,
    truncation: 'disabled',
    usage: usage ?? {
      input_tokens: 10,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 2,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 12,
    },
  }
}

function defaultOutput(text) {
  return [{
    id: 'msg_mock',
    type: 'message',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [] }],
  }]
}

function streamEventsForOutput(model, output, id) {
  const events = [{
    type: 'response.created',
    response: { ...responseObject(model, [], id), status: 'in_progress' },
    sequence_number: 1,
  }]
  let sequence = 2
  output.forEach((item, index) => {
    const inProgress = { ...item, status: 'in_progress' }
    if (item.type === 'message') inProgress.content = []
    if (item.type === 'reasoning') {
      if (Array.isArray(item.summary)) inProgress.summary = []
      if (Array.isArray(item.content)) inProgress.content = []
    }
    events.push({
      type: 'response.output_item.added',
      output_index: index,
      item: inProgress,
      sequence_number: sequence++,
    })
    if (item.type === 'message') {
      const text = (item.content ?? []).map((part) => part?.text ?? '').join('')
      events.push({
        type: 'response.content_part.added',
        item_id: item.id,
        output_index: index,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
        sequence_number: sequence++,
      })
      if (text.length > 0) {
        events.push({
          type: 'response.output_text.delta',
          item_id: item.id,
          output_index: index,
          content_index: 0,
          delta: text,
          sequence_number: sequence++,
        })
        events.push({
          type: 'response.output_text.done',
          item_id: item.id,
          output_index: index,
          content_index: 0,
          text,
          sequence_number: sequence++,
        })
      }
      events.push({
        type: 'response.content_part.done',
        item_id: item.id,
        output_index: index,
        content_index: 0,
        part: { type: 'output_text', text, annotations: [] },
        sequence_number: sequence++,
      })
    }
    events.push({
      type: 'response.output_item.done',
      output_index: index,
      item,
      sequence_number: sequence++,
    })
  })
  events.push({
    type: 'response.completed',
    response: responseObject(model, output, id),
    sequence_number: sequence++,
  })
  return events
}

function sendSse(res, events, done = true) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  if (done) res.write('data: [DONE]\n\n')
  res.end()
}

function writeCapture(file, record, detailed) {
  if (!file) return
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  appendFileSync(file, `${JSON.stringify(detailed ? record : record.body)}\n`, { encoding: 'utf8', mode: 0o600 })
}

export async function startMockGateway(options = {}) {
  const fixture = options.fixture
  const maxRequests = options.maxRequests ?? fixture?.maxRequests ?? 0
  const captureFile = options.captureFile
  const detailed = options.detailed === true
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 0
  const state = {
    requests: [],
    requestCount: 0,
    consumed: new Set(),
    sequentialCursor: 0,
  }

  const nextEntry = (body) => {
    if (fixture === undefined) return undefined
    const entries = Array.isArray(fixture.responses) ? fixture.responses : []
    for (let index = 0; index < entries.length; index++) {
      if (state.consumed.has(index)) continue
      if (entries[index]?.when !== undefined && matchesWhen(entries[index].when, body)) {
        state.consumed.add(index)
        return entries[index]
      }
    }
    while (state.sequentialCursor < entries.length) {
      const index = state.sequentialCursor++
      if (state.consumed.has(index)) continue
      if (entries[index]?.when === undefined) {
        state.consumed.add(index)
        return entries[index]
      }
    }
    return undefined
  }

  const server = createServer((req, res) => {
    const url = req.url ?? '/'
    if (req.method === 'GET' && url.startsWith('/v1/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'gpt-5.5', object: 'model', created: 0, owned_by: 'openai' },
          { id: 'gpt-6.3-astra', object: 'model', created: 0, owned_by: 'openai' },
        ],
      }))
      return
    }
    if (req.method === 'GET' && url === '/__mock/requests') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(state.requests))
      return
    }
    const isResponses = req.method === 'POST' && /(^|\/)responses(?:\?|$)/.test(url)
    if (!isResponses) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'not found' } }))
      return
    }
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      let body
      try {
        body = JSON.parse(raw)
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'invalid JSON' } }))
        return
      }
      if (maxRequests > 0 && state.requestCount >= maxRequests) {
        res.writeHead(429, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          error: { message: 'fixture max requests exceeded', type: 'invalid_request_error', code: 'fixture_limit' },
        }))
        return
      }
      const record = {
        receivedAt: new Date().toISOString(),
        method: req.method,
        path: url,
        headers: req.headers,
        body,
      }
      state.requests.push(record)
      writeCapture(captureFile, record, detailed)
      const entry = nextEntry(body)
      state.requestCount += 1
      const model = body.model || 'gpt-5.5'
      const id = `resp_mock_${state.requestCount}`
      if (fixture !== undefined && entry === undefined) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'fixture responses exhausted', code: 'fixture_exhausted' } }))
        return
      }
      if (entry?.status === 'failed') {
        const error = entry.error ?? { code: 'server_error', message: 'fixture failure' }
        if (body.stream !== true) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error }))
          return
        }
        sendSse(res, [
          {
            type: 'response.created',
            response: { ...responseObject(model, [], id), status: 'in_progress' },
            sequence_number: 1,
          },
          { type: 'response.failed', response: { ...responseObject(model, [], id), status: 'failed', error }, sequence_number: 2 },
        ])
        return
      }
      if (entry?.sse !== undefined) {
        const events = entry.sse.map((event, index) => (
          event.sequence_number === undefined ? { ...event, sequence_number: index + 1 } : event
        ))
        if (body.stream !== true) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'fixture sse requires stream:true' } }))
          return
        }
        sendSse(res, events, entry.done !== false)
        return
      }
      const output = entry?.output ?? defaultOutput('OK')
      if (body.stream !== true) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(responseObject(model, output, id)))
        return
      }
      sendSse(res, streamEventsForOutput(model, output, id))
    })
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  const address = server.address()
  const actualPort = typeof address === 'object' && address !== null ? address.port : port
  return {
    server,
    host,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    state,
    requests: state.requests,
    async close() {
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

function parseCli(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    const needValue = () => {
      const value = argv[++index]
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`)
      return value
    }
    if (arg === '--port') options.port = Number(needValue())
    else if (arg === '--fixture') options.fixture = JSON.parse(readFileSync(needValue(), 'utf8'))
    else if (arg === '--capture') options.captureFile = needValue()
    else if (arg === '--max-requests') options.maxRequests = Number(needValue())
    else if (arg === '--detailed') options.detailed = true
    else throw new Error(`unknown argument ${arg}`)
  }
  return options
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseCli(process.argv.slice(2))
    if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 0)) {
      throw new Error('--port must be a non-negative integer')
    }
    if (options.maxRequests !== undefined && (!Number.isInteger(options.maxRequests) || options.maxRequests <= 0)) {
      throw new Error('--max-requests must be a positive integer')
    }
    const gateway = await startMockGateway(options)
    process.stdout.write(`mock-responses-gateway listening on ${gateway.url}\n`)
  } catch (error) {
    process.stderr.write(`mock-responses-gateway: ${error?.message ?? error}\n`)
    process.exit(1)
  }
}

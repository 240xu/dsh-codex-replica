#!/usr/bin/env node
// Local recording Responses server for capturing an official Codex CLI's
// model-visible request, or replaying a deterministic fixture.
//
// Usage:
//   node scripts/codex-recorder.js [port] [capture-file]
//   node scripts/codex-recorder.js --fixture fixture.json [--max-requests N] [port] [capture-file]
//
// Fixture shape:
//   {
//     "maxRequests": 20,
//     "responses": [
//       { "output": [ ...Responses output items... ] },
//       { "sse": [ { "type": "response.output_item.done", ... } ] },
//       { "status": "failed", "error": { "code": "server_error", "message": "boom" } }
//     ]
//   }
// Each accepted POST /v1/responses consumes the next response entry; requests
// past maxRequests are rejected with 429 before reaching the upstream model.

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { createServer } from 'node:http'

const args = process.argv.slice(2)
let fixturePath
let maxRequestsOverride
const positional = []
for (let index = 0; index < args.length; index++) {
  const arg = args[index]
  const needValue = () => {
    const value = args[++index]
    if (value === undefined || value.startsWith('--')) {
      process.stderr.write(`codex-recorder: ${arg} requires a value\n`)
      process.exit(1)
    }
    return value
  }
  if (arg === '--fixture') {
    fixturePath = needValue()
  } else if (arg === '--max-requests') {
    const raw = needValue()
    maxRequestsOverride = Number(raw)
    if (!Number.isInteger(maxRequestsOverride) || maxRequestsOverride <= 0) {
      process.stderr.write(`codex-recorder: --max-requests must be a positive integer (got ${raw})\n`)
      process.exit(1)
    }
  } else if (arg === '--capture') {
    positional[1] = needValue()
  } else if (arg === '--port') {
    positional[0] = needValue()
  } else {
    positional.push(arg)
  }
}

const port = Number(positional[0] || 4567)
const captureFile = positional[1] || '/tmp/codex-recorder/requests.jsonl'
const fixture = fixturePath === undefined ? undefined : JSON.parse(readFileSync(fixturePath, 'utf8'))
const maxRequests = maxRequestsOverride ?? fixture?.maxRequests ?? 0
let requestCount = 0

function record(body) {
  try {
    mkdirSync(dirname(captureFile), { recursive: true })
    appendFileSync(captureFile, `${JSON.stringify(body)}\n`, 'utf8')
  } catch (error) {
    process.stderr.write(`recorder write failed: ${error?.message ?? error}\n`)
  }
}

function responseObject(model, output, id = 'resp_recorder', extra = {}) {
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
    usage: {
      input_tokens: 10,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 2,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 12,
    },
    ...extra,
  }
}

function fixtureEntry() {
  if (fixture === undefined) return undefined
  const responses = Array.isArray(fixture.responses) ? fixture.responses : []
  return responses[requestCount]
}

function defaultOutput(text) {
  return [{
    id: 'msg_recorder',
    type: 'message',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [] }],
  }]
}

function sendSse(headers, events, done = true) {
  const res = headers
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  for (const event of events) {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  }
  if (done) res.write('data: [DONE]\n\n')
  res.end()
}

function streamEventsForOutput(model, output, id = 'resp_recorder') {
  const events = [{
    type: 'response.created',
    response: { ...responseObject(model, [], id), status: 'in_progress' },
    sequence_number: 1,
  }]
  let sequence = 2
  output.forEach((item, index) => {
    const inProgress = { ...item, status: 'in_progress' }
    if (item.type === 'message') inProgress.content = []
    events.push({
      type: 'response.output_item.added',
      output_index: index,
      item: inProgress,
      sequence_number: sequence++,
    })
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

const server = createServer((req, res) => {
  if (req.method === 'GET' && req.url?.startsWith('/v1/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      object: 'list',
      data: [{ id: 'gpt-5.5', object: 'model', created: 0, owned_by: 'openai' }],
    }))
    return
  }
  if (req.method === 'POST' && req.url?.startsWith('/v1/responses')) {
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
      if (maxRequests > 0 && requestCount >= maxRequests) {
        res.writeHead(429, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          error: { message: 'fixture max requests exceeded', type: 'invalid_request_error', code: 'fixture_limit' },
        }))
        return
      }
      record(body)
      const entry = fixtureEntry()
      requestCount += 1
      const model = body.model || 'gpt-5.5'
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
            response: { ...responseObject(model, [], 'resp_recorder'), status: 'in_progress' },
            sequence_number: 1,
          },
          { type: 'response.failed', response: responseObject(model, [], 'resp_recorder', { status: 'failed', error }), sequence_number: 2 },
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
        res.end(JSON.stringify(responseObject(model, output)))
        return
      }
      sendSse(res, streamEventsForOutput(model, output))
    })
    return
  }
  res.writeHead(404, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ error: { message: 'not found' } }))
})

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`codex-recorder listening on http://127.0.0.1:${port}${fixturePath ? ` fixture=${fixturePath}` : ''}\n`)
})

#!/usr/bin/env node
// Deterministic local Responses gateway for Codex Replica tests and golden
// capture. It records incoming requests, matches fixture entries by predicate
// (or sequentially), and streams scripted Responses events.
//
// Fixture shape:
//   {
//     "maxRequests": 20,
//     "done": true,
//     "responses": [
//       { "when": { "title": true }, "output": [ ... ] },
//       { "when": { "contains": ["<environment_context>"] }, "output": [ ... ] },
//       { "output": [ ... ] },
//       { "sse": [ ... ], "done": false },
//       { "status": "failed", "error": { "code": "server_error", "message": "boom" } }
//     ]
//   }
//
// `when` supports: title (boolean), model (string), hasTools (boolean),
// contains / notContains (string or string[]). String predicates recursively
// match raw string values in the request body and, for compatibility, the
// body's JSON serialization. `when: null` is treated like an omitted `when`
// and consumes the next sequential entry. Unknown `when` keys, wrong types,
// and malformed fixture structures fail fast when the gateway starts.
//
// Every parsed POST /responses request is recorded in state.requests and
// appended to captureFile, including requests rejected by maxRequests. Each
// record has `accepted` (false plus `rejection: "maxRequests"` and status 429
// when over the limit); state exposes acceptedRequests / rejectedRequests
// counters. Detailed capture records redact sensitive headers
// (authorization, cookie, set-cookie, API keys) and capture files are kept at
// mode 0600.
//
// SSE output uses sequence_number values starting at 0. Messages stream
// content-part/text deltas; reasoning streams summary-part/text deltas;
// function_call / custom_tool_call / tool_search_call stream
// output_item.added (empty arguments/input) -> arguments/input delta ->
// output_item.done (full item). response.created and response.failed carry
// usage: null rather than fabricated token usage. `[DONE]` is appended when
// `done` is true (entry.done > fixture.done / options.sseDone); it can be
// disabled per entry, per fixture, per gateway option, or with --no-done.
//
// close() tears down active and half-open requests/sockets after a bounded
// grace period (options.closeTimeoutMs, default 250ms) so shutdown cannot
// hang.

import { appendFileSync, chmodSync, mkdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'

const TITLE_MARKER = 'Create a concise title for an AI coding-assistant session'

const WHEN_KEYS = new Set(['title', 'model', 'hasTools', 'contains', 'notContains', 'toolOutputRegex'])
const FIXTURE_KEYS = new Set(['maxRequests', 'responses', 'done'])
const ENTRY_KEYS = new Set(['when', 'output', 'sse', 'status', 'error', 'done', 'usage'])
const SENSITIVE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'openai-api-key',
  'x-goog-api-key',
  'x-auth-token',
  'anthropic-api-key',
])

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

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

function validateNeedles(value, path) {
  if (typeof value === 'string') return
  if (Array.isArray(value) && value.every((needle) => typeof needle === 'string')) return
  throw new Error(`invalid fixture: ${path} must be a string or an array of strings`)
}

function validateRegexNeedles(value, path) {
  if (typeof value === 'string') {
    try { new RegExp(value, 'g') } catch (error) {
      throw new Error(`invalid fixture: ${path} is not a valid regular expression: ${error.message}`)
    }
    return
  }
  if (Array.isArray(value) && value.every((needle) => typeof needle === 'string')) {
    value.forEach((source, index) => validateRegexNeedles(source, `${path}[${index}]`))
    return
  }
  throw new Error(`invalid fixture: ${path} must be a string or an array of strings`)
}

function validateWhen(when, path) {
  if (when === undefined || when === null) return
  if (!isPlainObject(when)) throw new Error(`invalid fixture: ${path}.when must be an object or null`)
  for (const key of Object.keys(when)) {
    if (!WHEN_KEYS.has(key)) throw new Error(`invalid fixture: ${path}.when has unknown key "${key}"`)
  }
  if (Object.hasOwn(when, 'title') && typeof when.title !== 'boolean') {
    throw new Error(`invalid fixture: ${path}.when.title must be a boolean`)
  }
  if (Object.hasOwn(when, 'hasTools') && typeof when.hasTools !== 'boolean') {
    throw new Error(`invalid fixture: ${path}.when.hasTools must be a boolean`)
  }
  if (Object.hasOwn(when, 'model') && typeof when.model !== 'string') {
    throw new Error(`invalid fixture: ${path}.when.model must be a string`)
  }
  if (Object.hasOwn(when, 'contains')) validateNeedles(when.contains, `${path}.when.contains`)
  if (Object.hasOwn(when, 'notContains')) validateNeedles(when.notContains, `${path}.when.notContains`)
  if (Object.hasOwn(when, 'toolOutputRegex')) validateRegexNeedles(when.toolOutputRegex, `${path}.when.toolOutputRegex`)
}

function validateOutputItem(item, path) {
  if (!isPlainObject(item)) throw new Error(`invalid fixture: ${path} must be an object`)
  if (typeof item.type !== 'string' || item.type.length === 0) {
    throw new Error(`invalid fixture: ${path}.type must be a non-empty string`)
  }
  if (item.type === 'function_call' && item.arguments !== undefined && typeof item.arguments !== 'string') {
    throw new Error(`invalid fixture: ${path}.arguments must be a string`)
  }
  if (item.type === 'custom_tool_call' && item.input !== undefined && typeof item.input !== 'string') {
    throw new Error(`invalid fixture: ${path}.input must be a string`)
  }
  if (item.type === 'tool_search_call'
    && item.arguments !== undefined
    && typeof item.arguments !== 'string'
    && !isPlainObject(item.arguments)) {
    throw new Error(`invalid fixture: ${path}.arguments must be a string or object`)
  }
  if (item.type === 'message' && item.content !== undefined && !Array.isArray(item.content)) {
    throw new Error(`invalid fixture: ${path}.content must be an array`)
  }
}

function validateSseEvent(event, path) {
  if (!isPlainObject(event)) throw new Error(`invalid fixture: ${path} must be an object`)
  if (typeof event.type !== 'string' || event.type.length === 0) {
    throw new Error(`invalid fixture: ${path}.type must be a non-empty string`)
  }
  if (event.sequence_number !== undefined
    && (!Number.isInteger(event.sequence_number) || event.sequence_number < 0)) {
    throw new Error(`invalid fixture: ${path}.sequence_number must be a non-negative integer`)
  }
}

function validateFixture(fixture) {
  if (!isPlainObject(fixture)) throw new Error('invalid fixture: fixture must be an object')
  for (const key of Object.keys(fixture)) {
    if (!FIXTURE_KEYS.has(key)) throw new Error(`invalid fixture: unknown top-level key "${key}"`)
  }
  if (Object.hasOwn(fixture, 'maxRequests')
    && (!Number.isInteger(fixture.maxRequests) || fixture.maxRequests < 0)) {
    throw new Error('invalid fixture: maxRequests must be a non-negative integer')
  }
  if (Object.hasOwn(fixture, 'done') && typeof fixture.done !== 'boolean') {
    throw new Error('invalid fixture: done must be a boolean')
  }
  if (!Array.isArray(fixture.responses)) {
    throw new Error('invalid fixture: responses must be an array')
  }
  fixture.responses.forEach((entry, index) => {
    const path = `responses[${index}]`
    if (!isPlainObject(entry)) throw new Error(`invalid fixture: ${path} must be an object`)
    for (const key of Object.keys(entry)) {
      if (!ENTRY_KEYS.has(key)) throw new Error(`invalid fixture: ${path} has unknown key "${key}"`)
    }
    validateWhen(entry.when, path)
    if (Object.hasOwn(entry, 'done') && typeof entry.done !== 'boolean') {
      throw new Error(`invalid fixture: ${path}.done must be a boolean`)
    }
    if (Object.hasOwn(entry, 'status') && typeof entry.status !== 'string') {
      throw new Error(`invalid fixture: ${path}.status must be a string`)
    }
    if (Object.hasOwn(entry, 'error') && entry.error !== null && entry.error !== undefined) {
      if (!isPlainObject(entry.error)) throw new Error(`invalid fixture: ${path}.error must be an object`)
      if (entry.error.code !== undefined && typeof entry.error.code !== 'string') {
        throw new Error(`invalid fixture: ${path}.error.code must be a string`)
      }
      if (entry.error.message !== undefined && typeof entry.error.message !== 'string') {
        throw new Error(`invalid fixture: ${path}.error.message must be a string`)
      }
    }
    if (Object.hasOwn(entry, 'usage') && entry.usage !== null && entry.usage !== undefined
      && !isPlainObject(entry.usage)) {
      throw new Error(`invalid fixture: ${path}.usage must be an object or null`)
    }
    if (Object.hasOwn(entry, 'output')) {
      if (!Array.isArray(entry.output)) throw new Error(`invalid fixture: ${path}.output must be an array`)
      entry.output.forEach((item, itemIndex) => validateOutputItem(item, `${path}.output[${itemIndex}]`))
    }
    if (Object.hasOwn(entry, 'sse')) {
      if (!Array.isArray(entry.sse)) throw new Error(`invalid fixture: ${path}.sse must be an array`)
      entry.sse.forEach((event, eventIndex) => validateSseEvent(event, `${path}.sse[${eventIndex}]`))
    }
  })
}

function valueContainsString(value, needle, seen) {
  if (typeof value === 'string') return value.includes(needle)
  if (value === null || typeof value !== 'object') return false
  if (seen.has(value)) return false
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) if (valueContainsString(item, needle, seen)) return true
    return false
  }
  for (const key of Object.keys(value)) {
    if (valueContainsString(value[key], needle, seen)) return true
  }
  return false
}

function bodyMatchesNeedle(body, needle) {
  if (valueContainsString(body, needle, new WeakSet())) return true
  // Preserve the old serialized-body matching for fixtures that target JSON
  // structure, while raw string matching above handles newlines/quotes/etc.
  try {
    return JSON.stringify(body ?? {}).includes(needle)
  } catch {
    return false
  }
}

function matchesNeedles(body, needles, requireMatch) {
  const list = Array.isArray(needles) ? needles : [needles]
  for (const needle of list) {
    const matched = bodyMatchesNeedle(body, needle)
    if (requireMatch ? !matched : matched) return false
  }
  return true
}

function latestToolOutputText(body) {
  const input = Array.isArray(body?.input) ? body.input : []
  for (let index = input.length - 1; index >= 0; index -= 1) {
    const item = input[index]
    if (item?.type !== 'function_call_output' && item?.type !== 'custom_tool_call_output') continue
    if (typeof item.output === 'string') return item.output
    if (Array.isArray(item.output)) {
      return item.output
        .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
        .join('')
    }
    return ''
  }
  return undefined
}

function matchesToolOutputRegex(body, needles) {
  const text = latestToolOutputText(body)
  if (text === undefined) return { matched: false }
  const list = Array.isArray(needles) ? needles : [needles]
  let captures
  for (const source of list) {
    const regex = new RegExp(source, 'g')
    let lastMatch
    for (const match of text.matchAll(regex)) lastMatch = match
    if (lastMatch === undefined) return { matched: false }
    captures = lastMatch
  }
  return { matched: true, captures }
}

function matchesWhen(when, body) {
  if (!isPlainObject(when)) return { matched: false }
  if (when.title !== undefined && isTitleRequestBody(body) !== when.title) return { matched: false }
  if (when.model !== undefined && body?.model !== when.model) return { matched: false }
  if (when.hasTools !== undefined) {
    const hasTools = Array.isArray(body?.tools) && body.tools.length > 0
    if (hasTools !== when.hasTools) return { matched: false }
  }
  if (when.contains !== undefined && !matchesNeedles(body, when.contains, true)) return { matched: false }
  if (when.notContains !== undefined && !matchesNeedles(body, when.notContains, false)) return { matched: false }
  let captures
  if (when.toolOutputRegex !== undefined) {
    const result = matchesToolOutputRegex(body, when.toolOutputRegex)
    if (!result.matched) return { matched: false }
    captures = result.captures
  }
  return { matched: true, captures }
}

function defaultUsage() {
  return {
    input_tokens: 10,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 2,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 12,
  }
}

function responseObject(model, output, id, options = {}) {
  const { status = 'completed', error = null, usage, incompleteDetails = null } = options
  return {
    id,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status,
    error,
    incomplete_details: incompleteDetails,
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
    usage: usage !== undefined ? usage : status === 'completed' ? defaultUsage() : null,
  }
}

function fixtureCallOutputValue(body, callId, path) {
  const input = Array.isArray(body?.input) ? body.input : []
  let output
  for (let index = input.length - 1; index >= 0; index -= 1) {
    const item = input[index]
    if (item?.type === 'function_call_output' && item.call_id === callId) {
      output = item.output
      break
    }
  }
  if (output === undefined) throw new Error(`fixture placeholder references missing function_call_output ${callId}`)
  let value = output
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { /* keep raw string */ }
  }
  for (const segment of path.split('.').filter((part) => part.length > 0)) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, segment)) {
      throw new Error(`fixture placeholder path ${path} not found in function_call_output ${callId}`)
    }
    value = value[segment]
  }
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

function resolveFixtureValue(value, body, captures) {
  if (typeof value === 'string') {
    return value.replace(/\{\{([^{}]+)\}\}/g, (_match, expression) => {
      const trimmed = expression.trim()
      const matchCapture = /^match\.(\d+)$/.exec(trimmed)
      if (matchCapture !== null) {
        const index = Number(matchCapture[1])
        if (!Array.isArray(captures) || index < 0 || index >= captures.length || captures[index] === undefined) {
          throw new Error(`fixture placeholder {{${expression}}} references missing capture group`)
        }
        return captures[index]
      }
      const match = /^call_output:([^:]+):(.+)$/.exec(trimmed)
      if (match === null) throw new Error(`invalid fixture placeholder {{${expression}}}`)
      return fixtureCallOutputValue(body, match[1], match[2])
    })
  }
  if (Array.isArray(value)) return value.map((item) => resolveFixtureValue(item, body, captures))
  if (isPlainObject(value)) {
    const resolved = {}
    for (const [key, entry] of Object.entries(value)) resolved[key] = resolveFixtureValue(entry, body, captures)
    return resolved
  }
  return value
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

function doneItemFor(item) {
  return item.status === undefined ? { ...item, status: 'completed' } : item
}

function streamAddedItem(item) {
  const inProgress = { ...item, status: 'in_progress' }
  if (item.type === 'message') inProgress.content = []
  if (item.type === 'reasoning') {
    if (Array.isArray(item.summary)) inProgress.summary = []
    if (Array.isArray(item.content)) inProgress.content = []
  }
  if (item.type === 'function_call') inProgress.arguments = ''
  if (item.type === 'custom_tool_call') inProgress.input = ''
  if (item.type === 'tool_search_call') {
    inProgress.arguments = typeof item.arguments === 'string' ? '' : {}
  }
  return inProgress
}

function streamEventsForOutput(model, output, id, usage) {
  const events = []
  events.push({
    type: 'response.created',
    response: responseObject(model, [], id, { status: 'in_progress' }),
  })
  output.forEach((item, index) => {
    events.push({
      type: 'response.output_item.added',
      output_index: index,
      item: streamAddedItem(item),
    })
    if (item.type === 'message') {
      const text = (item.content ?? []).map((part) => part?.text ?? '').join('')
      events.push({
        type: 'response.content_part.added',
        item_id: item.id,
        output_index: index,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      })
      if (text.length > 0) {
        events.push({
          type: 'response.output_text.delta',
          item_id: item.id,
          output_index: index,
          content_index: 0,
          delta: text,
        })
        events.push({
          type: 'response.output_text.done',
          item_id: item.id,
          output_index: index,
          content_index: 0,
          text,
        })
      }
      events.push({
        type: 'response.content_part.done',
        item_id: item.id,
        output_index: index,
        content_index: 0,
        part: { type: 'output_text', text, annotations: [] },
      })
    } else if (item.type === 'reasoning') {
      const summary = Array.isArray(item.summary) ? item.summary : []
      summary.forEach((part, summaryIndex) => {
        const partType = typeof part?.type === 'string' ? part.type : 'summary_text'
        const text = typeof part?.text === 'string' ? part.text : String(part?.text ?? '')
        events.push({
          type: 'response.reasoning_summary_part.added',
          item_id: item.id,
          output_index: index,
          summary_index: summaryIndex,
          part: { type: partType, text: '' },
        })
        if (text.length > 0) {
          events.push({
            type: 'response.reasoning_summary_text.delta',
            item_id: item.id,
            output_index: index,
            summary_index: summaryIndex,
            delta: text,
          })
          events.push({
            type: 'response.reasoning_summary_text.done',
            item_id: item.id,
            output_index: index,
            summary_index: summaryIndex,
            text,
          })
        }
        events.push({
          type: 'response.reasoning_summary_part.done',
          item_id: item.id,
          output_index: index,
          summary_index: summaryIndex,
          part: { type: partType, text },
        })
      })
    } else if (item.type === 'function_call') {
      const argsText = typeof item.arguments === 'string' ? item.arguments : ''
      if (argsText.length > 0) {
        events.push({
          type: 'response.function_call_arguments.delta',
          item_id: item.id,
          output_index: index,
          delta: argsText,
        })
      }
    } else if (item.type === 'custom_tool_call') {
      const inputText = typeof item.input === 'string' ? item.input : ''
      if (inputText.length > 0) {
        events.push({
          type: 'response.custom_tool_call_input.delta',
          item_id: item.id,
          output_index: index,
          delta: inputText,
        })
      }
    } else if (item.type === 'tool_search_call') {
      const argsText = typeof item.arguments === 'string'
        ? item.arguments
        : JSON.stringify(item.arguments ?? {})
      if (argsText.length > 0) {
        events.push({
          type: 'response.function_call_arguments.delta',
          item_id: item.id,
          output_index: index,
          delta: argsText,
        })
      }
    }
    events.push({
      type: 'response.output_item.done',
      output_index: index,
      item: doneItemFor(item),
    })
  })
  events.push({
    type: 'response.completed',
    response: responseObject(model, output, id, usage === undefined ? {} : { usage }),
  })
  return events.map((event, index) => ({ ...event, sequence_number: index }))
}

function normalizeCustomEvents(events) {
  let nextSequence = 0
  return events.map((event) => {
    if (event.sequence_number !== undefined) {
      nextSequence = Math.max(nextSequence, event.sequence_number + 1)
      return event
    }
    const normalized = { ...event, sequence_number: nextSequence }
    nextSequence += 1
    return normalized
  })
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

function redactHeaders(headers) {
  if (!isPlainObject(headers)) return headers
  const sanitized = {}
  for (const [name, value] of Object.entries(headers)) {
    sanitized[name] = SENSITIVE_HEADERS.has(name.toLowerCase()) ? '[REDACTED]' : value
  }
  return sanitized
}

function writeCapture(file, record, detailed) {
  if (!file) return
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const payload = detailed ? { ...record, headers: redactHeaders(record.headers) } : record.body
  appendFileSync(file, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600 })
  chmodSync(file, 0o600)
}

function respondJson(res, status, payload) {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(payload))
}

function respondInternalError(res, error) {
  if (res.headersSent) {
    try { res.end() } catch { /* socket already gone */ }
    return
  }
  respondJson(res, 500, {
    error: {
      message: `mock gateway request failed: ${error?.message ?? String(error)}`,
      type: 'server_error',
      code: 'mock_gateway_error',
    },
  })
}

export async function startMockGateway(options = {}) {
  if (!isPlainObject(options)) throw new Error('mock gateway options must be an object')
  if (options.detailed !== undefined && typeof options.detailed !== 'boolean') {
    throw new Error('mock gateway option detailed must be a boolean')
  }
  if (options.includeRaw !== undefined && typeof options.includeRaw !== 'boolean') {
    throw new Error('mock gateway option includeRaw must be a boolean')
  }
  if (options.sseDone !== undefined && typeof options.sseDone !== 'boolean') {
    throw new Error('mock gateway option sseDone must be a boolean')
  }
  if (options.captureFile !== undefined && typeof options.captureFile !== 'string') {
    throw new Error('mock gateway option captureFile must be a string')
  }
  if (options.host !== undefined && typeof options.host !== 'string') {
    throw new Error('mock gateway option host must be a string')
  }
  if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535)) {
    throw new Error('mock gateway option port must be an integer between 0 and 65535')
  }
  if (options.maxRequests !== undefined
    && (!Number.isInteger(options.maxRequests) || options.maxRequests < 0)) {
    throw new Error('mock gateway option maxRequests must be a non-negative integer')
  }
  if (options.closeTimeoutMs !== undefined
    && (!Number.isInteger(options.closeTimeoutMs) || options.closeTimeoutMs < 0)) {
    throw new Error('mock gateway option closeTimeoutMs must be a non-negative integer')
  }
  const fixture = options.fixture
  if (fixture !== undefined) validateFixture(fixture)
  const maxRequests = options.maxRequests ?? fixture?.maxRequests ?? 0
  const captureFile = options.captureFile
  const detailed = options.detailed === true
  const includeRaw = options.includeRaw === true
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 0
  const defaultSseDone = options.sseDone ?? fixture?.done ?? true
  const closeTimeoutMs = options.closeTimeoutMs ?? 250
  const state = {
    requests: [],
    requestCount: 0,
    acceptedRequests: 0,
    rejectedRequests: 0,
    consumed: new Set(),
    sequentialCursor: 0,
  }

  const nextEntry = (body) => {
    if (fixture === undefined) return undefined
    const entries = fixture.responses
    for (let index = 0; index < entries.length; index++) {
      if (state.consumed.has(index)) continue
      const when = entries[index]?.when
      if (when !== undefined && when !== null) {
        const result = matchesWhen(when, body)
        if (result.matched) {
          state.consumed.add(index)
          return { entry: entries[index], captures: result.captures }
        }
      }
    }
    while (state.sequentialCursor < entries.length) {
      const index = state.sequentialCursor++
      if (state.consumed.has(index)) continue
      const when = entries[index]?.when
      if (when === undefined || when === null) {
        state.consumed.add(index)
        return { entry: entries[index], captures: undefined }
      }
    }
    return undefined
  }

  const entryDone = (entry) => entry?.done ?? defaultSseDone

  const handleResponses = (req, res, raw) => {
    let body
    try {
      body = JSON.parse(raw)
    } catch {
      respondJson(res, 400, { error: { message: 'invalid JSON' } })
      return
    }
    if (!isPlainObject(body)) {
      respondJson(res, 400, { error: { message: 'request body must be a JSON object' } })
      return
    }
    const record = {
      receivedAt: new Date().toISOString(),
      method: req.method,
      path: req.url ?? '/',
      headers: req.headers,
      body,
      ...(includeRaw ? { rawBody: raw } : {}),
      accepted: true,
    }
    if (maxRequests > 0 && state.requestCount >= maxRequests) {
      record.accepted = false
      record.rejection = 'maxRequests'
      record.status = 429
      state.requests.push(record)
      state.rejectedRequests += 1
      writeCapture(captureFile, record, detailed)
      respondJson(res, 429, {
        error: { message: 'fixture max requests exceeded', type: 'invalid_request_error', code: 'fixture_limit' },
      })
      return
    }
    state.requests.push(record)
    state.requestCount += 1
    state.acceptedRequests += 1
    writeCapture(captureFile, record, detailed)
    const selected = nextEntry(body)
    const rawEntry = selected?.entry
    const captures = selected?.captures
    const entry = rawEntry === undefined
      ? undefined
      : {
          ...rawEntry,
          ...(Object.hasOwn(rawEntry, 'output')
            ? { output: resolveFixtureValue(rawEntry.output, body, captures) }
            : {}),
        }
    const model = typeof body?.model === 'string' && body.model.length > 0 ? body.model : 'gpt-5.5'
    const id = `resp_mock_${state.requestCount}`
    if (fixture !== undefined && entry === undefined) {
      respondJson(res, 500, {
        error: { message: 'fixture responses exhausted', code: 'fixture_exhausted' },
      })
      return
    }
    if (entry?.status === 'failed') {
      const error = isPlainObject(entry.error) ? entry.error : { code: 'server_error', message: 'fixture failure' }
      if (body.stream !== true) {
        respondJson(res, 500, { error })
        return
      }
      const events = [
        {
          type: 'response.created',
          response: responseObject(model, [], id, { status: 'in_progress' }),
        },
        {
          type: 'response.failed',
          response: responseObject(model, [], id, { status: 'failed', error }),
        },
      ].map((event, index) => ({ ...event, sequence_number: index }))
      sendSse(res, events, entryDone(entry))
      return
    }
    if (entry?.sse !== undefined) {
      if (body.stream !== true) {
        respondJson(res, 400, { error: { message: 'fixture sse requires stream:true' } })
        return
      }
      sendSse(res, normalizeCustomEvents(entry.sse), entryDone(entry))
      return
    }
    const output = entry?.output === undefined
      ? defaultOutput('OK')
      : entry.output
    if (body.stream !== true) {
      respondJson(res, 200, responseObject(model, output, id, entry?.usage === undefined ? {} : { usage: entry.usage }))
      return
    }
    const usage = entry?.usage === undefined ? undefined : entry.usage
    sendSse(res, streamEventsForOutput(model, output, id, usage), entryDone(entry))
  }

  const server = createServer((req, res) => {
    try {
      const url = req.url ?? '/'
      if (req.method === 'GET' && url.startsWith('/v1/models')) {
        respondJson(res, 200, {
          object: 'list',
          data: [
            { id: 'gpt-5.5', object: 'model', created: 0, owned_by: 'openai' },
            { id: 'gpt-6.3-astra', object: 'model', created: 0, owned_by: 'openai' },
          ],
        })
        return
      }
      if (req.method === 'GET' && url === '/__mock/requests') {
        respondJson(res, 200, state.requests)
        return
      }
      const isResponses = req.method === 'POST' && /(^|\/)responses(?:\?|$)/.test(url)
      if (!isResponses) {
        respondJson(res, 404, { error: { message: 'not found' } })
        return
      }
      const chunks = []
      let ended = false
      req.on('data', (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      })
      req.on('end', () => {
        ended = true
        try {
          handleResponses(req, res, Buffer.concat(chunks).toString('utf8'))
        } catch (error) {
          respondInternalError(res, error)
        }
      })
      req.on('error', (error) => {
        if (ended) return
        respondInternalError(res, error)
      })
    } catch (error) {
      respondInternalError(res, error)
    }
  })

  const sockets = new Set()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  const address = server.address()
  const actualPort = typeof address === 'object' && address !== null ? address.port : port
  let closePromise
  return {
    server,
    host,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    state,
    requests: state.requests,
    close() {
      if (closePromise !== undefined) return closePromise
      closePromise = new Promise((resolve) => {
        let settled = false
        let forceTimer
        const settle = () => {
          if (settled) return
          settled = true
          clearTimeout(forceTimer)
          resolve()
        }
        server.close(() => settle())
        if (typeof server.closeIdleConnections === 'function') {
          try { server.closeIdleConnections() } catch { /* ignore */ }
        }
        const forceClose = () => {
          if (typeof server.closeAllConnections === 'function') {
            try { server.closeAllConnections() } catch { /* ignore */ }
          }
          for (const socket of sockets) {
            try { socket.destroy() } catch { /* ignore */ }
          }
        }
        if (closeTimeoutMs === 0) forceClose()
        forceTimer = setTimeout(() => {
          forceClose()
          // Resolve even if server.close's callback is delayed behind a
          // half-open request; every tracked socket has been destroyed.
          forceTimer = setTimeout(settle, 50)
        }, closeTimeoutMs)
      })
      return closePromise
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
    else if (arg === '--no-done') options.sseDone = false
    else throw new Error(`unknown argument ${arg}`)
  }
  return options
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseCli(process.argv.slice(2))
    if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535)) {
      throw new Error('--port must be an integer between 0 and 65535')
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

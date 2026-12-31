import './helpers/isolated-env.js'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { streamResponses } from '../src/responses-transport.js'

const enc = new TextEncoder()
const previousKey = process.env.WBCN_API_KEY
process.env.WBCN_API_KEY = 'test-key'
after(() => {
  if (previousKey === undefined) delete process.env.WBCN_API_KEY
  else process.env.WBCN_API_KEY = previousKey
})

const addedJson = JSON.stringify({
  type: 'response.output_item.added',
  output_index: 0,
  item: { type: 'message', role: 'assistant', content: [] },
})
const completedJson = JSON.stringify({
  type: 'response.completed',
  response: { id: 'r', output: [] },
})
const deltaJson = (text = 'ok') => JSON.stringify({
  type: 'response.output_text.delta',
  output_index: 0,
  delta: text,
})
const validFrames = (text = 'ok', sep = '\n') =>
  `data: ${addedJson}${sep}${sep}` +
  `data: ${deltaJson(text)}${sep}${sep}` +
  `data: ${completedJson}${sep}${sep}`

function chunkStream(chunks, { keepOpen = false, cancel } = {}) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === 'string' ? enc.encode(chunk) : chunk)
      }
      if (!keepOpen) controller.close()
    },
    ...(cancel === undefined ? {} : { cancel }),
  })
}

async function collectSse(source, { signal, config = {} } = {}) {
  const response = source instanceof Response
    ? source
    : new Response(chunkStream(typeof source === 'string' ? [source] : source), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
  const chunks = []
  const options = {
    model: 'm',
    sessionId: `sess-r10-sse-${Math.random().toString(36).slice(2)}`,
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    ...(signal === undefined ? {} : { signal }),
  }
  for await (const chunk of streamResponses({ get() { return undefined } }, options, {
    baseURL: 'http://mock.invalid/v1',
    apiKeyEnv: 'WBCN_API_KEY',
    __fetch: async () => response,
    ...config,
  })) chunks.push(chunk)
  return chunks
}

function finishOf(chunks) {
  return chunks.find((chunk) => chunk.type === 'finish')
}
function finishError(chunks) {
  const finish = finishOf(chunks)
  return finish?.reason?.failure?.message ?? ''
}
function deltaText(chunks) {
  return chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
}
function blockText(chunks) {
  return chunks
    .filter((chunk) => chunk.type === 'block-end' && chunk.block?.type === 'text')
    .map((chunk) => chunk.block.text)
    .join('')
}
function summarize(chunks) {
  return chunks.map((chunk) => {
    if (chunk.type === 'text-delta') return `text:${chunk.text}`
    if (chunk.type === 'block-end') return `end:${chunk.block?.type}:${chunk.block?.text ?? ''}`
    if (chunk.type === 'finish') return `finish:${chunk.reason?.kind}${chunk.reason?.failure ? `:${chunk.reason.failure.message}` : ''}`
    return chunk.type
  }).join('|')
}

async function withTimeout(promise, ms) {
  let timer
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false, value })),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

test('SSE pending CRLF survives an empty chunk between CR and LF', async () => {
  const event = deltaJson('SPLIT CRLF')
  const cut = event.indexOf(',"delta"')
  const line1 = event.slice(0, cut)
  const line2 = event.slice(cut)
  const raw =
    `data: ${addedJson}\r\n\r\n` +
    `data: ${line1}\r\ndata: ${line2}\r\n\r\n` +
    `data: ${completedJson}\r\n\r\n`
  const bytes = enc.encode(raw)
  const firstLine = `data: ${line1}`
  const lineStart = raw.indexOf(firstLine)
  const crIndex = lineStart + firstLine.length
  assert.equal(raw[crIndex], '\r')
  assert.equal(raw[crIndex + 1], '\n')
  const chunks = await collectSse([
    bytes.subarray(0, crIndex + 1),
    new Uint8Array(0),
    bytes.subarray(crIndex + 1),
  ])
  assert.equal(deltaText(chunks), 'SPLIT CRLF')
  assert.equal(finishOf(chunks)?.reason.kind, 'stop')
})

test('SSE 8 MiB single comment line in 4 KiB chunks parses quickly', async () => {
  const totalBytes = 8 * 1024 * 1024
  const chunkSize = 4096
  const spaces = new Uint8Array(chunkSize).fill(0x20)
  const tail = enc.encode('\n' + validFrames('fast'))
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(':'))
      let remaining = totalBytes
      while (remaining > 0) {
        const size = Math.min(chunkSize, remaining)
        controller.enqueue(size === chunkSize ? spaces : new Uint8Array(size).fill(0x20))
        remaining -= size
      }
      controller.enqueue(tail)
      controller.close()
    },
  })
  const started = performance.now()
  const chunks = await collectSse(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
  const elapsed = performance.now() - started
  assert.equal(finishOf(chunks)?.reason.kind, 'stop')
  assert.equal(deltaText(chunks), 'fast')
  assert.ok(elapsed < 1000, `expected 8 MiB line in 4 KiB chunks to parse in <1000 ms, took ${elapsed.toFixed(0)} ms`)
})

test('SSE line cap rejects oversized terminated lines and stays aligned with the event cap', async () => {
  const withLimit = { __sseMaxEventBytes: 1000 }
  const comment = ':' + 'c'.repeat(100 * 1000)
  // Chunked comment line, newline in a later chunk (old code buffered to 2 MiB).
  const chunked = []
  for (let offset = 0; offset < comment.length; offset += 8192) {
    chunked.push(comment.slice(offset, offset + 8192))
  }
  chunked.push('\n' + validFrames())
  const chunkedChunks = await collectSse(chunked, { config: withLimit })
  assert.equal(finishOf(chunkedChunks)?.reason.kind, 'error')
  assert.match(finishError(chunkedChunks), /line exceeds the maximum allowed size/i)

  // Terminated in the same chunk (old code never checked the line cap).
  const singleChunk = await collectSse(comment + '\n' + validFrames(), { config: withLimit })
  assert.equal(finishOf(singleChunk)?.reason.kind, 'error')
  assert.match(finishError(singleChunk), /line exceeds the maximum allowed size/i)

  // A 500-byte comment remains valid with a 300-byte event limit.
  const smallLimitComment = await collectSse(
    [': ' + 'c'.repeat(500) + '\n' + validFrames()],
    { config: { __sseMaxEventBytes: 300 } },
  )
  assert.equal(finishOf(smallLimitComment)?.reason.kind, 'stop')
})

test('SSE data lines strip only one leading space and count remaining whitespace', async () => {
  const payload = deltaJson('A'.repeat(200))
  const payloadBytes = Buffer.byteLength(payload, 'utf8')
  // Two spaces after "data:" leave one leading space in the payload (+1 byte).
  const stream = `data: ${addedJson}\n\n` +
    `data:  ${payload}\n\n` +
    `data: ${completedJson}\n\n`
  const rejected = await collectSse(stream, { config: { __sseMaxEventBytes: payloadBytes } })
  assert.equal(finishOf(rejected)?.reason.kind, 'error')
  assert.match(finishError(rejected), /event exceeds the maximum allowed size/i)

  const accepted = await collectSse(stream, { config: { __sseMaxEventBytes: payloadBytes + 1 } })
  assert.equal(finishOf(accepted)?.reason.kind, 'stop')
  assert.equal(deltaText(accepted), 'A'.repeat(200))
})

test('SSE whitespace flood on a data line cannot bypass the event cap', async () => {
  const stream =
    `data: ${addedJson}\n\n` +
    `data:` + ' '.repeat(200_000) + deltaJson('flood') + '\n\n' +
    `data: ${completedJson}\n\n`
  const chunks = []
  for (let offset = 0; offset < stream.length; offset += 8192) chunks.push(stream.slice(offset, offset + 8192))
  const result = await collectSse(chunks, { config: { __sseMaxEventBytes: 1000 } })
  assert.equal(finishOf(result)?.reason.kind, 'error')
  assert.match(finishError(result), /event exceeds the maximum allowed size/i)
})

test('SSE unterminated data line is rejected against the event cap without waiting for newline or idle timeout', async () => {
  const body = chunkStream(['data: ' + 'x'.repeat(2000)], { keepOpen: true })
  const started = performance.now()
  const raced = await withTimeout(
    collectSse(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }), {
      config: { __sseMaxEventBytes: 1000, streamIdleTimeoutMs: 300 },
    }),
    900,
  )
  assert.equal(raced.timedOut, false)
  assert.equal(finishOf(raced.value)?.reason.kind, 'error')
  assert.match(finishError(raced.value), /event exceeds the maximum allowed size/i)
  assert.ok(performance.now() - started < 250)
})

test('SSE per-event limit counts joined data payload lines and excludes comments/event/id fields', async () => {
  const payload = deltaJson('A'.repeat(200))
  const cut = payload.indexOf(',"delta"')
  const line1 = payload.slice(0, cut)
  const line2 = payload.slice(cut)
  const joinedBytes = Buffer.byteLength(line1, 'utf8') + 1 + Buffer.byteLength(line2, 'utf8')
  const baseline = `data: ${addedJson}\n\n` +
    `data: ${line1}\ndata: ${line2}\n\n` +
    `data: ${completedJson}\n\n`
  const exact = await collectSse(baseline, { config: { __sseMaxEventBytes: joinedBytes } })
  assert.equal(finishOf(exact)?.reason.kind, 'stop')
  assert.equal(deltaText(exact), 'A'.repeat(200))

  const tooSmall = await collectSse(baseline, { config: { __sseMaxEventBytes: joinedBytes - 1 } })
  assert.equal(finishOf(tooSmall)?.reason.kind, 'error')
  assert.match(finishError(tooSmall), /event exceeds the maximum allowed size/i)

  const withIgnoredLines = `data: ${addedJson}\n\n` +
    `data: ${line1}\n: ${'c'.repeat(900)}\nevent: response.output_text.delta\nid: 42\ndata: ${line2}\n\n` +
    `data: ${completedJson}\n\n`
  const ignoredOk = await collectSse(withIgnoredLines, { config: { __sseMaxEventBytes: joinedBytes } })
  assert.equal(finishOf(ignoredOk)?.reason.kind, 'stop')
  assert.equal(deltaText(ignoredOk), 'A'.repeat(200))

  const withEmptyData = `data: ${addedJson}\n\n` +
    `data: ${line1}\ndata:\ndata: ${line2}\n\n` +
    `data: ${completedJson}\n\n`
  const emptyRejected = await collectSse(withEmptyData, { config: { __sseMaxEventBytes: joinedBytes } })
  assert.equal(finishOf(emptyRejected)?.reason.kind, 'error')
  const emptyAccepted = await collectSse(withEmptyData, { config: { __sseMaxEventBytes: joinedBytes + 1 } })
  assert.equal(finishOf(emptyAccepted)?.reason.kind, 'stop')

  const crlf = await collectSse(
    `data: ${addedJson}\r\n\r\n` +
    `data: ${line1}\r\n: comment\r\ndata: ${line2}\r\n\r\n` +
    `data: ${completedJson}\r\n\r\n`,
    { config: { __sseMaxEventBytes: joinedBytes } },
  )
  assert.equal(finishOf(crlf)?.reason.kind, 'stop')
  assert.equal(deltaText(crlf), 'A'.repeat(200))
})

test('non-2xx error body read is bounded to 64 KiB and cancels the body reader', async () => {
  const total = 256 * 1024
  let pulled = 0
  let cancelled = false
  const body = new ReadableStream({
    pull(controller) {
      if (pulled >= total) {
        controller.close()
        return
      }
      const size = Math.min(8192, total - pulled)
      pulled += size
      controller.enqueue(new Uint8Array(size).fill(0x41))
    },
    cancel() { cancelled = true },
  }, { highWaterMark: 0 })
  const chunks = await collectSse(new Response(body, { status: 500 }))
  assert.equal(finishOf(chunks)?.reason.kind, 'error')
  assert.ok(pulled <= 64 * 1024, `expected bounded error read <= 64 KiB, pulled ${pulled} bytes`)
  assert.equal(cancelled, true)
  assert.ok(finishError(chunks).length <= 1221)
})

test('non-2xx stalled error body aborts promptly even when fetch ignores init.signal', async () => {
  const controller = new AbortController()
  const body = chunkStream(['{"error":{"message":"partial'], { keepOpen: true })
  const started = performance.now()
  const running = collectSse(new Response(body, { status: 401 }), { signal: controller.signal })
  setTimeout(() => controller.abort(), 80)
  const raced = await withTimeout(running, 1000)
  assert.equal(raced.timedOut, false, 'stream should not hang on a stalled non-2xx body')
  assert.equal(finishOf(raced.value)?.reason.kind, 'aborted')
  assert.ok(performance.now() - started < 700)
})

test('non-2xx stalled error body still honors the stream idle timeout', async () => {
  const body = chunkStream(['{"error":'], { keepOpen: true })
  const started = performance.now()
  const raced = await withTimeout(
    collectSse(new Response(body, { status: 502 }), { config: { streamIdleTimeoutMs: 100 } }),
    900,
  )
  assert.equal(raced.timedOut, false, 'stream should not hang past the idle timeout')
  const finish = finishOf(raced.value)
  assert.equal(finish?.reason.kind, 'error')
  assert.equal(finish?.reason.failure?.code, 'TIMEOUT')
  assert.ok(performance.now() - started < 700)
})

test('non-2xx response-like without body still races text() against abort', async () => {
  const controller = new AbortController()
  const responseLike = {
    ok: false,
    status: 500,
    headers: new Headers(),
    text: () => new Promise(() => {}),
  }
  const chunks = []
  const options = {
    model: 'm',
    sessionId: 'sess-r10-text-only-err',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    signal: controller.signal,
  }
  const running = (async () => {
    for await (const chunk of streamResponses({ get() { return undefined } }, options, {
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
      __fetch: async () => responseLike,
    })) chunks.push(chunk)
  })()
  setTimeout(() => controller.abort(), 60)
  const raced = await withTimeout(running, 900)
  assert.equal(raced.timedOut, false, 'text-only non-2xx body should abort')
  assert.equal(finishOf(chunks)?.reason.kind, 'aborted')
})

test('aborted stream with never-settling reader cancel still completes the generator', async () => {
  const controller = new AbortController()
  let cancelCalled = false
  const body = chunkStream(
    [`data: ${addedJson}\n\ndata: ${deltaJson('part1')}\n\n`],
    {
      keepOpen: true,
      cancel() {
        cancelCalled = true
        return new Promise(() => {})
      },
    },
  )
  const chunks = []
  const started = performance.now()
  const running = (async () => {
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'm',
      sessionId: 'sess-r10-cancel-hang',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      signal: controller.signal,
    }, {
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
      __fetch: async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    })) {
      chunks.push(chunk)
      if (chunk.type === 'text-delta') controller.abort()
    }
  })()
  const raced = await withTimeout(running, 900)
  assert.equal(raced.timedOut, false, 'reader.cancel() must not block generator completion')
  assert.equal(finishOf(chunks)?.reason.kind, 'aborted')
  assert.equal(cancelCalled, true)
  assert.ok(performance.now() - started < 700)
})

test('SSE framing is identical across every byte split position', async () => {
  const event = {
    type: 'response.output_item.added',
    output_index: 0,
    item: { type: 'message', role: 'assistant', content: [] },
  }
  const delta = {
    type: 'response.output_text.delta',
    output_index: 0,
    delta: 'héllo 世界 🚀 café',
  }
  const done = {
    type: 'response.output_item.done',
    output_index: 0,
    item: {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'héllo 世界 🚀 café' }],
    },
  }
  const completed = { type: 'response.completed', response: { id: 'r', output: [] } }
  const deltaStr = JSON.stringify(delta)
  const cut = deltaStr.indexOf(',"delta"')
  const multilineDelta = `data: ${deltaStr.slice(0, cut)}\ndata: ${deltaStr.slice(cut)}`
  const raw =
    `: keepalive 注释 🚀\r\n` +
    `data: ${JSON.stringify(event)}\r\n\r\n` +
    `: comment with CR\r` +
    `event: message\r` +
    `id: 7\r\n` +
    `${multilineDelta}\r\n\r\n` +
    `data: ${JSON.stringify(done)}\r\n\r\n` +
    `data: ${JSON.stringify(completed)}\r\n\r\n`
  const bytes = enc.encode(raw)
  const baselineChunks = await collectSse([raw])
  const baseline = summarize(baselineChunks)
  assert.equal(deltaText(baselineChunks), 'héllo 世界 🚀 café')
  assert.equal(blockText(baselineChunks), 'héllo 世界 🚀 café')
  assert.equal(finishOf(baselineChunks)?.reason.kind, 'stop')
  for (let index = 1; index < bytes.length; index += 1) {
    const chunks = await collectSse([bytes.subarray(0, index), bytes.subarray(index)])
    assert.equal(summarize(chunks), baseline, `mismatch when splitting stream at byte ${index}`)
  }
})

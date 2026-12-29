import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { Readable } from 'node:stream'
import { getEventListeners } from 'node:events'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import {
  decodedBodyStream,
  proxyFetch,
  readResponseHeaders,
  wrapResponse,
} from '../src/subscription-auth.js'

function readerFromChunks(chunks) {
  const queue = [...chunks]
  return {
    async read() {
      return queue.length === 0 ? undefined : queue.shift()
    },
  }
}

async function withTimeout(promise, ms, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function withProxyServer(handler, fn) {
  const sockets = new Set()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    handler(socket)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    return await fn(`http://127.0.0.1:${port}/`)
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => server.close(resolve))
  }
}

test('proxyFetch times out a stalled CONNECT attempt instead of hanging forever', async () => {
  const sockets = []
  await withProxyServer((socket) => {
    sockets.push(socket)
    // Accept the TCP connection and never answer CONNECT.
  }, async (proxy) => {
    await assert.rejects(
      withTimeout(
        proxyFetch('https://example.test/v1', {}, new URL(proxy), { connectTimeoutMs: 80 }),
        1500,
        'stalled CONNECT',
      ),
      /timed out/i,
    )
  })
  for (const socket of sockets) socket.destroy()
})

test('proxyFetch times out a stalled TLS handshake after CONNECT succeeds', async () => {
  const sockets = []
  await withProxyServer((socket) => {
    sockets.push(socket)
    socket.once('data', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      // Keep the tunnel open without completing a TLS handshake.
    })
  }, async (proxy) => {
    await assert.rejects(
      withTimeout(
        proxyFetch('https://example.test/v1', {}, new URL(proxy), { connectTimeoutMs: 80 }),
        1500,
        'stalled TLS handshake',
      ),
      /timed out/i,
    )
  })
  for (const socket of sockets) socket.destroy()
})

test('proxyFetch removes its abort listener when the TLS handshake fails', async () => {
  const sockets = []
  await withProxyServer((socket) => {
    sockets.push(socket)
    socket.once('data', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      socket.destroy()
    })
  }, async (proxy) => {
    const controller = new AbortController()
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    await assert.rejects(
      proxyFetch('https://example.test/v1', { signal: controller.signal }, new URL(proxy), { connectTimeoutMs: 500 }),
    )
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  })
  for (const socket of sockets) socket.destroy()
})

test('response text reads bodies larger than 4 MiB without truncation', async () => {
  const payload = Buffer.alloc(5 * 1024 * 1024 + 123, 0x61)
  const body = Readable.from([payload.subarray(0, 2 * 1024 * 1024), payload.subarray(2 * 1024 * 1024)])
  let cleaned = 0
  const response = wrapResponse(200, 'OK', {}, body, () => { cleaned += 1 })
  const text = await response.text()
  assert.equal(Buffer.byteLength(text), payload.length)
  assert.equal(text.startsWith('aaa'), true)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(cleaned >= 1, true)
})

test('decoded body stream completes immediately for Content-Length: 0 and no-body statuses', async () => {
  const hangingReader = { read() { return new Promise(() => {}) } }
  const zero = decodedBodyStream({ 'content-length': '0' }, Buffer.alloc(0), hangingReader)
  const zeroChunks = []
  await withTimeout((async () => {
    for await (const chunk of zero) zeroChunks.push(chunk)
  })(), 500, 'zero-length body')
  assert.equal(zeroChunks.length, 0)

  const noContent = decodedBodyStream({}, Buffer.alloc(0), hangingReader, 204)
  const noContentChunks = []
  await withTimeout((async () => {
    for await (const chunk of noContent) noContentChunks.push(chunk)
  })(), 500, '204 body')
  assert.equal(noContentChunks.length, 0)
})

test('decoded body stream rejects truncated content-length and chunked framing', async () => {
  const short = decodedBodyStream({ 'content-length': '10' }, Buffer.from('abcd'), readerFromChunks([]))
  await assert.rejects(async () => {
    for await (const _chunk of short) { /* drain */ }
  }, /truncated|ended before|Content-Length/i)

  const truncatedChunk = decodedBodyStream({ 'transfer-encoding': 'chunked' }, Buffer.from('5\r\nab'), readerFromChunks([]))
  await assert.rejects(async () => {
    for await (const _chunk of truncatedChunk) { /* drain */ }
  }, /chunk|truncated|ended/i)

  const badSize = decodedBodyStream({ 'transfer-encoding': 'chunked' }, Buffer.from('1g\r\nA\r\n0\r\n\r\n'), readerFromChunks([]))
  await assert.rejects(async () => {
    for await (const _chunk of badSize) { /* drain */ }
  }, /invalid HTTP chunk size/i)

  const badCrlf = decodedBodyStream({ 'transfer-encoding': 'chunked' }, Buffer.from('5\r\nhelloXX0\r\n\r\n'), readerFromChunks([]))
  await assert.rejects(async () => {
    for await (const _chunk of badCrlf) { /* drain */ }
  }, /chunk|CRLF/i)
})

test('decoded body stream decodes stacked content encodings in reverse order', async () => {
  const original = Buffer.from('stacked content-encoding payload')
  const stacked = brotliCompressSync(gzipSync(original))
  const stream = decodedBodyStream({ 'content-encoding': 'gzip, br' }, stacked, readerFromChunks([]))
  const chunks = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  assert.equal(Buffer.concat(chunks).toString('utf8'), original.toString('utf8'))
})

test('readResponseHeaders skips 1xx interim responses and enforces the 128 KiB limit before finding the terminator', async () => {
  const interim = readerFromChunks([
    Buffer.from('HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'),
  ])
  const response = await readResponseHeaders(interim, undefined, 500)
  assert.equal(response.status, 200)
  assert.equal(response.rest.toString('utf8'), 'ok')

  const huge = `HTTP/1.1 200 OK\r\nX-Test: ${'a'.repeat(140 * 1024)}\r\n\r\n`
  await assert.rejects(
    readResponseHeaders(readerFromChunks([Buffer.from(huge)]), undefined, 500),
    /exceed 128 KiB/i,
  )
})

test('proxyFetch rejects duplicate case-variant request headers before network I/O', async () => {
  await assert.rejects(
    proxyFetch('https://example.test/v1', { headers: { Host: 'a.example', host: 'b.example' } }, new URL('http://127.0.0.1:1'), { connectTimeoutMs: 100 }),
    /duplicate HTTP header/i,
  )
})

test('invalid Content-Length headers are rejected and HEAD responses expect no body', async () => {
  for (const value of ['abc', '-1', '10, 10', '']) {
    const stream = decodedBodyStream({ 'content-length': value }, Buffer.alloc(0), readerFromChunks([]))
    await assert.rejects(async () => {
      for await (const _chunk of stream) { /* drain */ }
    }, /Content-Length/i)
  }
  const hanging = { read() { return new Promise(() => {}) } }
  const head = decodedBodyStream({ 'content-length': '5' }, Buffer.alloc(0), hanging, 200, 'HEAD')
  const chunks = []
  await withTimeout((async () => {
    for await (const chunk of head) chunks.push(chunk)
  })(), 500, 'HEAD response')
  assert.equal(chunks.length, 0)
})

test('TLS SNI is only sent for DNS hostnames, never for IPv4 or IPv6 literals', async () => {
  const { tlsServernameFor } = await import('../src/subscription-auth.js')
  assert.equal(tlsServernameFor('example.test'), 'example.test')
  assert.equal(tlsServernameFor('127.0.0.1'), undefined)
  assert.equal(tlsServernameFor('[::1]'), undefined)
  assert.equal(tlsServernameFor('::1'), undefined)
})

test('unknown stacked Content-Encoding is passed through undecoded', async () => {
  const raw = Buffer.from('hello')
  const stream = decodedBodyStream({ 'content-encoding': 'gzip, x-unknown' }, raw, readerFromChunks([]))
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  assert.equal(Buffer.concat(chunks).toString('utf8'), 'hello')
})

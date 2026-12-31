import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import {
  SUBSCRIPTION_LEGACY_REFS,
  SUBSCRIPTION_VAULT_KEY,
  decodedBodyStream,
  proxyFetch,
  readResponseHeaders,
  resolveSubscriptionAuthWithCredentials,
  tlsServernameFor,
} from '../src/subscription-auth.js'
import { resolveAccountProxyCandidates } from '../src/account-proxy.js'
import { runImageGeneration } from '../src/image-generation.js'

const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const LOCALHOST_CERT = `-----BEGIN CERTIFICATE-----
MIIDHzCCAgegAwIBAgIUJ1lQWB2TWvFD9189BIRwd01JIOQwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTIzMTAxMDk0M1oXDTM2MTIy
ODAxMDk0M1owFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAyliwL/z+uuX7ymN3Tlq+whzehslvt6vvOulxKUcfoUzp
/7s6oNdcn0plBmOBQ0PwRupF9f0fgBuJoqBzF16dqZ2uz9s/6EJFlznbom9m0Q1K
iDJ5fi4TA4xbJbeHuG90Qpr4acCDeMBiJe8NR1Cj1/G0QxnEbGddW4sSFNqbD7f7
Qj7iTE9aLhZ0KdXIdzdSmNBxDTIubgsEjZQGEs3Jn/ZSjRAuMRA6lvdcE34NOPuf
DH0mHCFkdt1QyhxiD7sB2CvDUWRoZ9OcFOmI0Ldx/GAHXq4Xjl4GAb1hqTh3HG/g
nTqYA9pNlP+2PgMn3qbnBGXRDl77o6DhrcFvNr+DNQIDAQABo2kwZzAdBgNVHQ4E
FgQUK8fkL+kacduwl+eyXSgvDC0X0BwwHwYDVR0jBBgwFoAUK8fkL+kacduwl+ey
XSgvDC0X0BwwDwYDVR0TAQH/BAUwAwEB/zAUBgNVHREEDTALgglsb2NhbGhvc3Qw
DQYJKoZIhvcNAQELBQADggEBAGY/6+5PPW2A2HiqVcmXFC2coO70/CujeVQWHBip
ouaohxaO7XLxOT9l/N1FmWer5fOFHCr6XSuSpr1DFBNlBiMUjv8Hs4yeoZR7KVt3
cFf2StpDuRs6j2Wbt7htDRo2NVfysJB2L4UqMXhK9Uom65gNuzz+h3efCNxYu4F6
Q58cVY3m0Ngds+cg5WJ/4UWkkmQEtqKJ8RfcJ2YvWDB3KGqJDYGwjenmTbwT6xnk
nW0SW+BcFCclIl6s7xCrYL8az53Q2IKC1ggH0F/YRP2mrqRtLVhltMv6WV+G3HiK
lsND6QbNEWx1TjTjWSQOYf8A5FIpXRl/h25J/F41v6ZjTFY=
-----END CERTIFICATE-----`
const LOCALHOST_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDKWLAv/P665fvK
Y3dOWr7CHN6GyW+3q+866XEpRx+hTOn/uzqg11yfSmUGY4FDQ/BG6kX1/R+AG4mi
oHMXXp2pna7P2z/oQkWXOduib2bRDUqIMnl+LhMDjFslt4e4b3RCmvhpwIN4wGIl
7w1HUKPX8bRDGcRsZ11bixIU2psPt/tCPuJMT1ouFnQp1ch3N1KY0HENMi5uCwSN
lAYSzcmf9lKNEC4xEDqW91wTfg04+58MfSYcIWR23VDKHGIPuwHYK8NRZGhn05wU
6YjQt3H8YAderheOXgYBvWGpOHccb+CdOpgD2k2U/7Y+AyfepucEZdEOXvujoOGt
wW82v4M1AgMBAAECggEABfSOmZhNGPbBg9yMkNz2hfkFNZtXyI9CDGOoJcpcQco6
jYEXAc/aKoKtLtRz4/prvR09BOHicPSehuTzrjQ7LgL1jP7gxncDhvwNckjsEkAI
DwfJRUTu4KkGBQ9TP8LhUuqDtX0UgX52r7N1mmvi/pffByXgKZPwjqFXsrnCXDfa
ZcMwE4OXVRijG7Y/BuWeJ+ALidQrIFCkgM9r06etqURKW4SrE3yU2TlQG1y0Rz2J
Yf2clcJtbDjWQxym2fWxz9Ca9INBm2kSm4AKThvrLlGdzePVsJEbu7C57VHJv9E1
dQt2UK8/DDyOqOOOf5cCsXSICC/fHO4JgOENrApMiwKBgQDzUp9LdVLmLz9CnaLw
AhhQr3fR3c932IL39VE62glyYUl9OBAF5DLX8muEBtP/X8NOGZsZ/SG6PmkGBS3Y
YFkQ5vbVc2mu6ZIKK8s40T9x7eVdCtT3qb0BfS2hZiJl8NeG8EYf63HcNMzBgRzx
gd5Ji0iW5wuO3qEIjA/iBYTrpwKBgQDU44jIRjrUv2GNTRu4V3uNbRdPxG2JPUeG
nhEG2S8NWQFAJ6whpMAkT6Bk6VGZD1Q87RaSyQ8gA6PxDjTGb2d1FqrtlgP/0Gjl
03Fg5ncOBvwvtof55zjEtHUrNVfMyDD9PqxPBTMDZSmGOzNRLNNIqvdK01jqSQQ2
+kocCKRFwwKBgGlIVb6rvDv3M5MabDcXYPgAhILdS/jaSQkLL6OcVjwUllzFFkHG
VK2VqinNXouAHxy6/Z6IJcDVYlIFiam3PrKOjT0cnBzf2Z3nBx7Fg4NDYVwZ5L5o
xmxPgp/0dmvPgyJS8rS7BmA2xGXx/NkOzWTbDISm4hxmfh0ZpYGxy6q/AoGBALaN
Xo+OWYhxjC9kva53pgUCVQkbwWn72EfBZ4xd1JE3j3D6FArNgc4hUcL2p/f+Qxfz
nnXEX2nudTiSHANFKIwpIe2VxFwq1Kivhfu35MNsjfhEJ5nOAsn6jLa+iUmbKRcg
FRW1uabhqpfmT/z92TfpEyFg1lAgyLJ0MfSUHHmNAoGABPPdTKJOsxaE3Tv0MkRr
3WQdeWIfxR1oQVtuZUdXFAOSor6/i4cRfDolIHXsQOSirG19gJbQ6iUUep2ML/5s
O6j9hI/p/LyxrugVq8TZHwPdZUOD7dPFejymi1Mym5KT2RPieKN7XVthTBNgYKAU
Brm1SyZuTcHag9wW8GFWgwM=
-----END PRIVATE KEY-----`

function jwt(payload) {
  return ['e30', Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url'), 'sig'].join('.')
}

function makeCredential({ accountId = 'acct_123', expires = 9_000_000, access = undefined, refresh = 'refresh-1' } = {}) {
  return {
    type: 'oauth',
    access: access ?? jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId } }),
    refresh,
    expires,
    accountId,
  }
}

function vaultFor(credential) {
  return {
    kind: 'grant',
    payload: {
      version: 1,
      activeId: 'account-1',
      accounts: [{ id: 'account-1', label: 'Account 1', credential }],
    },
  }
}

function makeCredentials({ vault = undefined, refs = {} } = {}) {
  let record = vault === undefined ? undefined : structuredClone(vault)
  const refValues = new Map(Object.entries(refs))
  return {
    async readRecord(key) {
      assert.equal(key, SUBSCRIPTION_VAULT_KEY)
      return record === undefined ? undefined : structuredClone(record)
    },
    async modifyRecord(key, mutate) {
      assert.equal(key, SUBSCRIPTION_VAULT_KEY)
      const next = await mutate(record === undefined ? undefined : structuredClone(record))
      if (next !== undefined) record = structuredClone(next)
      return record === undefined ? undefined : structuredClone(record)
    },
    async resolve(ref) {
      const value = refValues.get(ref)
      return value === undefined ? undefined : { value }
    },
    async set(ref, value) {
      refValues.set(ref, value)
    },
    snapshot() {
      return { record: record === undefined ? undefined : structuredClone(record), refs: Object.fromEntries(refValues) }
    },
  }
}

const CORDIS_ORIGINAL = Symbol.for('cordis.original')

function cordisProxy(target) {
  return new Proxy(target, {
    get(object, property, receiver) {
      if (property === CORDIS_ORIGINAL) return object
      return Reflect.get(object, property, receiver)
    },
  })
}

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

async function withTrustedCerts(certs, fn) {
  const previous = tls.getCACertificates('default')
  tls.setDefaultCACertificates([...previous, ...certs])
  try {
    return await fn()
  } finally {
    tls.setDefaultCACertificates(previous)
  }
}

async function withForwardProxy(fn) {
  const sockets = new Set()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    let buffer = Buffer.alloc(0)
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      const lineEnd = buffer.indexOf('\r\n\r\n')
      if (lineEnd < 0) return
      socket.off('data', onData)
      const head = buffer.subarray(0, lineEnd).toString('latin1')
      const match = /^CONNECT ([^\s]+) /.exec(head)
      if (match === null) {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
        return
      }
      const target = match[1]
      const colon = target.lastIndexOf(':')
      const host = target.slice(0, colon).replace(/^\[|\]$/g, '')
      const port = Number(target.slice(colon + 1))
      const connectHost = host === 'localhost.' || host === 'localhost' ? '127.0.0.1' : host
      const upstream = net.connect(port, connectHost, () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        const rest = buffer.subarray(lineEnd + 4)
        if (rest.length > 0) upstream.write(rest)
        socket.pipe(upstream)
        upstream.pipe(socket)
      })
      upstream.on('error', () => socket.destroy())
    }
    socket.on('data', onData)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    return await fn(`http://127.0.0.1:${server.address().port}/`)
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => server.close(resolve))
  }
}

async function withHttpsServer({ cert, key }, fn) {
  const servernames = []
  const server = https.createServer({ cert, key }, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  server.on('secureConnection', (socket) => {
    servernames.push(socket.servername || null)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    return await fn({ port, servernames })
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
}

test('r10 imagegen JSON error detail is redacted before truncation and length-capped', async () => {
  const root = await mkdtemp(join(process.env.DSH_HOME, 'r10-img-json-'))
  const baseDeps = {
    sessionId: 's',
    callId: 'c',
    codexHome: root,
    baseURL: 'https://chatgpt.com/backend-api',
    auth: { access: 'tok', accountId: 'acct' },
    signal: new AbortController().signal,
  }
  try {
    const huge = await runImageGeneration({ prompt: 'x' }, {
      ...baseDeps,
      fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'A'.repeat(10_000) } }), { status: 400 }),
    }).catch((error) => error)
    assert.ok(huge instanceof Error)
    assert.ok(huge.message.length <= 1300, `expected capped error, got ${huge.message.length}`)
    assert.match(huge.message, /^image generation failed: A+/)

    const withSecret = await runImageGeneration({ prompt: 'x' }, {
      ...baseDeps,
      fetchImpl: async () => new Response(JSON.stringify({
        error: { message: 'B'.repeat(100) + ' sk-SECRET-123456789 ' + 'C'.repeat(5000) },
      }), { status: 400 }),
    }).catch((error) => error)
    assert.ok(withSecret instanceof Error)
    assert.ok(withSecret.message.length <= 1300)
    assert.match(withSecret.message, /\[REDACTED\]/)
    assert.doesNotMatch(withSecret.message, /SECRET/)

    const boundarySecret = await runImageGeneration({ prompt: 'x' }, {
      ...baseDeps,
      fetchImpl: async () => new Response(JSON.stringify({
        error: { message: 'D'.repeat(1100) + ' sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX ' + 'E'.repeat(500) },
      }), { status: 400 }),
    }).catch((error) => error)
    assert.ok(boundarySecret instanceof Error)
    assert.ok(boundarySecret.message.length <= 1300)
    assert.match(boundarySecret.message, /\[REDACTED\]/)
    assert.doesNotMatch(boundarySecret.message, /sk-proj|sk-A/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('r10 imagegen non-JSON error body is redacted before the 300-char slice', async () => {
  const root = await mkdtemp(join(process.env.DSH_HOME, 'r10-img-text-'))
  const baseDeps = {
    sessionId: 's',
    callId: 'c',
    codexHome: root,
    baseURL: 'https://chatgpt.com/backend-api',
    auth: { access: 'tok', accountId: 'acct' },
    signal: new AbortController().signal,
  }
  try {
    const atBoundary = 'x'.repeat(295) + ' ' + 'sk-ABCDEFGHIJKLMNOPQRSTUVWX'
    const caught = await runImageGeneration({ prompt: 'x' }, {
      ...baseDeps,
      fetchImpl: async () => new Response(atBoundary, { status: 400 }),
    }).catch((error) => error)
    assert.ok(caught instanceof Error)
    assert.doesNotMatch(caught.message, /sk-A|sk-/)
    assert.ok(caught.message.length <= 330, `expected 300-char detail, got ${caught.message.length}`)

    const leadingSecret = await runImageGeneration({ prompt: 'x' }, {
      ...baseDeps,
      fetchImpl: async () => new Response('password=SuperSecret12345 ' + 'B'.repeat(1000), { status: 400 }),
    }).catch((error) => error)
    assert.ok(leadingSecret instanceof Error)
    assert.match(leadingSecret.message, /password=\[REDACTED\]/)
    assert.doesNotMatch(leadingSecret.message, /SuperSecret/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('r10 JSON parse errors never echo response or credential snippets', async () => {
  const root = await mkdtemp(join(process.env.DSH_HOME, 'r10-json-parse-'))
  const baseDeps = {
    sessionId: 's',
    callId: 'c',
    codexHome: root,
    baseURL: 'https://chatgpt.com/backend-api',
    auth: { access: 'tok', accountId: 'acct' },
    signal: new AbortController().signal,
  }
  try {
    for (const body of [
      'password=SuperSecret12345',
      'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX1234567890',
      '{"t": sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX1234567890}',
      '{"a": 1, "b": "ok", "c": sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX1234567890}',
      '[sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX1234567890]',
    ]) {
      const caught = await runImageGeneration({ prompt: 'x' }, {
        ...baseDeps,
        fetchImpl: async () => new Response(body, { status: 200 }),
      }).catch((error) => error)
      assert.ok(caught instanceof Error)
      assert.match(caught.message, /failed to decode image generation response|not valid JSON/i)
      assert.doesNotMatch(caught.message, /SuperSecret|password=|sk-proj|sk-SECRET/)
    }

    for (const body of [
      'sk-SECRET-123456789',
      'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX1234567890',
      '{"t": sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX1234567890}',
      '{"a": 1, "b": "ok", "c": sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX1234567890}',
    ]) {
      const credentials = makeCredentials({ vault: vaultFor(makeCredential({ expires: 1 })) })
      await assert.rejects(
        resolveSubscriptionAuthWithCredentials(credentials, {
          env: {},
          now: 1_000_000,
          fetchImpl: async () => new Response(body, { status: 200 }),
        }),
        (error) => {
          assert.match(error.message, /invalid JSON/i)
          assert.doesNotMatch(error.message, /sk-proj|sk-SECRET|sk-proj-AB/)
          return true
        },
      )
    }

    for (const value of [
      'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX1234567890',
      'sk-SECRET-123456789',
      '{"t": sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX1234567890}',
    ]) {
      const credentials = makeCredentials({ refs: { [SUBSCRIPTION_LEGACY_REFS[0]]: value } })
      await assert.rejects(
        resolveSubscriptionAuthWithCredentials(credentials, {
          env: {},
          fetchImpl: async () => { throw new Error('must not fetch') },
        }),
        (error) => {
          assert.match(error.message, /malformed/i)
          assert.doesNotMatch(error.message, /sk-proj|sk-SECRET|sk-proj-AB/)
          return true
        },
      )
    }

    const home = join(root, 'home')
    await mkdir(join(home, 'state', 'codex-subscription'), { recursive: true })
    await writeFile(
      join(home, 'state', 'codex-subscription', 'account-proxies.json'),
      'user:SecretPass@127.0.0.1:2222',
    )
    const plan = resolveAccountProxyCandidates({ env: { DSH_HOME: home } })
    assert.ok(plan.error instanceof Error)
    assert.match(plan.error.message, /not valid JSON/)
    assert.doesNotMatch(plan.error.message, /SecretPass|user:Sec/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('r10 refresh body and non-2xx aborts preserve AbortError', async () => {
  for (const branch of ['non-2xx', 'success']) {
    const credentials = makeCredentials({ vault: vaultFor(makeCredential({ expires: 1 })) })
    const controller = new AbortController()
    let fetched = 0
    const fetchImpl = async (url, init) => {
      fetched += 1
      const signal = init.signal
      const waitForAbort = () => new Promise((_, reject) => {
        const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        if (signal.aborted) abort()
        else signal.addEventListener('abort', abort, { once: true })
      })
      setTimeout(() => controller.abort(new Error('caller cancelled')), 20)
      if (branch === 'non-2xx') {
        return { ok: false, status: 401, text: waitForAbort, json: async () => { throw new Error('unused') } }
      }
      return { ok: true, status: 200, text: async () => '', json: waitForAbort }
    }
    await assert.rejects(
      resolveSubscriptionAuthWithCredentials(credentials, {
        env: {},
        now: 1_000_000,
        fetchImpl,
        signal: controller.signal,
      }),
      (error) => {
        assert.equal(error.name, 'AbortError')
        return true
      },
    )
    assert.equal(fetched, 1)
  }
})

test('r10 refresh rejects non-positive/non-finite expires_in and clamps absurd lifetimes', async () => {
  const freshAccess = jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_123', nonce: 'fresh' } })
  const maxLifetimeMs = 366 * 24 * 60 * 60 * 1000
  for (const expiresIn of [0, -60, Number.NaN, Number.POSITIVE_INFINITY]) {
    const credentials = makeCredentials({ vault: vaultFor(makeCredential({ expires: 1 })) })
    let fetched = 0
    const fetchImpl = async () => {
      fetched += 1
      if (!Number.isFinite(expiresIn)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: freshAccess, refresh_token: 'refresh-2', expires_in: expiresIn }),
        }
      }
      return new Response(JSON.stringify({ access_token: freshAccess, refresh_token: 'refresh-2', expires_in: expiresIn }), { status: 200 })
    }
    await assert.rejects(
      resolveSubscriptionAuthWithCredentials(credentials, { env: {}, now: 1_000_000, fetchImpl }),
      /expires_in|missing required fields|invalid/i,
    )
    assert.equal(fetched, 1)
    const stored = credentials.snapshot().record.payload.accounts[0].credential
    assert.equal(stored.refresh, 'refresh-1')
    assert.equal(stored.expires, 1)
  }

  const credentials = makeCredentials({ vault: vaultFor(makeCredential({ expires: 1 })) })
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return new Response(JSON.stringify({ access_token: freshAccess, refresh_token: 'refresh-2', expires_in: 1e308 }), { status: 200 })
  }
  const auth = await resolveSubscriptionAuthWithCredentials(credentials, { env: {}, now: 1_000_000, fetchImpl })
  const stored = credentials.snapshot().record.payload.accounts[0].credential
  assert.equal(auth.access, freshAccess)
  assert.equal(Number.isFinite(auth.expires), true)
  assert.equal(Number.isFinite(stored.expires), true)
  assert.ok(auth.expires > 1_000_000)
  assert.ok(stored.expires <= 1_000_000 + maxLifetimeMs)
  assert.equal(stored.refresh, 'refresh-2')
  const again = await resolveSubscriptionAuthWithCredentials(credentials, { env: {}, now: 1_000_000, fetchImpl })
  assert.equal(again.access, freshAccess)
  assert.equal(calls, 1)

  const legacy = makeCredentials({
    refs: { [SUBSCRIPTION_LEGACY_REFS[0]]: JSON.stringify(makeCredential({ expires: 1 })) },
  })
  let legacyCalls = 0
  const legacyFetch = async () => {
    legacyCalls += 1
    return new Response(JSON.stringify({ access_token: freshAccess, refresh_token: 'refresh-legacy-2', expires_in: 1e308 }), { status: 200 })
  }
  const legacyAuth = await resolveSubscriptionAuthWithCredentials(legacy, { env: {}, now: 1_000_000, fetchImpl: legacyFetch })
  const saved = JSON.parse(legacy.snapshot().refs[SUBSCRIPTION_LEGACY_REFS[0]])
  assert.equal(legacyAuth.source, 'legacy')
  assert.equal(Number.isFinite(legacyAuth.expires), true)
  assert.equal(Number.isFinite(saved.expires), true)
  assert.ok(saved.expires <= 1_000_000 + maxLifetimeMs)
  const legacyAgain = await resolveSubscriptionAuthWithCredentials(legacy, { env: {}, now: 1_000_000, fetchImpl: legacyFetch })
  assert.equal(legacyAgain.access, freshAccess)
  assert.equal(legacyCalls, 1)
})

test('r10 imagegen request id strips C1, line separators, bidi and zero-width characters', async () => {
  const root = await mkdtemp(join(process.env.DSH_HOME, 'r10-img-id-'))
  const baseDeps = {
    sessionId: 's',
    callId: 'c',
    codexHome: root,
    baseURL: 'https://chatgpt.com/backend-api',
    auth: { access: 'tok', accountId: 'acct' },
    signal: new AbortController().signal,
  }
  try {
    const badId = 'req\u0085one\u2028two\u2029three\u202e\u2066\u200b\u200d\ufeff-four'
    const caught = await runImageGeneration({ prompt: 'x' }, {
      ...baseDeps,
      fetchImpl: async () => ({
        ok: false,
        status: 400,
        headers: { get: (name) => (name === 'x-codex-imagegen-request-id' ? badId : null) },
        async text() { return JSON.stringify({ error: { message: 'ok' } }) },
      }),
    }).catch((error) => error)
    assert.ok(caught instanceof Error)
    assert.doesNotMatch(caught.message, /[\u0080-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\u200b-\u200f\ufeff]/)
    assert.match(caught.message, /req one two three/)
    assert.match(caught.message, /-four\)$/)

    const result = await runImageGeneration({ prompt: 'x' }, {
      ...baseDeps,
      includeDebug: true,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: { get: (name) => (name === 'x-codex-imagegen-request-id' ? badId : null) },
        async json() { return { data: [{ b64_json: TINY_PNG }] } },
        async text() { return '' },
      }),
    })
    assert.equal(typeof result.requestId, 'string')
    assert.doesNotMatch(result.requestId, /[\u0080-\u009f\u2028\u2029\u200b-\u200f\ufeff]/)
    assert.match(result.requestId, /req one two three/)

    const secretCaught = await runImageGeneration({ prompt: 'x' }, {
      ...baseDeps,
      fetchImpl: async () => ({
        ok: false,
        status: 400,
        headers: { get: (name) => (name === 'x-codex-imagegen-request-id' ? 'req-sk-image-SECRET-12345' : null) },
        async text() { return JSON.stringify({ error: { message: 'ok' } }) },
      }),
    }).catch((error) => error)
    assert.ok(secretCaught instanceof Error)
    assert.doesNotMatch(secretCaught.message, /SECRET/)
    assert.match(secretCaught.message, /\[REDACTED\]/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('r10 refresh lock follows fresh Cordis service proxies and keeps distinct credentials concurrent', async () => {
  const oldCredential = makeCredential({ expires: 1 })
  const freshAccess = jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_123', nonce: 'fresh' } })
  let releaseGate
  const gate = new Promise((resolve) => { releaseGate = resolve })
  let startedResolve
  const started = new Promise((resolve) => { startedResolve = resolve })
  let fetches = 0
  const raw = makeCredentials({ vault: vaultFor(oldCredential) })
  const proxyA = cordisProxy(raw)
  const proxyB = cordisProxy(raw)
  const fetchImpl = async () => {
    fetches += 1
    startedResolve()
    await gate
    return new Response(JSON.stringify({ access_token: freshAccess, refresh_token: 'refresh-2', expires_in: 3600 }), { status: 200 })
  }
  const first = resolveSubscriptionAuthWithCredentials(proxyA, { env: {}, now: 1_000_000, fetchImpl })
  await withTimeout(started, 1000, 'refresh start')
  const second = resolveSubscriptionAuthWithCredentials(proxyB, { env: {}, now: 1_000_000, fetchImpl })
  let during
  try {
    await new Promise((resolve) => setTimeout(resolve, 40))
    during = fetches
  } finally {
    releaseGate()
  }
  const [authA, authB] = await Promise.all([first, second])
  assert.equal(during, 1)
  assert.equal(fetches, 1)
  assert.equal(authA.access, freshAccess)
  assert.equal(authB.access, freshAccess)

  const expiredA = makeCredential({ accountId: 'acct_A', expires: 1 })
  const credentialsA = makeCredentials({ vault: vaultFor(expiredA) })
  let releaseA
  const gateA = new Promise((resolve) => { releaseA = resolve })
  let startedA
  const startedAPromise = new Promise((resolve) => { startedA = resolve })
  const pendingA = resolveSubscriptionAuthWithCredentials(credentialsA, {
    env: {},
    now: 1_000_000,
    fetchImpl: async () => {
      startedA()
      await gateA
      return new Response(JSON.stringify({ access_token: freshAccess, refresh_token: 'refresh-a2', expires_in: 3600 }), { status: 200 })
    },
  })
  await withTimeout(startedAPromise, 1000, 'refresh A start')
  const expiredB = makeCredential({ accountId: 'acct_B', expires: 1 })
  const credentialsB = makeCredentials({ vault: vaultFor(expiredB) })
  const freshB = jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_B', nonce: 'b' } })
  let fetchesB = 0
  let authBService
  try {
    authBService = await withTimeout(
      resolveSubscriptionAuthWithCredentials(credentialsB, {
        env: {},
        now: 1_000_000,
        fetchImpl: async () => {
          fetchesB += 1
          return new Response(JSON.stringify({ access_token: freshB, refresh_token: 'refresh-b2', expires_in: 3600 }), { status: 200 })
        },
      }),
      300,
      'refresh B concurrent',
    )
  } finally {
    releaseA()
  }
  assert.equal(fetchesB, 1)
  assert.equal(authBService.access, freshB)
  const authAService = await pendingA
  assert.equal(authAService.access, freshAccess)
})

test('r10 Content-Encoding layers are capped at 8', async () => {
  let payload = Buffer.from('stacked-content-encoding')
  for (let index = 0; index < 8; index += 1) payload = gzipSync(payload)
  const stream = decodedBodyStream(
    { 'content-encoding': Array(8).fill('gzip').join(',') },
    payload,
    readerFromChunks([]),
  )
  const chunks = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  assert.equal(Buffer.concat(chunks).toString('utf8'), 'stacked-content-encoding')

  assert.throws(
    () => decodedBodyStream(
      { 'content-encoding': Array(9).fill('gzip').join(',') },
      Buffer.alloc(0),
      readerFromChunks([]),
    ),
    /Content-Encoding|layer/i,
  )
})

test('r10 cumulative 128 KiB response header limit includes 1xx interim responses', async () => {
  const interim = Buffer.from('HTTP/1.1 100 Continue\r\n\r\n')
  const ok = Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')
  const acceptedReader = readerFromChunks([
    Buffer.concat([...Array(1000).fill(interim), ok]),
  ])
  const response = await readResponseHeaders(acceptedReader, undefined, 2000)
  assert.equal(response.status, 200)
  assert.equal(response.rest.toString('utf8'), 'ok')

  const floodReader = readerFromChunks([
    Buffer.concat(Array.from({ length: 5300 }, () => interim)),
    ok,
  ])
  await assert.rejects(
    readResponseHeaders(floodReader, undefined, 2000),
    /exceed 128 KiB/i,
  )
})

test('r10 trailing-dot hostnames are normalized for SNI and IP-like hostnames send no SNI', async () => {
  assert.equal(tlsServernameFor('localhost.'), 'localhost')
  assert.equal(tlsServernameFor('example.test.'), 'example.test')
  assert.equal(tlsServernameFor('localhost'), 'localhost')
  assert.equal(tlsServernameFor('127.0.0.1'), undefined)
  assert.equal(tlsServernameFor('127.0.0.1.'), undefined)
  assert.equal(tlsServernameFor('[::1]'), undefined)
  assert.equal(tlsServernameFor('.'), undefined)

  await withTrustedCerts([LOCALHOST_CERT], async () => {
    await withForwardProxy(async (proxy) => {
      await withHttpsServer({ cert: LOCALHOST_CERT, key: LOCALHOST_KEY }, async ({ port, servernames }) => {
        const response = await proxyFetch(`https://localhost.:${port}/`, {}, proxy)
        assert.equal(response.status, 200)
        assert.equal(await response.text(), 'ok')
        assert.deepEqual(servernames, ['localhost'])
      })
    })
  })
})

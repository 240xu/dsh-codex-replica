import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  SUBSCRIPTION_VAULT_KEY,
  decodedBodyStream,
  proxyFetch,
  resolveSubscriptionAuth,
  resolveSubscriptionAuthWithCredentials,
} from '../src/subscription-auth.js'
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
const IP_CERT = `-----BEGIN CERTIFICATE-----
MIIDGjCCAgKgAwIBAgIUPXh8HNCwWKC1ehKVqOBvh1o06Z4wDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJMTI3LjAuMC4xMB4XDTI2MTIzMTAxMDk0NFoXDTM2MTIy
ODAxMDk0NFowFDESMBAGA1UEAwwJMTI3LjAuMC4xMIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAuf+/HPtoxbVkXLiDBmG64TkiAWi6HiSyc1wR2P8aubVP
RFyDOjbcxEDcTHP+tPVQY9ORto5DInucQjIczdytQgXDMyq4ibB9LSVkKHgd9gEk
sefb1RxoTRnwSyVS0vxEmKNQlL295YuVPodjvnpDkjPZdDTDCGSV3/JC0cJnNNvt
VrQSe291MJxi4uZyAL+GzlP2pU1/2d1VlBDub3NXh9I0od0ttOFgiVyGVWaCD2Zu
L6sJvsGlbjkxkrxZQhGF1zcpeTYIHSrxIX+gtjzs8OZIhX8caC1qaNy1SWsz5UM1
LStpywSGtLx4PJMqknqrDRgFjSR/c9Q9WvPGN/HIEwIDAQABo2QwYjAdBgNVHQ4E
FgQUQ5fzgaijGKJtIJuKI93DjvuD8HEwHwYDVR0jBBgwFoAUQ5fzgaijGKJtIJuK
I93DjvuD8HEwDwYDVR0TAQH/BAUwAwEB/zAPBgNVHREECDAGhwR/AAABMA0GCSqG
SIb3DQEBCwUAA4IBAQCxu1X0qKrbE88VPTjSJYitq9PqN5If21XuQtLxg3TzHdeN
i/AZwxWk6NfRboEkACDDcf5TGYegY3jrK27DzdRxhiAM5S2qSf43T1p1iXXMmtg7
E1Wxz1vKENB7MudH1uS/OxOp6vQBdfa+9ul3RkcbTbsZF+PJKM2gJRhQGvxGbcbX
LozUhhgzO75DwNGF8Ke4p4nb3rq6/a1UYCTOZe0I7NoVJm0IYmWhwbfkwvSyjWWD
ieIzry/nquRWlrH529mblk7ilap7JbQM1v9sADijRIGknm3BDsH88EH4ZbcvQRdm
0gnnqoldAm7cBiplaBs9L5Bt9WnYYcTFNwlhm+SA
-----END CERTIFICATE-----`
const IP_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQC5/78c+2jFtWRc
uIMGYbrhOSIBaLoeJLJzXBHY/xq5tU9EXIM6NtzEQNxMc/609VBj05G2jkMie5xC
MhzN3K1CBcMzKriJsH0tJWQoeB32ASSx59vVHGhNGfBLJVLS/ESYo1CUvb3li5U+
h2O+ekOSM9l0NMMIZJXf8kLRwmc02+1WtBJ7b3UwnGLi5nIAv4bOU/alTX/Z3VWU
EO5vc1eH0jSh3S204WCJXIZVZoIPZm4vqwm+waVuOTGSvFlCEYXXNyl5NggdKvEh
f6C2POzw5kiFfxxoLWpo3LVJazPlQzUtK2nLBIa0vHg8kyqSeqsNGAWNJH9z1D1a
88Y38cgTAgMBAAECggEABhV5yy6PYHAs0TpD0ZCey+vSKJj5WtpjxTw3ZTwARB93
G/WpYTJsNDXUPuKdwTjeS/WeqDRXuSgGlhpiMNBNZoHJFG0K+ONUpNu6k/b3MUBw
/SoSrxItIzXRqKjsNZ8vdeKu/xPZw0lhNK4PCCr4TNmfUkVrimRn4URhBSVxD3HX
2s1CNt+2nAcYq1STgTTteyKDrx4IReC90ftOKh8LuU7lEyoh01/iAdLXsgRCR8q9
FAq4c/U4k7E4kDtSoSGuojL+zTpssRTs4jJL7MTCDPPcrPY3kZgzG1DD5i/yGnYm
fGWwoN4mENuotRdddpArHH0MDhGuwktvlFT97IY3kQKBgQDocsQYzhA7VXpovvno
u5UQx9xaMquwfoD0eO7SuaGBKVi+omCCVj4kIcmCl6enZeaoCfk3+QCX22kHoHgR
FefGBPQyClGBxDMRcazANYeYLumZ1/RTJB8Lb7JLved1IgFjyvxS3NPnUZjAiZuZ
O4aBIc/QgBVa1OrCaZtCRQ1X+wKBgQDM2C5FiK2rBNiRrNTUsN9NdEu5tdIW3H5e
8xytUFN30xNPTF6n7PF9uTJrkzymMK6aTlJsEE/lnhAafKZsV8EqAFKwtXvNOTVC
tmkD4jG115ze/CyUL4DkYqFUnLCnG8ILCd7gAnBIP5/jZbuDGOYIASg3i4SidDco
upUcd9TcyQKBgEekb6oRgNE4xDSaf93qSsRURScLrP0F0GsJBtqt2gg8HR0MYOBr
AlYSj9APO94NOy0ZfdVximxDdLikDb1+WeQfTMBLi9mKBg9fUNYg6XzPILKI68Xg
QS0+LN7JVhg09eay/lfvteP6szDMeMeeoBMWv71MbMiFDSIEeJTRQY6XAoGAZ4u/
mBaG8zP35WtgCkN+HUD0JmPqVvQOTSDHFjTMfH2N/T+1eV0klVDQU+CRf9CL8iQ1
NbrpKEDGEx1/YrTZR8nyArE6a3rHmXlrjDMCvdDH00/VmPKKTOgudP7frRky9TGA
H+wbpenDgMckChjD7rfnBGzaFuR4HXZzeXh5eUECgYBJoPFr02vpluQB6zKwsUlb
/nCgaeqOPlaxkUJXZbVV5ydNIKEhCuhv+mxpLi+NoGLoahdym+EAAphcCJFymfvN
+FgYKR5wAZs83ZDqeHc+H4eWcQrt1EjyYcBM/bW15lScQQEDHVIpKU1fNHztM7rl
nB7AFh0EzTevH+WZzhYykg==
-----END PRIVATE KEY-----`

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
      const upstream = net.connect(port, host, () => {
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

async function withHttpsServer({ cert, key }, handler, fn) {
  const servernames = []
  const server = https.createServer({ cert, key }, handler)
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

async function withTrustedCerts(certs, fn) {
  const previous = tls.getCACertificates('default')
  tls.setDefaultCACertificates([...previous, ...certs])
  try {
    return await fn()
  } finally {
    tls.setDefaultCACertificates(previous)
  }
}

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

function vaultRecord(credential) {
  return {
    kind: 'grant',
    payload: {
      version: 1,
      activeId: 'account-1',
      accounts: [{ id: 'account-1', label: 'Account 1', credential }],
    },
  }
}

function makeVaultCredentials(credential, { onChange } = {}) {
  let record = vaultRecord(credential)
  const refs = new Map()
  return {
    async readRecord(key) {
      assert.equal(key, SUBSCRIPTION_VAULT_KEY)
      return structuredClone(record)
    },
    async modifyRecord(key, mutate) {
      assert.equal(key, SUBSCRIPTION_VAULT_KEY)
      const next = await mutate(structuredClone(record))
      if (next !== undefined) {
        record = structuredClone(next)
        onChange?.(record)
      }
      return structuredClone(record)
    },
    async resolve() { return undefined },
    async set(ref, value) { refs.set(ref, value) },
  }
}

function readerFromChunks(chunks) {
  const queue = [...chunks]
  return {
    async read() {
      if (queue.length === 0) return undefined
      const next = queue.shift()
      return typeof next === 'function' ? next() : next
    },
  }
}

test('IP-literal HTTPS validates the target IP certificate and never sends SNI', async () => {
  await withTrustedCerts([LOCALHOST_CERT, IP_CERT], async () => {
    await withForwardProxy(async (proxy) => {
      await withHttpsServer({ cert: LOCALHOST_CERT, key: LOCALHOST_KEY }, (req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('ok')
      }, async ({ port, servernames }) => {
        await assert.rejects(
          withTimeout(proxyFetch(`https://127.0.0.1:${port}/`, {}, proxy), 2000, 'wrong IP certificate'),
          (error) => {
            assert.equal(error.code, 'ERR_TLS_CERT_ALTNAME_INVALID')
            assert.match(error.message, /IP: 127\.0\.0\.1/)
            return true
          },
        )
        assert.equal(servernames.every((name) => !name), true)
      })

      await withHttpsServer({ cert: IP_CERT, key: IP_KEY }, (req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('ok')
      }, async ({ port, servernames }) => {
        const response = await withTimeout(
          proxyFetch(`https://127.0.0.1:${port}/`, {}, proxy),
          2000,
          'valid IP certificate',
        )
        assert.equal(response.status, 200)
        assert.equal(await response.text(), 'ok')
        assert.equal(servernames.every((name) => !name), true)
      })
    })
  })
})

test('proxyFetch times out a stalled response body after headers arrive', async () => {
  await withTrustedCerts([LOCALHOST_CERT], async () => {
    await withForwardProxy(async (proxy) => {
      await withHttpsServer({ cert: LOCALHOST_CERT, key: LOCALHOST_KEY }, (req, res) => {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' })
        res.write('{"access_token":"')
        // Never finish the response body.
      }, async ({ port }) => {
        const response = await withTimeout(
          proxyFetch(
            `https://localhost:${port}/`,
            {},
            proxy,
            { responseHeadersTimeoutMs: 100, responseBodyTimeoutMs: 120 },
          ),
          2000,
          'stalled body headers',
        )
        assert.equal(response.status, 200)
        await assert.rejects(
          withTimeout(response.text(), 1500, 'outer body wait'),
          /proxy response body timed out|ETIMEDOUT/i,
        )
      })
    })
  })
})

test('proxyFetch body idle timeout resets while a response streams', async () => {
  await withTrustedCerts([LOCALHOST_CERT], async () => {
    await withForwardProxy(async (proxy) => {
      await withHttpsServer({ cert: LOCALHOST_CERT, key: LOCALHOST_KEY }, async (req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.write('a')
        await new Promise((resolve) => setTimeout(resolve, 80))
        res.write('b')
        await new Promise((resolve) => setTimeout(resolve, 80))
        res.write('c')
        res.end()
      }, async ({ port }) => {
        const response = await withTimeout(
          proxyFetch(
            `https://localhost:${port}/`,
            {},
            proxy,
            { responseHeadersTimeoutMs: 200, responseBodyTimeoutMs: 150 },
          ),
          3000,
          'streaming body headers',
        )
        assert.equal(await response.text(), 'abc')
      })
    })
  })
})

test('OAuth refresh timeout aborts a stalled token request instead of hanging forever', async () => {
  const expired = makeCredential({ expires: 1 })
  const credentials = makeVaultCredentials(expired)
  await assert.rejects(
    withTimeout(
      resolveSubscriptionAuthWithCredentials(credentials, {
        env: { DSH_HOME: join(process.env.DSH_HOME, 'no-proxy-dir') },
        proxy: new URL('http://127.0.0.1:9'),
        now: 1_000_000,
        refreshTimeoutMs: 80,
        fetchImpl: async () => new Promise(() => {}),
      }),
      1500,
      'outer refresh wait',
    ),
    /OpenAI Codex token refresh timed out|ETIMEDOUT/i,
  )
})

test('an unrelated fresh credential resolves while another credential refresh is stalled', async () => {
  const expired = makeCredential({ expires: 1 })
  const credentialsA = makeVaultCredentials(expired)
  let startedResolve
  const started = new Promise((resolve) => { startedResolve = resolve })
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const freshAccessA = jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_123' } })
  const pendingA = resolveSubscriptionAuthWithCredentials(credentialsA, {
    env: { DSH_HOME: join(process.env.DSH_HOME, 'no-proxy-dir') },
    proxy: new URL('http://127.0.0.1:9'),
    now: 1_000_000,
    refreshTimeoutMs: 5_000,
    fetchImpl: async () => {
      startedResolve()
      await gate
      return new Response(JSON.stringify({
        access_token: freshAccessA,
        refresh_token: 'refresh-a-2',
        expires_in: 3600,
      }), { status: 200 })
    },
  })
  await withTimeout(started, 1000, 'refresh A start')

  const credentialsB = makeVaultCredentials(makeCredential({ accountId: 'acct_B', expires: 9_000_000 }))
  const authB = await withTimeout(
    resolveSubscriptionAuthWithCredentials(credentialsB, {
      env: { DSH_HOME: join(process.env.DSH_HOME, 'no-proxy-dir') },
      now: 1_000_000,
      fetchImpl: async () => { throw new Error('fresh credential must not refresh') },
    }),
    300,
    'fresh credential B',
  )
  assert.equal(authB.accountId, 'acct_B')
  release()
  const authA = await withTimeout(pendingA, 1500, 'refresh A completion')
  assert.equal(authA.access, freshAccessA)
})

test('chunked response yields data before an oversized declared chunk fully arrives', async () => {
  const header = Buffer.from('2000000\r\n')
  const reader = readerFromChunks([
    Buffer.concat([header, Buffer.alloc(1024, 0x41)]),
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
      return Buffer.alloc(64 * 1024, 0x41)
    },
  ])
  const stream = decodedBodyStream({ 'transfer-encoding': 'chunked' }, Buffer.alloc(0), reader)
  const iterator = stream[Symbol.asyncIterator]()
  const first = await withTimeout(iterator.next(), 250, 'first chunked yield')
  assert.equal(first.done, false)
  assert.equal(first.value.length, 1024)
  assert.equal(first.value.every((byte) => byte === 0x41), true)
  await iterator.return?.()
})

test('chunked response rejects a single chunk above the 64 MiB cap before buffering it', async () => {
  const reader = readerFromChunks([])
  const stream = decodedBodyStream(
    { 'transfer-encoding': 'chunked' },
    Buffer.from('7ffffffff\r\n'),
    reader,
  )
  const iterator = stream[Symbol.asyncIterator]()
  await assert.rejects(withTimeout(iterator.next(), 500, 'oversized chunk'), /chunk size|too large|exceeds|64 MiB/i)
})

test('chunked response still decodes chunks split across socket reads', async () => {
  const reader = readerFromChunks([
    Buffer.from('5\r\nhe'),
    Buffer.from('llo\r\n6\r\n wor'),
    Buffer.from('ld\r\n0\r\n\r\n'),
  ])
  const chunks = []
  for await (const chunk of decodedBodyStream({ 'transfer-encoding': 'chunked' }, Buffer.alloc(0), reader)) {
    chunks.push(Buffer.from(chunk))
  }
  assert.equal(Buffer.concat(chunks).toString('utf8'), 'hello world')
})

test('imagegen error request id is redacted, control-stripped, and length-capped', async () => {
  const root = await mkdtemp(join(process.env.DSH_HOME, 'img-request-id-'))
  try {
    let caught
    try {
      await runImageGeneration({ prompt: 'x' }, {
        sessionId: 's',
        callId: 'c',
        codexHome: root,
        baseURL: 'https://chatgpt.com/backend-api',
        auth: { access: 'tok', accountId: 'acct' },
        signal: new AbortController().signal,
        fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'ok' } }), {
          status: 400,
          headers: { 'x-codex-imagegen-request-id': 'req-sk-image-SECRET-12345' },
        }),
      })
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof Error)
    assert.doesNotMatch(caught.message, /SECRET/)
    assert.match(caught.message, /\[REDACTED\]/)

    const longId = `bad\r\nid-${'x'.repeat(500)}`
    let caughtLong
    try {
      await runImageGeneration({ prompt: 'x' }, {
        sessionId: 's',
        callId: 'c',
        codexHome: root,
        baseURL: 'https://chatgpt.com/backend-api',
        auth: { access: 'tok', accountId: 'acct' },
        signal: new AbortController().signal,
        fetchImpl: async () => ({
          ok: false,
          status: 400,
          headers: { get: (name) => (name === 'x-codex-imagegen-request-id' ? longId : null) },
          async text() { return JSON.stringify({ error: { message: 'ok' } }) },
        }),
      })
    } catch (error) {
      caughtLong = error
    }
    assert.ok(caughtLong instanceof Error)
    assert.doesNotMatch(caughtLong.message, /[\r\n]/)
    const match = /\(request id: (.*)\)$/.exec(caughtLong.message)
    assert.ok(match !== null)
    assert.ok(match[1].length <= 128)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('imagegen debug result request id is sanitized too', async () => {
  const root = await mkdtemp(join(process.env.DSH_HOME, 'img-debug-request-id-'))
  try {
    const result = await runImageGeneration({ prompt: 'x' }, {
      sessionId: 's',
      callId: 'c',
      codexHome: root,
      baseURL: 'https://chatgpt.com/backend-api',
      auth: { access: 'tok', accountId: 'acct' },
      signal: new AbortController().signal,
      includeDebug: true,
      fetchImpl: async () => new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG }] }), {
        status: 200,
        headers: { 'x-codex-imagegen-request-id': 'req-sk-image-SECRET-999' },
      }),
    })
    assert.doesNotMatch(String(result.requestId), /SECRET/)
    assert.match(String(result.requestId), /\[REDACTED\]/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('injected fetchImpl resolves subscription auth without any proxy configuration', async () => {
  const credential = makeCredential()
  const credentials = makeVaultCredentials(credential)
  const env = { DSH_HOME: join(process.env.DSH_HOME, 'missing-proxy-home') }
  let fetched = 0
  const fetchImpl = async () => { fetched += 1; throw new Error('fresh credential must not fetch') }
  const auth = await resolveSubscriptionAuthWithCredentials(credentials, {
    env,
    now: 1_000_000,
    fetchImpl,
  })
  assert.equal(auth.accountId, 'acct_123')
  assert.equal(fetched, 0)

  const ctx = {
    get(name) {
      return name === 'credentials' ? credentials : undefined
    },
  }
  const ctxAuth = await resolveSubscriptionAuth(ctx, {
    env,
    __now: 1_000_000,
    __fetch: fetchImpl,
  })
  assert.equal(ctxAuth.accountId, 'acct_123')
  assert.equal(fetched, 0)
})

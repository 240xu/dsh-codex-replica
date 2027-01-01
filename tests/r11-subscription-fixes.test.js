import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  SUBSCRIPTION_VAULT_KEY,
  resolveSubscriptionAuth,
  resolveSubscriptionAuthWithCredentials,
} from '../src/subscription-auth.js'
import { inferenceAccountKey, resolvePinnedSubscriptionAccount } from '../src/inference-account.js'
import { resolveAccountProxyCandidates } from '../src/account-proxy.js'

function jwt(payload) {
  return ['e30', Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url'), 'sig'].join('.')
}

function makeCredential({ accountId = 'acct_1', expires = 1, access = undefined, refresh = 'refresh-0' } = {}) {
  return {
    type: 'oauth',
    access: access ?? jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId } }),
    refresh,
    expires,
  }
}

function makeVaultCredentials(credential) {
  let record = {
    kind: 'grant',
    payload: {
      version: 1,
      activeId: 'account-1',
      accounts: [{ id: 'account-1', label: 'Account 1', credential }],
    },
  }
  return {
    async readRecord(key) {
      if (key !== SUBSCRIPTION_VAULT_KEY) return undefined
      return structuredClone(record)
    },
    async modifyRecord(key, mutate) {
      assert.equal(key, SUBSCRIPTION_VAULT_KEY)
      const next = await mutate(structuredClone(record))
      if (next !== undefined) record = structuredClone(next)
      return structuredClone(record)
    },
    async resolve() { return undefined },
    async set() {},
    storedCredential() { return structuredClone(record.payload.accounts[0].credential) },
  }
}

test('r11 short positive expires_in lifetimes keep real expiry and never refresh twice at the same now', async () => {
  const now = 1_000_000_000
  for (const expiresIn of [1, 60, 300, 301]) {
    const credentials = makeVaultCredentials(makeCredential())
    let fetches = 0
    const fetchImpl = async () => {
      fetches += 1
      return new Response(JSON.stringify({
        access_token: jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_1', n: fetches } }),
        refresh_token: `refresh-${fetches}`,
        expires_in: expiresIn,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    const first = await resolveSubscriptionAuthWithCredentials(credentials, { env: {}, now, fetchImpl })
    assert.equal(fetches, 1, `expires_in=${expiresIn} must refresh once`)
    const stored = credentials.storedCredential()
    assert.equal(stored.refresh, 'refresh-1')
    assert.ok(Number.isFinite(stored.expires))
    assert.equal(stored.expires, now + expiresIn * 1000,
      `expires_in=${expiresIn} stored expires must preserve the server lifetime`)
    assert.equal(first.expires, stored.expires)

    const second = await resolveSubscriptionAuthWithCredentials(credentials, { env: {}, now, fetchImpl })
    assert.equal(fetches, 1, `expires_in=${expiresIn} must not refresh again at the same now`)
    assert.equal(second.access, first.access)
  }
})

test('r11 normal and absurd expires_in lifetimes keep their existing bounds', async () => {
  const now = 1_000_000_000
  for (const [expiresIn, expectedLifetime] of [[3600, 3_600_000], [1e308, 365 * 24 * 60 * 60 * 1000]]) {
    const credentials = makeVaultCredentials(makeCredential())
    let fetches = 0
    const fetchImpl = async () => {
      fetches += 1
      return new Response(JSON.stringify({
        access_token: jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_1' } }),
        refresh_token: 'refresh-1',
        expires_in: expiresIn,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const auth = await resolveSubscriptionAuthWithCredentials(credentials, { env: {}, now, fetchImpl })
    assert.equal(fetches, 1)
    assert.equal(auth.expires, now + expectedLifetime)
    assert.equal(credentials.storedCredential().expires, now + expectedLifetime)
  }
})

test('r11 malformed inference-account preference JSON never echoes parser input', async () => {
  const dir = await mkdtemp(join(process.env.DSH_HOME, 'r11-inference-account-'))
  const root = join(dir, 'state', 'codex-subscription', 'inference-accounts')
  await mkdir(root, { recursive: true })
  try {
    const createdAt = 1_700_000_000_000
    const key = inferenceAccountKey('sess-secret', createdAt)
    await writeFile(join(root, `${key}.json`), 'sk-proj-SECRETVALUE123456')
    assert.throws(
      () => resolvePinnedSubscriptionAccount(undefined, {
        sessionId: 'sess-secret',
        header: { origin: 'user', createdAt },
        profileDir: dir,
        env: {},
      }),
      (error) => {
        assert.match(error.message, /Invalid Codex inference account preference/)
        assert.doesNotMatch(error.message, /SECRETVALUE|sk-proj/)
        return true
      },
    )

    const childCreatedAt = Date.now() + 60_000
    await writeFile(join(root, 'children.json'), 'user:SecretPass@host')
    assert.throws(
      () => resolvePinnedSubscriptionAccount(undefined, {
        sessionId: 'child-secret',
        header: { origin: 'subagent', createdAt: childCreatedAt },
        profileDir: dir,
        env: {},
      }),
      (error) => {
        assert.match(error.message, /Invalid Codex inference account preference/)
        assert.doesNotMatch(error.message, /SecretPass|user:/)
        return true
      },
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('r11 account-proxy state errors never echo untrusted account ids', async () => {
  const dir = await mkdtemp(join(process.env.DSH_HOME, 'r11-account-proxy-'))
  const root = join(dir, 'state', 'codex-subscription')
  await mkdir(root, { recursive: true })
  const hostileId = 'acct\u2028\u001b[31mLINE\u202esk-proj-SECRET123456789'
  const env = { DSH_HOME: join(dir, 'home') }
  try {
    await writeFile(join(root, 'account-proxies.json'), JSON.stringify({
      version: 1,
      defaultProxy: 'http://127.0.0.1:27891/',
      accounts: { [hostileId]: { primary: 'ftp://127.0.0.1:10001/' } },
    }))
    const invalid = resolveAccountProxyCandidates({ env, profileDir: dir, accountId: 'other' })
    assert.equal(invalid.source, 'account-proxy-error')
    assert.ok(invalid.error instanceof Error)
    assert.match(invalid.error.message, /invalid proxy URL/)
    for (const leaked of ['sk-proj', 'SECRET123456789', 'LINE', '\u2028', '\u001b', '\u202e']) {
      assert.equal(invalid.error.message.includes(leaked), false, `error leaked ${JSON.stringify(leaked)}`)
    }

    await writeFile(join(root, 'account-proxies.json'), JSON.stringify({
      version: 1,
      accounts: { [hostileId]: {} },
    }))
    const empty = resolveAccountProxyCandidates({ env, profileDir: dir, accountId: 'other' })
    assert.equal(empty.source, 'account-proxy-error')
    assert.ok(empty.error instanceof Error)
    assert.match(empty.error.message, /empty account entry/)
    for (const leaked of ['sk-proj', 'SECRET123456789', 'LINE', '\u2028', '\u001b', '\u202e']) {
      assert.equal(empty.error.message.includes(leaked), false, `error leaked ${JSON.stringify(leaked)}`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('r11 resolveSubscriptionAuth forwards refreshTimeoutMs from config', { timeout: 2000 }, async () => {
  const credentials = makeVaultCredentials(makeCredential())
  const ctx = {
    get(name) {
      return name === 'credentials' ? credentials : undefined
    },
  }
  let observedSignal
  await assert.rejects(
    resolveSubscriptionAuth(ctx, {
      __now: 1_000_000,
      refreshTimeoutMs: 80,
      __fetch: (url, init) => {
        observedSignal = init.signal
        return new Promise((_, reject) => {
          init.signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('inner aborted'), { name: 'AbortError' }))
          })
        })
      },
    }),
    (err) => {
      assert.equal(err?.code, 'ETIMEDOUT')
      assert.match(err.message, /refresh timed out/)
      return true
    },
  )
  assert.equal(observedSignal?.aborted, true)
  assert.equal(observedSignal?.reason?.code, 'ETIMEDOUT')
})

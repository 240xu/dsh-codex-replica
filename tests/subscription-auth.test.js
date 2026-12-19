import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SUBSCRIPTION_LEGACY_REFS,
  SUBSCRIPTION_VAULT_KEY,
  assertOAuthCredential,
  resolveSubscriptionAuthWithCredentials,
  resolveSubscriptionProxy,
  subscriptionEndpoint,
  subscriptionHeaders,
} from '../src/subscription-auth.js'

function jwt(payload) {
  return ['e30', Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url'), 'sig'].join('.')
}

function makeCredential(overrides = {}) {
  const access = jwt({
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct_123' },
    'https://api.openai.com/profile': { email: 'user@example.com' },
  })
  return {
    type: 'oauth',
    access,
    refresh: 'refresh-1',
    expires: 10_000_000,
    accountId: 'acct_123',
    email: 'user@example.com',
    ...overrides,
  }
}

function makeCredentials({ vault = undefined, refs = {} } = {}) {
  let record = vault === undefined ? undefined : structuredClone(vault)
  const refValues = new Map(Object.entries(refs))
  return {
    async readRecord(key) {
      assert.equal(key, SUBSCRIPTION_VAULT_KEY)
      return structuredClone(record)
    },
    async modifyRecord(key, mutate) {
      assert.equal(key, SUBSCRIPTION_VAULT_KEY)
      const next = await mutate(structuredClone(record))
      if (next !== undefined) record = structuredClone(next)
      return structuredClone(record)
    },
    async resolve(ref) {
      const value = refValues.get(ref)
      return value === undefined ? undefined : { value }
    },
    async set(ref, value) {
      refValues.set(ref, value)
    },
    snapshot() {
      return { record, refs: Object.fromEntries(refValues) }
    },
  }
}

function vaultFor(credential) {
  return {
    kind: 'grant',
    payload: {
      version: 1,
      activeId: 'account-1',
      legacyAccountId: 'account-1',
      accounts: [{ id: 'account-1', label: 'Account 1', credential }],
    },
  }
}

const ENV = { DSH_CODEX_SUBSCRIPTION_PROXY: 'http://127.0.0.1:27891' }

test('resolveSubscriptionAuth returns the active vault account without refreshing a fresh token', async () => {
  const credential = makeCredential()
  const credentials = makeCredentials({ vault: vaultFor(credential) })
  let fetched = 0
  const auth = await resolveSubscriptionAuthWithCredentials(credentials, {
    env: ENV,
    now: 1_000_000,
    fetchImpl: async () => { fetched += 1; throw new Error('must not refresh') },
  })
  assert.equal(fetched, 0)
  assert.equal(auth.access, credential.access)
  assert.equal(auth.accountId, 'acct_123')
  assert.equal(auth.email, 'user@example.com')
  assert.equal(auth.source, 'vault')
})

test('resolveSubscriptionAuth refreshes an expiring token and persists it into the active account', async () => {
  const oldCredential = makeCredential({ expires: 1_000_000 + 60_000 })
  const credentials = makeCredentials({ vault: vaultFor(oldCredential) })
  const freshAccess = jwt({
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct_123' },
    'https://api.openai.com/profile': { email: 'new@example.com' },
  })
  const calls = []
  const auth = await resolveSubscriptionAuthWithCredentials(credentials, {
    env: ENV,
    now: 1_000_000,
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return new Response(JSON.stringify({
        access_token: freshAccess,
        refresh_token: 'refresh-2',
        expires_in: 3600,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  assert.equal(calls.length, 1)
  assert.match(String(calls[0].url), /auth\.openai\.com\/oauth\/token$/)
  assert.match(String(calls[0].init.body), /grant_type=refresh_token/)
  assert.match(String(calls[0].init.body), /refresh_token=refresh-1/)
  assert.equal(auth.access, freshAccess)
  assert.equal(auth.expires, 1_000_000 + 3600 * 1000)
  const snapshot = credentials.snapshot()
  const saved = snapshot.record.payload.accounts[0].credential
  assert.equal(saved.access, freshAccess)
  assert.equal(saved.refresh, 'refresh-2')
  assert.equal(saved.email, 'new@example.com')
  assert.equal(saved.accountId, 'acct_123')
})

test('resolveSubscriptionAuth falls back to the legacy credential reference and writes it back', async () => {
  const oldCredential = makeCredential({ expires: 1_000_000 + 60_000, accountId: undefined })
  const credentials = makeCredentials({ refs: { [SUBSCRIPTION_LEGACY_REFS[0]]: JSON.stringify(oldCredential) } })
  const freshAccess = jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_legacy' } })
  const auth = await resolveSubscriptionAuthWithCredentials(credentials, {
    env: ENV,
    now: 1_000_000,
    fetchImpl: async () => new Response(JSON.stringify({
      access_token: freshAccess,
      refresh_token: 'refresh-legacy-2',
      expires_in: 3600,
    }), { status: 200 }),
  })
  assert.equal(auth.accountId, 'acct_legacy')
  assert.equal(auth.source, 'legacy')
  const saved = JSON.parse(credentials.snapshot().refs[SUBSCRIPTION_LEGACY_REFS[0]])
  assert.equal(saved.access, freshAccess)
  assert.equal(saved.refresh, 'refresh-legacy-2')
})

test('resolveSubscriptionAuth reports a missing sign-in and malformed vault clearly', async () => {
  await assert.rejects(
    resolveSubscriptionAuthWithCredentials(makeCredentials(), { env: ENV, now: 1_000_000 }),
    /not signed in/i,
  )
  const malformed = makeCredentials({ vault: { kind: 'grant', payload: { version: 1, activeId: 'missing', accounts: [] } } })
  await assert.rejects(
    resolveSubscriptionAuthWithCredentials(malformed, { env: ENV, now: 1_000_000 }),
    /malformed|missing/i,
  )
})

test('resolveSubscriptionProxy is fail-closed for missing, empty, invalid, and unsupported proxies', async () => {
  assert.throws(() => resolveSubscriptionProxy({ DSH_CODEX_SUBSCRIPTION_PROXY: '' }), /No proxy available/)
  assert.throws(() => resolveSubscriptionProxy({ DSH_CODEX_SUBSCRIPTION_PROXY: 'not-a-url' }), /No proxy available/)
  assert.throws(() => resolveSubscriptionProxy({ DSH_CODEX_SUBSCRIPTION_PROXY: 'socks5://127.0.0.1:1080' }), /No proxy available/)
  assert.throws(() => resolveSubscriptionProxy({ DSH_CODEX_SUBSCRIPTION_PROXY_FILE: '/nonexistent/codex.proxy' }), /No proxy available/)
  const dir = await mkdtemp(join(tmpdir(), 'codex-proxy-'))
  try {
    const file = join(dir, 'proxy')
    await writeFile(file, '  http://127.0.0.1:27891\n', 'utf8')
    const parsed = resolveSubscriptionProxy({ DSH_CODEX_SUBSCRIPTION_PROXY_FILE: file })
    assert.equal(parsed.href, 'http://127.0.0.1:27891/')
    await writeFile(file, '   \n', 'utf8')
    assert.throws(() => resolveSubscriptionProxy({ DSH_CODEX_SUBSCRIPTION_PROXY_FILE: file }), /No proxy available/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('subscription endpoint and headers match the Codex ChatGPT backend contract', () => {
  assert.equal(subscriptionEndpoint({}), 'https://chatgpt.com/backend-api/codex/responses')
  assert.equal(subscriptionEndpoint({ baseURL: 'https://chatgpt.com/backend-api/' }), 'https://chatgpt.com/backend-api/codex/responses')
  assert.equal(subscriptionEndpoint({ endpoint: 'https://example.test/responses' }), 'https://example.test/responses')
  const headers = subscriptionHeaders(
    { access: 'token-1', accountId: 'acct_1', fedramp: true },
    { sessionId: 'sess-1' },
    { originator: 'codex_cli_rs' },
  )
  assert.equal(headers.Authorization, 'Bearer token-1')
  assert.equal(headers['chatgpt-account-id'], 'acct_1')
  assert.equal(headers['OpenAI-Beta'], 'responses=experimental')
  assert.equal(headers['session-id'], 'sess-1')
  assert.equal(headers['x-client-request-id'], 'sess-1')
  assert.equal(headers['x-openai-fedramp'], 'true')
  assert.throws(() => assertOAuthCredential({ type: 'oauth' }), /malformed/)
})

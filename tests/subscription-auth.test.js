import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { resolveAccountProxyCandidates } from '../src/account-proxy.js'
import {
  SUBSCRIPTION_LEGACY_REFS,
  SUBSCRIPTION_VAULT_KEY,
  assertOAuthCredential,
  decodedBodyStream,
  isSubscriptionTokenRevoked,
  noteSubscriptionTokenRevoked,
  proxyFetch,
  proxyFetchWithCandidates,
  resolveSubscriptionAuth,
  resolveSubscriptionAuthWithCredentials,
  resolveSubscriptionProxy,
  subscriptionEndpoint,
  subscriptionHeaders,
} from '../src/subscription-auth.js'
import {
  rememberSessionSubscriptionAccount,
  resetSessionSubscriptionAccountsForTest,
  resolveSubscriptionProxyPlan,
} from '../src/subscription-proxy.js'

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

function makeSharedStore(initialVault) {
  let record = initialVault === undefined ? undefined : structuredClone(initialVault)
  let lock = Promise.resolve()
  const refs = new Map()
  const client = () => ({
    async readRecord(key) {
      assert.equal(key, SUBSCRIPTION_VAULT_KEY)
      return record === undefined ? undefined : structuredClone(record)
    },
    async modifyRecord(key, mutate) {
      assert.equal(key, SUBSCRIPTION_VAULT_KEY)
      const run = lock.then(async () => {
        const next = await mutate(record === undefined ? undefined : structuredClone(record))
        if (next !== undefined) record = structuredClone(next)
        return record === undefined ? undefined : structuredClone(record)
      })
      lock = run.catch(() => undefined)
      return run
    },
    async resolve(ref) {
      const value = refs.get(ref)
      return value === undefined ? undefined : { value }
    },
    async set(ref, value) {
      refs.set(ref, value)
    },
  })
  return {
    client,
    snapshot: () => ({ record, refs: Object.fromEntries(refs) }),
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

test('resolveSubscriptionAuth fails over proxy candidates during an OAuth refresh', async () => {
  const expired = makeCredential({ expires: 1_000_000 - 1_000 })
  const credentials = makeCredentials({ vault: vaultFor(expired) })
  const freshAccess = makeCredential({ expires: 5_000_000 }).access
  const calls = []
  const ctx = {
    get(name) {
      if (name === 'credentials') return credentials
      return undefined
    },
  }
  const auth = await resolveSubscriptionAuth(ctx, {
    env: ENV,
    __now: 1_000_000,
    __proxyCandidates: ['http://127.0.0.1:27892/', 'http://127.0.0.1:27891/'],
    __proxyFetch: async (_url, _init, proxy) => {
      calls.push(proxy)
      if (proxy === 'http://127.0.0.1:27892/') throw new Error('primary connect failed')
      return new Response(JSON.stringify({
        access_token: freshAccess,
        refresh_token: 'refresh-2',
        expires_in: 3600,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  assert.deepEqual(calls, ['http://127.0.0.1:27892/', 'http://127.0.0.1:27891/'])
  assert.equal(auth.access, freshAccess)
  assert.equal(auth.vaultAccountId, 'account-1')
  assert.equal(credentials.snapshot().record.payload.accounts[0].credential.refresh, 'refresh-2')
})

test('vault parser rejects duplicate account ids and a dangling legacyAccountId like 3.6.5', async () => {
  const credential = makeCredential()
  const duplicateVault = {
    kind: 'grant',
    payload: {
      version: 1,
      activeId: 'account-1',
      accounts: [
        { id: 'account-1', label: 'First', credential },
        { id: 'account-1', label: 'Duplicate', credential },
      ],
    },
  }
  await assert.rejects(
    resolveSubscriptionAuthWithCredentials(makeCredentials({ vault: duplicateVault }), {
      env: ENV,
      now: 1_000_000,
      fetchImpl: async () => { throw new Error('must not refresh') },
    }),
    /duplicate account ids/,
  )
  const danglingVault = {
    kind: 'grant',
    payload: {
      version: 1,
      activeId: 'account-1',
      legacyAccountId: 'account-missing',
      accounts: [{ id: 'account-1', label: 'First', credential }],
    },
  }
  await assert.rejects(
    resolveSubscriptionAuthWithCredentials(makeCredentials({ vault: danglingVault }), {
      env: ENV,
      now: 1_000_000,
      fetchImpl: async () => { throw new Error('must not refresh') },
    }),
    /legacy account is missing/,
  )
})

test('a revoked access token forces refresh before expiry and persists the new token', async () => {
  const credential = makeCredential()
  const credentials = makeCredentials({ vault: vaultFor(credential) })
  noteSubscriptionTokenRevoked(credentials, credential.access)
  assert.equal(isSubscriptionTokenRevoked(credentials, credential.access), true)
  assert.equal(isSubscriptionTokenRevoked(credentials, 'other-token'), false)
  const freshAccess = makeCredential({ expires: 5_000_000 }).access
  let fetched = 0
  const auth = await resolveSubscriptionAuthWithCredentials(credentials, {
    env: ENV,
    now: 1_000_000,
    fetchImpl: async () => {
      fetched += 1
      return new Response(JSON.stringify({
        access_token: freshAccess,
        refresh_token: 'refresh-revoked-2',
        expires_in: 3600,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  assert.equal(fetched, 1)
  assert.equal(auth.access, freshAccess)
  assert.equal(auth.vaultAccountId, 'account-1')
  assert.equal(credentials.snapshot().record.payload.accounts[0].credential.access, freshAccess)
  assert.equal(credentials.snapshot().record.payload.accounts[0].credential.refresh, 'refresh-revoked-2')
})

test('token refresh failures redact upstream secrets', async () => {
  const expired = makeCredential({ expires: 1_000_000 - 1_000 })
  const credentials = makeCredentials({ vault: vaultFor(expired) })
  await assert.rejects(
    resolveSubscriptionAuthWithCredentials(credentials, {
      env: ENV,
      now: 1_000_000,
      fetchImpl: async () => new Response(JSON.stringify({
        error: 'invalid refresh_token=REFRESH-SECRET-1 for user@example.com',
      }), { status: 401, headers: { 'content-type': 'application/json' } }),
    }),
    (error) => {
      assert.doesNotMatch(error.message, /REFRESH-SECRET-1/)
      assert.match(error.message, /REDACTED/)
      return true
    },
  )
})

test('revoked token state and auth resolution survive Cordis-style Proxy identities', async () => {
  const credential = makeCredential()
  const credentials = makeCredentials({ vault: vaultFor(credential) })
  const proxied = new Proxy(credentials, {
    get(target, property) {
      const value = target[property]
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  noteSubscriptionTokenRevoked(credentials, credential.access)
  assert.equal(isSubscriptionTokenRevoked(proxied, credential.access), true)
  const freshAccess = makeCredential({ expires: 5_000_000 }).access
  let fetched = 0
  const auth = await resolveSubscriptionAuthWithCredentials(proxied, {
    env: ENV,
    now: 1_000_000,
    fetchImpl: async () => {
      fetched += 1
      return new Response(JSON.stringify({ access_token: freshAccess, refresh_token: 'refresh-proxy', expires_in: 3600 }), { status: 200 })
    },
  })
  assert.equal(fetched, 1)
  assert.equal(auth.access, freshAccess)
})

test('refreshed JWT account metadata overrides stale stored accountId and email', async () => {
  const oldAccess = makeCredential({ accountId: 'acct_old', email: 'old@example.com' }).access
  const oldCredential = makeCredential({ access: oldAccess, accountId: 'acct_old', email: 'old@example.com', expires: 1_000_000 - 1_000 })
  const newAccess = jwt({
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct_new' },
    'https://api.openai.com/profile': { email: 'new@example.com' },
  })
  const credentials = makeCredentials({ vault: vaultFor(oldCredential) })
  const auth = await resolveSubscriptionAuthWithCredentials(credentials, {
    env: ENV,
    now: 1_000_000,
    fetchImpl: async () => new Response(JSON.stringify({ access_token: newAccess, refresh_token: 'refresh-new', expires_in: 3600 }), { status: 200 }),
  })
  assert.equal(auth.accountId, 'acct_new')
  assert.equal(auth.email, 'new@example.com')
  const stored = credentials.snapshot().record.payload.accounts[0].credential
  assert.equal(stored.accountId, 'acct_new')
  assert.equal(stored.email, 'new@example.com')
})

test('resolveSubscriptionAuth follows active-vault account switches between requests', async () => {
  const firstCredential = makeCredential({
    access: jwt({
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct_first' },
      'https://api.openai.com/profile': { email: 'first@example.com' },
    }),
    accountId: 'acct_first',
    email: 'first@example.com',
  })
  const secondCredential = makeCredential({
    access: jwt({
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct_second' },
      'https://api.openai.com/profile': { email: 'second@example.com' },
    }),
    accountId: 'acct_second',
    email: 'second@example.com',
  })
  const credentials = makeCredentials({
    vault: {
      kind: 'grant',
      payload: {
        version: 1,
        activeId: 'account-1',
        legacyAccountId: 'account-1',
        accounts: [
          { id: 'account-1', label: 'First', credential: firstCredential },
          { id: 'account-2', label: 'Second', credential: secondCredential },
        ],
      },
    },
  })
  let fetched = 0
  const fetchImpl = async () => { fetched += 1; throw new Error('must not refresh a fresh switched account') }
  const first = await resolveSubscriptionAuthWithCredentials(credentials, { env: ENV, now: 1_000_000, fetchImpl })
  assert.equal(first.email, 'first@example.com')
  assert.equal(first.vaultAccountId, 'account-1')
  await credentials.modifyRecord(SUBSCRIPTION_VAULT_KEY, (record) => {
    record.payload.activeId = 'account-2'
    return record
  })
  const second = await resolveSubscriptionAuthWithCredentials(credentials, { env: ENV, now: 1_000_000, fetchImpl })
  assert.equal(second.email, 'second@example.com')
  assert.equal(second.accountId, 'acct_second')
  assert.equal(second.vaultAccountId, 'account-2')
  assert.equal(second.access, secondCredential.access)
  assert.equal(fetched, 0)
})

test('resolveSubscriptionProxyPlan prefers the current active account and proxy over a stale session cache', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-active-account-proxy-'))
  try {
    const stateDir = join(dir, 'state', 'codex-subscription')
    await mkdir(stateDir, { recursive: true })
    const stateFile = join(stateDir, 'account-proxies.json')
    await writeFile(stateFile, JSON.stringify({
      version: 1,
      defaultProxy: 'http://127.0.0.1:27891',
      accounts: {
        'account-1': { primary: 'http://127.0.0.1:31111' },
        'account-2': { primary: 'http://127.0.0.1:32222' },
      },
    }))
    let activeId = 'account-1'
    const ctx = {
      get(name) {
        if (name === 'credentials') {
          return { async readRecord() { return { payload: { activeId } } } }
        }
        if (name === 'profileContext') return { dir }
        return undefined
      },
    }
    rememberSessionSubscriptionAccount('sess-switch', 'account-1')
    try {
      const first = await resolveSubscriptionProxyPlan(ctx, { sessionId: 'sess-switch', env: {} })
      assert.equal(first.accountId, 'account-1')
      assert.equal(first.proxy, 'http://127.0.0.1:31111/')
      activeId = 'account-2'
      const second = await resolveSubscriptionProxyPlan(ctx, { sessionId: 'sess-switch', env: {} })
      assert.equal(second.accountId, 'account-2')
      assert.equal(second.proxy, 'http://127.0.0.1:32222/')
      const mismatched = await resolveSubscriptionProxyPlan(ctx, {
        sessionId: 'sess-switch',
        accountId: 'acct_openai_not_vault_id',
        env: {},
      })
      assert.equal(mismatched.accountId, 'acct_openai_not_vault_id')
      assert.equal(mismatched.source, 'plugin-proxy')
      assert.equal(mismatched.proxy, 'http://127.0.0.1:27891/')
    } finally {
      resetSessionSubscriptionAccountsForTest()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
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

test('legacy credential resolution propagates a read error instead of falling through to another ref', async () => {
  const secondCredential = makeCredential({ expires: 10_000_000 })
  const service = {
    async readRecord() { return undefined },
    async modifyRecord() { throw new Error('vault must not be written') },
    async resolve(ref) {
      if (ref === SUBSCRIPTION_LEGACY_REFS[0]) throw new Error('credential store unavailable')
      if (ref === SUBSCRIPTION_LEGACY_REFS[1]) return { value: JSON.stringify(secondCredential) }
      return undefined
    },
    async set() {},
  }
  await assert.rejects(
    resolveSubscriptionAuthWithCredentials(service, { env: ENV, now: 1_000_000 }),
    /credential store unavailable/,
  )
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

test('compressed response streams propagate mid-stream transport errors without uncaughtException', async () => {
  const payload = gzipSync(Buffer.from('hello world'))
  let reads = 0
  const reader = {
    async read() {
      reads += 1
      if (reads === 1) return payload.subarray(4)
      throw new Error('socket reset mid-stream')
    },
  }
  const stream = decodedBodyStream({ 'content-encoding': 'gzip' }, payload.subarray(0, 4), reader)
  const chunks = []
  await assert.rejects(async () => {
    for await (const chunk of stream) chunks.push(chunk)
  }, /socket reset mid-stream/)
  assert.ok(reads >= 1)
  assert.ok(chunks.every((chunk) => Buffer.isBuffer(chunk)))
})

test('concurrent vault refreshes across credential clients refresh once under the record lock', async () => {
  const oldCredential = makeCredential({ expires: 1_000_000 + 60_000 })
  const store = makeSharedStore(vaultFor(oldCredential))
  const freshAccess = jwt({
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct_123' },
    'https://api.openai.com/profile': { email: 'concurrent@example.com' },
  })
  let fetched = 0
  let startedResolve
  const started = new Promise((resolve) => { startedResolve = resolve })
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const fetchImpl = async () => {
    fetched += 1
    startedResolve()
    await gate
    return new Response(JSON.stringify({
      access_token: freshAccess,
      refresh_token: 'refresh-concurrent',
      expires_in: 3600,
    }), { status: 200 })
  }
  const first = resolveSubscriptionAuthWithCredentials(store.client(), { env: ENV, now: 1_000_000, fetchImpl })
  const second = resolveSubscriptionAuthWithCredentials(store.client(), { env: ENV, now: 1_000_000, fetchImpl })
  await started
  release()
  const [authA, authB] = await Promise.all([first, second])
  assert.equal(fetched, 1)
  assert.equal(authA.access, freshAccess)
  assert.equal(authB.access, freshAccess)
  assert.equal(authA.email, 'concurrent@example.com')
  assert.equal(authB.email, 'concurrent@example.com')
  const snapshot = store.snapshot()
  assert.equal(snapshot.record.payload.accounts[0].credential.access, freshAccess)
  assert.equal(snapshot.record.payload.accounts[0].credential.refresh, 'refresh-concurrent')
  assert.equal(JSON.parse(snapshot.refs[SUBSCRIPTION_LEGACY_REFS[0]]).refresh, 'refresh-concurrent')
})

test('vault refresh re-decides under the lock and accepts a newer concurrent rotation', async () => {
  const expired = makeCredential({ expires: 1_000_000 + 60_000 })
  const rotatedAccess = jwt({
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct_123' },
    'https://api.openai.com/profile': { email: 'rotated@example.com' },
  })
  const rotated = makeCredential({
    access: rotatedAccess,
    refresh: 'refresh-rotated',
    expires: 9_000_000,
    email: 'rotated@example.com',
  })
  let record = vaultFor(expired)
  let firstRead = true
  let fetched = 0
  const refs = new Map()
  const credentials = {
    async readRecord(key) {
      assert.equal(key, SUBSCRIPTION_VAULT_KEY)
      if (firstRead) {
        firstRead = false
        return structuredClone(record)
      }
      return structuredClone(record)
    },
    async modifyRecord(key, mutate) {
      assert.equal(key, SUBSCRIPTION_VAULT_KEY)
      // Another plugin rotated the vault after our initial read but before we got the lock.
      record = vaultFor(rotated)
      const next = await mutate(structuredClone(record))
      if (next !== undefined) record = structuredClone(next)
      return structuredClone(record)
    },
    async resolve() { return undefined },
    async set(ref, value) { refs.set(ref, value) },
  }
  const auth = await resolveSubscriptionAuthWithCredentials(credentials, {
    env: ENV,
    now: 1_000_000,
    fetchImpl: async () => { fetched += 1; throw new Error('must not refresh a rotated fresh token') },
  })
  assert.equal(fetched, 0)
  assert.equal(auth.access, rotatedAccess)
  assert.equal(auth.email, 'rotated@example.com')
  assert.equal(record.payload.accounts[0].credential.refresh, 'refresh-rotated')
  assert.equal(refs.size, 0)
})

test('refreshing a legacy-imported vault account syncs the legacy reference only when it is the active legacy account', async () => {
  const oldCredential = makeCredential({ expires: 1_000_000 + 60_000 })
  const freshAccess = jwt({
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct_123' },
    'https://api.openai.com/profile': { email: 'synced@example.com' },
  })
  const fetchImpl = async () => new Response(JSON.stringify({
    access_token: freshAccess,
    refresh_token: 'refresh-synced',
    expires_in: 3600,
  }), { status: 200 })
  const syncedCredentials = makeCredentials({ vault: vaultFor(oldCredential) })
  await resolveSubscriptionAuthWithCredentials(syncedCredentials, { env: ENV, now: 1_000_000, fetchImpl })
  const synced = JSON.parse(syncedCredentials.snapshot().refs[SUBSCRIPTION_LEGACY_REFS[0]])
  assert.equal(synced.access, freshAccess)
  assert.equal(synced.refresh, 'refresh-synced')

  const vault = vaultFor(oldCredential)
  vault.payload.legacyAccountId = 'account-other'
  vault.payload.accounts.push({
    id: 'account-other',
    label: 'Other',
    credential: makeCredential({ expires: 9_000_000 }),
  })
  const unrelatedCredentials = makeCredentials({ vault })
  await resolveSubscriptionAuthWithCredentials(unrelatedCredentials, { env: ENV, now: 1_000_000, fetchImpl })
  assert.equal(unrelatedCredentials.snapshot().refs[SUBSCRIPTION_LEGACY_REFS[0]], undefined)
})

test('legacy refresh does not overwrite a newer rotation written while refresh was in flight', async () => {
  const oldCredential = makeCredential({ expires: 1_000_000 + 60_000 })
  const newerAccess = jwt({
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct_newer' },
    'https://api.openai.com/profile': { email: 'newer@example.com' },
  })
  const newerCredential = makeCredential({
    access: newerAccess,
    refresh: 'refresh-newer',
    expires: 9_000_000,
  })
  const oldAccess = jwt({
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct_old' },
    'https://api.openai.com/profile': { email: 'old@example.com' },
  })
  let stored = JSON.stringify(oldCredential)
  let setCalls = 0
  const credentials = {
    async readRecord() { return undefined },
    async modifyRecord() { throw new Error('vault must not be created') },
    async resolve(ref) {
      if (ref !== SUBSCRIPTION_LEGACY_REFS[0]) return undefined
      return { value: stored }
    },
    async set(ref, value) {
      setCalls += 1
      if (ref === SUBSCRIPTION_LEGACY_REFS[0]) stored = value
    },
  }
  const auth = await resolveSubscriptionAuthWithCredentials(credentials, {
    env: ENV,
    now: 1_000_000,
    fetchImpl: async () => {
      // Another plugin rotates the legacy ref while our network refresh is in flight.
      stored = JSON.stringify(newerCredential)
      return new Response(JSON.stringify({
        access_token: oldAccess,
        refresh_token: 'refresh-old-overwritten',
        expires_in: 3600,
      }), { status: 200 })
    },
  })
  assert.equal(setCalls, 0)
  assert.equal(auth.access, newerAccess)
  assert.equal(auth.source, 'legacy')
  assert.equal(JSON.parse(stored).refresh, 'refresh-newer')
})

test('account proxy parsing matches 3.6.2 URL validation, including unselected accounts', () => {
  const primary = 'http://proxy.test:8080/'
  const candidates = backup => resolveAccountProxyCandidates({
    env: {}, accountId: 'selected', state: { version: 1, accounts: { selected: { backup: primary }, other: { backup } } },
  })
  assert.deepEqual(candidates('https://other.test').candidates, [primary])
  assert.deepEqual(candidates('http://a%20b@other.test').candidates, [primary])
  for (const invalid of ['http://a b@other.test', 'http://other.test\n:8080', 'http://a%zz@other.test',
    'http://a:%ff@other.test', `http://${'a'.repeat(512)}@other.test`,
    'http://other.test:8080/?', 'http://other.test:8080/#']) {
    const plan = candidates(invalid)
    assert.deepEqual(plan.candidates, [])
    assert.match(plan.error.message, /invalid proxy URL/)
    assert.throws(() => resolveSubscriptionProxy({ DSH_CODEX_SUBSCRIPTION_PROXY: invalid }), /No proxy available/)
  }
})

test('bridge rejects empty overrides and unsupported selected proxy schemes before dispatch', async () => {
  for (const override of ['  ', 'https://proxy.test:443']) {
    const plan = await resolveSubscriptionProxyPlan({}, { env: { DSH_HOME: process.env.DSH_HOME, DSH_CODEX_SUBSCRIPTION_PROXY: override } })
    assert.match(plan.error?.message ?? '', /No proxy available/)
    assert.equal(plan.proxy, undefined)
    assert.deepEqual(plan.candidates, [])
  }
})

test('resolveSubscriptionProxy is fail-closed for missing, empty, invalid, and unsupported proxies', async () => {
  assert.throws(() => resolveSubscriptionProxy({ DSH_CODEX_SUBSCRIPTION_PROXY: '' }), /No proxy available/)
  assert.throws(() => resolveSubscriptionProxy({ DSH_CODEX_SUBSCRIPTION_PROXY: '   ' }), /No proxy available/)
  assert.equal(resolveSubscriptionProxy({ DSH_CODEX_SUBSCRIPTION_PROXY: '127.0.0.1:27891' }).href, 'http://127.0.0.1:27891/')
  assert.throws(() => resolveSubscriptionProxy({ DSH_CODEX_SUBSCRIPTION_PROXY: 'socks5://127.0.0.1:1080' }), /No proxy available/)
  assert.throws(() => resolveSubscriptionProxy({ DSH_CODEX_SUBSCRIPTION_PROXY: 'https://127.0.0.1:8443' }), /only http proxies are supported/)
  assert.throws(() => resolveSubscriptionProxy({ DSH_CODEX_SUBSCRIPTION_PROXY_FILE: '/nonexistent/codex.proxy' }), /No proxy available/)
  const dir = await mkdtemp(join(tmpdir(), 'codex-proxy-'))
  try {
    assert.throws(() => resolveSubscriptionProxy({ DSH_HOME: join(dir, 'empty-home') }), /No proxy available/)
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

test('proxyFetch rejects http-only proxy violations and invalid headers before network I/O', async () => {
  await assert.rejects(
    proxyFetch('https://example.test/v1', {}, new URL('https://127.0.0.1:8443')),
    /only http proxies are supported/,
  )
  await assert.rejects(
    proxyFetch('http://example.test/v1', {}, new URL('http://127.0.0.1:1')),
    /requires an https target URL/,
  )
  await assert.rejects(
    proxyFetch('https://example.test/v1', { headers: { 'x-test': 'ok\r\nInjected: 1' } }, new URL('http://127.0.0.1:1')),
    /invalid HTTP header value/,
  )
  await assert.rejects(
    proxyFetch('https://example.test/v1', { headers: { 'x-test': 'ok\u0000bad' } }, new URL('http://127.0.0.1:1')),
    /invalid HTTP header value/,
  )
  await assert.rejects(
    proxyFetch('https://example.test/v1', { headers: { 'bad name': 'ok' } }, new URL('http://127.0.0.1:1')),
    /invalid HTTP header name/,
  )
})

test('subscription headers append DSH attribution when no explicit userAgent override is configured', () => {
  const auth = { access: 'sub-token', accountId: 'acct-sub', fedramp: false }
  const attribution = 'deepseek-harness/9.9.9 (+https://example.test)'
  const headers = subscriptionHeaders(auth, { model: 'gpt-5.5' }, { __attributionUserAgent: attribution })
  assert.match(headers['User-Agent'], /^codex_exec\/0\.179\.0 \(/)
  assert.ok(headers['User-Agent'].endsWith(attribution))
  const explicit = subscriptionHeaders(auth, { model: 'gpt-5.5' }, { userAgent: 'agent/1.0 (test)', __attributionUserAgent: attribution })
  assert.equal(explicit['User-Agent'], `agent/1.0 (test) ${attribution}`)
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
  assert.equal(headers['OpenAI-Beta'], undefined)
  assert.equal(headers['session-id'], 'sess-1')
  assert.equal(headers['x-client-request-id'], 'sess-1')
  assert.equal(headers['x-openai-fedramp'], 'true')
  assert.throws(() => assertOAuthCredential({ type: 'oauth' }), /malformed/)
})

test('subscriptionHeaders rejects CR/LF and control characters in values while allowing configured legal fields', () => {
  const auth = { access: 'token-1', accountId: 'acct_1' }
  assert.throws(
    () => subscriptionHeaders(auth, { sessionId: 'sess\r\nX-Evil: 1' }),
    /invalid HTTP header value/,
  )
  assert.throws(
    () => subscriptionHeaders(auth, {}, { originator: 'codex\r\nX-Evil: 1' }),
    /invalid HTTP header value/,
  )
  assert.throws(
    () => subscriptionHeaders(auth, {}, { userAgent: 'agent\nInjected: x' }),
    /invalid HTTP header value/,
  )
  assert.throws(
    () => subscriptionHeaders({ access: 'bad\u0007token', accountId: 'acct_1' }),
    /invalid HTTP header value/,
  )
  const headers = subscriptionHeaders(auth, { sessionId: 'sess-ok' }, {
    originator: 'codex_custom',
    userAgent: 'agent/1.0 (test)',
    __attributionUserAgent: 'deepseek-harness/9.9.9 (+https://example.test)',
  })
  assert.equal(headers.originator, 'codex_custom')
  assert.equal(headers['User-Agent'], 'agent/1.0 (test) deepseek-harness/9.9.9 (+https://example.test)')
  assert.equal(headers['session-id'], 'sess-ok')
})

test('subscriptionHeaders emits Codex functional headers from body metadata and trusted URL rules', () => {
  const auth = { access: 'token-1', accountId: 'acct_1' }
  const sessionId = 'sess-meta'
  const turnId = '11111111-1111-4111-8111-111111111111'
  const metadata = {
    installation_id: 'inst-1',
    session_id: sessionId,
    thread_id: sessionId,
    turn_id: turnId,
    window_id: `${sessionId}:0`,
  }
  const body = {
    model: 'gpt-5.5',
    client_metadata: {
      originator: 'codex_exec',
      'x-codex-installation-id': 'inst-1',
      turn_id: turnId,
      'x-codex-turn-metadata': JSON.stringify(metadata),
      session_id: sessionId,
      'x-codex-window-id': `${sessionId}:0`,
      thread_id: sessionId,
      root_turn_id: turnId,
    },
  }
  const config = { baseURL: 'https://chatgpt.com/backend-api' }
  const url = 'https://chatgpt.com/backend-api/codex/responses'
  const headers = subscriptionHeaders(auth, { sessionId, model: 'gpt-5.5' }, config, { body, url })
  assert.equal(headers.originator, 'codex_exec')
  assert.equal(headers['session-id'], sessionId)
  assert.equal(headers['thread-id'], sessionId)
  assert.equal(headers['x-client-request-id'], sessionId)
  assert.equal(headers['x-codex-window-id'], `${sessionId}:0`)
  assert.equal(headers['x-codex-turn-metadata'], body.client_metadata['x-codex-turn-metadata'])
  assert.equal(headers['x-codex-beta-features'], 'remote_compaction_v2')
  assert.equal(headers['x-codex-exclude'], 'tools,usage.attribution')
  assert.equal(headers['x-codex-exclude-stream-fields'], 'delta.sequence_number,reasoning.added.encrypted_content')
  assert.equal(headers['x-codex-installation-id'], 'inst-1')
  assert.equal(headers['Accept-Encoding'], 'zstd,gzip')
  assert.equal(headers['x-openai-internal-codex-responses-lite'], undefined)
  assert.match(headers['User-Agent'], /^codex_exec\/0\.179\.0 \(/)

  const untrusted = subscriptionHeaders(auth, { sessionId, model: 'gpt-5.5' }, config, {
    body,
    url: 'https://example.test/v1/responses',
  })
  assert.equal(untrusted['x-codex-installation-id'], undefined)

  const rliteBody = { ...body, model: 'gpt-6.3-astra' }
  const rlite = subscriptionHeaders(auth, { sessionId, model: 'gpt-6.3-astra' }, config, { body: rliteBody, url })
  assert.equal(rlite['x-openai-internal-codex-responses-lite'], 'true')

  const reviewBody = {
    client_metadata: {
      originator: 'codex_exec',
      session_id: 'parent-thread',
      thread_id: 'review-thread',
      'x-codex-window-id': 'review-thread:0',
      'x-codex-turn-metadata': JSON.stringify({ session_id: 'parent-thread', thread_id: 'review-thread', window_id: 'review-thread:0' }),
      'x-codex-parent-thread-id': 'parent-thread',
      'x-openai-subagent': 'review',
    },
  }
  const review = subscriptionHeaders(auth, { sessionId: 'review-thread', model: 'gpt-5.5' }, config, {
    body: reviewBody,
    url,
  })
  assert.equal(review['session-id'], 'parent-thread')
  assert.equal(review['thread-id'], 'review-thread')
  assert.equal(review['x-client-request-id'], 'review-thread')
  assert.equal(review['x-codex-parent-thread-id'], 'parent-thread')
  assert.equal(review['x-openai-subagent'], 'review')
})

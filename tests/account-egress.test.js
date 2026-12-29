import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  SUBSCRIPTION_LEGACY_REFS,
  resolveSubscriptionAuthWithCredentials,
} from '../src/subscription-auth.js'
import { normalizeSubscriptionProxyUrl } from '../src/account-proxy.js'
import { inferenceAccountKey } from '../src/inference-account.js'
import {
  resetSessionSubscriptionAccountsForTest,
  resolveSubscriptionProxyPlan,
  selectProxyForSession,
} from '../src/subscription-proxy.js'
import {
  beginSubagentProxyAssignment,
  inferredSubagentProxyIndex,
  resetSubagentProxyAssignmentsForTest,
  subagentProxyIndexForSession,
} from '../src/subagent-proxy.js'
import { createImageGenerationTool } from '../src/image-generation.js'
import {
  registerSubscriptionProviderConfig,
  unregisterSubscriptionProviderConfig,
} from '../src/preset-config.js'

const ENV = { DSH_CODEX_SUBSCRIPTION_PROXY: 'http://127.0.0.1:27891' }
const PROVIDER = 'codex-replica-subscription'
const CHANGE_PATTERN = /account changed/i

function jwt(payload) {
  return ['e30', Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url'), 'sig'].join('.')
}

function makeCredential(id, { expires = Date.now() + 10_000_000, plan = 'plus' } = {}) {
  const access = jwt({
    'https://api.openai.com/auth': {
      chatgpt_account_id: `acct-${id}`,
      chatgpt_plan_type: plan,
    },
    'https://api.openai.com/profile': { email: `${id}@example.com` },
  })
  return {
    type: 'oauth',
    access,
    refresh: `refresh-${id}`,
    expires,
    accountId: `acct-${id}`,
    email: `${id}@example.com`,
  }
}

function vaultRecord(activeId, entries) {
  return {
    kind: 'grant',
    payload: {
      version: 1,
      activeId,
      ...(entries.some(([id]) => id === 'account-A') ? { legacyAccountId: 'account-A' } : {}),
      accounts: entries.map(([id, credential]) => ({ id, label: id, credential })),
    },
  }
}

function vaultService(initial) {
  let record = structuredClone(initial)
  let reads = 0
  let modifies = 0
  const refs = new Map()
  return {
    reads: () => reads,
    modifies: () => modifies,
    snapshot: () => structuredClone(record),
    service: {
      async readRecord() {
        reads += 1
        return structuredClone(record)
      },
      async modifyRecord(_key, mutate) {
        modifies += 1
        const next = await mutate(structuredClone(record))
        if (next !== undefined) record = structuredClone(next)
        return structuredClone(record)
      },
      async resolve(ref) {
        return refs.has(ref) ? { value: refs.get(ref) } : undefined
      },
      async set(ref, value) {
        refs.set(ref, value)
      },
    },
  }
}

function assertSafeChangeError(error) {
  assert.match(error?.message ?? '', CHANGE_PATTERN)
  assert.doesNotMatch(error.message, /127\.0\.0\.1|http:\/\/|https:\/\/|refresh-|acct-/i)
  return true
}

async function makeProfile() {
  const profileDir = await mkdtemp(join(process.env.DSH_HOME, 'account-egress-'))
  await mkdir(join(profileDir, 'state', 'codex-subscription'), { recursive: true })
  return profileDir
}

async function writeAccountProxies(profileDir, accounts, defaultProxy) {
  await writeFile(join(profileDir, 'state', 'codex-subscription', 'account-proxies.json'), JSON.stringify({
    version: 1,
    ...(defaultProxy === undefined ? {} : { defaultProxy }),
    accounts,
  }))
}

function imageContext(profileDir, credentials) {
  return {
    get(name) {
      if (name === 'profileContext') return { dir: profileDir }
      if (name === 'credentials') return credentials
      if (name === 'workingDirectory') return { async ensure() { return profileDir } }
      return undefined
    },
  }
}

function imageAgent(sessionId, header = {}) {
  return {
    id: `${sessionId}-agent`,
    model: { current: () => ({ provider: PROVIDER, model: 'gpt-5.5' }) },
    session: {
      id: sessionId,
      header: { cwd: '/tmp', origin: 'user', ...header },
      snapshotEvents: () => [],
    },
  }
}

test('invalid persisted subagent proxy assignments are ignored', async () => {
  const stateDir = join(process.env.DSH_HOME, 'state', 'codex-replica')
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(stateDir, 'subagent-proxies.json'), JSON.stringify({
    version: 1,
    assignments: { 'child-bad': -1, 'child-frac': 1.5 },
    nextByRoot: { root: 0 },
  }))
  const candidates = ['http://127.0.0.1:1/', 'http://127.0.0.1:2/']
  try {
    assert.equal(subagentProxyIndexForSession('child-bad'), undefined)
    assert.equal(subagentProxyIndexForSession('child-frac'), undefined)
    assert.ok(candidates.includes(selectProxyForSession(candidates, { sessionId: 'child-bad', isSubagent: true })))
    const next = beginSubagentProxyAssignment('new-child', { rootId: 'root' })
    assert.equal(Number.isInteger(next) && next >= 1, true)
    assert.ok(candidates.includes(selectProxyForSession(candidates, { sessionId: 'new-child', isSubagent: true })))
  } finally {
    resetSubagentProxyAssignmentsForTest()
  }
})

test('proxy URL validation rejects empty query and fragment markers', () => {
  for (const raw of [
    'http://127.0.0.1:7890/?',
    'http://127.0.0.1:7890/#',
    'http://127.0.0.1:7890/? ',
    'http://127.0.0.1:7890/# ',
  ]) {
    assert.equal(normalizeSubscriptionProxyUrl(raw), undefined, raw)
  }
  assert.equal(
    normalizeSubscriptionProxyUrl('http://user%3F:p%23@127.0.0.1:7890'),
    'http://user%3F:p%23@127.0.0.1:7890/',
  )
})

test('expected vault account mismatch is rejected before fresh credential return', async () => {
  const credential = makeCredential('A')
  const store = vaultService(vaultRecord('account-A', [['account-A', credential]]))
  let fetched = 0
  await assert.rejects(
    resolveSubscriptionAuthWithCredentials(store.service, {
      env: ENV,
      now: 1_000_000,
      expectedVaultAccountId: 'account-B',
      fetchImpl: async () => {
        fetched += 1
        throw new Error('must not refresh')
      },
    }),
    assertSafeChangeError,
  )
  assert.equal(fetched, 0)
  assert.equal(store.reads(), 1)
  assert.equal(store.modifies(), 0)
})

test('expected vault account mismatch is rejected before expired initial and locked refresh', async () => {
  const expiredB = makeCredential('B', { expires: 1_000_000 - 1_000 })
  const initial = vaultRecord('account-B', [['account-B', expiredB]])
  const store = vaultService(initial)
  let fetched = 0
  await assert.rejects(
    resolveSubscriptionAuthWithCredentials(store.service, {
      env: ENV,
      now: 1_000_000,
      expectedVaultAccountId: 'account-A',
      fetchImpl: async () => {
        fetched += 1
        throw new Error('must not refresh')
      },
    }),
    assertSafeChangeError,
  )
  assert.equal(fetched, 0)
  assert.equal(store.reads(), 1)
  assert.equal(store.modifies(), 0)

  const expiredA = makeCredential('A', { expires: 1_000_000 - 1_000 })
  const switched = vaultRecord('account-B', [['account-A', expiredA], ['account-B', expiredB]])
  let lockedModifies = 0
  let lockedFetched = 0
  const service = {
    async readRecord() {
      return structuredClone(vaultRecord('account-A', [['account-A', expiredA], ['account-B', expiredB]]))
    },
    async modifyRecord(_key, mutate) {
      lockedModifies += 1
      // The active account changed after the initial read, before the lock callback.
      return await mutate(structuredClone(switched))
    },
    async resolve() { return undefined },
    async set() {},
  }
  await assert.rejects(
    resolveSubscriptionAuthWithCredentials(service, {
      env: ENV,
      now: 1_000_000,
      expectedVaultAccountId: 'account-A',
      fetchImpl: async () => {
        lockedFetched += 1
        throw new Error('must not refresh')
      },
    }),
    assertSafeChangeError,
  )
  assert.equal(lockedFetched, 0)
  assert.equal(lockedModifies, 1)
})

test('legacy subscription path remains allowed for explicit absent or unchecked account expectations', async () => {
  const legacyCredential = makeCredential('legacy', { expires: 10_000_000 })
  const refs = new Map([[SUBSCRIPTION_LEGACY_REFS[0], JSON.stringify(legacyCredential)]])
  const service = {
    async readRecord() { return undefined },
    async modifyRecord() { throw new Error('vault must not be written') },
    async resolve(ref) { return refs.has(ref) ? { value: refs.get(ref) } : undefined },
    async set() {},
  }
  for (const expectedVaultAccountId of [null, undefined]) {
    const auth = await resolveSubscriptionAuthWithCredentials(service, {
      env: ENV,
      now: 1_000_000,
      ...(expectedVaultAccountId === undefined ? {} : { expectedVaultAccountId }),
      fetchImpl: async () => { throw new Error('must not refresh') },
    })
    assert.equal(auth.source, 'legacy')
    assert.equal(auth.accountId, 'acct-legacy')
  }
  let fetched = 0
  await assert.rejects(
    resolveSubscriptionAuthWithCredentials(service, {
      env: ENV,
      now: 1_000_000,
      expectedVaultAccountId: 'account-A',
      fetchImpl: async () => {
        fetched += 1
        throw new Error('must not refresh')
      },
    }),
    assertSafeChangeError,
  )
  assert.equal(fetched, 0)
})

test('same-account expected vault account still refreshes and persists normally', async () => {
  const expired = makeCredential('A', { expires: 1_000_000 + 60_000 })
  const store = vaultService(vaultRecord('account-A', [['account-A', expired]]))
  const freshAccess = makeCredential('A', { expires: 1_000_000 + 3_600_000 }).access
  let fetched = 0
  const auth = await resolveSubscriptionAuthWithCredentials(store.service, {
    env: ENV,
    now: 1_000_000,
    expectedVaultAccountId: 'account-A',
    fetchImpl: async () => {
      fetched += 1
      return new Response(JSON.stringify({
        access_token: freshAccess,
        refresh_token: 'refresh-A2',
        expires_in: 3600,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  assert.equal(fetched, 1)
  assert.equal(auth.vaultAccountId, 'account-A')
  assert.equal(auth.accountId, 'acct-A')
  assert.equal(store.snapshot().payload.accounts[0].credential.refresh, 'refresh-A2')
})

test('resolveSubscriptionProxyPlan honors a conversation-pinned inference account over the vault activeId', async () => {
  const profileDir = await makeProfile()
  const proxyA = 'http://127.0.0.1:27892/'
  const proxyB = 'http://127.0.0.1:27893/'
  const proxyBBackup = 'http://127.0.0.1:27894/'
  const defaultProxy = 'http://127.0.0.1:27891/'
  await writeAccountProxies(profileDir, {
    'account-A': { primary: proxyA },
    'account-B': { primary: proxyB, backup: proxyBBackup },
  }, defaultProxy)
  const inferenceDir = join(profileDir, 'state', 'codex-subscription', 'inference-accounts')
  await mkdir(inferenceDir, { recursive: true })
  const createdAt = 1_700_000_000_000
  await writeFile(
    join(inferenceDir, `${inferenceAccountKey('sess-pinned', createdAt)}.json`),
    JSON.stringify({ version: 1, account: 'account-B' }),
  )
  const credA = makeCredential('A')
  const credB = makeCredential('B')
  const ctx = {
    get(name) {
      if (name === 'profileContext') return { dir: profileDir }
      if (name === 'credentials') {
        return { async readRecord() { return vaultRecord('account-A', [['account-A', credA], ['account-B', credB]]) } }
      }
      return undefined
    },
  }
  try {
    const plan = await resolveSubscriptionProxyPlan(ctx, {
      sessionId: 'sess-pinned',
      header: { origin: 'user', createdAt },
      env: {},
    })
    assert.equal(plan.accountId, 'account-B')
    assert.equal(plan.pinnedAccountId, 'account-B')
    assert.equal(plan.source, 'account-proxy')
    assert.equal(plan.proxy, proxyB)
    assert.deepEqual(plan.candidates, [proxyB, proxyBBackup])
    // No pin for other sessions still follows the global active account A.
    const unpinned = await resolveSubscriptionProxyPlan(ctx, {
      sessionId: 'sess-other',
      header: { origin: 'user', createdAt: createdAt + 1 },
      env: {},
    })
    assert.equal(unpinned.accountId, 'account-A')
    assert.equal(unpinned.pinnedAccountId, undefined)
    assert.equal(unpinned.proxy, proxyA)
  } finally {
    resetSessionSubscriptionAccountsForTest()
  }
})

test('fixed vault account returns that account without changing the activeId and refreshes it in place', async () => {
  const credA = makeCredential('A', { expires: 1_000_000 + 10_000_000 })
  const expiredB = makeCredential('B', { expires: 1_000_000 + 60_000 })
  const store = vaultService(vaultRecord('account-A', [['account-A', credA], ['account-B', expiredB]]))
  const freshAccess = makeCredential('B', { expires: 1_000_000 + 3_600_000 }).access
  let fetched = 0
  const auth = await resolveSubscriptionAuthWithCredentials(store.service, {
    env: ENV,
    now: 1_000_000,
    vaultAccountId: 'account-B',
    fetchImpl: async () => {
      fetched += 1
      return new Response(JSON.stringify({
        access_token: freshAccess,
        refresh_token: 'refresh-B2',
        expires_in: 3600,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  assert.equal(fetched, 1)
  assert.equal(auth.accountId, 'acct-B')
  assert.equal(auth.vaultAccountId, 'account-B')
  assert.equal(auth.email, 'B@example.com')
  const snapshot = store.snapshot()
  assert.equal(snapshot.payload.activeId, 'account-A')
  assert.equal(snapshot.payload.accounts[0].credential.access, credA.access)
  assert.equal(snapshot.payload.accounts[1].credential.refresh, 'refresh-B2')
  // account-B is not the legacy account; the legacy ref must not be written.
  assert.equal(await store.service.resolve(SUBSCRIPTION_LEGACY_REFS[0]), undefined)

  store.service.readRecord = async () => structuredClone(snapshot)
  await assert.rejects(
    resolveSubscriptionAuthWithCredentials(store.service, {
      env: ENV,
      now: 1_000_000,
      vaultAccountId: 'account-missing',
      fetchImpl: async () => { throw new Error('must not refresh') },
    }),
    assertSafeChangeError,
  )
})

test('proxy plans keep explicit accounts without falling back and use null for absent accounts', async () => {
  const profileDir = await makeProfile()
  const proxyA = 'http://127.0.0.1:31111/'
  const proxyB = 'http://127.0.0.1:32222/'
  const defaultProxy = 'http://127.0.0.1:27891/'
  await writeAccountProxies(profileDir, {
    'account-A': { primary: proxyA },
    'account-B': { primary: proxyB },
  }, defaultProxy)
  resetSessionSubscriptionAccountsForTest()
  try {
    const activeCtx = {
      get(name) {
        if (name === 'credentials') return { async readRecord() { return { payload: { activeId: 'account-B' } } } }
        if (name === 'profileContext') return { dir: profileDir }
        return undefined
      },
    }
    const explicitHit = await resolveSubscriptionProxyPlan(activeCtx, {
      sessionId: 'sess-explicit-hit',
      accountId: 'account-A',
      env: {},
    })
    assert.equal(explicitHit.accountId, 'account-A')
    assert.equal(explicitHit.source, 'account-proxy')
    assert.equal(explicitHit.proxy, proxyA)

    const explicitMiss = await resolveSubscriptionProxyPlan(activeCtx, {
      sessionId: 'sess-explicit-miss',
      accountId: 'account-missing',
      env: {},
    })
    assert.equal(explicitMiss.accountId, 'account-missing')
    assert.equal(explicitMiss.source, 'plugin-proxy')
    assert.equal(explicitMiss.proxy, defaultProxy)

    const absentCtx = {
      get(name) {
        if (name === 'credentials') return { async readRecord() { return undefined } }
        if (name === 'profileContext') return { dir: profileDir }
        return undefined
      },
    }
    const absent = await resolveSubscriptionProxyPlan(absentCtx, {
      sessionId: 'sess-absent',
      env: {},
    })
    assert.equal(absent.accountId, null)
    assert.equal(absent.source, 'plugin-proxy')
    assert.equal(absent.proxy, defaultProxy)
  } finally {
    resetSessionSubscriptionAccountsForTest()
  }
})

test('image generation rejects a fresh account switch after plan before dispatch', async () => {
  const profileDir = await makeProfile()
  const proxyA = 'http://127.0.0.1:43111/'
  const proxyB = 'http://127.0.0.1:43222/'
  await writeAccountProxies(profileDir, {
    'account-A': { primary: proxyA },
    'account-B': { primary: proxyB },
  })
  const baseRecord = vaultRecord('account-A', [
    ['account-A', makeCredential('A')],
    ['account-B', makeCredential('B')],
  ])
  let reads = 0
  const service = {
    async readRecord() {
      reads += 1
      const record = structuredClone(baseRecord)
      record.payload.activeId = reads === 1 ? 'account-A' : 'account-B'
      return record
    },
    async modifyRecord() { throw new Error('fresh tokens must not refresh') },
    async resolve() { return undefined },
    async set() {},
  }
  registerSubscriptionProviderConfig(PROVIDER, { auth: 'subscription' })
  try {
    let runs = 0
    const tool = createImageGenerationTool(imageContext(profileDir, service), {}, {
      runImageGeneration: async (_args, deps) => {
        runs += 1
        return { value: { image_url: 'data:image/png;base64,AA==' } }
      },
    })
    await assert.rejects(
      tool.execute({ prompt: 'paint' }, {
        agent: imageAgent('session-fresh-switch'),
        callId: 'call-1',
        signal: new AbortController().signal,
      }),
      assertSafeChangeError,
    )
    assert.equal(runs, 0)
    assert.equal(reads, 2)
  } finally {
    unregisterSubscriptionProviderConfig(PROVIDER)
  }
})

test('image generation rejects a locked account switch before refresh and dispatch', async () => {
  const profileDir = await makeProfile()
  const proxyA = 'http://127.0.0.1:44111/'
  const proxyB = 'http://127.0.0.1:44222/'
  await writeAccountProxies(profileDir, {
    'account-A': { primary: proxyA },
    'account-B': { primary: proxyB },
  })
  const expiredA = makeCredential('A', { expires: 1_000_000 - 1_000 })
  const expiredB = makeCredential('B', { expires: 1_000_000 - 1_000 })
  const initial = vaultRecord('account-A', [
    ['account-A', expiredA],
    ['account-B', expiredB],
  ])
  const switched = structuredClone(initial)
  switched.payload.activeId = 'account-B'
  let modifies = 0
  const service = {
    async readRecord() { return structuredClone(initial) },
    async modifyRecord(_key, mutate) {
      modifies += 1
      return await mutate(structuredClone(switched))
    },
    async resolve() { return undefined },
    async set() {},
  }
  registerSubscriptionProviderConfig(PROVIDER, { auth: 'subscription' })
  try {
    let runs = 0
    let fetched = 0
    const tool = createImageGenerationTool(imageContext(profileDir, service), {
      env: process.env,
      __fetch: async () => {
        fetched += 1
        return new Response(JSON.stringify({
          access_token: makeCredential('B').access,
          refresh_token: 'refresh-B2',
          expires_in: 3600,
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    }, {
      runImageGeneration: async () => {
        runs += 1
        return { value: { image_url: 'data:image/png;base64,AA==' } }
      },
    })
    await assert.rejects(
      tool.execute({ prompt: 'paint' }, {
        agent: imageAgent('session-locked-switch'),
        callId: 'call-2',
        signal: new AbortController().signal,
      }),
      assertSafeChangeError,
    )
    assert.equal(fetched, 0)
    assert.equal(runs, 0)
    assert.equal(modifies, 1)
  } finally {
    unregisterSubscriptionProviderConfig(PROVIDER)
  }
})

test('image generation succeeds when plan and credential reads agree on the active account', async () => {
  const profileDir = await makeProfile()
  const proxyA = 'http://127.0.0.1:45111/'
  await writeAccountProxies(profileDir, {
    'account-A': { primary: proxyA },
  })
  const store = vaultService(vaultRecord('account-A', [['account-A', makeCredential('A')]]))
  registerSubscriptionProviderConfig(PROVIDER, { auth: 'subscription' })
  try {
    const seen = []
    const tool = createImageGenerationTool(imageContext(profileDir, store.service), {}, {
      runImageGeneration: async (_args, deps) => {
        seen.push({ proxy: String(deps.proxy), vaultAccountId: deps.auth.vaultAccountId, accountId: deps.auth.accountId })
        return { value: { image_url: 'data:image/png;base64,AA==' } }
      },
    })
    await tool.execute({ prompt: 'paint' }, {
      agent: imageAgent('session-same-account'),
      callId: 'call-3',
      signal: new AbortController().signal,
    })
    assert.deepEqual(seen, [{ proxy: proxyA, vaultAccountId: 'account-A', accountId: 'acct-A' }])
  } finally {
    unregisterSubscriptionProviderConfig(PROVIDER)
  }
})

test('image generation uses an available agent subagent header when session lookup is unavailable', async () => {
  const profileDir = await makeProfile()
  const primary = 'http://127.0.0.1:46111/'
  const backup = 'http://127.0.0.1:46222/'
  await writeAccountProxies(profileDir, {
    'account-A': { primary, backup },
  })
  const store = vaultService(vaultRecord('account-A', [['account-A', makeCredential('A')]]))
  let childId = 'header-only-child'
  while (inferredSubagentProxyIndex(childId) % 2 !== 1) childId += '-x'
  registerSubscriptionProviderConfig(PROVIDER, { auth: 'subscription' })
  try {
    const seen = []
    const tool = createImageGenerationTool(imageContext(profileDir, store.service), {}, {
      runImageGeneration: async (_args, deps) => {
        seen.push(String(deps.proxy))
        return { value: { image_url: 'data:image/png;base64,AA==' } }
      },
    })
    for (const [index, header] of [
      { origin: 'subagent', parentSession: 'root-session' },
      { delegationDepth: 1 },
    ].entries()) {
      await tool.execute({ prompt: `paint-${index}` }, {
        agent: imageAgent(childId, header),
        callId: `call-header-${index}`,
        signal: new AbortController().signal,
      })
    }
    assert.deepEqual(seen, [backup, backup])
  } finally {
    unregisterSubscriptionProviderConfig(PROVIDER)
  }
})

test('subagent proxy state rejects wrong versions and array-shaped maps', async () => {
  const { subagentProxyStatePath, subagentProxyIndexForSession, resetSubagentProxyAssignmentsForTest } = await import('../src/subagent-proxy.js')
  const file = subagentProxyStatePath()
  await mkdir(join(process.env.DSH_HOME, 'state', 'codex-replica'), { recursive: true })
  for (const invalid of [
    { version: 999, assignments: { 'child-v': 4 }, nextByRoot: { root: 2 } },
    { version: 1, assignments: [0, 7], nextByRoot: { root: 2 } },
    { version: 1, assignments: { 'child-a': 5 }, nextByRoot: [0, 2] },
  ]) {
    await writeFile(file, JSON.stringify(invalid))
    resetSubagentProxyAssignmentsForTest()
    // reset marks the cache loaded; writing a new record requires a fresh process view.
    const fresh = await import(`../src/subagent-proxy.js?invalid=${Math.random()}`)
    assert.equal(fresh.subagentProxyIndexForSession('child-v'), undefined)
    assert.equal(fresh.subagentProxyIndexForSession('0'), undefined)
  }
  await rm(file, { force: true })
  resetSubagentProxyAssignmentsForTest()
})

test('subscription proxy planning fails closed when the account vault read fails', async () => {
  const ctx = {
    get(name) {
      if (name === 'credentials') {
        return {
          async readRecord() { throw new Error('vault read failed') },
        }
      }
      return undefined
    },
  }
  await assert.rejects(
    resolveSubscriptionProxyPlan(ctx, { sessionId: 'sess-broken-vault', env: {}, header: { origin: 'user', createdAt: Date.now() } }),
    /vault read failed/,
  )
})

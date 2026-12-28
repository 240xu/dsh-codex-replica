import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

test('account proxy candidates prefer env, account primary/backup, default, then legacy file', async () => {
  const { resolveAccountProxyCandidates } = await import('../src/account-proxy.js')
  const profileDir = await mkdtemp(join(process.env.DSH_HOME, 'profile-proxy-'))
  const stateDir = join(profileDir, 'state', 'codex-subscription')
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(stateDir, 'account-proxies.json'), JSON.stringify({
    version: 1,
    defaultProxy: 'http://127.0.0.1:27891/',
    accounts: {
      acct: {
        primary: 'http://127.0.0.1:10001/',
        backup: 'http://127.0.0.1:10002/',
      },
    },
  }))
  const env = { DSH_HOME: process.env.DSH_HOME }
  const accountPlan = resolveAccountProxyCandidates({ env, profileDir, accountId: 'acct' })
  assert.deepEqual(accountPlan.candidates, ['http://127.0.0.1:10001/', 'http://127.0.0.1:10002/'])
  assert.equal(accountPlan.source, 'account-proxy')
  const defaultPlan = resolveAccountProxyCandidates({ env, profileDir, accountId: 'missing' })
  assert.deepEqual(defaultPlan.candidates, ['http://127.0.0.1:27891/'])
  assert.equal(defaultPlan.source, 'plugin-proxy')
  const envPlan = resolveAccountProxyCandidates({
    env: { ...env, DSH_CODEX_SUBSCRIPTION_PROXY: 'http://127.0.0.1:20001' },
    profileDir,
    accountId: 'acct',
  })
  assert.deepEqual(envPlan.candidates, ['http://127.0.0.1:20001/'])
  assert.equal(envPlan.source, 'env')
  const invalidEnv = resolveAccountProxyCandidates({
    env: { ...env, DSH_CODEX_SUBSCRIPTION_PROXY: 'ftp://127.0.0.1:1' },
    profileDir,
    accountId: 'acct',
  })
  assert.deepEqual(invalidEnv.candidates, [])
  assert.ok(invalidEnv.error instanceof Error)
  const legacyDir = await mkdtemp(join(process.env.DSH_HOME, 'legacy-proxy-'))
  await writeFile(join(legacyDir, 'codex-subscription.proxy'), 'http://127.0.0.1:30001\n')
  const legacyPlan = resolveAccountProxyCandidates({
    env: { ...env, DSH_HOME: legacyDir },
    profileDir: join(legacyDir, 'missing-profile'),
    accountId: 'acct',
  })
  assert.deepEqual(legacyPlan.candidates, ['http://127.0.0.1:30001/'])
  assert.equal(legacyPlan.source, 'legacy-file')
})

test('subagent sessions receive rotating account proxies while the main session uses candidate 0', async () => {
  const {
    beginSubagentProxyAssignment,
    aliasSubagentProxyAssignment,
    resetSubagentProxyAssignmentsForTest,
  } = await import('../src/subagent-proxy.js')
  const { selectProxyForSession } = await import('../src/subscription-proxy.js')
  resetSubagentProxyAssignmentsForTest()
  const candidates = ['http://127.0.0.1:10001/', 'http://127.0.0.1:10002/']
  assert.equal(selectProxyForSession(candidates, { sessionId: 'main', isSubagent: false }), candidates[0])
  beginSubagentProxyAssignment('reserved-1', { rootId: 'root-1' })
  aliasSubagentProxyAssignment(['reserved-1', 'child-session-1'], 'reserved-1')
  beginSubagentProxyAssignment('reserved-2', { rootId: 'root-1' })
  aliasSubagentProxyAssignment(['reserved-2', 'child-session-2'], 'reserved-2')
  assert.equal(selectProxyForSession(candidates, { sessionId: 'child-session-1', isSubagent: true }), candidates[1])
  assert.equal(selectProxyForSession(candidates, { sessionId: 'child-session-2', isSubagent: true }), candidates[0])
  assert.equal(selectProxyForSession(candidates, { sessionId: 'unregistered', isSubagent: true }).startsWith('http://127.0.0.1:'), true)
  resetSubagentProxyAssignmentsForTest()
})

test('proxy timezone lookup caches per proxy and falls back to stale data', async () => {
  const {
    lookupProxyTimezone,
    resetProxyTimezoneCacheForTest,
  } = await import('../src/proxy-timezone.js')
  resetProxyTimezoneCacheForTest()
  let calls = 0
  const fetchImpl = async (url, init, proxy) => {
    calls++
    assert.equal(proxy, 'http://127.0.0.1:27891/')
    assert.equal(String(url), 'https://ipwho.is/')
    assert.ok(init.signal instanceof AbortSignal)
    return {
      ok: true,
      json: async () => ({
        timezone: { id: 'America/Los_Angeles' },
      }),
    }
  }
  const first = await lookupProxyTimezone('http://127.0.0.1:27891', { fetchImpl, now: 1000 })
  assert.equal(first, 'America/Los_Angeles')
  const cached = await lookupProxyTimezone('http://127.0.0.1:27891', { fetchImpl, now: 2000 })
  assert.equal(cached, 'America/Los_Angeles')
  assert.equal(calls, 1)
  const stale = await lookupProxyTimezone('http://127.0.0.1:27891', {
    fetchImpl: async () => { throw new Error('offline') },
    now: 10 * 24 * 60 * 60 * 1000,
  })
  assert.equal(stale, 'America/Los_Angeles')
  resetProxyTimezoneCacheForTest()
})

test('subagent proxy assignment selects that proxy timezone', async () => {
  const { resetProxyTimezoneCacheForTest, resolveProxyTimezoneForSession } = await import('../src/proxy-timezone.js')
  const { beginSubagentProxyAssignment, resetSubagentProxyAssignmentsForTest } = await import('../src/subagent-proxy.js')
  resetProxyTimezoneCacheForTest()
  resetSubagentProxyAssignmentsForTest()
  const profileDir = await mkdtemp(join(process.env.DSH_HOME, 'profile-zone-'))
  await mkdir(join(profileDir, 'state', 'codex-subscription'), { recursive: true })
  await writeFile(join(profileDir, 'state', 'codex-subscription', 'account-proxies.json'), JSON.stringify({
    version: 1,
    accounts: {
      acct: {
        primary: 'http://127.0.0.1:10001/',
        backup: 'http://127.0.0.1:10002/',
      },
    },
  }))
  beginSubagentProxyAssignment('child-zone-1', { rootId: 'root-zone' })
  const seen = []
  const fetchImpl = async (_url, _init, proxy) => {
    seen.push(proxy)
    return {
      ok: true,
      json: async () => ({
        timezone: { id: proxy.includes('10002') ? 'America/New_York' : 'America/Los_Angeles' },
      }),
    }
  }
  const env = { DSH_HOME: process.env.DSH_HOME }
  const mainZone = await resolveProxyTimezoneForSession({}, {
    sessionId: 'root-zone',
    isSubagent: false,
    accountId: 'acct',
    provider: 'codex-replica-subscription',
    proxyMode: 'bridge',
    env,
    profileDir,
    fetchImpl,
  })
  const childZone = await resolveProxyTimezoneForSession({}, {
    sessionId: 'child-zone-1',
    isSubagent: true,
    accountId: 'acct',
    provider: 'codex-replica-subscription',
    proxyMode: 'bridge',
    env,
    profileDir,
    fetchImpl,
  })
  assert.equal(mainZone, 'America/Los_Angeles')
  assert.equal(childZone, 'America/New_York')
  assert.deepEqual(seen, ['http://127.0.0.1:10001/', 'http://127.0.0.1:10002/'])
  resetSubagentProxyAssignmentsForTest()
  resetProxyTimezoneCacheForTest()
})

test('proxy timezone cache stores authoritative exit metadata and reads legacy entries', async () => {
  const { lookupProxyTimezone, resetProxyTimezoneCacheForTest } = await import('../src/proxy-timezone.js')
  resetProxyTimezoneCacheForTest()
  const proxy = 'http://127.0.0.1:41001/'
  const timezone = await lookupProxyTimezone(proxy, {
    now: 5000,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        ip: '203.10.97.121',
        country_code: 'US',
        region: 'California',
        city: 'Los Angeles',
        timezone: { id: 'America/Los_Angeles' },
      }),
    }),
  })
  assert.equal(timezone, 'America/Los_Angeles')
  const cachePath = join(process.env.DSH_HOME, 'state', 'codex-replica', 'proxy-timezones.json')
  const cache = JSON.parse(await readFile(cachePath, 'utf8'))
  const key = createHash('sha256').update(proxy).digest('hex').slice(0, 32)
  assert.deepEqual(cache[key], {
    timezone: 'America/Los_Angeles',
    checkedAt: 5000,
    exitIp: '203.10.97.121',
    countryCode: 'US',
    region: 'California',
    city: 'Los Angeles',
    source: 'https://ipwho.is/',
  })

  const legacyProxy = 'http://127.0.0.1:41002/'
  const legacyKey = createHash('sha256').update(legacyProxy).digest('hex').slice(0, 32)
  await writeFile(cachePath, JSON.stringify({
    [legacyKey]: { timezone: 'Europe/Berlin', checkedAt: 5000 },
  }))
  const fresh = await import(`../src/proxy-timezone.js?legacy=${Date.now()}`)
  const legacyZone = await fresh.lookupProxyTimezone(legacyProxy, { now: 6000, fetchImpl: async () => { throw new Error('offline') } })
  assert.equal(legacyZone, 'Europe/Berlin')
  resetProxyTimezoneCacheForTest()
})

test('native openai-codex resolves the active account proxy without subagent rotation and fails over in order', async () => {
  const { resetProxyTimezoneCacheForTest, resolveProxyTimezoneForSession } = await import('../src/proxy-timezone.js')
  const { beginSubagentProxyAssignment, resetSubagentProxyAssignmentsForTest } = await import('../src/subagent-proxy.js')
  resetProxyTimezoneCacheForTest()
  resetSubagentProxyAssignmentsForTest()
  const profileDir = await mkdtemp(join(process.env.DSH_HOME, 'profile-native-order-'))
  await mkdir(join(profileDir, 'state', 'codex-subscription'), { recursive: true })
  const primary = 'http://127.0.0.1:42001/'
  const backup = 'http://127.0.0.1:42002/'
  await writeFile(join(profileDir, 'state', 'codex-subscription', 'account-proxies.json'), JSON.stringify({
    version: 1,
    defaultProxy: 'http://127.0.0.1:27891/',
    accounts: {
      acct: { primary, backup },
    },
  }))
  const ctx = {
    get(name) {
      if (name === 'profileContext') return { dir: profileDir }
      if (name === 'credentials') {
        return { async readRecord() { return { payload: { activeId: 'acct' } } } }
      }
      return undefined
    },
  }
  beginSubagentProxyAssignment('native-child-zone', { rootId: 'native-root' })
  const seen = []
  const fetchImpl = async (_url, _init, proxy) => {
    seen.push(proxy)
    return {
      ok: true,
      json: async () => ({
        timezone: { id: proxy === primary ? 'America/Los_Angeles' : 'America/New_York' },
      }),
    }
  }
  const env = { DSH_HOME: process.env.DSH_HOME }
  const childZone = await resolveProxyTimezoneForSession(ctx, {
    sessionId: 'native-child-zone',
    isSubagent: true,
    provider: 'openai-codex',
    env,
    fetchImpl,
  })
  assert.equal(childZone, 'America/Los_Angeles')
  assert.deepEqual(seen, [primary])

  resetProxyTimezoneCacheForTest()
  const failoverSeen = []
  const failoverZone = await resolveProxyTimezoneForSession(ctx, {
    sessionId: 'native-root-failover',
    isSubagent: false,
    provider: 'openai-codex',
    env,
    fetchImpl: async (url, init, proxy) => {
      failoverSeen.push(proxy)
      if (proxy === primary) throw new Error('primary down')
      return fetchImpl(url, init, proxy)
    },
  })
  assert.equal(failoverZone, 'America/New_York')
  assert.equal(failoverSeen[0], primary)
  assert.equal(failoverSeen[failoverSeen.length - 1], backup)
  resetSubagentProxyAssignmentsForTest()
  resetProxyTimezoneCacheForTest()
})

test('malformed or invalid account-proxies state fails closed without falling back', async () => {
  const { resolveAccountProxyCandidates } = await import('../src/account-proxy.js')
  const env = { DSH_HOME: process.env.DSH_HOME }
  const makeProfile = async (label, content) => {
    const dir = await mkdtemp(join(process.env.DSH_HOME, `profile-bad-proxy-${label}-`))
    await mkdir(join(dir, 'state', 'codex-subscription'), { recursive: true })
    await writeFile(join(dir, 'state', 'codex-subscription', 'account-proxies.json'), content)
    return dir
  }
  const malformed = await makeProfile('json', '{ not json')
  const malformedPlan = resolveAccountProxyCandidates({ env, profileDir: malformed, accountId: 'acct' })
  assert.equal(malformedPlan.source, 'account-proxy-error')
  assert.deepEqual(malformedPlan.candidates, [])
  assert.ok(malformedPlan.error instanceof Error)
  assert.match(malformedPlan.error.message, /account-proxies|proxy state/i)

  const wrongRoot = await makeProfile('root', JSON.stringify(['not', 'an', 'object']))
  const wrongRootPlan = resolveAccountProxyCandidates({ env, profileDir: wrongRoot, accountId: 'acct' })
  assert.equal(wrongRootPlan.source, 'account-proxy-error')
  assert.ok(wrongRootPlan.error instanceof Error)

  const invalidAccount = await makeProfile('account', JSON.stringify({
    version: 1,
    defaultProxy: 'http://127.0.0.1:27891/',
    accounts: { acct: { primary: 'ftp://127.0.0.1:10001/' } },
  }))
  const invalidAccountPlan = resolveAccountProxyCandidates({ env, profileDir: invalidAccount, accountId: 'acct' })
  assert.equal(invalidAccountPlan.source, 'account-proxy-error')
  assert.deepEqual(invalidAccountPlan.candidates, [])
  assert.ok(invalidAccountPlan.error instanceof Error)

  const invalidDefaultWithAccount = await makeProfile('default-with-account', JSON.stringify({
    version: 1,
    defaultProxy: 'ftp://127.0.0.1:27891/',
    accounts: { acct: { primary: 'http://127.0.0.1:10001/' } },
  }))
  const invalidDefaultPlan = resolveAccountProxyCandidates({ env, profileDir: invalidDefaultWithAccount, accountId: 'acct' })
  assert.equal(invalidDefaultPlan.source, 'account-proxy-error')
  assert.ok(invalidDefaultPlan.error instanceof Error)

  const missingVersion = await makeProfile('no-version', JSON.stringify({
    defaultProxy: 'http://127.0.0.1:27891/',
    accounts: {},
  }))
  const missingVersionPlan = resolveAccountProxyCandidates({ env, profileDir: missingVersion, accountId: 'acct' })
  assert.equal(missingVersionPlan.source, 'account-proxy-error')
  assert.ok(missingVersionPlan.error instanceof Error)

  const wrongVersion = await makeProfile('wrong-version', JSON.stringify({
    version: 2,
    defaultProxy: 'http://127.0.0.1:27891/',
    accounts: {},
  }))
  const wrongVersionPlan = resolveAccountProxyCandidates({ env, profileDir: wrongVersion, accountId: 'acct' })
  assert.equal(wrongVersionPlan.source, 'account-proxy-error')
  assert.ok(wrongVersionPlan.error instanceof Error)

  const invalidOtherAccount = await makeProfile('other-account', JSON.stringify({
    version: 1,
    accounts: {
      acct: { primary: 'http://127.0.0.1:10001/' },
      other: { primary: 'ftp://127.0.0.1:10002/' },
    },
  }))
  const invalidOtherPlan = resolveAccountProxyCandidates({ env, profileDir: invalidOtherAccount, accountId: 'acct' })
  assert.equal(invalidOtherPlan.source, 'account-proxy-error')
  assert.ok(invalidOtherPlan.error instanceof Error)
})

test('subagent detection treats delegationDepth headers consistently', async () => {
  const { isSubagentHeader, sessionLooksLikeSubagent } = await import('../src/subscription-proxy.js')
  assert.equal(isSubagentHeader({ origin: 'user' }), false)
  assert.equal(isSubagentHeader({ origin: 'subagent' }), true)
  assert.equal(isSubagentHeader({ parentSession: 'parent' }), false)
  assert.equal(isSubagentHeader({ origin: 'side', parentSession: 'parent' }), false)
  assert.equal(isSubagentHeader({ origin: 'rewind', parentSession: 'parent' }), false)
  assert.equal(isSubagentHeader({ delegationDepth: 1 }), true)
  const emptyCtx = { get() { return undefined } }
  assert.equal(sessionLooksLikeSubagent(emptyCtx, 'unknown-session'), false)
  const nestedCtx = {
    get(name) {
      if (name === 'sessions') {
        return { get(id) { return id === 'nested' ? { header: { delegationDepth: 1 } } : undefined } }
      }
      return undefined
    },
  }
  assert.equal(sessionLooksLikeSubagent(nestedCtx, 'nested'), true)
})

test('native timezone resolution replaces a prior bridge session proxy binding', async () => {
  const {
    rememberSessionEnvironmentTimezone,
    resetProxyTimezoneCacheForTest,
    resolveProxyTimezoneForSession,
    sessionEnvironmentProxy,
    sessionEnvironmentTimezone,
  } = await import('../src/proxy-timezone.js')
  const env = { DSH_HOME: process.env.DSH_HOME }
  const profileDir = await mkdtemp(join(process.env.DSH_HOME, 'profile-native-tz-key-'))
  const stateDir = join(profileDir, 'state', 'codex-subscription')
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(stateDir, 'account-proxies.json'), JSON.stringify({
    version: 1,
    defaultProxy: 'http://127.0.0.1:53001/',
    accounts: {},
  }))
  const ctx = {
    get(name) {
      if (name === 'profileContext') return { dir: profileDir }
      if (name === 'credentials') return { async readRecord() { return { payload: {} } } }
      return undefined
    },
  }
  resetProxyTimezoneCacheForTest()
  rememberSessionEnvironmentTimezone('native-key-session', 'America/Chicago', {
    proxy: 'http://127.0.0.1:53999/',
  })
  const zone = await resolveProxyTimezoneForSession(ctx, {
    sessionId: 'native-key-session',
    provider: 'openai-codex',
    proxyMode: 'native',
    env,
    fetchImpl: async () => ({ ok: true, json: async () => ({ timezone: { id: 'America/New_York' } }) }),
  })
  assert.equal(zone, 'America/New_York')
  assert.equal(sessionEnvironmentTimezone('native-key-session'), 'America/New_York')
  assert.equal(sessionEnvironmentProxy('native-key-session'), undefined)
  resetProxyTimezoneCacheForTest()
})

test('malformed timezone cache entries are ignored on load', async () => {
  const { lookupProxyTimezone, resetProxyTimezoneCacheForTest } = await import('../src/proxy-timezone.js')
  const { mkdtemp, mkdir } = await import('node:fs/promises')
  const home = await mkdtemp(join(process.env.DSH_HOME, 'tz-cache-invalid-'))
  const stateDir = join(home, 'state', 'codex-replica')
  await mkdir(stateDir, { recursive: true })
  const hash = createHash('sha256').update('http://127.0.0.1:27891/').digest('hex').slice(0, 32)
  await writeFile(join(stateDir, 'proxy-timezones.json'), JSON.stringify({
    [hash]: { timezone: 'Mars/Olympus_Mons', checkedAt: Date.now() },
  }))
  resetProxyTimezoneCacheForTest({ reloadDisk: true })
  let fetched = 0
  const env = { DSH_HOME: home }
  // Force load with the temp home; cache key should not be trusted.
  const stale = await lookupProxyTimezone('http://127.0.0.1:27891', {
    env,
    now: Date.now(),
    allowStale: false,
    fetchImpl: async () => { fetched += 1; throw new Error('offline') },
  })
  assert.equal(stale, undefined)
  assert.ok(fetched >= 1)
  resetProxyTimezoneCacheForTest()
})

import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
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
    env,
    profileDir,
    fetchImpl,
  })
  const childZone = await resolveProxyTimezoneForSession({}, {
    sessionId: 'child-zone-1',
    isSubagent: true,
    accountId: 'acct',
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

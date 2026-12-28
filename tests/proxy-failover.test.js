import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { proxyAttemptOrder, resolveSubscriptionProxyPlan } from '../src/subscription-proxy.js'
import { proxyFetchWithCandidates } from '../src/subscription-auth.js'

test('proxyAttemptOrder tries the selected proxy first, deduplicates, and skips non-http candidates', () => {
  assert.deepEqual(
    proxyAttemptOrder({
      proxy: 'http://127.0.0.1:27891/',
      candidates: ['http://127.0.0.1:27892/', 'http://127.0.0.1:27891/'],
    }),
    ['http://127.0.0.1:27891/', 'http://127.0.0.1:27892/'],
  )
  assert.deepEqual(
    proxyAttemptOrder({
      proxy: 'http://127.0.0.1:27892/',
      candidates: ['http://127.0.0.1:27892/', 'http://127.0.0.1:27893/', 'https://secure.example:443/', 'http://127.0.0.1:27893/'],
    }),
    ['http://127.0.0.1:27892/', 'http://127.0.0.1:27893/'],
  )
  assert.deepEqual(proxyAttemptOrder({ proxy: 'https://secure.example:443/', candidates: ['https://secure.example:443/'] }), [])
  assert.deepEqual(proxyAttemptOrder({}), [])
})

test('proxyFetchWithCandidates fails over when the primary proxy fails before a response', async () => {
  const calls = []
  const result = await proxyFetchWithCandidates('https://chatgpt.com/backend-api/codex/responses', {}, [
    'http://127.0.0.1:27892/',
    'http://127.0.0.1:27891/',
  ], {
    fetchProxy: async (_url, _init, proxy) => {
      calls.push(proxy)
      if (proxy === 'http://127.0.0.1:27892/') throw new Error('primary connect failed')
      return { ok: true, status: 200 }
    },
  })
  assert.equal(result.status, 200)
  assert.deepEqual(calls, ['http://127.0.0.1:27892/', 'http://127.0.0.1:27891/'])
})

test('proxyFetchWithCandidates does not fail over after an HTTP response or on abort', async () => {
  const calls = []
  const response = await proxyFetchWithCandidates('https://chatgpt.com/backend-api/codex/responses', {}, [
    'http://127.0.0.1:27892/',
    'http://127.0.0.1:27891/',
  ], {
    fetchProxy: async (_url, _init, proxy) => {
      calls.push(proxy)
      return { ok: false, status: 500 }
    },
  })
  assert.equal(response.status, 500)
  assert.deepEqual(calls, ['http://127.0.0.1:27892/'])

  const controller = new AbortController()
  const abortCalls = []
  await assert.rejects(
    proxyFetchWithCandidates('https://chatgpt.com/backend-api/codex/responses', { signal: controller.signal }, [
      'http://127.0.0.1:27892/',
      'http://127.0.0.1:27891/',
    ], {
      fetchProxy: async (_url, _init, proxy) => {
        abortCalls.push(proxy)
        controller.abort()
        throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      },
    }),
    /aborted/,
  )
  assert.deepEqual(abortCalls, ['http://127.0.0.1:27892/'])
})

test('proxyFetchWithCandidates reports the last failure and refuses an empty or non-http candidate set', async () => {
  const calls = []
  await assert.rejects(
    proxyFetchWithCandidates('https://chatgpt.com/backend-api/codex/responses', {}, [
      'http://127.0.0.1:27892/',
      'http://127.0.0.1:27891/',
    ], {
      fetchProxy: async (_url, _init, proxy) => {
        calls.push(proxy)
        throw new Error(`failed ${proxy.includes('27892') ? 'primary' : 'backup'}`)
      },
    }),
    /failed backup/,
  )
  assert.deepEqual(calls, ['http://127.0.0.1:27892/', 'http://127.0.0.1:27891/'])
  await assert.rejects(
    proxyFetchWithCandidates('https://chatgpt.com/backend-api/codex/responses', {}, []),
    /No proxy available/,
  )
  await assert.rejects(
    proxyFetchWithCandidates('https://chatgpt.com/backend-api/codex/responses', {}, ['https://secure.example:443/']),
    /only http proxies are supported/,
  )
})

test('proxy plan keeps selected rotation order while carrying backup candidates', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const dir = await mkdtemp(join(tmpdir(), 'codex-proxy-plan-order-'))
  try {
    const stateDir = join(dir, 'state', 'codex-subscription')
    await mkdir(stateDir, { recursive: true })
    await writeFile(join(stateDir, 'account-proxies.json'), JSON.stringify({
      version: 1,
      accounts: {
        'account-1': { primary: 'http://127.0.0.1:28111/', backup: 'http://127.0.0.1:28112/' },
      },
    }))
    const ctx = {
      get(name) {
        if (name === 'credentials') {
          return {
            async readRecord() {
              return {
                kind: 'grant',
                payload: {
                  version: 1,
                  activeId: 'account-1',
                  accounts: [{ id: 'account-1', label: 'One', credential: { type: 'oauth', access: 'a', refresh: 'r', expires: 9_999_999_999 } }],
                },
              }
            },
          }
        }
        if (name === 'profileContext') return { dir }
        return undefined
      },
    }
    const plan = await resolveSubscriptionProxyPlan(ctx, {
      sessionId: 'root-session',
      env: {},
    })
    assert.equal(plan.error, undefined)
    assert.equal(plan.source, 'account-proxy')
    assert.equal(plan.proxy, 'http://127.0.0.1:28111/')
    assert.deepEqual(proxyAttemptOrder(plan), [
      'http://127.0.0.1:28111/',
      'http://127.0.0.1:28112/',
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

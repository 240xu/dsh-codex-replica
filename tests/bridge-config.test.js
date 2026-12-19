import test from 'node:test'
import assert from 'node:assert/strict'
import { MAX_BRIDGE_BINDINGS, normalizeBinding, normalizeBindings } from '../src/bridge-config.js'
import { apply } from '../src/provider-entry.js'

test('normalizeBindings accepts the settings binding table with defaults', () => {
  const bindings = normalizeBindings({
    bindings: [
      { provider: 'codex-replica', upstreamProvider: 'wbcn', apiKeyEnv: 'WBCN_API_KEY', baseURL: 'https://workbuddy.sepic.space/v1' },
      { provider: 'codex-replica-subscription', upstreamProvider: 'openai-codex', auth: 'subscription' },
    ],
  })
  assert.equal(bindings.length, 2)
  assert.equal(bindings[0].auth, 'api-key')
  assert.equal(bindings[0].apiKeyEnv, 'WBCN_API_KEY')
  assert.equal(bindings[0].freeformApplyPatch, true)
  assert.equal(bindings[0].deferTools, true)
  assert.equal(bindings[1].auth, 'subscription')
  assert.equal(bindings[1].baseURL, 'https://chatgpt.com/backend-api')
  assert.equal(bindings[1].apiKeyEnv, undefined)
  assert.equal(bindings[1].enabled, true)
  assert.equal(bindings[1].displayName, 'codex-replica-subscription')
})

test('normalizeBindings accepts a legacy single-provider config', () => {
  const bindings = normalizeBindings({
    provider: 'codex-replica',
    upstreamProvider: 'wbcn',
    baseURL: 'https://workbuddy.sepic.space/v1',
    apiKeyEnv: 'WBCN_API_KEY',
    freeformApplyPatch: false,
    extraOption: 'kept',
  })
  assert.equal(bindings.length, 1)
  assert.equal(bindings[0].provider, 'codex-replica')
  assert.equal(bindings[0].freeformApplyPatch, false)
  assert.equal(bindings[0].extraOption, 'kept')
})

test('normalizeBindings rejects protected, duplicate, and malformed bindings', () => {
  assert.throws(() => normalizeBindings({ bindings: [{ provider: 'openai-codex', upstreamProvider: 'wbcn' }] }), /owned by another provider plugin/)
  assert.throws(() => normalizeBindings({ bindings: [
    { provider: 'dup', upstreamProvider: 'openai-codex', auth: 'subscription' },
    { provider: 'dup', upstreamProvider: 'wbcn' },
  ] }), /duplicate/)
  assert.throws(() => normalizeBindings({ bindings: [{ provider: 'same', upstreamProvider: 'same' }] }), /must differ/)
  assert.throws(() => normalizeBindings({ bindings: [{ provider: 'p', upstreamProvider: 'custom', baseURL: 'https://example.test/v1' }] }), /apiKeyEnv is required/)
  assert.throws(() => normalizeBindings({ bindings: [{ provider: 'p', upstreamProvider: 'custom', auth: 'subscription', baseURL: 'not-a-url' }] }), /absolute URL/)
  assert.throws(() => normalizeBindings({ bindings: [{ provider: 'p', upstreamProvider: 'openai-codex', auth: 'invalid' }] }), /auth must be/)
  assert.throws(() => normalizeBindings({ bindings: Array.from({ length: MAX_BRIDGE_BINDINGS + 1 }, (_, i) => ({ provider: `p${i}`, upstreamProvider: 'openai-codex', auth: 'subscription' })) }), /at most/)
  assert.throws(() => normalizeBinding(null), /must be an object/)
})

test('provider-entry apply registers one adapter per enabled binding and disposes them together', () => {
  const registered = []
  const cleanups = []
  const ctx = {
    llm: {
      registerAdapter(providers, adapter) {
        registered.push({ providers, adapter })
        return () => { registered.push({ disposed: providers[0] }) }
      },
    },
    effect(callback) {
      cleanups.push(callback())
    },
  }
  apply(ctx, {
    bindings: [
      { provider: 'codex-replica', upstreamProvider: 'wbcn', baseURL: 'https://workbuddy.sepic.space/v1', apiKeyEnv: 'WBCN_API_KEY' },
      { provider: 'codex-replica-subscription', upstreamProvider: 'openai-codex', auth: 'subscription' },
      { provider: 'codex-replica-disabled', upstreamProvider: 'openai-codex', auth: 'subscription', enabled: false },
    ],
  })
  assert.deepEqual(registered.filter((entry) => entry.adapter).map((entry) => entry.providers[0]), ['codex-replica', 'codex-replica-subscription'])
  assert.equal(registered.some((entry) => entry.providers?.[0] === 'codex-replica-disabled'), false)
  assert.equal(cleanups.length, 1)
  cleanups[0]()
  assert.deepEqual(registered.filter((entry) => entry.disposed).map((entry) => entry.disposed), ['codex-replica-subscription', 'codex-replica'])
})

test('provider-entry apply rolls back earlier adapters when a later binding fails', () => {
  const disposed = []
  const ctx = {
    llm: {
      registerAdapter(providers) {
        if (providers[0] === 'bad') throw new Error('registration failed')
        return () => disposed.push(providers[0])
      },
    },
    effect() {},
  }
  assert.throws(() => apply(ctx, {
    bindings: [
      { provider: 'codex-replica', upstreamProvider: 'wbcn', baseURL: 'https://workbuddy.sepic.space/v1', apiKeyEnv: 'WBCN_API_KEY' },
      { provider: 'bad', upstreamProvider: 'openai-codex', auth: 'subscription' },
    ],
  }), /registration failed/)
  assert.deepEqual(disposed, ['codex-replica'])
})

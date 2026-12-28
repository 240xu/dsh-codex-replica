import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MAX_BRIDGE_BINDINGS, bindingModelAllowed, normalizeBinding, normalizeBindings } from '../src/bridge-config.js'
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
    { provider: 'dup', upstreamProvider: 'wbcn', baseURL: 'https://gateway.example/v1', apiKeyEnv: 'GATEWAY_KEY' },
  ] }), /duplicate/)
  assert.throws(() => normalizeBindings({ bindings: [{ provider: 'same', upstreamProvider: 'same' }] }), /must differ/)
  assert.throws(() => normalizeBindings({ bindings: [{ provider: 'p', upstreamProvider: 'custom', baseURL: 'https://example.test/v1' }] }), /apiKeyEnv is required/)
  assert.throws(() => normalizeBindings({ bindings: [{ provider: 'p', upstreamProvider: 'custom', auth: 'subscription', baseURL: 'not-a-url' }] }), /absolute URL/)
  assert.throws(() => normalizeBindings({ bindings: [{ provider: 'p', upstreamProvider: 'openai-codex', auth: 'invalid' }] }), /auth must be/)
  assert.throws(() => normalizeBindings({ bindings: Array.from({ length: MAX_BRIDGE_BINDINGS + 1 }, (_, i) => ({ provider: `p${i}`, upstreamProvider: 'openai-codex', auth: 'subscription' })) }), /at most/)
  assert.throws(() => normalizeBinding(null), /must be an object/)
})

test('bridge configuration excludes private transport overrides but preserves public extensions', () => {
  const binding = {
    provider: 'test',
    upstreamProvider: 'wbcn',
    baseURL: 'https://gateway.example/v1',
    apiKeyEnv: 'GATEWAY_KEY',
    captureFile: 'capture',
    __proxy: 'internal',
    __modelProfile: {},
  }
  for (const config of [binding, { bindings: [binding] }]) {
    const [normalized] = normalizeBindings(config)
    assert.equal(normalized.captureFile, 'capture')
    assert.deepEqual(Object.keys(normalized).filter(key => key.startsWith('__')), [])
  }
})

test('bridge configuration strips inline secret fields while preserving public extensions', () => {
  const [binding] = normalizeBindings({
    bindings: [{
      provider: 'custom-route',
      upstreamProvider: 'wbcn',
      baseURL: 'https://gateway.example/v1',
      apiKeyEnv: 'GATEWAY_KEY',
      apiKey: 'sk-inline-secret',
      api_key: 'sk-snake-secret',
      accessToken: 'access-secret',
      refreshToken: 'refresh-secret',
      password: 'password-secret',
      headers: { Authorization: 'Bearer hidden' },
      captureFile: 'capture.jsonl',
    }],
  })
  for (const key of ['apiKey', 'api_key', 'accessToken', 'refreshToken', 'password', 'headers']) {
    assert.equal(Object.hasOwn(binding, key), false, `${key} must be stripped`)
  }
  assert.equal(binding.apiKeyEnv, 'GATEWAY_KEY')
  assert.equal(binding.captureFile, 'capture.jsonl')
  assert.equal(JSON.stringify(binding).includes('secret'), false)
})

test('normalizeBindings recognizes legacy single-provider aliases and defaults a missing provider', () => {
  const byId = normalizeBindings({
    id: 'legacy-id-route',
    sourceProvider: 'wbcn',
    baseURL: 'https://workbuddy.sepic.space/v1',
    apiKeyEnv: 'WBCN_API_KEY',
  })
  assert.equal(byId.length, 1)
  assert.equal(byId[0].provider, 'legacy-id-route')
  assert.equal(byId[0].upstreamProvider, 'wbcn')
  assert.equal(byId[0].id, undefined)
  assert.equal(byId[0].sourceProvider, undefined)
  assert.equal(Object.hasOwn(byId[0], 'id'), false)
  assert.equal(Object.hasOwn(byId[0], 'sourceProvider'), false)

  const bySource = normalizeBindings({
    source: 'openai-codex',
    auth: 'subscription',
  })
  assert.equal(bySource.length, 1)
  assert.equal(bySource[0].provider, 'codex-replica')
  assert.equal(bySource[0].upstreamProvider, 'openai-codex')
  assert.equal(bySource[0].source, undefined)
  assert.equal(Object.hasOwn(bySource[0], 'source'), false)
  assert.equal(Object.hasOwn(bySource[0], 'apiKeyEnv'), false)

  const bySourceProviderOnly = normalizeBindings({
    sourceProvider: 'wbcn',
    baseURL: 'https://workbuddy.sepic.space/v1',
    apiKeyEnv: 'WBCN_API_KEY',
  })
  assert.equal(bySourceProviderOnly.length, 1)
  assert.equal(bySourceProviderOnly[0].provider, 'codex-replica')
  assert.equal(bySourceProviderOnly[0].upstreamProvider, 'wbcn')
})

test('normalizeBindings rejects non-array bindings instead of treating them as empty', () => {
  for (const bindings of ['', 'nope', {}, null, 42]) {
    assert.throws(() => normalizeBindings({ bindings }), /bindings must be an array/)
  }
  assert.deepEqual(normalizeBindings({}), [])
})

test('binding models are an optional allowlist with validation and compatibility defaults', () => {
  const [wildcard] = normalizeBindings({
    bindings: [{ provider: 'p', upstreamProvider: 'openai-codex', auth: 'subscription' }],
  })
  assert.equal(Object.hasOwn(wildcard, 'models'), false)
  assert.equal(bindingModelAllowed(wildcard, 'gpt-5.5'), true)
  assert.equal(bindingModelAllowed(wildcard, 'anything'), true)

  const [selected] = normalizeBindings({
    bindings: [{
      provider: 'p',
      upstreamProvider: 'wbcn',
      baseURL: 'https://gateway.example/v1',
      apiKeyEnv: 'KEY',
      models: ['gpt-5.5', ' gpt-5.5 ', 'gpt-6.3-astra'],
    }],
  })
  assert.deepEqual(selected.models, ['gpt-5.5', 'gpt-6.3-astra'])
  assert.equal(bindingModelAllowed(selected, 'gpt-5.5'), true)
  assert.equal(bindingModelAllowed(selected, 'kimi'), false)

  const [none] = normalizeBindings({
    bindings: [{
      provider: 'p',
      upstreamProvider: 'wbcn',
      baseURL: 'https://gateway.example/v1',
      apiKeyEnv: 'KEY',
      models: [],
      enabled: false,
    }],
  })
  assert.deepEqual(none.models, [])
  assert.equal(bindingModelAllowed(none, 'gpt-5.5'), false)
  assert.equal(none.enabled, false)

  assert.throws(
    () => normalizeBindings({ bindings: [{ provider: 'p', upstreamProvider: 'wbcn', baseURL: 'https://gateway.example/v1', apiKeyEnv: 'KEY', models: 'gpt-5.5' }] }),
    /models must be an array/,
  )
  assert.throws(
    () => normalizeBindings({ bindings: [{ provider: 'p', upstreamProvider: 'wbcn', baseURL: 'https://gateway.example/v1', apiKeyEnv: 'KEY', models: [''] }] }),
    /models entries must be non-empty strings/,
  )
})

test('normalizeBinding drops legacy aliases and hidden subscription apiKeyEnv, and validates booleans consistently', () => {
  const normalized = normalizeBinding({
    id: 'route-a',
    provider: 'route-b',
    sourceProvider: 'wbcn',
    source: 'ignored-source',
    upstreamProvider: 'wbcn',
    auth: 'subscription',
    apiKeyEnv: 'SHOULD_NOT_SURVIVE',
    enabled: true,
    deferTools: false,
    extraOption: 'kept',
  })
  assert.equal(normalized.provider, 'route-b')
  assert.equal(normalized.upstreamProvider, 'wbcn')
  assert.equal(Object.hasOwn(normalized, 'id'), false)
  assert.equal(Object.hasOwn(normalized, 'sourceProvider'), false)
  assert.equal(Object.hasOwn(normalized, 'source'), false)
  assert.equal(Object.hasOwn(normalized, 'apiKeyEnv'), false)
  assert.equal(normalized.deferTools, false)
  assert.equal(normalized.enabled, true)
  assert.equal(normalized.extraOption, 'kept')
  assert.throws(
    () => normalizeBindings({ bindings: [{ provider: 'p', upstreamProvider: 'openai-codex', auth: 'subscription', enabled: 'false' }] }),
    /enabled must be a boolean/,
  )
  assert.throws(
    () => normalizeBindings({ bindings: [{ provider: 'p', upstreamProvider: 'openai-codex', auth: 'subscription', deferTools: 'true' }] }),
    /deferTools must be a boolean/,
  )
  assert.throws(
    () => normalizeBindings({ bindings: [{ provider: 'p', upstreamProvider: 'openai-codex', auth: 'subscription', freeformApplyPatch: 1 }] }),
    /freeformApplyPatch must be a boolean/,
  )
})

test('subscription baseURL and endpoint require https and transport errors mention forward', () => {
  assert.throws(
    () => normalizeBindings({ bindings: [{ provider: 'p', upstreamProvider: 'openai-codex', auth: 'subscription', baseURL: 'http://example.test/backend' }] }),
    /https URL for subscription auth/,
  )
  assert.throws(
    () => normalizeBindings({ bindings: [{ provider: 'p', upstreamProvider: 'openai-codex', auth: 'subscription', endpoint: 'http://example.test/codex/responses' }] }),
    /https URL for subscription auth/,
  )
  const https = normalizeBindings({
    bindings: [{
      provider: 'p',
      upstreamProvider: 'openai-codex',
      auth: 'subscription',
      baseURL: 'https://example.test/backend',
      endpoint: 'https://example.test/codex/responses',
    }],
  })
  assert.equal(https[0].baseURL, 'https://example.test/backend')
  assert.equal(https[0].endpoint, 'https://example.test/codex/responses')
  const apiKeyHttp = normalizeBindings({
    bindings: [{ provider: 'p', upstreamProvider: 'custom', apiKeyEnv: 'KEY', baseURL: 'http://example.test/v1' }],
  })
  assert.equal(apiKeyHttp[0].baseURL, 'http://example.test/v1')
  assert.throws(
    () => normalizeBindings({ bindings: [{ provider: 'p', upstreamProvider: 'wbcn', transport: 'bogus' }] }),
    /responses.*chat-completions.*forward/,
  )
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

test('bridge configuration rejects subscription bindings with a non-Responses transport', () => {
  for (const transport of ['chat-completions', 'forward']) {
    assert.throws(
      () => normalizeBindings({ bindings: [{ provider: 'codex-replica-subscription', upstreamProvider: 'openai-codex', auth: 'subscription', transport }] }),
      /subscription.*responses/i,
    )
  }
  const normalized = normalizeBindings({ bindings: [{ provider: 'codex-replica-subscription', upstreamProvider: 'openai-codex', auth: 'subscription' }] })
  assert.equal(normalized[0].transport, 'responses')
})

test('bridge configuration recursively strips nested secret fields from bindings', () => {
  const [binding] = normalizeBindings({
    bindings: [{
      provider: 'custom-route',
      upstreamProvider: 'wbcn',
      baseURL: 'https://gateway.example/v1',
      apiKeyEnv: 'GATEWAY_KEY',
      extra: {
        apiKey: 'nested-secret',
        nested: { refreshToken: 'nested-refresh', keep: 'yes' },
        list: [{ headers: { Authorization: 'Bearer nested' }, ok: 1 }],
      },
    }],
  })
  assert.equal(binding.extra.keep, undefined)
  assert.equal(binding.extra.apiKey, undefined)
  assert.equal(binding.extra.nested.refreshToken, undefined)
  assert.equal(binding.extra.nested.keep, 'yes')
  assert.equal(binding.extra.list[0].headers, undefined)
  assert.equal(binding.extra.list[0].ok, 1)
  assert.equal(JSON.stringify(binding).includes('nested-secret'), false)
  assert.equal(JSON.stringify(binding).includes('nested-refresh'), false)
})

test('bridge configuration validates credentialMode, officialModelProfiles and sendMaxOutputTokens', () => {
  const base = { provider: 'custom-route', upstreamProvider: 'wbcn', baseURL: 'https://gateway.example/v1' }
  for (const credentialMode of ['source-headers', 'none']) {
    const [binding] = normalizeBindings({ bindings: [{ ...base, credentialMode }] })
    assert.equal(binding.credentialMode, credentialMode)
    assert.equal(binding.apiKeyEnv, undefined)
  }
  const [bearer] = normalizeBindings({ bindings: [{ ...base, apiKeyEnv: 'KEY', credentialMode: 'bearer' }] })
  assert.equal(bearer.credentialMode, 'bearer')
  assert.throws(() => normalizeBindings({ bindings: [{ ...base, apiKeyEnv: 'KEY', credentialMode: 'magic' }] }), /credentialMode/)
  const [optOut] = normalizeBindings({ bindings: [{ ...base, apiKeyEnv: 'KEY', officialModelProfiles: false, sendMaxOutputTokens: true }] })
  assert.equal(optOut.officialModelProfiles, false)
  assert.equal(optOut.sendMaxOutputTokens, true)
  assert.throws(() => normalizeBindings({ bindings: [{ ...base, apiKeyEnv: 'KEY', officialModelProfiles: 'no' }] }), /officialModelProfiles/)
  assert.throws(() => normalizeBindings({ bindings: [{ ...base, apiKeyEnv: 'KEY', sendMaxOutputTokens: 'yes' }] }), /sendMaxOutputTokens/)
})

test('subscription bindings do not inherit api-key-only fields through normalized rest', () => {
  const [binding] = normalizeBindings({
    bindings: [{
      provider: 'codex-replica-subscription',
      upstreamProvider: 'openai-codex',
      auth: 'subscription',
      credentialMode: 'none',
      officialModelProfiles: false,
      sendMaxOutputTokens: true,
    }],
  })
  assert.equal(binding.credentialMode, undefined)
  assert.equal(binding.officialModelProfiles, undefined)
  assert.equal(binding.sendMaxOutputTokens, undefined)
  assert.equal(binding.transport, 'responses')
})

test('bridge configuration strips deep/variant secret fields and rejects URL credentials or control characters', () => {
  let deep = { apiKey: 'deep-secret', keep: 'yes' }
  for (let index = 0; index < 23; index += 1) deep = { nested: deep }
  const [binding] = normalizeBindings({
    bindings: [{
      provider: 'custom-route',
      upstreamProvider: 'wbcn',
      baseURL: 'https://gateway.example/v1',
      apiKeyEnv: 'GATEWAY_KEY',
      extra: {
        'x-api-key': 'XKEY-SECRET',
        XApiKey: 'XKEY-SECRET-2',
        clientSecret: 'CLIENT-SECRET',
        authToken: 'AUTH-TOKEN',
        apiKeyValue: 'KEY-VALUE',
        secretKey: 'SECRET-KEY',
        cookie: 'session=COOKIE-SECRET',
        sourceHeaders: { Authorization: 'Bearer HEADER-SECRET' },
        deep,
      },
    }],
  })
  const serialized = JSON.stringify(binding)
  for (const secret of ['deep-secret', 'XKEY-SECRET', 'XKEY-SECRET-2', 'CLIENT-SECRET', 'AUTH-TOKEN', 'KEY-VALUE', 'SECRET-KEY', 'COOKIE-SECRET', 'HEADER-SECRET']) {
    assert.equal(serialized.includes(secret), false, `leaked ${secret}`)
  }
  assert.equal(binding.extra.deep.nested.nested.keep, undefined)
  for (const baseURL of [
    'https://good.test\r\n@evil.test/v1',
    'https://good.test/v1\r\nX-Injected: yes',
    'https://user:pass@gateway.example/v1',
    'https://user@gateway.example/v1',
  ]) {
    assert.throws(() => normalizeBindings({ bindings: [{ provider: 'p', upstreamProvider: 'wbcn', baseURL, apiKeyEnv: 'KEY' }] }), /baseURL/)
  }
  assert.throws(() => normalizeBindings({ bindings: [{ provider: 'p', upstreamProvider: 'wbcn', baseURL: 'https://gateway.example/v1', endpoint: 'https://user:pass@gateway.example/v1/responses', apiKeyEnv: 'KEY' }] }), /endpoint/)
})

test('forwarded bindings do not require baseURL, apiKeyEnv, or credentialMode', () => {
  const [binding] = normalizeBindings({
    bindings: [{
      provider: 'forwarded',
      upstreamProvider: 'opencode-go',
      transport: 'chat-completions',
      apiKeyEnv: 'STALE_KEY',
      credentialMode: 'none',
    }],
  })
  assert.equal(binding.transport, 'chat-completions')
  assert.equal(binding.baseURL, undefined)
  assert.equal(binding.credentialMode, undefined)
  const [legacy] = normalizeBindings({
    provider: 'forwarded-legacy',
    upstreamProvider: 'opencode-go',
    transport: 'forward',
  })
  assert.equal(legacy.auth, 'api-key')
  assert.equal(legacy.transport, 'forward')
})

test('bridge configuration rejects provider cycles across multiple aliases', () => {
  for (const bindings of [
    [
      { provider: 'cyc-a', upstreamProvider: 'cyc-b', baseURL: 'https://a.example/v1', apiKeyEnv: 'A' },
      { provider: 'cyc-b', upstreamProvider: 'cyc-a', baseURL: 'https://b.example/v1', apiKeyEnv: 'B' },
    ],
    [
      { provider: 'cyc-a', upstreamProvider: 'cyc-b', baseURL: 'https://a.example/v1', apiKeyEnv: 'A' },
      { provider: 'cyc-b', upstreamProvider: 'cyc-c', baseURL: 'https://b.example/v1', apiKeyEnv: 'B' },
      { provider: 'cyc-c', upstreamProvider: 'cyc-a', baseURL: 'https://c.example/v1', apiKeyEnv: 'C' },
    ],
  ]) {
    assert.throws(() => normalizeBindings({ bindings }), /cycle|circular|loop/i)
  }
  // Acyclic chains pointing at registered bridge routes remain allowed.
  const chain = normalizeBindings({
    bindings: [
      { provider: 'chain-a', upstreamProvider: 'wbcn', baseURL: 'https://a.example/v1', apiKeyEnv: 'A' },
      { provider: 'chain-b', upstreamProvider: 'chain-a', baseURL: 'https://b.example/v1', apiKeyEnv: 'B' },
    ],
  })
  assert.equal(chain.length, 2)
})

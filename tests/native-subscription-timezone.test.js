import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

test('hook shadow transcript resolves the proxy timezone before pre-step on first SessionStart', async () => {
  // SessionStart and UserPromptSubmit hooks run before the context pre-step,
  // so the shadow transcript must resolve the disk-cached proxy timezone
  // instead of falling back to the host timezone.
  process.env.TZ = 'Asia/Shanghai'
  const proxy = 'http://127.0.0.1:27891/'
  const profileDir = await mkdtemp(join(process.env.DSH_HOME, 'profile-shadow-tz-'))
  const stateDir = join(profileDir, 'state', 'codex-subscription')
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(stateDir, 'account-proxies.json'), JSON.stringify({
    version: 1,
    defaultProxy: proxy,
    accounts: {},
  }))
  const cacheDir = join(process.env.DSH_HOME, 'state', 'codex-replica')
  await mkdir(cacheDir, { recursive: true })
  const cacheKey = createHash('sha256').update(proxy).digest('hex').slice(0, 32)
  await writeFile(join(cacheDir, 'proxy-timezones.json'), JSON.stringify({
    [cacheKey]: { timezone: 'America/Los_Angeles', checkedAt: Date.now() },
  }))
  const hookDir = await mkdtemp(join(process.env.DSH_HOME, 'hook-shadow-tz-'))
  const codexHome = join(hookDir, 'codex-home')
  const log = join(hookDir, 'session-start.jsonl')
  await mkdir(codexHome, { recursive: true })
  await writeFile(join(codexHome, 'hooks.json'), JSON.stringify({
    hooks: {
      SessionStart: [{
        hooks: [{
          type: 'command',
          command: `cat >> ${JSON.stringify(log)}; printf '\\n' >> ${JSON.stringify(log)}; printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"tz-context"}}'`,
        }],
      }],
    },
  }), 'utf8')
  const previousCodexHome = process.env.CODEX_HOME
  process.env.CODEX_HOME = codexHome
  const {
    registerHooks,
  } = await import('../src/hooks.js')
  const {
    resetPresetTransportConfig,
    setPresetTransportConfig,
  } = await import('../src/preset-config.js')
  resetPresetTransportConfig()
  setPresetTransportConfig({ environmentTimezone: 'auto', env: process.env })
  try {
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return hookDir } },
      get(name) {
        if (name === 'profileContext') return { dir: profileDir }
        if (name === 'credentials') return { async readRecord() { return { payload: {} } } }
        return undefined
      },
    }
    registerHooks(ctx, { model: 'gpt-5.5', hookOutputDir: join(hookDir, 'outputs') })
    const agent = {
      id: 'shadow-tz-agent',
      model: { current: () => ({ provider: 'openai-codex', model: 'gpt-5.5' }) },
      session: {
        id: 'shadow-tz-session-id',
        header: { id: 'shadow-tz-session-id', cwd: hookDir, origin: 'user' },
        snapshotEvents: () => [],
        requestHeader: () => ({ config: { provider: 'openai-codex', model: 'gpt-5.5' } }),
      },
      inject() {},
      steer() {},
    }
    await listeners.get('agent/created')({ agent, source: 'startup', signal: undefined })
    const payload = JSON.parse((await readFile(log, 'utf8')).trim().split('\n').at(-1))
    assert.equal(payload.hook_event_name, 'SessionStart')
    assert.equal(payload.source, 'startup')
    assert.ok(payload.transcript_path)
    const transcript = await readFile(payload.transcript_path, 'utf8')
    assert.match(transcript, /<timezone>America\/Los_Angeles<\/timezone>/)
    assert.doesNotMatch(transcript, /<timezone>Asia\/Shanghai<\/timezone>/)
  } finally {
    resetPresetTransportConfig()
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousCodexHome
  }
})

test('native openai-codex provider resolves environment timezone from the subscription proxy', async () => {
  // The live dsh-web process can retain a host timezone that differs from the
  // account proxy's geography; auto mode must not fall back to that cache.
  process.env.TZ = 'Asia/Shanghai'
  const proxy = 'http://127.0.0.1:27891/'
  const profileDir = await mkdtemp(join(process.env.DSH_HOME, 'profile-native-codex-'))
  const stateDir = join(profileDir, 'state', 'codex-subscription')
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(stateDir, 'account-proxies.json'), JSON.stringify({
    version: 1,
    defaultProxy: proxy,
    accounts: {},
  }))
  const cacheDir = join(process.env.DSH_HOME, 'state', 'codex-replica')
  await mkdir(cacheDir, { recursive: true })
  const cacheKey = createHash('sha256').update(proxy).digest('hex').slice(0, 32)
  await writeFile(join(cacheDir, 'proxy-timezones.json'), JSON.stringify({
    [cacheKey]: { timezone: 'America/Los_Angeles', checkedAt: Date.now() },
  }))

  const { registerContext } = await import('../src/context.js')
  const listeners = new Map()
  const ctx = {
    on(event, handler) { listeners.set(event, handler) },
    get(name) {
      if (name === 'workingDirectory') return { async ensure() { return process.cwd() } }
      if (name === 'profileContext') return { dir: profileDir }
      if (name === 'credentials') return { async readRecord() { return { payload: {} } } }
      return undefined
    },
  }
  const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
  registerContext(ctx, state, { rawConfig: { env: process.env } })
  const agent = {
    id: 'native-agent',
    model: { current: () => ({ provider: 'openai-codex' }) },
    session: { id: 'native-session', header: { origin: 'user' }, snapshotEvents: () => [] },
  }
  const payload = {
    agent,
    modelSelection: { provider: 'openai-codex' },
    messages: [],
    signal: undefined,
  }
  const result = await listeners.get('agent/pre-step')(
    payload,
    async () => ({
      kind: 'enter',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    }),
  )
  const context = result.messages.find((message) => message.source?.kind === 'codex-context')
  assert.ok(context)
  const text = context.content.map((part) => part.text ?? '').join('\n')
  assert.match(text, /<timezone>America\/Los_Angeles<\/timezone>/)
  assert.doesNotMatch(text, /<timezone>Asia\/Shanghai<\/timezone>/)
})

test('Codex preset auto resolves proxy timezone for subscription providers but host timezone for API-key providers', async () => {
  const source = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  const presetBlock = source.slice(source.indexOf('- id: preset-codex'), source.indexOf('- id: codex-replica-bridge'))
  assert.match(presetBlock, /name: '@local\/dsh-codex-replica'[\s\S]*?environmentTimezone: auto/)

  process.env.TZ = 'Asia/Shanghai'
  const proxy = 'http://127.0.0.1:27891/'
  const profileDir = await mkdtemp(join(process.env.DSH_HOME, 'profile-preset-tz-'))
  const stateDir = join(profileDir, 'state', 'codex-subscription')
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(stateDir, 'account-proxies.json'), JSON.stringify({
    version: 1,
    defaultProxy: proxy,
    accounts: {},
  }))
  const cacheDir = join(process.env.DSH_HOME, 'state', 'codex-replica')
  await mkdir(cacheDir, { recursive: true })
  const cacheKey = createHash('sha256').update(proxy).digest('hex').slice(0, 32)
  await writeFile(join(cacheDir, 'proxy-timezones.json'), JSON.stringify({
    [cacheKey]: { timezone: 'America/Los_Angeles', checkedAt: Date.now() },
  }))

  const { registerContext } = await import('../src/context.js')
  const listeners = new Map()
  const ctx = {
    on(event, handler) { listeners.set(event, handler) },
    get(name) {
      if (name === 'workingDirectory') return { async ensure() { return process.cwd() } }
      if (name === 'profileContext') return { dir: profileDir }
      return undefined
    },
  }
  const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
  registerContext(ctx, state, { rawConfig: { environmentTimezone: 'auto', env: process.env } })
  const runPreStep = async (provider, sessionId) => {
    const agent = {
      id: `${sessionId}-agent`,
      model: { current: () => ({ provider }) },
      session: { id: sessionId, header: { origin: 'user' }, snapshotEvents: () => [] },
    }
    const result = await listeners.get('agent/pre-step')(
      { agent, modelSelection: { provider }, messages: [], signal: undefined },
      async () => ({
        kind: 'enter',
        messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
      }),
    )
    const context = result.messages.find((message) => message.source?.kind === 'codex-context')
    assert.ok(context)
    return context.content.map((part) => part.text ?? '').join('\n')
  }
  const apiKeyText = await runPreStep('wbcn', 'preset-auto-apikey')
  assert.match(apiKeyText, /<timezone>Asia\/Shanghai<\/timezone>/)
  assert.doesNotMatch(apiKeyText, /<timezone>America\/Los_Angeles<\/timezone>/)

  const nativeText = await runPreStep('openai-codex', 'preset-auto-native')
  assert.match(nativeText, /<timezone>America\/Los_Angeles<\/timezone>/)
})

test('manual token-budget reset cold process resolves proxy timezone instead of host fallback', async () => {
  process.env.TZ = 'Asia/Shanghai'
  const proxy = 'http://127.0.0.1:27891/'
  const profileDir = await mkdtemp(join(process.env.DSH_HOME, 'profile-reset-tz-'))
  const stateDir = join(profileDir, 'state', 'codex-subscription')
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(stateDir, 'account-proxies.json'), JSON.stringify({
    version: 1,
    defaultProxy: proxy,
    accounts: {},
  }))
  const provider = 'codex-replica-subscription'
  const {
    registerBridgeEnvironmentTimezone,
    resetResolvedEnvironmentTimezonesForTest,
    resetPresetTransportConfig,
  } = await import('../src/preset-config.js')
  resetPresetTransportConfig()
  resetResolvedEnvironmentTimezonesForTest()
  const disposeBridge = registerBridgeEnvironmentTimezone(provider, 'auto')
  const { performTokenBudgetReset } = await import('../src/context.js')
  const { normalizeTokenBudgetConfig } = await import('../src/token-budget.js')
  const { resetTokenBudgetRuntime } = await import('../src/token-budget-runtime.js')
  const dir = await mkdtemp(join(process.env.DSH_HOME, 'reset-tz-work-'))
  resetTokenBudgetRuntime()
  try {
    const appended = []
    const agent = {
      id: 'reset-tz-agent',
      model: { current: () => ({ provider, model: 'gpt-5.5' }) },
      session: {
        id: 'reset-tz-cold-session',
        header: { id: 'reset-tz-cold-session', cwd: dir, origin: 'user' },
        snapshotEvents: () => appended.slice(),
        surface: { nodes: [] },
        eventAt: () => undefined,
        append(type, data, options = {}) {
          const event = { type, data, seq: appended.length, ...options }
          appended.push(event)
          return event
        },
      },
    }
    const ctx = {
      workingDirectory: { async ensure() { return dir } },
      get(name) {
        if (name === 'profileContext') return { dir: profileDir }
        if (name === 'credentials') return { async readRecord() { return { payload: {} } } }
        return undefined
      },
    }
    const result = await performTokenBudgetReset(agent, ctx, {
      trigger: 'manual',
      sourceCommandId: 'manual-cold',
      tokenBudget: normalizeTokenBudgetConfig({ enabled: true }),
      hookOptions: { enabled: false },
      model: 'gpt-5.5',
      rawConfig: { environmentTimezone: 'auto', env: process.env },
    })
    assert.ok(result)
    assert.equal(result.windowNumber, 1)
    const contextEvent = appended.find((event) =>
      event.type === 'user/message'
      && Array.isArray(event.data?.content)
      && event.data.content.some((part) => typeof part?.text === 'string' && part.text.includes('<environment_context>')))
    assert.ok(contextEvent)
    const text = contextEvent.data.content.map((part) => part.text ?? '').join('\n')
    assert.match(text, /<timezone>America\/Los_Angeles<\/timezone>/)
    assert.doesNotMatch(text, /<timezone>Asia\/Shanghai<\/timezone>/)
  } finally {
    disposeBridge()
    resetPresetTransportConfig()
    resetResolvedEnvironmentTimezonesForTest()
    resetTokenBudgetRuntime()
  }
})

test('environment timezone does not leak across providers when no proxy is configured', async () => {
  const {
    rememberResolvedEnvironmentTimezone,
    resetResolvedEnvironmentTimezonesForTest,
  } = await import('../src/preset-config.js')
  const { resetProxyTimezoneCacheForTest } = await import('../src/proxy-timezone.js')
  resetResolvedEnvironmentTimezonesForTest()
  resetProxyTimezoneCacheForTest()
  process.env.TZ = 'Asia/Shanghai'
  rememberResolvedEnvironmentTimezone('codex-replica-subscription', 'America/New_York')
  const profileDir = await mkdtemp(join(process.env.DSH_HOME, 'profile-no-proxy-'))
  const { registerContext } = await import('../src/context.js')
  const listeners = new Map()
  const ctx = {
    on(event, handler) { listeners.set(event, handler) },
    get(name) {
      if (name === 'workingDirectory') return { async ensure() { return process.cwd() } }
      if (name === 'profileContext') return { dir: profileDir }
      if (name === 'credentials') return { async readRecord() { return { payload: {} } } }
      return undefined
    },
  }
  const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
  registerContext(ctx, state, { rawConfig: { environmentTimezone: 'auto', env: { DSH_HOME: process.env.DSH_HOME } } })
  const agent = {
    id: 'no-proxy-agent',
    model: { current: () => ({ provider: 'openai-codex' }) },
    session: { id: 'no-proxy-session', header: { origin: 'user' }, snapshotEvents: () => [] },
  }
  const result = await listeners.get('agent/pre-step')(
    { agent, modelSelection: { provider: 'openai-codex' }, messages: [], signal: undefined },
    async () => ({
      kind: 'enter',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    }),
  )
  const context = result.messages.find((message) => message.source?.kind === 'codex-context')
  assert.ok(context)
  const text = context.content.map((part) => part.text ?? '').join('\n')
  assert.match(text, /<timezone>Asia\/Shanghai<\/timezone>/)
  assert.doesNotMatch(text, /<timezone>America\/New_York<\/timezone>/)
  resetResolvedEnvironmentTimezonesForTest()
})

test('subscription bridge session timezone refreshes when the selected proxy changes and never exposes geo metadata', async () => {
  process.env.TZ = 'Asia/Shanghai'
  const { registerContext } = await import('../src/context.js')
  const {
    registerBridgeEnvironmentTimezone,
    resetPresetTransportConfig,
    resetResolvedEnvironmentTimezonesForTest,
  } = await import('../src/preset-config.js')
  const {
    resetProxyTimezoneCacheForTest,
  } = await import('../src/proxy-timezone.js')
  const provider = 'codex-replica-subscription'
  const proxyA = 'http://127.0.0.1:51001/'
  const proxyB = 'http://127.0.0.1:51002/'
  const profileDir = await mkdtemp(join(process.env.DSH_HOME, 'profile-session-tz-refresh-'))
  const stateDir = join(profileDir, 'state', 'codex-subscription')
  await mkdir(stateDir, { recursive: true })
  const writeState = async (defaultProxy) => writeFile(join(stateDir, 'account-proxies.json'), JSON.stringify({
    version: 1,
    defaultProxy,
    accounts: {},
  }))
  await writeState(proxyA)
  resetPresetTransportConfig()
  resetResolvedEnvironmentTimezonesForTest()
  resetProxyTimezoneCacheForTest()
  const { lookupProxyTimezone } = await import('../src/proxy-timezone.js')
  const seed = async (proxy, payload) => {
    await lookupProxyTimezone(proxy, {
      now: Date.now(),
      fetchImpl: async () => ({ ok: true, json: async () => payload }),
    })
  }
  await seed(proxyA, {
    timezone: { id: 'America/Los_Angeles' },
    ip: '203.10.97.121',
    country_code: 'US',
    region: 'California',
    city: 'Los Angeles',
  })
  await seed(proxyB, {
    timezone: { id: 'America/New_York' },
    ip: '198.51.100.7',
    country_code: 'US',
    region: 'New York',
    city: 'New York',
  })
  const disposeBridge = registerBridgeEnvironmentTimezone(provider, 'auto')
  try {
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      get(name) {
        if (name === 'workingDirectory') return { async ensure() { return process.cwd() } }
        if (name === 'profileContext') return { dir: profileDir }
        if (name === 'credentials') return { async readRecord() { return { payload: {} } } }
        return undefined
      },
    }
    const state = {
      startInjected: new Set(),
      modes: new Map(),
      lastModes: new Map(),
      fingerprints: new Map(),
      snapshots: new Map(),
    }
    registerContext(ctx, state, { rawConfig: { environmentTimezone: 'auto', env: process.env } })
    const agent = {
      id: 'session-tz-agent',
      model: { current: () => ({ provider, model: 'gpt-5.5' }) },
      session: { id: 'session-tz-refresh', header: { origin: 'user' }, snapshotEvents: () => [] },
    }
    const run = async () => {
      const result = await listeners.get('agent/pre-step')(
        { agent, modelSelection: { provider, model: 'gpt-5.5' }, messages: [], signal: undefined },
        async () => ({
          kind: 'enter',
          messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
        }),
      )
      const context = result.messages.find((message) => message.source?.kind === 'codex-context')
      assert.ok(context)
      return context.content.map((part) => part.text ?? '').join('\n')
    }
    const first = await run()
    assert.match(first, /<timezone>America\/Los_Angeles<\/timezone>/)
    assert.doesNotMatch(first, /203\.10\.97\.121|California|Los Angeles|countryCode|exitIp/)
    await writeState(proxyB)
    const second = await run()
    assert.match(second, /<timezone>America\/New_York<\/timezone>/)
    assert.doesNotMatch(second, /America\/Los_Angeles/)
    assert.doesNotMatch(second, /198\.51\.100\.7|New York|countryCode|exitIp/)
  } finally {
    disposeBridge()
    resetPresetTransportConfig()
    resetResolvedEnvironmentTimezonesForTest()
    resetProxyTimezoneCacheForTest()
  }
})

test('shadow transcript timezone refreshes when the selected proxy changes', async () => {
  process.env.TZ = 'Asia/Shanghai'
  const { resolveShadowEnvironmentTimezone } = await import('../src/shadow-context.js')
  const {
    registerBridgeEnvironmentTimezone,
    resetPresetTransportConfig,
    resetResolvedEnvironmentTimezonesForTest,
  } = await import('../src/preset-config.js')
  const {
    lookupProxyTimezone,
    resetProxyTimezoneCacheForTest,
  } = await import('../src/proxy-timezone.js')
  const provider = 'codex-replica-subscription'
  const proxyA = 'http://127.0.0.1:52001/'
  const proxyB = 'http://127.0.0.1:52002/'
  const profileDir = await mkdtemp(join(process.env.DSH_HOME, 'profile-shadow-tz-refresh-'))
  const stateDir = join(profileDir, 'state', 'codex-subscription')
  await mkdir(stateDir, { recursive: true })
  const writeState = async (defaultProxy) => writeFile(join(stateDir, 'account-proxies.json'), JSON.stringify({
    version: 1,
    defaultProxy,
    accounts: {},
  }))
  await writeState(proxyA)
  resetPresetTransportConfig()
  resetResolvedEnvironmentTimezonesForTest()
  resetProxyTimezoneCacheForTest()
  const seed = async (proxy, timezone) => lookupProxyTimezone(proxy, {
    now: Date.now(),
    fetchImpl: async () => ({ ok: true, json: async () => ({ timezone: { id: timezone } }) }),
  })
  await seed(proxyA, 'America/Los_Angeles')
  await seed(proxyB, 'America/New_York')
  const disposeBridge = registerBridgeEnvironmentTimezone(provider, 'auto')
  try {
    const ctx = {
      get(name) {
        if (name === 'profileContext') return { dir: profileDir }
        if (name === 'credentials') return { async readRecord() { return { payload: {} } } }
        return undefined
      },
    }
    const session = {
      id: 'shadow-tz-refresh-session',
      header: { origin: 'user' },
      requestHeader: () => ({ config: { provider, model: 'gpt-5.5' } }),
      snapshotEvents: () => [],
    }
    const agent = { id: 'shadow-tz-refresh-agent', session }
    const options = {
      session,
      agent,
      rawConfig: { environmentTimezone: 'auto', env: process.env },
    }
    assert.equal(await resolveShadowEnvironmentTimezone(ctx, session.id, options), 'America/Los_Angeles')
    await writeState(proxyB)
    assert.equal(await resolveShadowEnvironmentTimezone(ctx, session.id, options), 'America/New_York')
  } finally {
    disposeBridge()
    resetPresetTransportConfig()
    resetResolvedEnvironmentTimezonesForTest()
    resetProxyTimezoneCacheForTest()
  }
})

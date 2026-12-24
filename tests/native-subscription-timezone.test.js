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
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(hookDir, 'outputs') })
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
  const proxy = 'http://127.0.0.1:53101/'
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
  const {
    lookupProxyTimezone,
    resetProxyTimezoneCacheForTest,
  } = await import('../src/proxy-timezone.js')
  resetPresetTransportConfig()
  resetResolvedEnvironmentTimezonesForTest()
  resetProxyTimezoneCacheForTest({ reloadDisk: true })
  await lookupProxyTimezone(proxy, {
    env: process.env,
    now: Date.now(),
    fetchImpl: async () => ({ ok: true, json: async () => ({ timezone: { id: 'America/Los_Angeles' } }) }),
  })
  // Drop the in-memory entry so resolution must reload the disk fixture as a
  // fresh process would; no fetch mock or network is available after this.
  resetProxyTimezoneCacheForTest({ reloadDisk: true })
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
    resetProxyTimezoneCacheForTest()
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

test('same-session subscription to API-key switch updates the hook shadow timezone while preserving history', async () => {
  const previousTz = process.env.TZ
  const previousCodexHome = process.env.CODEX_HOME
  process.env.TZ = 'Asia/Shanghai'
  const { hostTimeZone, localDateInTimezone } = await import('../src/environment-timezone.js')
  const {
    registerBridgeEnvironmentTimezone,
    resetPresetTransportConfig,
    resetResolvedEnvironmentTimezonesForTest,
    setPresetTransportConfig,
  } = await import('../src/preset-config.js')
  const {
    lookupProxyTimezone,
    resetProxyTimezoneCacheForTest,
  } = await import('../src/proxy-timezone.js')
  const { registerHooks } = await import('../src/hooks.js')
  const proxy = 'http://127.0.0.1:54101/'
  const profileDir = await mkdtemp(join(process.env.DSH_HOME, 'profile-hook-switch-tz-'))
  const stateDir = join(profileDir, 'state', 'codex-subscription')
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(stateDir, 'account-proxies.json'), JSON.stringify({
    version: 1,
    defaultProxy: proxy,
    accounts: {},
  }))
  resetPresetTransportConfig()
  resetResolvedEnvironmentTimezonesForTest()
  resetProxyTimezoneCacheForTest()
  setPresetTransportConfig({ environmentTimezone: 'auto', env: process.env })
  const disposeBridge = registerBridgeEnvironmentTimezone('codex-replica-subscription', 'auto')
  await lookupProxyTimezone(proxy, {
    env: process.env,
    now: Date.now(),
    fetchImpl: async () => ({ ok: true, json: async () => ({ timezone: { id: 'America/Los_Angeles' } }) }),
  })
  const hookDir = await mkdtemp(join(process.env.DSH_HOME, 'hook-shadow-switch-tz-'))
  const codexHome = join(hookDir, 'codex-home')
  const log = join(hookDir, 'hooks.jsonl')
  await mkdir(codexHome, { recursive: true })
  const logCommand = (event) =>
    `cat >> ${JSON.stringify(log)}; printf '\\n' >> ${JSON.stringify(log)}; `
    + `printf '{"hookSpecificOutput":{"hookEventName":"${event}","additionalContext":"${event}-context"}}'`
  await writeFile(join(codexHome, 'hooks.json'), JSON.stringify({
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: logCommand('SessionStart') }] }],
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: logCommand('UserPromptSubmit') }] }],
    },
  }), 'utf8')
  process.env.CODEX_HOME = codexHome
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
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(hookDir, 'outputs') })
    const events = []
    const current = { provider: 'codex-replica-subscription', model: 'gpt-5.5' }
    const header = { config: { provider: 'codex-replica-subscription', model: 'gpt-5.5' } }
    const session = {
      id: 'shadow-switch-session',
      header: { id: 'shadow-switch-session', cwd: hookDir, origin: 'user' },
      snapshotEvents: () => events,
      requestHeader: () => header,
    }
    const agent = {
      id: 'shadow-switch-agent',
      model: { current: () => ({ ...current }) },
      session,
      inject() {},
      steer() {},
    }
    const readPayloads = async () =>
      (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    await listeners.get('agent/created')({ agent, source: 'startup', signal: undefined })
    const startupPayload = (await readPayloads()).at(-1)
    assert.equal(startupPayload.hook_event_name, 'SessionStart')
    const startupTranscript = await readFile(startupPayload.transcript_path, 'utf8')
    assert.match(startupTranscript, /<timezone>America\/Los_Angeles<\/timezone>/)
    assert.doesNotMatch(startupTranscript, /<timezone>Asia\/Shanghai<\/timezone>/)

    const now = Date.now()
    events.push(
      { type: 'turn/start', seq: 1, time: now - 2000, data: { turn: 1 } },
      {
        type: 'user/message',
        seq: 2,
        time: now - 1000,
        data: {
          id: 'u-old',
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'historical question alpha' }],
        },
      },
      {
        type: 'assistant/message',
        seq: 3,
        time: now - 500,
        data: {
          turn: 1,
          message: {
            id: 'a-old',
            role: 'assistant',
            content: [{ type: 'text', text: 'historical answer beta' }],
          },
        },
      },
    )
    const runPromptHook = async (modelSelection) => {
      const prompt = { id: 'u-new', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'new prompt' }] }
      const decision = await listeners.get('agent/pre-step')(
        {
          agent,
          ...(modelSelection === undefined ? {} : { modelSelection }),
          messages: [prompt],
          signal: undefined,
        },
        async () => ({ kind: 'enter', messages: [prompt] }),
      )
      assert.equal(decision.kind, 'enter')
      const payload = (await readPayloads()).at(-1)
      assert.equal(payload.hook_event_name, 'UserPromptSubmit')
      return await readFile(payload.transcript_path, 'utf8')
    }
    const assertHostShadow = (transcript) => {
      const hostZone = hostTimeZone()
      assert.equal(hostZone, 'Asia/Shanghai')
      assert.match(transcript, /historical question alpha/)
      assert.match(transcript, /historical answer beta/)
      assert.match(transcript, new RegExp(`<timezone>${hostZone.replace('/', '\\/')}<\\/timezone>`))
      assert.match(transcript, new RegExp(`<current_date>${localDateInTimezone(hostZone)}<\\/current_date>`))
      assert.doesNotMatch(transcript, /<timezone>America\/Los_Angeles<\/timezone>/)
    }

    // The explicit pre-step selection is the API-key route while the agent's
    // current model and the durable header still point at the subscription.
    assertHostShadow(await runPromptHook({ provider: 'wbcn', model: 'gpt-5.5' }))

    // Independently, without an explicit model selection in the hook payload,
    // an updated current agent route wins over the stale request header.
    current.provider = 'wbcn'
    const secondTranscript = await runPromptHook(undefined)
    assertHostShadow(secondTranscript)
    assert.doesNotMatch(secondTranscript, /<timezone>America\/Los_Angeles<\/timezone>/)
  } finally {
    disposeBridge()
    resetPresetTransportConfig()
    resetResolvedEnvironmentTimezonesForTest()
    resetProxyTimezoneCacheForTest()
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousCodexHome
    if (previousTz === undefined) delete process.env.TZ
    else process.env.TZ = previousTz
  }
})

test('shadow timezone keeps unknown-provider recovery and static overrides', async () => {
  const previousTz = process.env.TZ
  process.env.TZ = 'Asia/Shanghai'
  const { resolveShadowEnvironmentTimezone } = await import('../src/shadow-context.js')
  const {
    registerBridgeEnvironmentTimezone,
    resetPresetTransportConfig,
    resetResolvedEnvironmentTimezonesForTest,
    setPresetTransportConfig,
  } = await import('../src/preset-config.js')
  const {
    rememberSessionEnvironmentTimezone,
    resetProxyTimezoneCacheForTest,
  } = await import('../src/proxy-timezone.js')
  resetPresetTransportConfig()
  resetResolvedEnvironmentTimezonesForTest()
  resetProxyTimezoneCacheForTest()
  setPresetTransportConfig({ environmentTimezone: 'auto', env: process.env })
  try {
    const ctx = { get() { return undefined } }
    rememberSessionEnvironmentTimezone('unknown-route-session', 'America/New_York')
    const unknownSession = {
      id: 'unknown-route-session',
      header: { origin: 'user' },
      requestHeader: () => ({ config: {} }),
      snapshotEvents: () => [],
    }
    const unknownAgent = { id: 'unknown-route-agent', session: unknownSession }
    assert.equal(
      await resolveShadowEnvironmentTimezone(ctx, unknownSession.id, {
        agent: unknownAgent,
        session: unknownSession,
      }),
      'America/New_York',
    )

    const disposeStatic = registerBridgeEnvironmentTimezone('wbcn', 'Europe/Berlin')
    try {
      const apiKeySession = {
        id: 'static-route-session',
        header: { origin: 'user' },
        requestHeader: () => ({ config: { provider: 'wbcn' } }),
        snapshotEvents: () => [],
      }
      const apiKeyAgent = {
        id: 'static-route-agent',
        model: { current: () => ({ provider: 'wbcn' }) },
        session: apiKeySession,
      }
      assert.equal(
        await resolveShadowEnvironmentTimezone(ctx, apiKeySession.id, {
          agent: apiKeyAgent,
          session: apiKeySession,
        }),
        'Europe/Berlin',
      )
    } finally {
      disposeStatic()
    }
  } finally {
    resetPresetTransportConfig()
    resetResolvedEnvironmentTimezonesForTest()
    resetProxyTimezoneCacheForTest()
    if (previousTz === undefined) delete process.env.TZ
    else process.env.TZ = previousTz
  }
})

test('API-key hook shadow ignores stale subscription cache when no preset timezone is configured', async () => {
  const previousTz = process.env.TZ
  const previousCodexHome = process.env.CODEX_HOME
  process.env.TZ = 'Asia/Shanghai'
  const { hostTimeZone, localDateInTimezone } = await import('../src/environment-timezone.js')
  const {
    registerBridgeEnvironmentTimezone,
    resetPresetTransportConfig,
    resetResolvedEnvironmentTimezonesForTest,
  } = await import('../src/preset-config.js')
  const {
    rememberSessionEnvironmentTimezone,
    resetProxyTimezoneCacheForTest,
  } = await import('../src/proxy-timezone.js')
  const { registerHooks } = await import('../src/hooks.js')
  resetPresetTransportConfig()
  resetResolvedEnvironmentTimezonesForTest()
  resetProxyTimezoneCacheForTest()
  const disposeBridge = registerBridgeEnvironmentTimezone('codex-replica-subscription', 'auto')
  const sessionId = 'no-preset-apikey-session'
  rememberSessionEnvironmentTimezone(sessionId, 'America/Los_Angeles')
  const hookDir = await mkdtemp(join(process.env.DSH_HOME, 'hook-no-preset-tz-'))
  const codexHome = join(hookDir, 'codex-home')
  const log = join(hookDir, 'session-start.jsonl')
  await mkdir(codexHome, { recursive: true })
  await writeFile(join(codexHome, 'hooks.json'), JSON.stringify({
    hooks: {
      SessionStart: [{
        hooks: [{
          type: 'command',
          command: `cat >> ${JSON.stringify(log)}; printf '\\n' >> ${JSON.stringify(log)}; printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"host-zone"}}'`,
        }],
      }],
    },
  }), 'utf8')
  process.env.CODEX_HOME = codexHome
  try {
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return hookDir } },
      get(name) {
        if (name === 'profileContext') return { dir: join(hookDir, 'profile') }
        if (name === 'credentials') return { async readRecord() { return { payload: {} } } }
        return undefined
      },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(hookDir, 'outputs') })
    const agent = {
      id: 'no-preset-apikey-agent',
      model: { current: () => ({ provider: 'wbcn', model: 'gpt-5.5' }) },
      session: {
        id: sessionId,
        header: { id: sessionId, cwd: hookDir, origin: 'user' },
        snapshotEvents: () => [],
        requestHeader: () => ({ config: { provider: 'wbcn', model: 'gpt-5.5' } }),
      },
      inject() {},
      steer() {},
    }
    await listeners.get('agent/created')({ agent, source: 'startup', signal: undefined })
    const payload = JSON.parse((await readFile(log, 'utf8')).trim().split('\n').at(-1))
    assert.equal(payload.hook_event_name, 'SessionStart')
    const transcript = await readFile(payload.transcript_path, 'utf8')
    const hostZone = hostTimeZone()
    assert.equal(hostZone, 'Asia/Shanghai')
    assert.match(transcript, new RegExp(`<timezone>${hostZone.replace('/', '\\/')}<\\/timezone>`))
    assert.match(transcript, new RegExp(`<current_date>${localDateInTimezone(hostZone)}<\\/current_date>`))
    assert.doesNotMatch(transcript, /<timezone>America\/Los_Angeles<\/timezone>/)
  } finally {
    disposeBridge()
    resetPresetTransportConfig()
    resetResolvedEnvironmentTimezonesForTest()
    resetProxyTimezoneCacheForTest()
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousCodexHome
    if (previousTz === undefined) delete process.env.TZ
    else process.env.TZ = previousTz
  }
})

test('subagent stop keeps parent and child shadow timezones on their assigned proxies', async () => {
  const previousTz = process.env.TZ
  const previousCodexHome = process.env.CODEX_HOME
  process.env.TZ = 'Asia/Shanghai'
  const {
    registerBridgeEnvironmentTimezone,
    resetPresetTransportConfig,
    resetResolvedEnvironmentTimezonesForTest,
    setPresetTransportConfig,
  } = await import('../src/preset-config.js')
  const {
    lookupProxyTimezone,
    resetProxyTimezoneCacheForTest,
    sessionEnvironmentTimezone,
  } = await import('../src/proxy-timezone.js')
  const {
    beginSubagentProxyAssignment,
    inferredSubagentProxyIndex,
    resetSubagentProxyAssignmentsForTest,
  } = await import('../src/subagent-proxy.js')
  const { registerHooks } = await import('../src/hooks.js')
  const primary = 'http://127.0.0.1:55101/'
  const backup = 'http://127.0.0.1:55102/'
  const profileDir = await mkdtemp(join(process.env.DSH_HOME, 'profile-parent-child-tz-'))
  const stateDir = join(profileDir, 'state', 'codex-subscription')
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(stateDir, 'account-proxies.json'), JSON.stringify({
    version: 1,
    accounts: {
      acct: { primary, backup },
    },
  }))
  let rootId = 'shadow-parent-identity'
  while (inferredSubagentProxyIndex(rootId) % 2 === 0) rootId += '-x'
  const childId = 'shadow-child-identity'
  resetPresetTransportConfig()
  resetResolvedEnvironmentTimezonesForTest()
  resetProxyTimezoneCacheForTest()
  resetSubagentProxyAssignmentsForTest()
  setPresetTransportConfig({ environmentTimezone: 'auto', env: process.env })
  const disposeBridge = registerBridgeEnvironmentTimezone('codex-replica-subscription', 'auto')
  const seed = async (proxy, timezone) => lookupProxyTimezone(proxy, {
    env: process.env,
    now: Date.now(),
    fetchImpl: async () => ({ ok: true, json: async () => ({ timezone: { id: timezone } }) }),
  })
  await seed(primary, 'America/Los_Angeles')
  await seed(backup, 'America/New_York')
  beginSubagentProxyAssignment(childId, { rootId })
  const hookDir = await mkdtemp(join(process.env.DSH_HOME, 'hook-parent-child-tz-'))
  const codexHome = join(hookDir, 'codex-home')
  const log = join(hookDir, 'subagent-stop.jsonl')
  await mkdir(codexHome, { recursive: true })
  await writeFile(join(codexHome, 'hooks.json'), JSON.stringify({
    hooks: {
      SubagentStop: [{
        hooks: [{
          type: 'command',
          command: `cat >> ${JSON.stringify(log)}; printf '\\n' >> ${JSON.stringify(log)}; printf '{}'`,
        }],
      }],
    },
  }), 'utf8')
  process.env.CODEX_HOME = codexHome
  try {
    const requestHeader = () => ({ config: { provider: 'codex-replica-subscription', model: 'gpt-5.5' } })
    const rootSession = {
      id: rootId,
      header: { id: rootId, cwd: hookDir, origin: 'user' },
      snapshotEvents: () => [],
      requestHeader,
      append() {},
    }
    const childSession = {
      id: childId,
      header: { id: childId, cwd: hookDir, origin: 'subagent', parentSession: rootId },
      snapshotEvents: () => [],
      requestHeader,
      append() {},
    }
    const rootAgent = {
      id: rootId,
      model: { current: () => ({ provider: 'codex-replica-subscription', model: 'gpt-5.5' }) },
      session: rootSession,
      inject() {},
      steer() {},
    }
    const childAgent = {
      id: childId,
      model: { current: () => ({ provider: 'codex-replica-subscription', model: 'gpt-5.5' }) },
      session: childSession,
      inject() {},
      steer() {},
    }
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return hookDir } },
      get(name) {
        if (name === 'profileContext') return { dir: profileDir }
        if (name === 'credentials') return { async readRecord() { return { payload: { activeId: 'acct' } } } }
        if (name === 'sessions') {
          const sessions = new Map([[rootId, rootSession], [childId, childSession]])
          return { get(id) { return sessions.get(String(id)) } }
        }
        if (name === 'agents') {
          const agents = new Map([[rootId, rootAgent], [childId, childAgent]])
          return {
            get(id) { return agents.get(String(id)) },
            list() { return [rootAgent, childAgent] },
          }
        }
        return undefined
      },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(hookDir, 'outputs') })
    await listeners.get('agent/turn-stopping')({ agent: childAgent, turn: 1, signal: undefined })
    const payload = JSON.parse((await readFile(log, 'utf8')).trim().split('\n').at(-1))
    assert.equal(payload.hook_event_name, 'SubagentStop')
    const rootTranscript = await readFile(payload.transcript_path, 'utf8')
    const childTranscript = await readFile(payload.agent_transcript_path, 'utf8')
    assert.match(rootTranscript, /<timezone>America\/Los_Angeles<\/timezone>/)
    assert.doesNotMatch(rootTranscript, /<timezone>America\/New_York<\/timezone>/)
    assert.match(childTranscript, /<timezone>America\/New_York<\/timezone>/)
    assert.doesNotMatch(childTranscript, /<timezone>America\/Los_Angeles<\/timezone>/)
    assert.equal(sessionEnvironmentTimezone(rootId), 'America/Los_Angeles')
    assert.equal(sessionEnvironmentTimezone(childId), 'America/New_York')
  } finally {
    disposeBridge()
    resetPresetTransportConfig()
    resetResolvedEnvironmentTimezonesForTest()
    resetProxyTimezoneCacheForTest()
    resetSubagentProxyAssignmentsForTest()
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousCodexHome
    if (previousTz === undefined) delete process.env.TZ
    else process.env.TZ = previousTz
  }
})

test('API key auto aliases stay local', async () => {
  const previousTz = process.env.TZ
  process.env.TZ = 'Asia/Shanghai'
  const proxy = 'http://127.0.0.1:56101/'
  const profileDir = await mkdtemp(join(process.env.DSH_HOME, 'profile-api-auto-tz-'))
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

  const { apply } = await import('../src/provider-entry.js')
  const {
    environmentTimezoneProxyModeForProvider,
    getConfiguredEnvironmentTimezone,
    resetPresetTransportConfig,
    resetResolvedEnvironmentTimezonesForTest,
    setPresetTransportConfig,
  } = await import('../src/preset-config.js')
  const { resetProxyTimezoneCacheForTest } = await import('../src/proxy-timezone.js')
  const { registerContext } = await import('../src/context.js')
  const { resolveShadowEnvironmentTimezone } = await import('../src/shadow-context.js')
  resetPresetTransportConfig()
  resetResolvedEnvironmentTimezonesForTest()
  resetProxyTimezoneCacheForTest({ reloadDisk: true })
  setPresetTransportConfig({ environmentTimezone: 'auto', env: process.env })

  const aliases = ['auto', 'proxy', 'from-proxy', 'proxy-timezone']
  const apiAliases = aliases.map((alias) => ({
    provider: `api-${alias}`,
    upstreamProvider: 'wbcn',
    baseURL: 'https://gateway.example/v1',
    apiKeyEnv: 'WBCN_API_KEY',
    environmentTimezone: alias,
  }))
  const subscriptionBinding = {
    provider: 'sub-default',
    upstreamProvider: 'openai-codex',
    auth: 'subscription',
  }
  const staticBinding = {
    provider: 'api-utc',
    upstreamProvider: 'wbcn',
    baseURL: 'https://gateway.example/v1',
    apiKeyEnv: 'WBCN_API_KEY',
    environmentTimezone: 'UTC',
  }
  const contextCtx = () => ({
    on(event, handler) { listeners.set(event, handler) },
    get(name) {
      if (name === 'workingDirectory') return { async ensure() { return process.cwd() } }
      if (name === 'profileContext') return { dir: profileDir }
      if (name === 'credentials') return { async readRecord() { return { payload: {} } } }
      return undefined
    },
  })
  const listeners = new Map()
  const state = {
    startInjected: new Set(),
    modes: new Map(),
    lastModes: new Map(),
    fingerprints: new Map(),
    snapshots: new Map(),
  }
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
  const runShadow = async (provider, sessionId) => {
    const session = {
      id: sessionId,
      header: { origin: 'user' },
      requestHeader: () => ({ config: { provider } }),
      snapshotEvents: () => [],
    }
    const agent = {
      id: `${sessionId}-agent`,
      model: { current: () => ({ provider }) },
      session,
    }
    return await resolveShadowEnvironmentTimezone(contextCtx(), sessionId, {
      agent,
      session,
      rawConfig: { environmentTimezone: 'auto', env: process.env },
    })
  }
  const applyPreferences = (bindings) => {
    let dispose
    const ctx = {
      llm: { registerAdapter() { return () => {} } },
      effect(callback) { dispose = callback() },
    }
    apply(ctx, { bindings })
    assert.equal(typeof dispose, 'function')
    return dispose
  }

  try {
    registerContext(contextCtx(), state, { rawConfig: { environmentTimezone: 'auto', env: process.env } })
    const disposeBindings = applyPreferences([...apiAliases, subscriptionBinding, staticBinding])
    try {
      for (const binding of apiAliases) {
        assert.equal(
          environmentTimezoneProxyModeForProvider(binding.provider),
          undefined,
          `${binding.provider} auto alias must stay local`,
        )
        const mainText = await runPreStep(binding.provider, `api-main-${binding.provider}`)
        assert.match(mainText, /<timezone>Asia\/Shanghai<\/timezone>/)
        assert.doesNotMatch(mainText, /<timezone>America\/Los_Angeles<\/timezone>/)
        assert.equal(await runShadow(binding.provider, `api-shadow-${binding.provider}`), 'Asia/Shanghai')
      }
      assert.equal(environmentTimezoneProxyModeForProvider('sub-default'), 'bridge')
      const subMain = await runPreStep('sub-default', 'sub-main-bound')
      assert.match(subMain, /<timezone>America\/Los_Angeles<\/timezone>/)
      assert.equal(await runShadow('sub-default', 'sub-shadow-bound'), 'America/Los_Angeles')

      assert.equal(environmentTimezoneProxyModeForProvider('api-utc'), undefined)
      assert.equal(getConfiguredEnvironmentTimezone('api-utc'), 'UTC')
      const utcMain = await runPreStep('api-utc', 'utc-main-bound')
      assert.match(utcMain, /<timezone>UTC<\/timezone>/)
      assert.equal(await runShadow('api-utc', 'utc-shadow-bound'), 'UTC')

      disposeBindings()
      assert.equal(environmentTimezoneProxyModeForProvider('sub-default'), undefined)
      assert.equal(getConfiguredEnvironmentTimezone('api-utc'), 'auto')
      const subMainUnbound = await runPreStep('sub-default', 'sub-main-unbound')
      assert.match(subMainUnbound, /<timezone>Asia\/Shanghai<\/timezone>/)
      assert.doesNotMatch(subMainUnbound, /<timezone>America\/Los_Angeles<\/timezone>/)
      assert.equal(await runShadow('sub-default', 'sub-shadow-unbound'), 'Asia/Shanghai')

      // Rebind the same provider as an API-key route, then rebind it back to
      // a subscription while the previous binding's disposer is still live.
      const disposeApiSwitch = applyPreferences([{
        provider: 'sub-default',
        upstreamProvider: 'wbcn',
        baseURL: 'https://gateway.example/v1',
        apiKeyEnv: 'WBCN_API_KEY',
        environmentTimezone: 'auto',
      }])
      try {
        assert.equal(environmentTimezoneProxyModeForProvider('sub-default'), undefined)
        assert.match(await runPreStep('sub-default', 'switch-main-api'), /<timezone>Asia\/Shanghai<\/timezone>/)
        assert.equal(await runShadow('sub-default', 'switch-shadow-api'), 'Asia/Shanghai')

        const disposeSubscriptionSwitch = applyPreferences([subscriptionBinding])
        try {
          assert.equal(environmentTimezoneProxyModeForProvider('sub-default'), 'bridge')
          assert.equal(await runShadow('sub-default', 'switch-shadow-sub'), 'America/Los_Angeles')
          disposeApiSwitch()
          assert.equal(
            environmentTimezoneProxyModeForProvider('sub-default'),
            'bridge',
            'old API-key disposer must not remove the newer subscription registration',
          )
          assert.equal(await runShadow('sub-default', 'switch-shadow-sub-2'), 'America/Los_Angeles')
          disposeSubscriptionSwitch()
          assert.equal(environmentTimezoneProxyModeForProvider('sub-default'), undefined)
        } finally {
          disposeSubscriptionSwitch()
        }
      } finally {
        disposeApiSwitch()
      }
    } finally {
      disposeBindings()
    }
  } finally {
    resetPresetTransportConfig()
    resetResolvedEnvironmentTimezonesForTest()
    resetProxyTimezoneCacheForTest()
    if (previousTz === undefined) delete process.env.TZ
    else process.env.TZ = previousTz
  }
})

test('bridge timezone registration disposal is owned and auth-aware', async () => {
  const {
    environmentTimezoneProxyModeForProvider,
    getConfiguredEnvironmentTimezone,
    registerBridgeEnvironmentTimezone,
    resetPresetTransportConfig,
  } = await import('../src/preset-config.js')
  resetPresetTransportConfig()
  const mode = (provider) => environmentTimezoneProxyModeForProvider(provider)
  try {
    const firstOwned = registerBridgeEnvironmentTimezone('owned-bridge', 'auto')
    const secondOwned = registerBridgeEnvironmentTimezone('owned-bridge', 'auto')
    assert.equal(mode('owned-bridge'), 'bridge')
    firstOwned()
    assert.equal(mode('owned-bridge'), 'bridge')
    assert.equal(getConfiguredEnvironmentTimezone('owned-bridge'), 'auto')
    secondOwned()
    assert.equal(mode('owned-bridge'), undefined)
    assert.equal(getConfiguredEnvironmentTimezone('owned-bridge'), undefined)

    const disposeApiAuto = registerBridgeEnvironmentTimezone('api-own', 'proxy', 'api-key')
    assert.equal(mode('api-own'), undefined)
    assert.equal(getConfiguredEnvironmentTimezone('api-own'), undefined)
    disposeApiAuto()

    const disposeApiStatic = registerBridgeEnvironmentTimezone('api-utc', 'UTC', 'api-key')
    assert.equal(mode('api-utc'), undefined)
    assert.equal(getConfiguredEnvironmentTimezone('api-utc'), 'UTC')
    disposeApiStatic()
    assert.equal(getConfiguredEnvironmentTimezone('api-utc'), undefined)

    const disposeLegacy = registerBridgeEnvironmentTimezone('legacy-auto', 'from-proxy')
    assert.equal(mode('legacy-auto'), 'bridge')
    disposeLegacy()
    assert.equal(mode('legacy-auto'), undefined)

    const disposeSubscription = registerBridgeEnvironmentTimezone('sub-own', 'auto', 'subscription')
    assert.equal(mode('sub-own'), 'bridge')
    disposeSubscription()
    assert.equal(mode('sub-own'), undefined)

    const oldApi = registerBridgeEnvironmentTimezone('switch-to-sub', 'auto', 'api-key')
    const newSubscription = registerBridgeEnvironmentTimezone('switch-to-sub', 'auto', 'subscription')
    assert.equal(mode('switch-to-sub'), 'bridge')
    oldApi()
    assert.equal(mode('switch-to-sub'), 'bridge')
    newSubscription()
    assert.equal(mode('switch-to-sub'), undefined)

    const oldSubscription = registerBridgeEnvironmentTimezone('switch-to-api', 'auto', 'subscription')
    const newApi = registerBridgeEnvironmentTimezone('switch-to-api', 'auto', 'api-key')
    assert.equal(mode('switch-to-api'), undefined)
    oldSubscription()
    assert.equal(mode('switch-to-api'), undefined)
    newApi()
    assert.equal(getConfiguredEnvironmentTimezone('switch-to-api'), undefined)
  } finally {
    resetPresetTransportConfig()
  }
})

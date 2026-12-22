import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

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

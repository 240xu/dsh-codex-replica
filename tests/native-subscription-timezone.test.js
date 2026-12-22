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

test('Codex preset requests auto proxy timezone and resolves it from proxy state', async () => {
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
  const agent = {
    id: 'preset-auto-agent',
    model: { current: () => ({ provider: 'wbcn' }) },
    session: { id: 'preset-auto-session', header: { origin: 'user' }, snapshotEvents: () => [] },
  }
  const result = await listeners.get('agent/pre-step')(
    { agent, modelSelection: { provider: 'wbcn' }, messages: [], signal: undefined },
    async () => ({
      kind: 'enter',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    }),
  )
  const context = result.messages.find((message) => message.source?.kind === 'codex-context')
  assert.ok(context)
  const text = context.content.map((part) => part.text ?? '').join('\n')
  assert.match(text, /<timezone>America\/Los_Angeles<\/timezone>/)
})

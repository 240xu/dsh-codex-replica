import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

process.env.TZ = 'Asia/Shanghai'

const PROVIDER = 'timezone-fallback-bridge'
const HOST_ZONE = 'Asia/Shanghai'
const A = 'http://127.0.0.1:64101/'
const B = 'http://127.0.0.1:64102/'

async function writeProfileState(profileDir, state) {
  const stateDir = join(profileDir, 'state', 'codex-subscription')
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(stateDir, 'account-proxies.json'), JSON.stringify(state))
}

async function makeProfile(label, state) {
  const profileDir = await mkdtemp(join(process.env.DSH_HOME, `timezone-fallback-${label}-`))
  await writeProfileState(profileDir, state)
  return profileDir
}

async function resetTimezoneState() {
  const { resetPresetTransportConfig, resetResolvedEnvironmentTimezonesForTest } = await import('../src/preset-config.js')
  const { resetProxyTimezoneCacheForTest } = await import('../src/proxy-timezone.js')
  const { resetSubagentProxyAssignmentsForTest } = await import('../src/subagent-proxy.js')
  resetPresetTransportConfig()
  resetResolvedEnvironmentTimezonesForTest()
  resetProxyTimezoneCacheForTest()
  resetSubagentProxyAssignmentsForTest()
  await rm(join(process.env.DSH_HOME, 'state', 'codex-replica', 'proxy-timezones.json'), { force: true })
  await rm(join(process.env.DSH_HOME, 'state', 'codex-replica', 'proxy-timezones.json.lock'), { force: true })
}

async function setupBridge() {
  await resetTimezoneState()
  const { registerBridgeEnvironmentTimezone, setPresetTransportConfig } = await import('../src/preset-config.js')
  setPresetTransportConfig({ environmentTimezone: 'auto', env: process.env })
  return registerBridgeEnvironmentTimezone(PROVIDER, 'auto')
}

async function seedProxy(proxy, timezone, now = Date.now()) {
  const { lookupProxyTimezone } = await import('../src/proxy-timezone.js')
  const zone = await lookupProxyTimezone(proxy, {
    env: process.env,
    now,
    fetchImpl: async () => ({ ok: true, json: async () => ({ timezone: { id: timezone } }) }),
  })
  assert.equal(zone, timezone)
}

function makeServices(profileDir, workDir, activeId = 'acct') {
  return {
    workingDirectory: { async ensure() { return workDir } },
    get(name) {
      if (name === 'workingDirectory') return { async ensure() { return workDir } }
      if (name === 'profileContext') return { dir: profileDir }
      if (name === 'credentials') {
        return { async readRecord() { return { payload: activeId === undefined ? {} : { activeId } } } }
      }
      return undefined
    },
  }
}

async function contextZone({ profileDir, workDir, provider, sessionId, agentId, header, activeId = 'acct' }) {
  const { registerContext } = await import('../src/context.js')
  const listeners = []
  const ctx = {
    ...makeServices(profileDir, workDir, activeId),
    on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
  }
  const state = {
    startInjected: new Set(),
    modes: new Map(),
    lastModes: new Map(),
    fingerprints: new Map(),
    snapshots: new Map(),
  }
  registerContext(ctx, state, { rawConfig: { environmentTimezone: 'auto', env: process.env } })
  const session = {
    id: sessionId,
    header: { id: sessionId, cwd: workDir, ...header },
    snapshotEvents: () => [],
    requestHeader: () => ({ config: { provider, model: 'gpt-5.5' } }),
  }
  const agent = {
    id: agentId ?? `${sessionId}-agent`,
    model: { current: () => ({ provider, model: 'gpt-5.5' }) },
    session,
  }
  const prompt = { id: `u-${sessionId}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }
  const result = await listeners[0](
    { agent, modelSelection: { provider }, messages: [], signal: undefined },
    async () => ({ kind: 'enter', messages: [prompt] }),
  )
  const text = result.messages
    .filter((message) => message.source?.kind === 'codex-context')
    .map((message) => message.content.map((part) => part.text ?? '').join('\n'))
    .join('\n')
  return [...text.matchAll(/<timezone>(.*?)<\/timezone>/g)].map((match) => match[1]).at(-1)
}

async function shadowZone({ profileDir, workDir, provider, sessionId, agentId, header, activeId = 'acct' }) {
  const { resolveTranscriptPath } = await import('../src/hooks.js')
  const ctx = makeServices(profileDir, workDir, activeId)
  const session = {
    id: sessionId,
    header: { id: sessionId, cwd: workDir, ...header },
    snapshotEvents: () => [],
    requestHeader: () => ({ config: { provider, model: 'gpt-5.5' } }),
  }
  const agent = {
    id: agentId ?? `${sessionId}-agent`,
    model: { current: () => ({ provider, model: 'gpt-5.5' }) },
    session,
  }
  const transcriptPath = await resolveTranscriptPath(ctx, sessionId, {
    session,
    agent,
    cwd: workDir,
    hookOutputDir: join(workDir, 'hook-outputs'),
  })
  const text = await readFile(transcriptPath, 'utf8')
  return [...text.matchAll(/<timezone>(.*?)<\/timezone>/g)].map((match) => match[1]).at(-1)
}

test('child backup proxy timezone does not leak into a root session when its own lookup fails', async () => {
  const { hostTimeZone } = await import('../src/environment-timezone.js')
  const { beginSubagentProxyAssignment } = await import('../src/subagent-proxy.js')
  const dispose = await setupBridge()
  const workDir = await mkdtemp(join(process.env.DSH_HOME, 'timezone-fallback-work-'))
  const profileDir = await makeProfile('child-root', {
    version: 1,
    accounts: { acct: { primary: A, backup: B } },
  })
  try {
    assert.equal(hostTimeZone(), HOST_ZONE)
    // The child resolves its rotated proxy B (NY) successfully and seeds the
    // provider-level resolved cache; root A has no cache and its lookup fails.
    await seedProxy(B, 'America/New_York')
    const rootId = 'tz-root-session'
    const childId = 'tz-child-session'
    beginSubagentProxyAssignment(childId, { rootId })
    const childZone = await contextZone({
      profileDir,
      workDir,
      provider: PROVIDER,
      sessionId: childId,
      agentId: 'tz-child-agent',
      header: { origin: 'subagent', parentSession: rootId },
    })
    assert.equal(childZone, 'America/New_York')
    assert.equal(hostTimeZone(), HOST_ZONE)
    const rootContext = await contextZone({
      profileDir,
      workDir,
      provider: PROVIDER,
      sessionId: rootId,
      agentId: 'tz-root-agent',
      header: { origin: 'user' },
    })
    assert.equal(rootContext, HOST_ZONE)
    assert.notEqual(rootContext, 'America/New_York')
    const rootShadow = await shadowZone({
      profileDir,
      workDir,
      provider: PROVIDER,
      sessionId: rootId,
      agentId: 'tz-root-agent',
      header: { origin: 'user' },
    })
    assert.equal(rootShadow, HOST_ZONE)
    assert.notEqual(rootShadow, 'America/New_York')
  } finally {
    dispose()
    await resetTimezoneState()
  }
})

test('failed move from cached LA proxy to uncached B falls back to host in warm and cold processes', async () => {
  const { resetResolvedEnvironmentTimezonesForTest } = await import('../src/preset-config.js')
  const { resetProxyTimezoneCacheForTest } = await import('../src/proxy-timezone.js')
  const dispose = await setupBridge()
  const workDir = await mkdtemp(join(process.env.DSH_HOME, 'timezone-fallback-work-'))
  const profileDir = await makeProfile('failed-move', { version: 1, defaultProxy: A, accounts: {} })
  try {
    await seedProxy(A, 'America/Los_Angeles')
    const sessionId = 'tz-move-session'
    const agentId = 'tz-move-agent'
    const warmA = await contextZone({
      profileDir, workDir, provider: PROVIDER, sessionId, agentId, header: { origin: 'user' },
    })
    assert.equal(warmA, 'America/Los_Angeles')
    assert.equal(await shadowZone({
      profileDir, workDir, provider: PROVIDER, sessionId, agentId, header: { origin: 'user' },
    }), 'America/Los_Angeles')

    // The selected proxy changes to B, which has no cache, and lookup fails.
    await writeProfileState(profileDir, { version: 1, defaultProxy: B, accounts: {} })
    const warmContext = await contextZone({
      profileDir, workDir, provider: PROVIDER, sessionId, agentId, header: { origin: 'user' },
    })
    const warmShadow = await shadowZone({
      profileDir, workDir, provider: PROVIDER, sessionId, agentId, header: { origin: 'user' },
    })
    assert.equal(warmContext, HOST_ZONE)
    assert.equal(warmShadow, HOST_ZONE)

    // Cold process: in-memory session/provider caches are gone; disk cache only
    // contains A, never B, so both processes must report host time.
    resetProxyTimezoneCacheForTest({ reloadDisk: true })
    resetResolvedEnvironmentTimezonesForTest()
    const coldContext = await contextZone({
      profileDir, workDir, provider: PROVIDER, sessionId, agentId, header: { origin: 'user' },
    })
    const coldShadow = await shadowZone({
      profileDir, workDir, provider: PROVIDER, sessionId, agentId, header: { origin: 'user' },
    })
    assert.equal(coldContext, HOST_ZONE)
    assert.equal(coldShadow, HOST_ZONE)
    assert.equal(warmContext, coldContext)
    assert.equal(warmShadow, coldShadow)
  } finally {
    dispose()
    await resetTimezoneState()
  }
})

test('stale proxy cache still resolves when the selected proxy is unchanged', async () => {
  const { resetResolvedEnvironmentTimezonesForTest } = await import('../src/preset-config.js')
  const { resetProxyTimezoneCacheForTest } = await import('../src/proxy-timezone.js')
  const dispose = await setupBridge()
  const workDir = await mkdtemp(join(process.env.DSH_HOME, 'timezone-fallback-work-'))
  const profileDir = await makeProfile('stale-same-proxy', { version: 1, defaultProxy: A, accounts: {} })
  try {
    const staleAt = Date.now() - 24 * 60 * 60 * 1000
    await seedProxy(A, 'America/Los_Angeles', staleAt)
    // Drop the in-memory cache and reload only the stale disk entry.
    resetProxyTimezoneCacheForTest({ reloadDisk: true })
    resetResolvedEnvironmentTimezonesForTest()
    const sessionId = 'tz-stale-session'
    const agentId = 'tz-stale-agent'
    const zone = await contextZone({
      profileDir, workDir, provider: PROVIDER, sessionId, agentId, header: { origin: 'user' },
    })
    assert.equal(zone, 'America/Los_Angeles')
    assert.equal(await shadowZone({
      profileDir, workDir, provider: PROVIDER, sessionId, agentId, header: { origin: 'user' },
    }), 'America/Los_Angeles')
  } finally {
    dispose()
    await resetTimezoneState()
  }
})

test('context pre-step keeps explicit user action sources and drops runtime context', async () => {
  await resetTimezoneState()
  const { registerContext } = await import('../src/context.js')
  const workDir = await mkdtemp(join(process.env.DSH_HOME, 'timezone-fallback-actions-'))
  const listeners = []
  const ctx = {
    workingDirectory: { async ensure() { return workDir } },
    on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
  }
  registerContext(ctx, {
    startInjected: new Set(),
    modes: new Map(),
    lastModes: new Map(),
    fingerprints: new Map(),
    snapshots: new Map(),
  }, { rawConfig: { environmentTimezone: 'UTC', env: process.env } })
  const agent = {
    id: 'tz-actions-agent',
    session: {
      id: 'tz-actions-session',
      header: { id: 'tz-actions-session', cwd: workDir, origin: 'user' },
      snapshotEvents: () => [],
    },
  }
  const explicit = [
    {
      id: 'reply',
      role: 'user',
      source: { kind: 'user-question-reply', callId: 'call-1', outcome: 'answered' },
      content: [{ type: 'text', text: 'explicit reply text' }],
    },
    {
      id: 'session-ref',
      role: 'user',
      source: { kind: 'session-reference', form: 'recall', version: 1, references: [] },
      content: [{ type: 'text', text: 'explicit session reference text' }],
    },
    {
      id: 'plugin-ref',
      role: 'user',
      source: { kind: 'plugin-reference', form: 'recall', version: 1, packages: [] },
      content: [{ type: 'text', text: 'explicit plugin reference text' }],
    },
    {
      id: 'skill',
      role: 'user',
      source: { kind: 'skill-invocation', name: 'demo-skill', form: 'instructions' },
      content: [{ type: 'text', text: 'explicit skill invocation text' }],
    },
  ]
  const runtime = {
    id: 'runtime',
    role: 'user',
    source: { kind: 'runtime-context', form: 'instructions' },
    content: [{ type: 'text', text: 'RUNTIME_SECRET' }],
  }
  const result = await listeners[0](
    { agent, messages: [], signal: undefined },
    async () => ({ kind: 'enter', messages: [...explicit, runtime] }),
  )
  const kinds = result.messages.map((message) => message.source?.kind)
  assert.equal(kinds[0], 'codex-context')
  assert.deepEqual(
    result.messages.filter((message) => explicit.some((item) => item.id === message.id)).map((message) => message.source.kind),
    ['user-question-reply', 'session-reference', 'plugin-reference', 'skill-invocation'],
  )
  assert.equal(result.messages.some((message) => message.id === 'runtime'), false)
  assert.doesNotMatch(JSON.stringify(result.messages), /RUNTIME_SECRET/)
})

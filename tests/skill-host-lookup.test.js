import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  skillHostOnlyMachine,
  withSkillHostLookup,
  skillUsableOnLookupHost,
} from '../src/skill-host-lookup.js'
import { registerSkillsTools } from '../src/skills-tools.js'
import { registerContext } from '../src/context.js'
import { resetPresetTransportConfig } from '../src/preset-config.js'

const LOCAL_SKILL = {
  name: 'skill-on-h1',
  description: 'On h1',
  content: 'body h1',
  invocation: { modelInvocable: true, userInvocable: true },
  resourceBase: { kind: 'directory', host: 'h1', path: '/h1/skills/skill-on-h1' },
}
const OTHER_SKILL = {
  name: 'skill-on-other',
  description: 'On other host',
  content: 'body other',
  invocation: { modelInvocable: true, userInvocable: true },
  resourceBase: { kind: 'directory', host: 'other', path: '/other/skills/skill-on-other' },
}
const URL_SKILL = {
  name: 'skill-url',
  description: 'URL skill',
  content: 'body url',
  invocation: { modelInvocable: true, userInvocable: true },
  resourceBase: { kind: 'url', url: 'https://example.test/skill' },
}

function makeCtx(services = {}) {
  return {
    get(name) {
      const value = services[name]
      if (value instanceof Error) throw value
      return value
    },
    ...services,
  }
}

test('skillHostOnlyMachine prefers DSH 0.4 execHostPolicy and falls back to legacy toolExecHosts', () => {
  const session = { id: 's1' }
  const modernOnly = makeCtx({ execHostPolicy: { canSwitchHosts: (s) => (s === session ? false : true) } })
  assert.equal(skillHostOnlyMachine(modernOnly, session), true)
  assert.equal(skillHostOnlyMachine(modernOnly, { id: 'other' }), false)

  const modernCanSwitch = makeCtx({
    execHostPolicy: { canSwitchHosts: () => true },
    toolExecHosts: { allowHostSwitch: false },
  })
  assert.equal(skillHostOnlyMachine(modernCanSwitch, session), false)

  const legacyOnly = makeCtx({ toolExecHosts: { allowHostSwitch: false } })
  assert.equal(skillHostOnlyMachine(legacyOnly, session), true)
  const legacyAllow = makeCtx({ toolExecHosts: { allowHostSwitch: true } })
  assert.equal(skillHostOnlyMachine(legacyAllow, session), false)

  assert.equal(skillHostOnlyMachine(makeCtx({}), session), false)
  const throwingPolicy = makeCtx({ execHostPolicy: { canSwitchHosts() { throw new Error('isolated') } } })
  assert.equal(skillHostOnlyMachine(throwingPolicy, session), false)
  assert.doesNotThrow(() => skillHostOnlyMachine(makeCtx({ execHostPolicy: new Error('denied') }), session))
})

test('withSkillHostLookup only adds hostIsOnlyMachine for host-bound single-machine lookups', () => {
  const session = { id: 's1' }
  const single = makeCtx({ execHostPolicy: { canSwitchHosts: () => false } })
  const remoteLookup = { cwd: '/remote', host: 'h1', signal: undefined, scope: { session } }
  const wrapped = withSkillHostLookup(single, session, remoteLookup)
  assert.equal(wrapped.hostIsOnlyMachine, true)
  assert.equal(wrapped.host, 'h1')

  const localLookup = { cwd: '/local', signal: undefined, scope: { session } }
  assert.equal('hostIsOnlyMachine' in withSkillHostLookup(single, session, localLookup), false)
  const multi = makeCtx({ execHostPolicy: { canSwitchHosts: () => true } })
  assert.equal('hostIsOnlyMachine' in withSkillHostLookup(multi, session, remoteLookup), false)
})

test('skillUsableOnLookupHost filters foreign directory skills only when host cannot switch', () => {
  const session = { id: 's1' }
  const single = makeCtx({ execHostPolicy: { canSwitchHosts: () => false } })
  const lookup = { cwd: '/h1', host: 'h1', scope: { session } }
  assert.equal(skillUsableOnLookupHost(single, session, lookup, LOCAL_SKILL), true)
  assert.equal(skillUsableOnLookupHost(single, session, lookup, OTHER_SKILL), false)
  assert.equal(skillUsableOnLookupHost(single, session, lookup, URL_SKILL), true)

  const multi = makeCtx({ execHostPolicy: { canSwitchHosts: () => true } })
  assert.equal(skillUsableOnLookupHost(multi, session, lookup, OTHER_SKILL), true)
  assert.equal(skillUsableOnLookupHost(single, session, { cwd: '/local' }, OTHER_SKILL), true)
})

test('skills__list passes hostIsOnlyMachine and filters foreign-host skills on DSH 0.4 single-machine exec host', async () => {
  const toolMap = new Map()
  const snapshotLookups = []
  const services = {
    execHostPolicy: { canSwitchHosts: () => false },
    skills: {
      async snapshot(lookup) {
        snapshotLookups.push(lookup)
        return { complete: true, skills: [LOCAL_SKILL, OTHER_SKILL, URL_SKILL] }
      },
    },
  }
  const ctx = {
    tools: { register(definition) { toolMap.set(definition.name, definition); return () => {} } },
    get(name) { return services[name] },
    workingDirectory: { host: () => ({ id: 'h1', cwd: '/h1/work' }), async ensure() { return '/local' } },
  }
  registerSkillsTools(ctx, {})
  const agent = { id: 'a1', session: { id: 's1' } }
  const result = await toolMap.get('skills__list').execute({}, { agent, signal: new AbortController().signal })
  assert.equal(snapshotLookups.length, 1)
  assert.equal(snapshotLookups[0].hostIsOnlyMachine, true)
  assert.equal(snapshotLookups[0].host, 'h1')
  const json = JSON.stringify(result)
  assert.ok(json.includes('skill-on-h1'), `expected local host skill in ${json}`)
  assert.ok(json.includes('skill-url'), `expected url skill in ${json}`)
  assert.equal(json.includes('skill-on-other'), false)
})

test('codex-skills catalog passes hostIsOnlyMachine and filters foreign-host skills on DSH 0.4 single-machine exec host', async () => {
  resetPresetTransportConfig()
  const dir = await mkdtemp(join(tmpdir(), 'codex-skill-host-'))
  try {
    await mkdir(join(dir, '.git'))
    const snapshotLookups = []
    const listeners = []
    const services = {
      execHostPolicy: { canSwitchHosts: () => false },
      skills: {
        async snapshot(lookup) {
          snapshotLookups.push(lookup)
          return { complete: true, skills: [LOCAL_SKILL, OTHER_SKILL] }
        },
      },
    }
    const ctx = {
      on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
      effect() {},
      get(name) { return services[name] },
      workingDirectory: { async ensure() { return dir }, host: () => ({ id: 'h1', cwd: '/h1/work' }) },
    }
    const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
    registerContext(ctx, state, {})
    const agent = {
      id: 'agent-skill-host',
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-6.3-astra' }) },
      session: {
        id: 'sess-skill-host',
        header: { cwd: dir, origin: 'user' },
        snapshotEvents: () => [],
        requestHeader: () => ({ config: { provider: 'codex-replica', model: 'gpt-6.3-astra', reasoningEffort: 'medium' } }),
      },
    }
    const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }
    const result = await listeners[0](
      { agent, modelSelection: { provider: 'codex-replica', model: 'gpt-6.3-astra', reasoningEffort: 'medium' }, messages: [], signal: undefined },
      async () => ({ kind: 'enter', messages: [user] }),
    )
    assert.equal(snapshotLookups.length > 0, true)
    assert.equal(snapshotLookups[0].hostIsOnlyMachine, true)
    const catalog = result.messages.find((message) => message.source?.kind === 'codex-skills')
    assert.ok(catalog, 'expected codex-skills catalog message')
    const catalogText = JSON.stringify(catalog)
    assert.ok(catalogText.includes('skill-on-h1'))
    assert.equal(catalogText.includes('skill-on-other'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

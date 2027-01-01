import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerContext } from '../src/context.js'
import { resetPresetTransportConfig } from '../src/preset-config.js'
import { resetMcpServerInstructions } from '../src/mcp-state.js'
import {
  rememberSpawnedAgentSettings,
  resetSpawnedAgentSettingsForTest,
} from '../src/multi-agent-runtime.js'
import { dshSkillsFromMessages } from '../src/skills-instructions.js'

function makeSurface() {
  const events = []
  const eventBySeq = new Map()
  const nodes = []
  let nextSeq = 0
  const append = (type, data, options = {}) => {
    const event = {
      type,
      seq: nextSeq++,
      data,
      ...(options.surfaceOp === undefined ? {} : { surfaceOp: options.surfaceOp }),
      ...(options.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: options.sourceEventSeqs }),
    }
    if (options.surfaceOp === 'append') {
      nodes.push(event.seq)
    } else if (options.surfaceOp?.op === 'replace') {
      const { startSeq, endSeq } = options.surfaceOp
      const start = nodes.indexOf(startSeq)
      const end = nodes.indexOf(endSeq)
      if (start === -1 || end === -1 || start > end) {
        throw new Error(`invalid replace range ${startSeq}..${endSeq}`)
      }
      const shadowed = nodes.slice(start, end + 1)
      const sources = new Set(options.sourceEventSeqs ?? [])
      for (const shadowedSeq of shadowed) {
        if (!sources.has(shadowedSeq)) throw new Error(`replace missing shadowed seq ${shadowedSeq}`)
      }
      nodes.splice(start, end - start + 1, event.seq)
    }
    events.push(event)
    eventBySeq.set(event.seq, event)
    return event
  }
  const deriveEventMessage = (event) => {
    if (event === undefined) return undefined
    if (event.type === 'system/message' || event.type === 'developer/message' || event.type === 'assistant/message') {
      return event.data?.message
    }
    if (event.type === 'user/message') {
      return {
        id: event.data?.id,
        role: event.data?.role ?? 'user',
        source: event.data?.source,
        content: event.data?.content ?? [],
      }
    }
    return undefined
  }
  const visibleEvents = () => nodes.map((seq) => eventBySeq.get(seq)).filter(Boolean)
  const visibleCatalogs = () => visibleEvents().filter((event) =>
    event.type === 'user/message' && event.data?.source?.kind === 'codex-skills')
  const visibleRetired = () => visibleEvents().filter((event) =>
    event.type === 'developer/message' && event.data?.message?.source?.kind === 'codex-skills-retired')
  const sessionEvents = () => events
  const eventAt = (seq) => eventBySeq.get(seq)
  const deriveMessages = () => visibleEvents().map((event) => deriveEventMessage(event)).filter(Boolean)
  return { events, nodes, append, visibleEvents, visibleCatalogs, visibleRetired, sessionEvents, eventAt, deriveMessages }
}

async function writeSkill(root, name, description = name) {
  const dir = join(root, name)
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'SKILL.md')
  await writeFile(file, `---\nname: ${name}\ndescription: ${description}\n---\n\nBODY\n`)
  return file
}

function bridgeCatalog(entries, staleLabel = '') {
  const lines = entries.map((entry) => `- ${entry.name}: (package: ${entry.name})`).join('\n')
  return {
    id: `seed-catalog-${entries.map((entry) => entry.name).join('-')}`,
    role: 'user',
    source: { kind: 'codex-skills', form: 'catalog', entries },
    content: [{ type: 'text', text: `<codex_skills_catalog>\n${staleLabel}${lines}\n</codex_skills_catalog>` }],
  }
}

function skillEntry(name) {
  return { name, description: `${name} description` }
}

async function makeFixture(prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const project = join(root, 'project')
  const codexHome = join(root, 'codex-home')
  await mkdir(join(project, '.git'), { recursive: true })
  const hostFile = await writeSkill(join(codexHome, 'skills'), 'host-alpha')
  const dshDir = join(project, 'dsh-skills')
  await mkdir(dshDir, { recursive: true })
  const dshFiles = {
    'dsh-alpha': await writeSkill(dshDir, 'dsh-alpha'),
    'dsh-beta': await writeSkill(dshDir, 'dsh-beta'),
    'dsh-gamma': await writeSkill(dshDir, 'dsh-gamma'),
  }
  return { root, project, codexHome, hostFile, dshFiles }
}

function makeHarness({
  fixture,
  surface = makeSurface(),
  header = {},
  agentId = 'r13-skills-agent',
  dshSkillNames = ['dsh-alpha'],
}) {
  const listeners = []
  let skillNames = dshSkillNames
  const workingDirectory = {
    async ensure() { return fixture.project },
    get() { return fixture.project },
    host() { return undefined },
  }
  const ctx = {
    on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
    workingDirectory,
    get(name) {
      if (name === 'skills') {
        return {
          async snapshot() {
            return {
              complete: true,
              skills: skillNames.map((name) => ({
                name,
                description: `${name} description`,
                invocation: { modelInvocable: true, userInvocable: true },
                source: 'project-dsh',
                path: fixture.dshFiles[name],
                resourceBase: { kind: 'directory', path: join(fixture.project, 'dsh-skills', name) },
              })),
            }
          },
        }
      }
      if (name === 'workingDirectory') return workingDirectory
      return undefined
    },
  }
  const state = {
    startInjected: new Set(),
    modes: new Map(),
    lastModes: new Map(),
    fingerprints: new Map(),
    snapshots: new Map(),
    goalObjectives: new Map(),
  }
  resetPresetTransportConfig()
  resetMcpServerInstructions()
  registerContext(ctx, state, {
    codexHome: fixture.codexHome,
    includeDshSkills: true,
    rawConfig: { codexHome: fixture.codexHome, environmentTimezone: 'UTC' },
    hookOptions: { enabled: false },
  })
  let provider = 'codex-replica'
  const session = {
    id: header.sessionId ?? 'r13-skills-session',
    header: { cwd: fixture.project, origin: 'user', agentPreset: 'codex', ...header },
    surface: { nodes: surface.nodes },
    snapshotEvents: surface.sessionEvents,
    append: surface.append,
    eventAt: surface.eventAt,
    deriveMessages: surface.deriveMessages,
    requestHeader: () => ({ config: { provider, model: 'gpt-6.3-astra' } }),
  }
  const agent = {
    id: agentId,
    model: { current: () => ({ provider, model: 'gpt-6.3-astra' }) },
    session,
  }
  const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }
  const runStep = async (text = 'hi') => {
    const prompt = { id: `user-${text}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
    const result = await listeners[0](
      {
        agent,
        messages: [prompt],
        signal: undefined,
        modelSelection: { provider, model: 'gpt-6.3-astra', reasoningEffort: 'medium' },
      },
      async () => ({ kind: 'enter', messages: [prompt] }),
    )
    for (const message of result.messages) {
      surface.append('user/message', message, { surfaceOp: 'append' })
    }
    return result
  }
  return {
    ctx,
    listeners,
    session,
    agent,
    surface,
    runStep,
    setProvider(value) { provider = value },
    setSkillNames(names) { skillNames = names },
  }
}

test('B-SKILLS-2 bridge catalog changes replace in place and stock switch leaves exactly one catalog', async () => {
  const fixture = await makeFixture('r13-bskills2-bridge-stock-')
  try {
    const harness = makeHarness({ fixture, dshSkillNames: ['dsh-alpha'] })
    harness.setProvider('codex-replica')
    await harness.runStep('turn-1')
    let catalogs = harness.surface.visibleCatalogs()
    assert.equal(catalogs.length, 1)
    assert.match(catalogs[0].data.content[0].text, /<codex_skills_catalog>/)
    assert.match(catalogs[0].data.content[0].text, /dsh-alpha/)
    assert.doesNotMatch(catalogs[0].data.content[0].text, /dsh-beta/)
    const firstSeq = catalogs[0].seq

    harness.setSkillNames(['dsh-alpha', 'dsh-beta', 'dsh-gamma'])
    await harness.runStep('turn-2')
    catalogs = harness.surface.visibleCatalogs()
    assert.equal(catalogs.length, 1, 'bridge catalog refresh must replace the previous catalog instead of accumulating')
    assert.notEqual(catalogs[0].seq, firstSeq)
    assert.match(catalogs[0].data.content[0].text, /dsh-beta/)
    assert.match(catalogs[0].data.content[0].text, /dsh-gamma/)
    const secondSeq = catalogs[0].seq

    harness.setProvider('zhengnb')
    await harness.runStep('turn-3')
    catalogs = harness.surface.visibleCatalogs()
    assert.equal(catalogs.length, 1, 'bridge-to-stock switch must leave exactly one visible catalog')
    assert.notEqual(catalogs[0].seq, secondSeq)
    const text = catalogs[0].data.content[0].text
    assert.equal(catalogs[0].data.source.format, 'instructions')
    assert.match(text, /<skills_instructions>/)
    assert.match(text, /host-alpha/)
    assert.match(text, /dsh-alpha/)
    assert.match(text, /dsh-beta/)
    assert.match(text, /dsh-gamma/)
    assert.equal(harness.surface.events.some((event) =>
      event.data?.message?.source?.kind === 'codex-skills-retired'), false)
    const names = dshSkillsFromMessages(harness.session.deriveMessages()).map((entry) => entry.name).sort()
    assert.deepEqual(names, ['dsh-alpha', 'dsh-beta', 'dsh-gamma'])
  } finally {
    resetPresetTransportConfig()
    resetMcpServerInstructions()
    resetSpawnedAgentSettingsForTest()
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('B-SKILLS-2 stock provider shadows all legacy visible bridge catalogs and keeps user messages', async () => {
  const fixture = await makeFixture('r13-bskills2-multiold-')
  try {
    const surface = makeSurface()
    const oldOne = surface.append('user/message', {
      id: 'user-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }],
    }, { surfaceOp: 'append' })
    const catalogOne = surface.append('user/message', bridgeCatalog([skillEntry('dsh-alpha')], 'STALE-OLD-ONE\n'), { surfaceOp: 'append' })
    const oldTwo = surface.append('user/message', {
      id: 'user-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }],
    }, { surfaceOp: 'append' })
    const catalogTwo = surface.append('user/message', bridgeCatalog([skillEntry('dsh-alpha'), skillEntry('dsh-beta')], 'STALE-OLD-TWO\n'), { surfaceOp: 'append' })
    const oldThree = surface.append('user/message', {
      id: 'user-3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'third' }],
    }, { surfaceOp: 'append' })
    const catalogThree = surface.append('user/message', bridgeCatalog([skillEntry('dsh-alpha'), skillEntry('dsh-beta'), skillEntry('dsh-gamma')], 'STALE-OLD-THREE\n'), { surfaceOp: 'append' })
    const harness = makeHarness({ fixture, surface, dshSkillNames: ['dsh-alpha', 'dsh-beta', 'dsh-gamma'] })
    harness.setProvider('zhengnb')
    await harness.runStep('turn-stock')

    const catalogs = harness.surface.visibleCatalogs()
    assert.equal(catalogs.length, 1, `expected one visible catalog, got ${catalogs.length}`)
    const text = catalogs[0].data.content[0].text
    assert.match(text, /<skills_instructions>/)
    assert.match(text, /dsh-alpha/)
    assert.match(text, /dsh-beta/)
    assert.match(text, /dsh-gamma/)
    assert.doesNotMatch(text, /STALE-OLD/)
    const replacement = harness.surface.events.find((event) => event.seq === catalogs[0].seq)
    assert.deepEqual(replacement.surfaceOp, { op: 'replace', startSeq: catalogThree.seq, endSeq: catalogThree.seq })
    assert.ok(replacement.sourceEventSeqs.includes(catalogThree.seq))

    const retired = harness.surface.visibleRetired()
    assert.equal(retired.length, 2, 'both older visible catalog seqs must be shadowed')
    const shadowedSeqs = retired.map((event) => event.surfaceOp?.startSeq).sort((a, b) => a - b)
    assert.deepEqual(shadowedSeqs, [catalogOne.seq, catalogTwo.seq])
    for (const event of retired) {
      assert.equal(event.surfaceOp?.op, 'replace')
      assert.equal(event.surfaceOp.startSeq, event.surfaceOp.endSeq)
      assert.ok(event.sourceEventSeqs.includes(event.surfaceOp.startSeq))
    }

    const visibleIds = harness.session.deriveMessages().map((message) => message.id)
    assert.equal(visibleIds.includes('user-1'), true)
    assert.equal(visibleIds.includes('user-2'), true)
    assert.equal(visibleIds.includes('user-3'), true)
    assert.equal(visibleIds.includes(oldOne.seq), false)
    assert.equal(visibleIds.includes(oldTwo.seq), false)
    assert.equal(visibleIds.includes(oldThree.seq), false)
    assert.equal(visibleIds.includes(catalogOne.seq), false)
    assert.equal(visibleIds.includes(catalogTwo.seq), false)
    assert.equal(visibleIds.includes(catalogThree.seq), false)
    const staleLeak = harness.session.deriveMessages().some((message) =>
      (message.content ?? []).some((part) => typeof part?.text === 'string' && part.text.includes('STALE-OLD')))
    assert.equal(staleLeak, false)

    const names = dshSkillsFromMessages(harness.session.deriveMessages()).map((entry) => entry.name).sort()
    assert.deepEqual(names, ['dsh-alpha', 'dsh-beta', 'dsh-gamma'])

    const eventsAfterSwitch = harness.surface.events.length
    await harness.runStep('turn-stock-2')
    assert.equal(harness.surface.visibleCatalogs().length, 1)
    assert.equal(harness.surface.visibleRetired().length, 2)
    assert.equal(harness.surface.events.length, eventsAfterSwitch + 1, 'unchanged digest must not append another catalog or tombstone')
  } finally {
    resetPresetTransportConfig()
    resetMcpServerInstructions()
    resetSpawnedAgentSettingsForTest()
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('B-SKILLS-2 role-forked session with duplicate visible catalogs cleans stale copies on role catalog refresh', async () => {
  const fixture = await makeFixture('r13-bskills2-role-fork-')
  try {
    const surface = makeSurface()
    surface.append('user/message', {
      id: 'root-user', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'ancestor' }],
    }, { surfaceOp: 'append' })
    surface.append('user/message', bridgeCatalog([skillEntry('dsh-alpha'), skillEntry('dsh-beta')], 'STALE-PARENT-ONE\n'), { surfaceOp: 'append' })
    surface.append('user/message', bridgeCatalog([skillEntry('dsh-alpha'), skillEntry('dsh-beta'), skillEntry('dsh-gamma')], 'STALE-PARENT-TWO\n'), { surfaceOp: 'append' })
    const childSessionId = 'r13-skills-child-session'
    rememberSpawnedAgentSettings([childSessionId], {
      roleName: 'worker',
      skills: { disabledNames: ['dsh-beta'] },
    })
    const harness = makeHarness({
      fixture,
      surface,
      header: { sessionId: childSessionId, origin: 'subagent', parentSession: 'root-session', delegationDepth: 1 },
      agentId: childSessionId,
      dshSkillNames: ['dsh-alpha', 'dsh-beta', 'dsh-gamma'],
    })
    harness.setProvider('zhengnb')
    await harness.runStep('child-turn')

    const catalogs = harness.surface.visibleCatalogs()
    assert.equal(catalogs.length, 1)
    const text = catalogs[0].data.content[0].text
    assert.match(text, /<skills_instructions>/)
    assert.match(text, /dsh-alpha/)
    assert.match(text, /dsh-gamma/)
    assert.doesNotMatch(text, /dsh-beta/)
    assert.doesNotMatch(text, /STALE-PARENT/)
    assert.equal(harness.surface.visibleRetired().length, 1)
  } finally {
    resetPresetTransportConfig()
    resetMcpServerInstructions()
    resetSpawnedAgentSettingsForTest()
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('B-SKILLS-2 digest-matching stock turn retires older duplicate catalogs without publishing a new one', async () => {
  const fixture = await makeFixture('r13-bskills2-same-digest-')
  try {
    const probe = makeHarness({ fixture, dshSkillNames: ['dsh-alpha', 'dsh-beta'] })
    probe.setProvider('zhengnb')
    const probeResult = await probe.runStep('probe')
    const published = probeResult.messages.find((message) => message.source?.kind === 'codex-skills')
    assert.ok(published)

    const surface = makeSurface()
    surface.append('user/message', {
      id: 'u-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'one' }],
    }, { surfaceOp: 'append' })
    const firstCopy = surface.append('user/message', published, { surfaceOp: 'append' })
    surface.append('user/message', {
      id: 'u-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'two' }],
    }, { surfaceOp: 'append' })
    surface.append('user/message', published, { surfaceOp: 'append' })

    const harness = makeHarness({
      fixture,
      surface,
      header: { sessionId: 'r13-skills-same-digest' },
      dshSkillNames: ['dsh-alpha', 'dsh-beta'],
    })
    harness.setProvider('zhengnb')
    await harness.runStep('after-fork')

    const catalogs = harness.surface.visibleCatalogs()
    assert.equal(catalogs.length, 1, 'duplicate copies with matching digest must collapse to one')
    assert.notEqual(catalogs[0].seq, firstCopy.seq)
    assert.equal(harness.surface.visibleRetired().length, 1)
    assert.equal(harness.surface.visibleRetired()[0].surfaceOp.startSeq, firstCopy.seq)
    const names = dshSkillsFromMessages(harness.session.deriveMessages()).map((entry) => entry.name).sort()
    assert.deepEqual(names, ['dsh-alpha', 'dsh-beta'])
  } finally {
    resetPresetTransportConfig()
    resetMcpServerInstructions()
    resetSpawnedAgentSettingsForTest()
    await rm(fixture.root, { recursive: true, force: true })
  }
})

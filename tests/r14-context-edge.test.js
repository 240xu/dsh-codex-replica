import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerContext } from '../src/context.js'
import { resetPresetTransportConfig } from '../src/preset-config.js'
import { resetMcpServerInstructions } from '../src/mcp-state.js'
import { resetSpawnedAgentSettingsForTest } from '../src/multi-agent-runtime.js'

function makeHostSurface({ mode = 'normal' } = {}) {
  const events = []
  const eventBySeq = new Map()
  const nodes = []
  const appendCalls = []
  let nextSeq = 0
  const append = (type, data, options = {}) => {
    const surfaceOp = options.surfaceOp
    const isReplace = surfaceOp !== undefined && typeof surfaceOp === 'object'
      && surfaceOp.op === 'replace'
    const event = {
      type,
      seq: nextSeq++,
      data,
      ...(surfaceOp === undefined ? {} : { surfaceOp }),
      ...(options.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: options.sourceEventSeqs }),
    }
    appendCalls.push({
      type,
      seq: event.seq,
      surfaceOp,
      sourceEventSeqs: options.sourceEventSeqs,
    })
    if (mode === 'reject-all-replaces' && isReplace) throw new Error('replace rejected')
    if (mode === 'reject-catalog-replace' && isReplace
      && type === 'user/message' && data?.source?.kind === 'codex-skills') {
      throw new Error('catalog replace rejected')
    }
    if (isReplace) {
      const { startSeq, endSeq } = surfaceOp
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
      if (mode === 'ignore-catalog-replace' && type === 'user/message'
        && data?.source?.kind === 'codex-skills') {
        events.push(event)
        eventBySeq.set(event.seq, event)
        return event
      }
      nodes.splice(start, end - start + 1, event.seq)
    } else if (surfaceOp === 'append') {
      nodes.push(event.seq)
    }
    events.push(event)
    eventBySeq.set(event.seq, event)
    return event
  }
  const visibleNodes = () => [...nodes]
  const visibleEvents = () => nodes.map((seq) => eventBySeq.get(seq)).filter(Boolean)
  const visibleCatalogs = () => visibleEvents().filter((event) =>
    event.type === 'user/message'
    && event.data?.source?.kind === 'codex-skills'
    && Array.isArray(event.data.source.entries))
  const visibleRetired = () => visibleEvents().filter((event) =>
    event.type === 'developer/message'
    && event.data?.message?.source?.kind === 'codex-skills-retired')
  return {
    events,
    eventBySeq,
    append,
    appendCalls,
    visibleNodes,
    visibleEvents,
    visibleCatalogs,
    visibleRetired,
  }
}

function retiredCatalogMessage(label = 'retired') {
  return {
    id: label,
    role: 'developer',
    source: { kind: 'codex-skills-retired', form: 'retired' },
    content: [],
  }
}

async function writeSkill(root, name, description = name) {
  const dir = join(root, name)
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'SKILL.md')
  await writeFile(file, `---\nname: ${name}\ndescription: ${description}\n---\n\nBODY\n`)
  return file
}

async function makeFixture(prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const project = join(root, 'project')
  const codexHome = join(root, 'codex-home')
  await mkdir(join(project, '.git'), { recursive: true })
  await mkdir(codexHome, { recursive: true })
  const dshDir = join(project, 'dsh-skills')
  await mkdir(dshDir, { recursive: true })
  const files = {}
  for (const name of ['dsh-alpha', 'dsh-beta', 'dsh-gamma']) {
    files[name] = await writeSkill(dshDir, name)
  }
  return { root, project, codexHome, files }
}

function makeHarness({
  fixture,
  surface = makeHostSurface(),
  shape = 'array',
  skillNames = ['dsh-alpha'],
}) {
  const listeners = []
  let skills = [...skillNames]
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
              skills: skills.map((name) => ({
                name,
                description: `${name} description`,
                invocation: { modelInvocable: true, userInvocable: true },
                source: 'project-dsh',
                path: fixture.files[name],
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
  resetSpawnedAgentSettingsForTest()
  registerContext(ctx, state, {
    codexHome: fixture.codexHome,
    includeDshSkills: true,
    rawConfig: { codexHome: fixture.codexHome, environmentTimezone: 'UTC' },
    hookOptions: { enabled: false },
  })
  const provider = 'codex-replica'
  const session = {
    id: 'r14-edge-session',
    header: { cwd: fixture.project, origin: 'user', agentPreset: 'codex' },
    snapshotEvents: () => surface.events,
    eventAt: (seq) => surface.eventBySeq.get(seq),
    append: surface.append,
    requestHeader: () => ({ config: { provider, model: 'gpt-6.3-astra' } }),
  }
  if (shape !== 'absent') {
    session.surface = {
      get nodes() {
        return shape === 'set'
          ? new Set(surface.visibleNodes())
          : surface.visibleNodes()
      },
    }
  }
  const agent = {
    id: 'r14-edge-agent',
    model: { current: () => ({ provider, model: 'gpt-6.3-astra' }) },
    session,
  }
  const runStep = async ({ text = 'hi', extraMessages = [] } = {}) => {
    const prompt = {
      id: `user-${text}`,
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text }],
    }
    const result = await listeners[0](
      {
        agent,
        messages: [...extraMessages, prompt],
        signal: undefined,
        modelSelection: { provider, model: 'gpt-6.3-astra', reasoningEffort: 'medium' },
      },
      async () => ({ kind: 'enter', messages: [...extraMessages, prompt] }),
    )
    for (const message of result.messages) {
      surface.append('user/message', message, { surfaceOp: 'append' })
    }
    return result
  }
  return {
    session,
    agent,
    surface,
    runStep,
    setSkillNames(names) { skills = [...names] },
  }
}

async function cleanupFixture(fixture) {
  resetPresetTransportConfig()
  resetMcpServerInstructions()
  resetSpawnedAgentSettingsForTest()
  await rm(fixture.root, { recursive: true, force: true })
}

test('existing catalog in step messages replaces the visible session catalog without duplicates', async () => {
  const fixture = await makeFixture('r14-edge-existing-')
  try {
    const surface = makeHostSurface()
    const harness = makeHarness({ fixture, surface, skillNames: ['dsh-alpha'] })
    const first = await harness.runStep({ text: 'seed' })
    const oldCatalog = surface.visibleCatalogs()[0]
    assert.ok(oldCatalog)
    assert.match(oldCatalog.data.content[0].text, /dsh-alpha/)
    const existing = first.messages.find((message) => message.source?.kind === 'codex-skills')
    assert.ok(existing)

    harness.setSkillNames(['dsh-alpha', 'dsh-beta'])
    const second = await harness.runStep({ text: 'refresh', extraMessages: [existing] })
    const catalogs = surface.visibleCatalogs()
    assert.equal(catalogs.length, 1, 'existing-path refresh must leave exactly one visible catalog')
    assert.notEqual(catalogs[0].seq, oldCatalog.seq)
    assert.match(catalogs[0].data.content[0].text, /dsh-beta/)
    assert.equal(surface.visibleNodes().includes(oldCatalog.seq), false)
    assert.equal(second.messages.some((message) => message.source?.kind === 'codex-skills'), false)
  } finally {
    await cleanupFixture(fixture)
  }
})

test('existing catalog matching the effective digest replaces a stale visible catalog', async () => {
  const fixture = await makeFixture('r14-edge-existing-match-')
  try {
    const surface = makeHostSurface()
    const harness = makeHarness({ fixture, surface, skillNames: ['dsh-alpha'] })
    await harness.runStep({ text: 'seed' })
    const oldCatalog = surface.visibleCatalogs()[0]
    assert.ok(oldCatalog)

    const probe = makeHarness({
      fixture,
      surface: makeHostSurface(),
      skillNames: ['dsh-alpha', 'dsh-beta'],
    })
    const probeResult = await probe.runStep({ text: 'probe' })
    const existing = probeResult.messages.find((message) => message.source?.kind === 'codex-skills')
    assert.ok(existing)

    harness.setSkillNames(['dsh-alpha', 'dsh-beta'])
    const result = await harness.runStep({ text: 'refresh', extraMessages: [existing] })
    const catalogs = surface.visibleCatalogs()
    assert.equal(catalogs.length, 1, 'matching existing catalog must replace the stale visible catalog')
    assert.match(catalogs[0].data.content[0].text, /dsh-beta/)
    assert.equal(surface.visibleNodes().includes(oldCatalog.seq), false)
    assert.equal(result.messages.some((message) => message.source?.kind === 'codex-skills'), false)
  } finally {
    await cleanupFixture(fixture)
  }
})

test('Set-like surface.nodes ignores shadowed catalogs and never retires them', async () => {
  const fixture = await makeFixture('r14-edge-set-')
  try {
    const surface = makeHostSurface()
    const harness = makeHarness({ fixture, surface, shape: 'set', skillNames: ['dsh-alpha'] })
    await harness.runStep({ text: 'seed' })
    const alphaCatalog = surface.visibleCatalogs()[0]
    assert.ok(alphaCatalog)

    const probe = makeHarness({
      fixture,
      surface: makeHostSurface(),
      skillNames: ['dsh-alpha', 'dsh-beta'],
    })
    const probeResult = await probe.runStep({ text: 'probe' })
    const betaCatalogMessage = probeResult.messages.find((message) => message.source?.kind === 'codex-skills')
    assert.ok(betaCatalogMessage)
    const hiddenBeta = surface.append('user/message', betaCatalogMessage, { surfaceOp: 'append' })
    surface.append('developer/message', { message: retiredCatalogMessage('seed-retired-beta') }, {
      surfaceOp: { op: 'replace', startSeq: hiddenBeta.seq, endSeq: hiddenBeta.seq },
      sourceEventSeqs: [hiddenBeta.seq],
    })
    const retiredBefore = surface.visibleRetired().length
    assert.equal(retiredBefore, 1)
    const callCountBefore = surface.appendCalls.length

    harness.setSkillNames(['dsh-alpha', 'dsh-beta', 'dsh-gamma'])
    await harness.runStep({ text: 'refresh' })
    const catalogs = surface.visibleCatalogs()
    assert.equal(catalogs.length, 1)
    assert.match(catalogs[0].data.content[0].text, /dsh-gamma/)
    assert.equal(surface.visibleNodes().includes(alphaCatalog.seq), false)
    assert.equal(surface.visibleRetired().length, retiredBefore, 'shadowed catalog must not be retired again')
    assert.equal(
      surface.appendCalls.slice(callCountBefore).some((call) =>
        call.surfaceOp?.op === 'replace' && call.surfaceOp.startSeq === hiddenBeta.seq),
      false,
    )
  } finally {
    await cleanupFixture(fixture)
  }
})

test('absent surface.nodes folds shadowing markers instead of treating shadowed catalogs as visible', async () => {
  const fixture = await makeFixture('r14-edge-absent-')
  try {
    const surface = makeHostSurface()
    const harness = makeHarness({ fixture, surface, shape: 'absent', skillNames: ['dsh-alpha'] })
    assert.equal(harness.session.surface, undefined)
    await harness.runStep({ text: 'seed' })
    const alphaCatalog = surface.visibleCatalogs()[0]
    assert.ok(alphaCatalog)

    const probe = makeHarness({
      fixture,
      surface: makeHostSurface(),
      skillNames: ['dsh-alpha', 'dsh-beta'],
    })
    const probeResult = await probe.runStep({ text: 'probe' })
    const betaCatalogMessage = probeResult.messages.find((message) => message.source?.kind === 'codex-skills')
    assert.ok(betaCatalogMessage)
    const hiddenBeta = surface.append('user/message', betaCatalogMessage, { surfaceOp: 'append' })
    surface.append('developer/message', { message: retiredCatalogMessage('seed-retired-beta') }, {
      surfaceOp: { op: 'replace', startSeq: hiddenBeta.seq, endSeq: hiddenBeta.seq },
      sourceEventSeqs: [hiddenBeta.seq],
    })
    const callCountBefore = surface.appendCalls.length

    await harness.runStep({ text: 'same-skills' })
    const calls = surface.appendCalls.slice(callCountBefore)
    assert.equal(calls.some((call) => call.surfaceOp?.op === 'replace' || call.type === 'developer/message'), false)
    const catalogs = surface.visibleCatalogs()
    assert.equal(catalogs.length, 1, 'visible alpha catalog must remain the only catalog')
    assert.equal(catalogs[0].seq, alphaCatalog.seq)
    assert.equal(surface.visibleNodes().includes(hiddenBeta.seq), false)
  } finally {
    await cleanupFixture(fixture)
  }
})

test('rejected catalog replacement retires the old catalog before appending the refreshed one', async () => {
  const fixture = await makeFixture('r14-edge-reject-catalog-')
  try {
    const surface = makeHostSurface({ mode: 'reject-catalog-replace' })
    const harness = makeHarness({ fixture, surface, skillNames: ['dsh-alpha'] })
    await harness.runStep({ text: 'seed' })
    const oldCatalog = surface.visibleCatalogs()[0]
    assert.ok(oldCatalog)

    harness.setSkillNames(['dsh-alpha', 'dsh-beta'])
    const result = await harness.runStep({ text: 'refresh' })
    const catalogs = surface.visibleCatalogs()
    assert.equal(catalogs.length, 1, 'rejected replace fallback must not leave two visible catalogs')
    assert.match(catalogs[0].data.content[0].text, /dsh-beta/)
    assert.equal(surface.visibleNodes().includes(oldCatalog.seq), false)
    assert.equal(surface.visibleRetired().length, 1)
    assert.ok(result.messages.some((message) => message.source?.kind === 'codex-skills'))
  } finally {
    await cleanupFixture(fixture)
  }
})

test('rejected replacement and retirement fail safe without appending a duplicate catalog', async () => {
  const fixture = await makeFixture('r14-edge-reject-all-')
  try {
    const surface = makeHostSurface({ mode: 'reject-all-replaces' })
    const harness = makeHarness({ fixture, surface, skillNames: ['dsh-alpha'] })
    await harness.runStep({ text: 'seed' })
    const oldCatalog = surface.visibleCatalogs()[0]
    assert.ok(oldCatalog)

    harness.setSkillNames(['dsh-alpha', 'dsh-beta'])
    const result = await harness.runStep({ text: 'refresh' })
    const catalogs = surface.visibleCatalogs()
    assert.equal(catalogs.length, 1, 'fail-safe path must keep the previous catalog only')
    assert.equal(catalogs[0].seq, oldCatalog.seq)
    assert.equal(result.messages.some((message) => message.source?.kind === 'codex-skills'), false)
  } finally {
    await cleanupFixture(fixture)
  }
})

test('silently ignored catalog replacement is detected and falls back to retire plus append', async () => {
  const fixture = await makeFixture('r14-edge-silent-replace-')
  try {
    const surface = makeHostSurface({ mode: 'ignore-catalog-replace' })
    const harness = makeHarness({ fixture, surface, skillNames: ['dsh-alpha'] })
    await harness.runStep({ text: 'seed' })
    const oldCatalog = surface.visibleCatalogs()[0]
    assert.ok(oldCatalog)

    harness.setSkillNames(['dsh-alpha', 'dsh-beta'])
    const result = await harness.runStep({ text: 'refresh' })
    const catalogs = surface.visibleCatalogs()
    assert.equal(catalogs.length, 1)
    assert.match(catalogs[0].data.content[0].text, /dsh-beta/)
    assert.equal(surface.visibleNodes().includes(oldCatalog.seq), false)
    assert.ok(result.messages.some((message) => message.source?.kind === 'codex-skills'))
  } finally {
    await cleanupFixture(fixture)
  }
})

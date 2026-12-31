import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerContext } from '../src/context.js'
import { resetPresetTransportConfig } from '../src/preset-config.js'
import {
  resetMcpServerInstructions,
  setMcpServerInstructions,
} from '../src/mcp-state.js'
import {
  rememberSpawnedAgentSettings,
  resetSpawnedAgentSettingsForTest,
} from '../src/multi-agent-runtime.js'

async function writeSkill(root, name, description = name) {
  const dir = join(root, name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\nBODY\n`)
  return join(dir, 'SKILL.md')
}

function makeSurface() {
  const events = []
  const nodes = []
  let seq = 0
  const append = (type, data, options = {}) => {
    const event = {
      type,
      seq: ++seq,
      data,
      ...(options.surfaceOp === undefined ? {} : { surfaceOp: options.surfaceOp }),
      ...(options.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: options.sourceEventSeqs }),
    }
    if (options.surfaceOp === 'append') {
      nodes.push(event.seq)
    } else if (options.surfaceOp !== undefined && typeof options.surfaceOp === 'object') {
      const { startSeq, endSeq } = options.surfaceOp
      const startIndex = nodes.indexOf(startSeq)
      const endIndex = nodes.indexOf(endSeq)
      if (startIndex === -1 || endIndex === -1 || startIndex > endIndex) {
        throw new Error(`invalid replace range ${startSeq}..${endSeq}`)
      }
      const shadowed = nodes.slice(startIndex, endIndex + 1)
      const sources = new Set(options.sourceEventSeqs ?? [])
      for (const shadowedSeq of shadowed) {
        if (!sources.has(shadowedSeq)) throw new Error(`replace missing shadowed seq ${shadowedSeq}`)
      }
      nodes.splice(startIndex, endIndex - startIndex + 1, event.seq)
    } else if (options.surfaceOp !== undefined) {
      throw new Error('invalid surfaceOp')
    }
    events.push(event)
    return event
  }
  const visibleSkillsMessages = () => nodes
    .map((nodeSeq) => events.find((event) => event.seq === nodeSeq))
    .filter((event) => event?.type === 'user/message' && event.data?.source?.kind === 'codex-skills')
  return { events, nodes, append, visibleSkillsMessages }
}

function makeHarness({
  project,
  codexHome,
  surface = makeSurface(),
  header = {},
  registerOptions = {},
  skills = [],
  workingDirectory = { async ensure() { return project }, get() { return project }, host() { return undefined } },
  contextOverrides = {},
}) {
  const listeners = []
  const ctx = {
    on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
    workingDirectory,
    get(name) {
      if (name === 'skills') return { async snapshot() { return { complete: true, skills } } }
      if (name === 'workingDirectory') return workingDirectory
      return undefined
    },
    ...contextOverrides,
  }
  if (contextOverrides.get !== undefined) ctx.get = contextOverrides.get
  const state = {
    startInjected: new Set(),
    modes: new Map(),
    lastModes: new Map(),
    fingerprints: new Map(),
    snapshots: new Map(),
  }
  resetPresetTransportConfig()
  registerContext(ctx, state, { codexHome, ...registerOptions })
  const session = {
    id: header.sessionId ?? 'sess-r8-skills',
    header: { cwd: project, origin: 'user', agentPreset: 'codex', ...header },
    snapshotEvents: () => surface.events,
    surface: { nodes: surface.nodes },
    append: surface.append,
    requestHeader: () => ({ config: { provider: 'zhengnb', model: 'gpt-6.3-astra' } }),
  }
  const agent = {
    id: header.agentId ?? 'agent-r8-skills',
    model: { current: () => ({ provider: 'zhengnb', model: 'gpt-6.3-astra' }) },
    session,
  }
  const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }
  const runStep = async () => {
    const result = await listeners[0](
      {
        agent,
        modelSelection: { provider: 'zhengnb', model: 'gpt-6.3-astra' },
        messages: [],
        signal: undefined,
      },
      async () => ({ kind: 'enter', messages: [user] }),
    )
    for (const message of result.messages) {
      surface.append('user/message', message, { surfaceOp: 'append' })
    }
    return result
  }
  return { runStep, surface, session, agent }
}

test('stock-provider skills catalog replaces the visible catalog in place instead of appending duplicates', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-r8-skills-replace-'))
  const project = join(root, 'project')
  const codexHome = join(root, 'codex-home')
  try {
    await mkdir(join(project, '.git'), { recursive: true })
    await mkdir(join(codexHome, 'skills'), { recursive: true })
    await writeSkill(join(codexHome, 'skills'), 'alpha-skill')
    resetMcpServerInstructions()
    resetSpawnedAgentSettingsForTest()
    setMcpServerInstructions('srv', 'MCP v1')
    const harness = makeHarness({ project, codexHome, registerOptions: { includeDshSkills: false } })
    await harness.runStep()
    const first = harness.surface.visibleSkillsMessages()
    assert.equal(first.length, 1)
    assert.match(first[0].data.content[0].text, /alpha-skill/)
    assert.match(first[0].data.content[0].text, /MCP v1/)
    const firstSeq = first[0].seq

    await writeSkill(join(codexHome, 'skills'), 'beta-skill')
    setMcpServerInstructions('srv', 'MCP v2')
    await harness.runStep()
    const second = harness.surface.visibleSkillsMessages()
    assert.equal(second.length, 1, 'replacement must shadow the old catalog instead of appending a duplicate')
    assert.notEqual(second[0].seq, firstSeq)
    const replacement = harness.surface.events.find((event) => event.seq === second[0].seq)
    assert.deepEqual(replacement.surfaceOp, { op: 'replace', startSeq: firstSeq, endSeq: firstSeq })
    assert.ok(replacement.sourceEventSeqs.includes(firstSeq))
    assert.doesNotMatch(second[0].data.content[0].text, /MCP v1/)
    assert.match(second[0].data.content[0].text, /MCP v2/)
    assert.match(second[0].data.content[0].text, /alpha-skill/)
    assert.match(second[0].data.content[0].text, /beta-skill/)
    assert.equal(harness.surface.nodes.includes(firstSeq), false)
    assert.ok(harness.surface.nodes.includes(second[0].seq))

    const catalogEvents = () => harness.surface.events
      .filter((event) => event.data?.source?.kind === 'codex-skills').length
    const catalogEventsAfterReplace = catalogEvents()
    await harness.runStep()
    assert.equal(harness.surface.visibleSkillsMessages().length, 1)
    assert.equal(catalogEvents(), catalogEventsAfterReplace, 'unchanged digest must not refresh again')
  } finally {
    resetPresetTransportConfig()
    resetMcpServerInstructions()
    resetSpawnedAgentSettingsForTest()
    await rm(root, { recursive: true, force: true })
  }
})

test('stock-provider skills catalog clears stale MCP/skills instructions when all content disappears', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-r8-skills-clear-'))
  const project = join(root, 'project')
  const codexHome = join(root, 'codex-home')
  try {
    await mkdir(join(project, '.git'), { recursive: true })
    await mkdir(join(codexHome, 'skills'), { recursive: true })
    await writeSkill(join(codexHome, 'skills'), 'temp-skill')
    resetMcpServerInstructions()
    resetSpawnedAgentSettingsForTest()
    setMcpServerInstructions('srv', 'MCP v1')
    const harness = makeHarness({ project, codexHome, registerOptions: { includeDshSkills: false } })
    await harness.runStep()
    const first = harness.surface.visibleSkillsMessages()
    assert.equal(first.length, 1)
    const firstSeq = first[0].seq
    assert.match(first[0].data.content[0].text, /temp-skill/)
    assert.match(first[0].data.content[0].text, /MCP v1/)

    resetMcpServerInstructions()
    await rm(join(codexHome, 'skills', 'temp-skill'), { recursive: true, force: true })
    await harness.runStep()
    const second = harness.surface.visibleSkillsMessages()
    assert.equal(second.length, 1)
    assert.notEqual(second[0].seq, firstSeq)
    const replacement = harness.surface.events.find((event) => event.seq === second[0].seq)
    assert.deepEqual(replacement.surfaceOp, { op: 'replace', startSeq: firstSeq, endSeq: firstSeq })
    const text = second[0].data.content[0].text
    assert.doesNotMatch(text, /MCP v1/)
    assert.doesNotMatch(text, /mcp_server_instructions/)
    assert.doesNotMatch(text, /temp-skill/)
    assert.match(text, /no skills are available/i)

    const catalogEvents = () => harness.surface.events
      .filter((event) => event.data?.source?.kind === 'codex-skills').length
    const catalogEventsAfterClear = catalogEvents()
    await harness.runStep()
    assert.equal(harness.surface.visibleSkillsMessages().length, 1)
    assert.equal(catalogEvents(), catalogEventsAfterClear, 'cleared digest must stay stable across steps')
  } finally {
    resetPresetTransportConfig()
    resetMcpServerInstructions()
    resetSpawnedAgentSettingsForTest()
    await rm(root, { recursive: true, force: true })
  }
})

test('stock-provider subagent role includeInstructions:false suppresses skills but keeps MCP instructions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-r8-role-suppress-'))
  const project = join(root, 'project')
  const codexHome = join(root, 'codex-home')
  try {
    await mkdir(join(project, '.git'), { recursive: true })
    await mkdir(join(codexHome, 'skills'), { recursive: true })
    await writeSkill(join(codexHome, 'skills'), 'host-visible')
    const dshFile = await writeSkill(project, 'dsh-visible')
    const childId = 'child-role-suppress'
    rememberSpawnedAgentSettings([childId], {
      roleName: 'worker',
      skills: { includeInstructions: false, disabledNames: ['dsh-visible'] },
    })
    resetMcpServerInstructions()
    setMcpServerInstructions('keep-srv', 'Keep MCP instructions.')
    const skills = [{
      name: 'dsh-visible',
      description: 'DSH',
      invocation: { modelInvocable: true },
      filePath: dshFile,
      content: 'BODY',
    }]
    const harness = makeHarness({
      project,
      codexHome,
      header: { sessionId: childId, origin: 'subagent', delegationDepth: 1 },
      registerOptions: { includeDshSkills: true },
      skills,
    })
    await harness.runStep()
    const withMcp = harness.surface.visibleSkillsMessages()
    assert.equal(withMcp.length, 1)
    const text = withMcp[0].data.content[0].text
    assert.match(text, /mcp_server_instructions/)
    assert.match(text, /Keep MCP instructions\./)
    assert.doesNotMatch(text, /skills_instructions/)
    assert.doesNotMatch(text, /host-visible/)
    assert.doesNotMatch(text, /dsh-visible/)
    assert.doesNotMatch(text, /codex_skills_catalog/)

    resetMcpServerInstructions()
    const childId2 = 'child-role-suppress-no-mcp'
    rememberSpawnedAgentSettings([childId2], {
      roleName: 'worker',
      skills: { includeInstructions: false },
    })
    const harness2 = makeHarness({
      project,
      codexHome,
      header: { sessionId: childId2, origin: 'subagent', delegationDepth: 2 },
      registerOptions: { includeDshSkills: true },
      skills,
    })
    const result = await harness2.runStep()
    assert.equal(result.messages.some((message) => message.source?.kind === 'codex-skills'), false)
    assert.equal(harness2.surface.visibleSkillsMessages().length, 0)
  } finally {
    resetPresetTransportConfig()
    resetMcpServerInstructions()
    resetSpawnedAgentSettingsForTest()
    await rm(root, { recursive: true, force: true })
  }
})

test('stock-provider subagent role disabledNames disabledPaths and bundledEnabled filter the skills catalog', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-r8-role-filter-'))
  const project = join(root, 'project')
  const codexHome = join(root, 'codex-home')
  try {
    await mkdir(join(project, '.git'), { recursive: true })
    await mkdir(join(codexHome, 'skills'), { recursive: true })
    await writeSkill(join(codexHome, 'skills'), 'host-keep')
    const hostDropFile = await writeSkill(join(codexHome, 'skills'), 'host-drop')
    const systemRoot = join(codexHome, 'skills', '.system')
    await mkdir(systemRoot, { recursive: true })
    await writeSkill(systemRoot, 'sys-drop')
    const dshDropFile = await writeSkill(project, 'dsh-drop')
    const childId = 'child-role-filter'
    rememberSpawnedAgentSettings([childId], {
      roleName: 'worker',
      skills: {
        disabledNames: ['dsh-drop'],
        disabledPaths: [hostDropFile],
        bundledEnabled: false,
      },
    })
    resetMcpServerInstructions()
    const skills = [{
      name: 'dsh-drop',
      description: 'DSH drop',
      invocation: { modelInvocable: true },
      filePath: dshDropFile,
      content: 'BODY',
    }]
    const normalHarness = makeHarness({
      project,
      codexHome,
      header: { sessionId: 'child-role-normal', origin: 'subagent', delegationDepth: 1 },
      registerOptions: { includeDshSkills: true },
      skills,
    })
    await normalHarness.runStep()
    const normalText = normalHarness.surface.visibleSkillsMessages()[0]?.data.content[0].text ?? ''
    assert.match(normalText, /host-keep/)
    assert.match(normalText, /host-drop/)
    assert.match(normalText, /dsh-drop/)
    assert.match(normalText, /sys-drop/)

    const harness = makeHarness({
      project,
      codexHome,
      header: { sessionId: childId, origin: 'subagent', delegationDepth: 1 },
      registerOptions: { includeDshSkills: true },
      skills,
    })
    await harness.runStep()
    const filtered = harness.surface.visibleSkillsMessages()
    assert.equal(filtered.length, 1)
    const text = filtered[0].data.content[0].text
    assert.match(text, /skills_instructions/)
    assert.match(text, /host-keep/)
    assert.doesNotMatch(text, /host-drop/)
    assert.doesNotMatch(text, /dsh-drop/)
    assert.doesNotMatch(text, /sys-drop/)
  } finally {
    resetPresetTransportConfig()
    resetMcpServerInstructions()
    resetSpawnedAgentSettingsForTest()
    await rm(root, { recursive: true, force: true })
  }
})

test('stock-provider skills instructions do not fall back to process.cwd when no cwd is available', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-r8-skills-nocwd-'))
  const project = join(root, 'server-cwd-project')
  const codexHome = join(root, 'codex-home')
  const previousCwd = process.cwd()
  try {
    await mkdir(join(project, '.git'), { recursive: true })
    await writeSkill(join(project, '.codex', 'skills'), 'server-cwd-skill')
    await mkdir(codexHome, { recursive: true })
    resetMcpServerInstructions()
    resetSpawnedAgentSettingsForTest()
    process.chdir(project)
    const harness = makeHarness({
      project,
      codexHome,
      workingDirectory: undefined,
      contextOverrides: {
        workingDirectory: undefined,
        get(name) {
          if (name === 'skills') return { async snapshot() { return { complete: true, skills: [] } } }
          return undefined
        },
      },
      header: { cwd: undefined, origin: 'user', agentPreset: 'codex' },
      registerOptions: { includeDshSkills: true },
    })
    await harness.runStep()
    const catalogs = harness.surface.visibleSkillsMessages()
    assert.equal(catalogs.length, 1)
    assert.doesNotMatch(catalogs[0].data.content[0].text, /server-cwd-skill/)
  } finally {
    process.chdir(previousCwd)
    resetPresetTransportConfig()
    resetMcpServerInstructions()
    resetSpawnedAgentSettingsForTest()
    await rm(root, { recursive: true, force: true })
  }
})

test('stock-provider skills instructions resolve workingDirectory exposed only as a context property', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-r8-skills-wdprop-'))
  const headerProject = join(root, 'header-project')
  const activeProject = join(root, 'active-project')
  const codexHome = join(root, 'codex-home')
  try {
    await mkdir(join(headerProject, '.git'), { recursive: true })
    await mkdir(join(activeProject, '.git'), { recursive: true })
    await writeSkill(join(headerProject, '.codex', 'skills'), 'header-skill')
    await writeSkill(join(activeProject, '.codex', 'skills'), 'active-skill')
    await mkdir(codexHome, { recursive: true })
    resetMcpServerInstructions()
    resetSpawnedAgentSettingsForTest()
    const workingDirectory = {
      async ensure() { return activeProject },
      get() { return activeProject },
      host() { return undefined },
    }
    const harness = makeHarness({
      project: headerProject,
      codexHome,
      header: { cwd: headerProject, origin: 'user', agentPreset: 'codex' },
      registerOptions: { includeDshSkills: true },
      contextOverrides: {
        workingDirectory,
        get(name) {
          if (name === 'skills') return { async snapshot() { return { complete: true, skills: [] } } }
          return undefined
        },
      },
    })
    await harness.runStep()
    const catalogs = harness.surface.visibleSkillsMessages()
    assert.equal(catalogs.length, 1)
    const text = catalogs[0].data.content[0].text
    assert.match(text, /active-skill/)
    assert.doesNotMatch(text, /header-skill/)
  } finally {
    resetPresetTransportConfig()
    resetMcpServerInstructions()
    resetSpawnedAgentSettingsForTest()
    await rm(root, { recursive: true, force: true })
  }
})

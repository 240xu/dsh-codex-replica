import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveTranscriptPath } from '../src/hooks.js'
import { forgetShadowTranscript } from '../src/hook-rollout.js'
import { applyCodexTransportDefaults, buildResponsesRequest } from '../src/responses-transport.js'
import { resetPresetTransportConfig, setPresetTransportConfig } from '../src/preset-config.js'
import { ensureCodexSystemSkills } from '../src/system-skills.js'
import { isolatedTestEnv } from './helpers/isolated-env.js'

const MODEL = 'gpt-6.3-astra'
const GOLDEN_MODE = '<multi_agent_mode>Any earlier instruction enabling proactive multi-agent delegation no longer applies. Do not spawn sub-agents unless the user or applicable AGENTS.md/skill instructions explicitly ask for sub-agents, delegation, or parallel agent work.</multi_agent_mode>'

function makeCtx(session) {
  return {
    get(name) {
      if (name === 'sessions') return { get: () => session }
      if (name === 'workingDirectory') return { async ensure() { return session.header.cwd } }
      return undefined
    },
  }
}

function makeSession(id, cwd, header = {}) {
  return {
    id,
    header: { id, cwd, origin: 'user', model: MODEL, ...header },
    requestHeader: () => ({ config: { provider: 'openai-codex', model: MODEL } }),
    requestContext: () => ({ provider: 'openai-codex', model: MODEL }),
    snapshotEvents: () => [],
  }
}

function contentTexts(items) {
  return items.flatMap((item) => (Array.isArray(item.content) ? item.content : []))
    .map((part) => String(part?.text ?? ''))
}

function modeTexts(texts) {
  return texts.filter((text) => text.includes('<multi_agent_mode>'))
}

function roleTexts(texts) {
  return texts.filter((text) => text.includes('<multi_agent_role>'))
}

function mainRequestTexts({ catalog, sessionFlagsToml, codexHome, header = {} }) {
  const config = {
    ...applyCodexTransportDefaults({}),
    skillsInstructions: false,
    codexHome,
    env: {},
    ...(catalog === undefined ? {} : { modelCatalogJson: catalog }),
    ...(sessionFlagsToml === undefined ? {} : { sessionFlagsToml }),
    ...(Object.keys(header).length === 0 ? {} : { __sessionHeader: header }),
  }
  const body = buildResponsesRequest({
    model: MODEL,
    system: 'BASE\n\nFilesystem sandboxing defines which files can be read or written.',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
  }, config)
  return contentTexts(body.input)
}

async function transcriptTexts(ctx, sessionId, session, options) {
  const transcriptPath = await resolveTranscriptPath(ctx, sessionId, {
    session,
    cwd: session.header.cwd,
    model: MODEL,
    policy: { mode: 'read-only', workspaceRoot: session.header.cwd, approval: 'ask' },
    environmentTimezone: 'UTC',
    hookOutputDir: join(session.header.cwd, 'hook-outputs'),
    ...options,
  })
  assert.equal(typeof transcriptPath, 'string')
  const lines = (await readFile(transcriptPath, 'utf8')).trim().split('\n').filter(Boolean)
  const items = lines
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.type === 'response_item' && entry.payload?.type === 'message')
    .map((entry) => entry.payload)
  return contentTexts(items)
}

test('resolveTranscriptPath reads session flag mode hints from options.transportConfig', async () => {
  const dir = await mkdtemp(join(isolatedTestEnv.temp, 'shadow-flags-transport-'))
  const codexHome = await mkdtemp(join(isolatedTestEnv.temp, 'shadow-flags-transport-home-'))
  const catalog = {
    models: [{
      slug: MODEL,
      model_messages: { multi_agent: { mode: { hint_text: 'CATALOG MODE HINT' } } },
    }],
  }
  const flags = '[features.multi_agent_v2]\nmulti_agent_mode_hint_text = "FLAG MODE HINT"\n'
  const sessionId = 'shadow-flags-transport'
  const session = makeSession(sessionId, dir)
  const hookOutputDir = join(dir, 'hook-outputs')
  try {
    assert.deepEqual(modeTexts(mainRequestTexts({ catalog, sessionFlagsToml: flags, codexHome })), [
      '<multi_agent_mode>FLAG MODE HINT</multi_agent_mode>',
    ])
    const texts = await transcriptTexts(makeCtx(session), sessionId, session, {
      codexHome,
      modelCatalogJson: catalog,
      transportConfig: { sessionFlagsToml: flags },
    })
    assert.deepEqual(modeTexts(texts), ['<multi_agent_mode>FLAG MODE HINT</multi_agent_mode>'])
  } finally {
    forgetShadowTranscript(sessionId, { hookOutputDir })
  }
})

test('resolveTranscriptPath applies preset explicit empty mode and role hints without empty role tags', async (t) => {
  t.after(resetPresetTransportConfig)
  const dir = await mkdtemp(join(isolatedTestEnv.temp, 'shadow-flags-preset-'))
  const codexHome = await mkdtemp(join(isolatedTestEnv.temp, 'shadow-flags-preset-home-'))
  const catalog = {
    models: [{
      slug: MODEL,
      model_messages: { multi_agent: { mode: { hint_text: 'CATALOG MODE HINT' } } },
    }],
  }
  const flags = [
    '[features.multi_agent_v2]',
    'multi_agent_mode_hint_text = ""',
    'root_agent_usage_hint_text = ""',
    'subagent_usage_hint_text = ""',
    '',
  ].join('\n')
  setPresetTransportConfig({ codexHome, modelCatalogJson: catalog, sessionFlagsToml: flags, env: {} })
  const rootId = 'shadow-flags-root'
  const childId = 'shadow-flags-child'
  const root = makeSession(rootId, dir)
  const child = makeSession(childId, dir, { origin: 'subagent', parentSession: rootId })
  const hookOutputDir = join(dir, 'hook-outputs')
  try {
    assert.deepEqual(modeTexts(mainRequestTexts({ catalog, sessionFlagsToml: flags, codexHome })), [])
    assert.deepEqual(roleTexts(mainRequestTexts({ catalog, sessionFlagsToml: flags, codexHome })), [])
    assert.deepEqual(modeTexts(mainRequestTexts({
      catalog,
      sessionFlagsToml: flags,
      codexHome,
      header: { origin: 'subagent', parentSession: rootId },
    })), [])
    assert.deepEqual(roleTexts(mainRequestTexts({
      catalog,
      sessionFlagsToml: flags,
      codexHome,
      header: { origin: 'subagent', parentSession: rootId },
    })), [])

    const rootTexts = await transcriptTexts(makeCtx(root), rootId, root, {})
    assert.deepEqual(modeTexts(rootTexts), [])
    assert.deepEqual(roleTexts(rootTexts), [])

    const childTexts = await transcriptTexts(makeCtx(child), childId, child, {})
    assert.deepEqual(modeTexts(childTexts), [])
    assert.deepEqual(roleTexts(childTexts), [])
  } finally {
    forgetShadowTranscript(rootId, { hookOutputDir })
    forgetShadowTranscript(childId, { hookOutputDir })
  }
})

test('shadow transcript keeps the built-in golden role and mode without flag hints', async () => {
  const dir = await mkdtemp(join(isolatedTestEnv.temp, 'shadow-flags-golden-'))
  const codexHome = await mkdtemp(join(isolatedTestEnv.temp, 'shadow-flags-golden-home-'))
  const sessionId = 'shadow-flags-golden'
  const session = makeSession(sessionId, dir)
  const hookOutputDir = join(dir, 'hook-outputs')
  try {
    const texts = await transcriptTexts(makeCtx(session), sessionId, session, { codexHome })
    assert.deepEqual(modeTexts(texts), [GOLDEN_MODE])
    const roles = roleTexts(texts)
    assert.equal(roles.length, 1)
    assert.match(roles[0], /^<multi_agent_role>You are `\/root`, the primary agent in a team of agents/)
  } finally {
    forgetShadowTranscript(sessionId, { hookOutputDir })
  }
})

test('shadow honors captured project trust', async (t) => {
  t.after(resetPresetTransportConfig)
  const root = await mkdtemp(join(isolatedTestEnv.temp, 'shadow-trust-'))
  const project = join(root, 'project')
  const codexHome = join(root, 'codex-home')
  const hookOutputDir = join(root, 'hook-outputs')
  await mkdir(join(project, '.git'), { recursive: true })
  await mkdir(join(project, '.codex'), { recursive: true })
  await mkdir(codexHome, { recursive: true })
  await writeFile(join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
  // Trusted project config disables the bundled system skills.
  await writeFile(join(project, '.codex', 'config.toml'), '[skills.bundled]\nenabled = false\n', 'utf8')
  ensureCodexSystemSkills({ codexHome })

  const sessionIds = []
  t.after(() => {
    for (const sessionId of sessionIds) forgetShadowTranscript(sessionId, { hookOutputDir })
  })
  const events = [
    { seq: 0, time: 1000, type: 'turn/start', data: { turn: 1 } },
    {
      seq: 1,
      time: 1100,
      type: 'user/message',
      data: {
        id: 'shadow-trust-user',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'go' }],
      },
    },
    { seq: 2, time: 1200, type: 'compaction/start', data: {} },
    { seq: 3, time: 1300, type: 'compaction/end', data: {} },
  ]

  const mainRequestHasSkill = (trustProject) => {
    const body = buildResponsesRequest({
      model: MODEL,
      system: 'BASE\n\nFilesystem sandboxing defines which files can be read or written.',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
    }, {
      ...applyCodexTransportDefaults({}),
      skillsInstructions: true,
      codexHome,
      env: {},
      __cwd: project,
      hooksTrustProject: trustProject,
    })
    return contentTexts(body.input).some((text) => text.includes('- skill-creator'))
  }

  const readShadowSkill = async ({ sessionId, options = {}, fresh = true }) => {
    if (!sessionIds.includes(sessionId)) sessionIds.push(sessionId)
    if (fresh) forgetShadowTranscript(sessionId, { hookOutputDir })
    const session = makeSession(sessionId, project)
    session.snapshotEvents = () => events
    const transcriptPath = await resolveTranscriptPath(makeCtx(session), sessionId, {
      session,
      cwd: project,
      model: MODEL,
      policy: { mode: 'read-only', workspaceRoot: project, approval: 'ask' },
      environmentTimezone: 'UTC',
      hookOutputDir,
      codexHome,
      env: {},
      ...options,
    })
    const entries = (await readFile(transcriptPath, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
    const initialHasSkill = contentTexts(
      entries
        .filter((entry) => entry.type === 'response_item' && entry.payload?.type === 'message')
        .map((entry) => entry.payload),
    ).some((text) => text.includes('- skill-creator'))
    const compactedEntries = entries.filter((entry) => entry.type === 'compacted')
    const replacementHasSkill = compactedEntries.some((entry) =>
      contentTexts(entry.payload?.replacement_history ?? []).some((text) => text.includes('- skill-creator')))
    return { initialHasSkill, replacementHasSkill, compactedEntries: compactedEntries.length }
  }

  const assertShadowMatchesMain = async ({ sessionId, options = {}, preset, mainTrust, expectedHasSkill, fresh = true, label }) => {
    setPresetTransportConfig({ hooksTrustProject: preset })
    const shadow = await readShadowSkill({ sessionId, options, fresh })
    const mainHasSkill = mainRequestHasSkill(mainTrust)
    assert.equal(mainHasSkill, expectedHasSkill, `${label}: main request skill visibility`)
    assert.equal(shadow.initialHasSkill, mainHasSkill, `${label}: shadow initial skills must match main request`)
    assert.ok(shadow.compactedEntries > 0, `${label}: shadow transcript must include compaction replacement`)
    assert.equal(shadow.replacementHasSkill, mainHasSkill, `${label}: shadow rebuilt instructions must match main request`)
    return shadow
  }

  // A trusted project can disable bundled skills: both main and shadow omit them.
  await assertShadowMatchesMain({
    sessionId: 'shadow-trust-preset-true',
    preset: true,
    mainTrust: true,
    expectedHasSkill: false,
    label: 'preset fallback true',
  })
  await assertShadowMatchesMain({
    sessionId: 'shadow-trust-preset-false',
    preset: false,
    mainTrust: false,
    expectedHasSkill: true,
    label: 'preset fallback false',
  })

  // Captured transport snapshot wins over an opposing preset.
  await assertShadowMatchesMain({
    sessionId: 'shadow-trust-captured-true',
    preset: false,
    options: { transportConfig: { hooksTrustProject: true } },
    mainTrust: true,
    expectedHasSkill: false,
    label: 'captured true vs preset false',
  })
  await assertShadowMatchesMain({
    sessionId: 'shadow-trust-captured-false',
    preset: true,
    options: { rawConfig: { hooksTrustProject: false } },
    mainTrust: false,
    expectedHasSkill: true,
    label: 'captured false rawConfig vs preset true',
  })

  // Rebuilding the shadow after a preset change keeps the captured bool.
  await assertShadowMatchesMain({
    sessionId: 'shadow-trust-rebuild-true',
    preset: true,
    options: { transportConfig: { hooksTrustProject: true } },
    mainTrust: true,
    expectedHasSkill: false,
    label: 'captured true before preset switch',
  })
  await assertShadowMatchesMain({
    sessionId: 'shadow-trust-rebuild-true',
    preset: false,
    options: { transportConfig: { hooksTrustProject: true } },
    mainTrust: true,
    expectedHasSkill: false,
    fresh: false,
    label: 'captured true after preset switch',
  })
  await assertShadowMatchesMain({
    sessionId: 'shadow-trust-rebuild-false',
    preset: false,
    options: { transportConfig: { hooksTrustProject: false } },
    mainTrust: false,
    expectedHasSkill: true,
    label: 'captured false before preset switch',
  })
  await assertShadowMatchesMain({
    sessionId: 'shadow-trust-rebuild-false',
    preset: true,
    options: { transportConfig: { hooksTrustProject: false } },
    mainTrust: false,
    expectedHasSkill: true,
    fresh: false,
    label: 'captured false after preset switch',
  })

  // Explicit trustProject is preserved in both directions, including explicit false.
  await assertShadowMatchesMain({
    sessionId: 'shadow-trust-explicit-false',
    preset: true,
    options: { trustProject: false, transportConfig: { hooksTrustProject: true } },
    mainTrust: false,
    expectedHasSkill: true,
    label: 'explicit false',
  })
  await assertShadowMatchesMain({
    sessionId: 'shadow-trust-explicit-true',
    preset: false,
    options: { trustProject: true, transportConfig: { hooksTrustProject: false } },
    mainTrust: true,
    expectedHasSkill: false,
    label: 'explicit true',
  })
})

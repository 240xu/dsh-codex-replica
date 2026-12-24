import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { registerHooks, resolveTranscriptPath } from '../src/hooks.js'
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

test('shadow honors custom requirements path, layers and captured snapshot', async (t) => {
  t.after(resetPresetTransportConfig)
  const root = await mkdtemp(join(isolatedTestEnv.temp, 'shadow-requirements-'))
  const project = join(root, 'project')
  const codexHome = join(root, 'codex-home')
  const hookOutputDir = join(root, 'hook-outputs')
  const marketplace = join(root, 'marketplace')
  const otherMarketplace = join(root, 'other-marketplace')
  await mkdir(join(project, '.git'), { recursive: true })
  await mkdir(join(codexHome, 'plugins', 'cache', 'local', 'demo', 'local', '.codex-plugin'), { recursive: true })
  await mkdir(join(codexHome, 'plugins', 'cache', 'local', 'demo', 'local', 'skills', 'req-skill'), { recursive: true })
  await mkdir(marketplace, { recursive: true })
  await mkdir(otherMarketplace, { recursive: true })
  await writeFile(join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
  const pluginRoot = join(codexHome, 'plugins', 'cache', 'local', 'demo', 'local')
  await writeFile(join(pluginRoot, '.codex-plugin', 'plugin.json'), JSON.stringify({
    name: 'demo',
    version: '1.0.0',
    skills: ['./skills'],
  }), 'utf8')
  await writeFile(join(pluginRoot, 'skills', 'req-skill', 'SKILL.md'), [
    '---',
    'name: req-skill',
    'description: Requirement skill',
    '---',
    '',
    '# req-skill',
    '',
  ].join('\n'), 'utf8')
  await writeFile(join(codexHome, 'config.toml'), [
    '[skills.bundled]',
    'enabled = false',
    '',
    '[plugins."demo@local"]',
    'enabled = true',
    '',
    '[marketplaces.local]',
    'source_type = "local"',
    `source = ${JSON.stringify(marketplace)}`,
    '',
  ].join('\n'), 'utf8')
  const restrictedRequirements = (allowedPath) => [
    '[marketplaces]',
    'restrict_to_allowed_sources = true',
    '',
    '[marketplaces.allowed_sources.only]',
    'source = "local"',
    `path = ${JSON.stringify(allowedPath)}`,
    '',
  ].join('\n')
  const denyPath = join(root, 'requirements-deny.toml')
  const allowPath = join(root, 'requirements-allow.toml')
  await writeFile(denyPath, restrictedRequirements(otherMarketplace), 'utf8')
  await writeFile(allowPath, restrictedRequirements(marketplace), 'utf8')
  const allowLayer = { source: 'system', text: restrictedRequirements(marketplace) }
  const denyLayer = { source: 'system', text: restrictedRequirements(otherMarketplace) }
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
        id: 'shadow-requirements-user',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'go' }],
      },
    },
    { seq: 2, time: 1200, type: 'compaction/start', data: {} },
    { seq: 3, time: 1300, type: 'compaction/end', data: {} },
  ]
  const hasRequirementSkill = (texts) => texts.some((text) => text.includes('- demo:req-skill'))
  const mainHasSkill = ({ requirementsPath, requirementsLayers } = {}) => {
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
      hooksTrustProject: false,
      ...(requirementsPath === undefined ? {} : { requirementsPath }),
      ...(requirementsLayers === undefined ? {} : { requirementsLayers }),
    })
    return hasRequirementSkill(contentTexts(body.input))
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
    ).some((text) => text.includes('- demo:req-skill'))
    const compactedEntries = entries.filter((entry) => entry.type === 'compacted')
    const replacementHasSkill = compactedEntries.some((entry) =>
      contentTexts(entry.payload?.replacement_history ?? []).some((text) => text.includes('- demo:req-skill')))
    return { initialHasSkill, replacementHasSkill, compactedEntries: compactedEntries.length }
  }
  const assertPolicy = async ({ sessionId, preset, options = {}, required, expectedHasSkill, fresh = true, label }) => {
    setPresetTransportConfig({ ...(preset ?? {}) })
    const shadow = await readShadowSkill({ sessionId, options, fresh })
    const main = mainHasSkill(required)
    assert.equal(main, expectedHasSkill, `${label}: main request skill visibility`)
    assert.equal(shadow.initialHasSkill, main, `${label}: shadow initial skills must match main request`)
    assert.ok(shadow.compactedEntries > 0, `${label}: shadow transcript must include compaction replacement`)
    assert.equal(shadow.replacementHasSkill, main, `${label}: shadow rebuilt instructions must match main request`)
    const hits = Number(!shadow.initialHasSkill && !shadow.replacementHasSkill)
    assert.equal(hits, expectedHasSkill ? 0 : 1, `${label}: requirement policy hits`)
    return shadow
  }

  // Preset fallback uses the custom requirements path for initial and rebuilt shadows.
  await assertPolicy({
    sessionId: 'shadow-req-preset-deny',
    preset: { requirementsPath: denyPath },
    required: { requirementsPath: denyPath },
    expectedHasSkill: false,
    label: 'preset requirementsPath hides skill',
  })
  await assertPolicy({
    sessionId: 'shadow-req-preset-allow',
    preset: { requirementsPath: allowPath },
    required: { requirementsPath: allowPath },
    expectedHasSkill: true,
    label: 'preset requirementsPath allows skill',
  })
  await assertPolicy({
    sessionId: 'shadow-req-preset-layers-deny',
    preset: { requirementsLayers: [denyLayer] },
    required: { requirementsLayers: [denyLayer] },
    expectedHasSkill: false,
    label: 'preset requirementsLayers fallback hides skill',
  })

  // Explicit requirementsLayers wins over path, including an explicit empty stack.
  await assertPolicy({
    sessionId: 'shadow-req-empty-layers',
    preset: { requirementsPath: denyPath },
    options: { requirementsLayers: [] },
    required: { requirementsLayers: [] },
    expectedHasSkill: true,
    label: 'explicit empty layers win over path',
  })
  await assertPolicy({
    sessionId: 'shadow-req-layer-allow',
    preset: { requirementsPath: denyPath },
    options: { requirementsLayers: [allowLayer] },
    required: { requirementsLayers: [allowLayer] },
    expectedHasSkill: true,
    label: 'explicit allow layer wins over deny path',
  })
  await assertPolicy({
    sessionId: 'shadow-req-layer-deny',
    preset: { requirementsPath: allowPath },
    options: { requirementsLayers: [denyLayer] },
    required: { requirementsLayers: [denyLayer] },
    expectedHasSkill: false,
    label: 'explicit deny layer wins over allow path',
  })
  await assertPolicy({
    sessionId: 'shadow-req-empty-layers-over-captured-path',
    preset: { requirementsPath: allowPath },
    options: { transportConfig: { requirementsPath: denyPath }, requirementsLayers: [] },
    required: { requirementsLayers: [] },
    expectedHasSkill: true,
    label: 'explicit empty layers win over captured path',
  })
  await assertPolicy({
    sessionId: 'shadow-req-explicit-path-over-preset-layers',
    preset: { requirementsLayers: [allowLayer] },
    options: { requirementsPath: denyPath },
    required: { requirementsPath: denyPath },
    expectedHasSkill: false,
    label: 'explicit path ignores opposing preset layers',
  })

  // Captured transportConfig/rawConfig snapshots win over opposing presets.
  await assertPolicy({
    sessionId: 'shadow-req-captured-transport-deny',
    preset: { requirementsPath: allowPath },
    options: { transportConfig: { requirementsPath: denyPath } },
    required: { requirementsPath: denyPath },
    expectedHasSkill: false,
    label: 'captured transportConfig deny vs preset allow',
  })
  await assertPolicy({
    sessionId: 'shadow-req-captured-raw-allow',
    preset: { requirementsPath: denyPath },
    options: { rawConfig: { requirementsPath: allowPath } },
    required: { requirementsPath: allowPath },
    expectedHasSkill: true,
    label: 'captured rawConfig allow vs preset deny',
  })

  // A captured snapshot without requirements fields must not read a later
  // global preset's requirements path.
  await assertPolicy({
    sessionId: 'shadow-req-captured-no-requirements',
    preset: { requirementsPath: denyPath },
    options: { transportConfig: { codexHome, env: {} } },
    required: {},
    expectedHasSkill: true,
    label: 'captured snapshot without requirements ignores later preset',
  })

  // Rebuilding after a preset switch keeps the captured requirements snapshot.
  await assertPolicy({
    sessionId: 'shadow-req-rebuild-deny-before',
    preset: { requirementsPath: denyPath },
    options: { transportConfig: { requirementsPath: denyPath } },
    required: { requirementsPath: denyPath },
    expectedHasSkill: false,
    label: 'captured deny before preset switch',
  })
  await assertPolicy({
    sessionId: 'shadow-req-rebuild-deny-after',
    preset: { requirementsPath: allowPath },
    options: { transportConfig: { requirementsPath: denyPath } },
    required: { requirementsPath: denyPath },
    expectedHasSkill: false,
    fresh: false,
    label: 'captured deny after preset switch',
  })
  await assertPolicy({
    sessionId: 'shadow-req-rebuild-allow-before',
    preset: { requirementsPath: allowPath },
    options: { transportConfig: { requirementsPath: allowPath } },
    required: { requirementsPath: allowPath },
    expectedHasSkill: true,
    label: 'captured allow before preset switch',
  })
  await assertPolicy({
    sessionId: 'shadow-req-rebuild-allow-after',
    preset: { requirementsPath: denyPath },
    options: { transportConfig: { requirementsPath: allowPath } },
    required: { requirementsPath: allowPath },
    expectedHasSkill: true,
    fresh: false,
    label: 'captured allow after preset switch',
  })

  // A hook registration without custom requirements snapshots that absence;
  // a later preset reload must not change its shadow skill policy.
  const registeredSessionId = 'shadow-req-registered-snapshot'
  sessionIds.push(registeredSessionId)
  forgetShadowTranscript(registeredSessionId, { hookOutputDir })
  resetPresetTransportConfig()
  const payloadPath = join(root, 'session-start-payload.json')
  await writeFile(join(codexHome, 'hooks.json'), JSON.stringify({
    hooks: {
      SessionStart: [{
        hooks: [{
          type: 'command',
          command: `cat > ${JSON.stringify(payloadPath)}; printf '{}'`,
        }],
      }],
    },
  }), 'utf8')
  const listeners = new Map()
  registerHooks({
    on(event, handler) {
      listeners.set(event, handler)
      return () => {}
    },
    get(name) {
      if (name === 'sessions') return { get: () => undefined }
      if (name === 'agents') return { get: () => undefined, list: () => [] }
      return undefined
    },
    workingDirectory: { async ensure() { return project } },
  }, {
    model: MODEL,
    bypassHookTrust: true,
    hookOutputDir,
    codexHome,
  })
  setPresetTransportConfig({ codexHome, env: {}, requirementsPath: denyPath })
  const registeredAgent = {
    id: registeredSessionId,
    session: {
      id: registeredSessionId,
      header: { id: registeredSessionId, cwd: project, origin: 'user' },
      snapshotEvents: () => [],
      requestHeader: () => ({ config: { provider: 'openai-codex', model: MODEL } }),
    },
    inject() {},
  }
  await listeners.get('agent/created')({ agent: registeredAgent, source: 'startup', signal: undefined })
  const payload = JSON.parse(await readFile(payloadPath, 'utf8'))
  assert.ok(payload.transcript_path, 'SessionStart hook payload must include a shadow transcript path')
  const registeredEntries = (await readFile(payload.transcript_path, 'utf8'))
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  const registeredHasSkill = contentTexts(
    registeredEntries
      .filter((entry) => entry.type === 'response_item' && entry.payload?.type === 'message')
      .map((entry) => entry.payload),
  ).some((text) => text.includes('- demo:req-skill'))
  assert.equal(registeredHasSkill, true, 'registered hook shadow must ignore later preset requirements')
})

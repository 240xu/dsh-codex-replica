import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import {
  codexInstructionsForModel,
  effectiveMultiAgentVersion,
  getModelProfile,
  loadGpt6Assets,
  multiAgentModeTextForModel,
  multiAgentRoleBlockForModel,
  persistentInstructionsForModel,
  persistentTurnBudgetForModel,
  profileFor,
  renderPersistentModeInstructions,
  requiresResponsesLite,
  resolveReasoningEffortForModel,
  supportedReasoningLevelsFor,
} from '../src/model-profiles.js'
import {
  customModelCatalog,
  customModelCatalogEntry,
  resetCustomModelCatalogCache,
  snapshotModelCatalog,
} from '../src/model-catalog.js'
import { stripTomlComment } from '../src/toml-comment.js'
import { buildModelSwitchBlocks } from '../src/model-switch.js'
import { buildRliteAdditionalTools } from '../src/rlite-tools.js'

function customCatalogDocument() {
  return {
    models: [
      {
        slug: 'custom-sol',
        use_responses_lite: true,
        supports_image_detail_original: true,
        input_modalities: ['text', 'image'],
        tool_mode: 'code_mode_only',
        multi_agent_version: 'v2',
        multi_agent_reasoning_effort: 'high',
        multi_agent_tools_in_code_mode: false,
        experimental_supported_tools: ['request_user_input_async', 'clock'],
        persistent_instructions: 'CUSTOM PERSISTENT MODE {{ async_message_tool }}{{ approval_request_channel }}',
        include_skills_usage_instructions: false,
        default_reasoning_level: 'low',
        default_reasoning_summary: 'none',
        default_verbosity: 'low',
        supports_search_tool: true,
        deferred_message_user_tools: true,
        defer_environment_context: true,
        supports_experimental_context: true,
        supports_reasoning_summary_parameter: true,
        include_plugin_usage_instructions: true,
        include_apps_usage_instructions: false,
        context_window: 500000,
        max_context_window: 500000,
        effective_context_window_percent: 90,
        priority: 3,
        display_name: 'Custom Sol',
        description: 'Custom catalog model.',
        supported_reasoning_levels: [
          { effort: 'low', description: 'Low' },
          { effort: 'high', description: 'High' },
          { effort: 'max', description: 'Max' },
        ],
        model_messages: {
          instructions_template: 'CUSTOM BASE INSTRUCTIONS',
          persistent_instructions: 'CUSTOM PERSISTENT MODE {{ async_message_tool }}{{ approval_request_channel }}',
          persistent_turn_budget: {
            instructions: 'CUSTOM BUDGET INSTRUCTIONS',
            deadline_template: 'Finish by {{ deadline }}.',
            budget_seconds: 3600,
            refresh_interval_seconds: 600,
          },
          multi_agent: {
            role: {
              root: 'CUSTOM ROOT ROLE BASE',
              subagent: 'CUSTOM SUBAGENT ROLE BASE',
            },
            mode: {
              explicit: 'CUSTOM EXPLICIT MODE',
              proactive: 'CUSTOM PROACTIVE MODE',
            },
          },
        },
      },
      {
        slug: 'custom-hint',
        use_responses_lite: true,
        multi_agent_version: 'v2',
        experimental_supported_tools: [],
        supported_reasoning_levels: [
          { effort: 'low', description: 'Low' },
          { effort: 'high', description: 'High' },
        ],
        default_reasoning_level: 'low',
        model_messages: {
          instructions_template: null,
          multi_agent: {
            mode: {
              explicit: 'IGNORED EXPLICIT MODE',
              proactive: 'IGNORED PROACTIVE MODE',
              hint_text: 'CUSTOM MODE HINT',
            },
          },
        },
      },
      {
        slug: 'custom-classic',
        use_responses_lite: false,
        supported_reasoning_levels: [
          { effort: 'low', description: 'Low' },
          { effort: 'medium', description: 'Medium' },
        ],
        default_reasoning_level: 'medium',
        model_messages: {
          instructions_template: 'CUSTOM CLASSIC INSTRUCTIONS',
        },
      },
    ],
  }
}

test('model-catalog normalizes complete custom multi-agent, experimental, and persistent fields', () => {
  resetCustomModelCatalogCache()
  const doc = customCatalogDocument()
  const catalog = customModelCatalog({ modelCatalogJson: doc })
  assert.ok(Array.isArray(catalog.entries))
  const entry = customModelCatalogEntry('custom-sol', { modelCatalogJson: doc })
  assert.equal(entry.slug, 'custom-sol')
  assert.equal(entry.profile.useResponsesLite, true)
  assert.equal(entry.profile.multiAgentVersion, 'v2')
  assert.equal(entry.profile.multiAgentReasoningEffort, 'high')
  assert.equal(entry.profile.multiAgentToolsInCodeMode, false)
  assert.deepEqual(entry.profile.experimentalSupportedTools, ['request_user_input_async', 'clock'])
  assert.equal(entry.profile.persistentInstructions, 'CUSTOM PERSISTENT MODE {{ async_message_tool }}{{ approval_request_channel }}')
  assert.deepEqual(entry.profile.persistentTurnBudget, {
    instructions: 'CUSTOM BUDGET INSTRUCTIONS',
    deadlineTemplate: 'Finish by {{ deadline }}.',
    budgetSeconds: 3600,
    refreshIntervalSeconds: 600,
  })
  assert.deepEqual(entry.profile.multiAgentRole, {
    root: 'CUSTOM ROOT ROLE BASE',
    subagent: 'CUSTOM SUBAGENT ROLE BASE',
  })
  assert.deepEqual(entry.profile.multiAgentMode, {
    explicit: 'CUSTOM EXPLICIT MODE',
    proactive: 'CUSTOM PROACTIVE MODE',
  })
  assert.equal(entry.profile.supportsSearchTool, true)
  assert.equal(entry.profile.deferredMessageUserTools, true)
  assert.equal(entry.profile.deferEnvironmentContext, true)
  assert.equal(entry.profile.supportsExperimentalContext, true)
  assert.equal(entry.profile.supportsReasoningSummaryParameter, true)
  assert.equal(entry.profile.includePluginUsageInstructions, true)
  assert.equal(entry.profile.includeAppsUsageInstructions, false)
  assert.equal(entry.profile.effectiveContextWindowPercent, 90)
  assert.equal(entry.profile.contextWindow, 500000)
  assert.equal(entry.profile.maxContextWindow, 500000)
  assert.equal(entry.profile.instructionsTemplate, 'CUSTOM BASE INSTRUCTIONS')
  assert.deepEqual(entry.profile.supportedReasoningLevels, ['low', 'high', 'max'])

  assert.equal(customModelCatalogEntry('ns/custom-sol', { modelCatalogJson: doc })?.slug, 'custom-sol')
  assert.equal(customModelCatalogEntry('custom-sol-preview', { modelCatalogJson: doc })?.slug, 'custom-sol')
  assert.equal(customModelCatalogEntry('foo/bar/custom-sol', { modelCatalogJson: doc }), undefined)
  assert.equal(customModelCatalogEntry('custom-hint', { modelCatalogJson: doc })?.profile.multiAgentMode.hintText, 'CUSTOM MODE HINT')
})

test('custom catalog entries merge into profiles and drive instructions and helpers', () => {
  const doc = customCatalogDocument()
  const options = { modelCatalogJson: doc }
  assert.equal(requiresResponsesLite('custom-sol', options), true)
  assert.equal(requiresResponsesLite('custom-classic', options), false)
  const profile = profileFor('custom-sol', options)
  assert.equal(profile.useResponsesLite, true)
  assert.equal(profile.multiAgentVersion, 'v2')
  assert.equal(profile.experimentalSupportedTools.includes('clock'), true)
  assert.deepEqual(supportedReasoningLevelsFor('custom-sol', options), ['low', 'high', 'max'])
  assert.equal(getModelProfile('custom-sol', options).multiAgentReasoningEffort, 'high')
  assert.equal(codexInstructionsForModel('custom-sol', options), 'CUSTOM BASE INSTRUCTIONS')
  assert.equal(codexInstructionsForModel('custom-classic', options), 'CUSTOM CLASSIC INSTRUCTIONS')
  assert.equal(codexInstructionsForModel('custom-classic', { ...options, updatePlanEnabled: true }), 'CUSTOM CLASSIC INSTRUCTIONS')

  assert.equal(resolveReasoningEffortForModel('custom-sol', 'ultra', options), 'high')
  assert.equal(persistentInstructionsForModel('custom-sol', options), 'CUSTOM PERSISTENT MODE {{ async_message_tool }}{{ approval_request_channel }}')
  assert.deepEqual(persistentTurnBudgetForModel('custom-sol', options), {
    instructions: 'CUSTOM BUDGET INSTRUCTIONS',
    deadlineTemplate: 'Finish by {{ deadline }}.',
    budgetSeconds: 3600,
    refreshIntervalSeconds: 600,
  })
  const rendered = renderPersistentModeInstructions('custom-sol', {
    ...options,
    approvalRequestTool: 'functions.request_user_input_async',
    asyncMessageTool: 'functions.send_message_to_user_async',
  })
  assert.equal(rendered, 'CUSTOM PERSISTENT MODE functions.send_message_to_user_async via functions.request_user_input_async')

  const rootRole = multiAgentRoleBlockForModel('custom-sol', options)
  assert.ok(rootRole.startsWith('<multi_agent_role>CUSTOM ROOT ROLE BASE\n'))
  const customAssets = loadGpt6Assets('custom-sol', options)
  assert.equal(customAssets.matchedSlug, 'custom-sol')
  assert.equal(customAssets.instructions, 'CUSTOM BASE INSTRUCTIONS')
  assert.ok(customAssets.roleRoot.startsWith('CUSTOM ROOT ROLE BASE\n'))
  assert.ok(customAssets.roleSubagent.startsWith('CUSTOM SUBAGENT ROLE BASE\n'))
  assert.ok(customAssets.modeExplicit.includes('CUSTOM EXPLICIT MODE'))
  assert.equal(customAssets.modeProactive, 'CUSTOM PROACTIVE MODE')
  assert.equal(customAssets.additionalTools[0].name, 'functions')
  assert.ok(rootRole.includes('There are 4 available concurrency slots'))
  assert.ok(rootRole.endsWith('</multi_agent_role>'))
  const subagentRole = multiAgentRoleBlockForModel('custom-sol', { ...options, isSubagent: true })
  assert.ok(subagentRole.startsWith('<multi_agent_role>CUSTOM SUBAGENT ROLE BASE\n'))

  assert.equal(multiAgentModeTextForModel('custom-sol', 'low', options), 'CUSTOM EXPLICIT MODE')
  assert.equal(multiAgentModeTextForModel('custom-sol', 'ultra', options), 'CUSTOM PROACTIVE MODE')
  assert.equal(multiAgentModeTextForModel('custom-hint', 'low', options), 'CUSTOM MODE HINT')
  assert.equal(multiAgentModeTextForModel('custom-hint', 'ultra', options), 'CUSTOM MODE HINT')
  assert.equal(effectiveMultiAgentVersion('custom-sol', { ...options, multiAgentConfig: { agentsEnabled: false } }), 'disabled')
  assert.equal(effectiveMultiAgentVersion('custom-sol', { ...options, multiAgentConfig: { v2: { enabled: true } } }), 'v2')
})

test('custom catalog RLite tool surface uses its own capabilities and version', () => {
  const doc = customCatalogDocument()
  const profile = profileFor('custom-sol', { modelCatalogJson: doc })
  const names = [
    'exec', 'wait', 'request_user_input_async', 'send_message_to_user_async', 'list_agent_models',
    'sleep', 'followup_task', 'interrupt_agent', 'list_agents', 'send_message', 'spawn_agent', 'wait_agent',
  ]
  const tools = names.map((name) => ({ name, description: name, parameters: { type: 'object', properties: {} } }))
  const built = buildRliteAdditionalTools({
    rlite: { instructions: 'CUSTOM BASE INSTRUCTIONS', additionalTools: [] },
    options: { tools },
    config: {},
    modelProfile: profile,
  })
  assert.deepEqual(built.map((namespace) => [namespace.name, namespace.tools.map((tool) => tool.name)]), [
    ['functions', ['exec', 'wait', 'request_user_input_async', 'list_agent_models']],
    ['clock', ['sleep']],
    ['collaboration', ['followup_task', 'interrupt_agent', 'list_agents', 'send_message', 'spawn_agent', 'wait_agent']],
  ])
})

test('model switch renders target model custom catalog instructions, role, and mode', () => {
  const doc = customCatalogDocument()
  const classic = buildModelSwitchBlocks({
    previousModel: 'gpt-5.5',
    currentModel: 'custom-classic',
    modelCatalogJson: doc,
  })
  assert.equal(classic.length, 1)
  assert.ok(classic[0].startsWith('<model_switch>'))
  assert.ok(classic[0].includes('CUSTOM CLASSIC INSTRUCTIONS'))

  const rlite = buildModelSwitchBlocks({
    previousModel: 'gpt-5.5',
    currentModel: 'custom-sol',
    currentEffort: 'low',
    modelCatalogJson: doc,
  })
  assert.equal(rlite.length, 3)
  assert.ok(rlite[0].startsWith('<model_instructions>'))
  assert.ok(rlite[0].includes('CUSTOM BASE INSTRUCTIONS'))
  assert.ok(rlite[0].includes('The current model is custom-sol.'))
  assert.ok(rlite[1].startsWith('<multi_agent_role>CUSTOM ROOT ROLE BASE\n'))
  assert.ok(rlite[1].includes('There are 4 available concurrency slots'))
  assert.equal(rlite[2], '<multi_agent_mode>CUSTOM EXPLICIT MODE</multi_agent_mode>')

  const ultra = buildModelSwitchBlocks({
    previousModel: 'custom-sol',
    currentModel: 'custom-sol',
    previousEffort: 'low',
    currentEffort: 'ultra',
    modelCatalogJson: doc,
  })
  assert.deepEqual(ultra, ['<multi_agent_mode>CUSTOM PROACTIVE MODE</multi_agent_mode>'])

  const hint = buildModelSwitchBlocks({
    previousModel: 'custom-hint',
    currentModel: 'custom-hint',
    previousEffort: 'low',
    currentEffort: 'ultra',
    modelCatalogJson: doc,
  })
  assert.deepEqual(hint, [])
})

test('quoted hash is part of catalog path', async () => {
  assert.equal(
    stripTomlComment('model_catalog_json = "escaped\\"#dir/models#escaped.json" # trailing comment'),
    'model_catalog_json = "escaped\\"#dir/models#escaped.json" ',
  )
  const root = await mkdtemp(join(tmpdir(), 'model-catalog-hash-'))
  try {
    const slug = 'custom-hash'
    const document = JSON.stringify({
      models: [{ slug, context_window: 12345, max_context_window: 12345 }],
    })
    const cases = [
      {
        name: 'double-quoted relative path with trailing comment',
        home: 'double-relative',
        catalog: join('double#dir', 'models#double.json'),
        line: (value) => `model_catalog_json = ${JSON.stringify(value)} # trailing comment`,
      },
      {
        name: 'single-quoted relative path with trailing comment',
        home: 'single-relative',
        catalog: join('single#dir', 'models#single.json'),
        line: (value) => `model_catalog_json = '${value}' # trailing comment`,
      },
      {
        name: 'double-quoted absolute path with trailing comment',
        home: 'double-absolute',
        catalog: join(root, 'absolute#dir', 'models#absolute.json'),
        line: (value) => `model_catalog_json = ${JSON.stringify(value)} # trailing comment`,
      },
      {
        name: 'unhashed control path with trailing comment',
        home: 'control',
        catalog: join('control-dir', 'models.json'),
        line: (value) => `model_catalog_json = ${JSON.stringify(value)} # trailing comment`,
      },
    ]
    if (process.platform !== 'win32') {
      cases.push({
        name: 'escaped double quote before hash with trailing comment',
        home: 'escaped-quote',
        catalog: join('escaped"#dir', 'models#escaped.json'),
        line: (value) => `model_catalog_json = ${JSON.stringify(value)} # trailing comment`,
      })
    }
    for (const testCase of cases) {
      const codexHome = join(root, testCase.home)
      const catalogPath = isAbsolute(testCase.catalog)
        ? testCase.catalog
        : join(codexHome, testCase.catalog)
      const configPath = join(codexHome, 'config.toml')
      await mkdir(dirname(catalogPath), { recursive: true })
      await mkdir(codexHome, { recursive: true })
      await writeFile(catalogPath, document, 'utf8')
      await writeFile(configPath, `${testCase.line(testCase.catalog)}\n`, 'utf8')
      resetCustomModelCatalogCache()
      assert.equal(
        getModelProfile(slug, { codexHome })?.contextWindow,
        12345,
        testCase.name,
      )
    }

    const snapshotHome = join(root, 'snapshot')
    const snapshotCatalog = join(snapshotHome, 'snapshot#dir', 'models#snapshot.json')
    await mkdir(dirname(snapshotCatalog), { recursive: true })
    await writeFile(snapshotCatalog, document, 'utf8')
    await writeFile(
      join(snapshotHome, 'config.toml'),
      `model_catalog_json = ${JSON.stringify(join('snapshot#dir', 'models#snapshot.json'))} # trailing comment\n`,
      'utf8',
    )
    resetCustomModelCatalogCache()
    const snapshot = snapshotModelCatalog({ codexHome: snapshotHome })
    assert.equal(getModelProfile(slug, { codexHome: snapshotHome })?.contextWindow, 12345)
    await rm(snapshotCatalog)
    await rm(join(snapshotHome, 'config.toml'))
    resetCustomModelCatalogCache()
    assert.equal(getModelProfile(slug, { modelCatalogJson: snapshot })?.contextWindow, 12345)
    assert.equal(getModelProfile(slug, { codexHome: snapshotHome }), null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

async function writeTomlCatalogFixture(catalogPath, slug) {
  await mkdir(dirname(catalogPath), { recursive: true })
  await writeFile(
    catalogPath,
    JSON.stringify({
      models: [{ slug, context_window: 12345, max_context_window: 12345 }],
    }),
    'utf8',
  )
}

async function runTomlCatalogCase(testCase) {
  const root = await mkdtemp(join(tmpdir(), 'model-catalog-toml-'))
  try {
    const caseDir = join(root, 'case')
    const codexHome = join(caseDir, 'codex-home')
    const payload = join(caseDir, 'payload')
    await mkdir(codexHome, { recursive: true })
    const context = { caseDir, codexHome, payload }
    const target = testCase.catalog?.(context)
    if (target !== undefined) {
      await writeTomlCatalogFixture(target, testCase.slug ?? 'cmp-model')
    }
    for (const extra of testCase.extraCatalogs ?? []) {
      const item = extra(context)
      await writeTomlCatalogFixture(item.path, item.slug)
    }
    if (testCase.config !== undefined) {
      await writeFile(
        join(codexHome, 'config.toml'),
        testCase.config(context, target),
        'utf8',
      )
    }
    resetCustomModelCatalogCache()
    const catalog = customModelCatalog({ codexHome })
    if (testCase.expectedSlug === undefined) {
      assert.equal(catalog, undefined, testCase.name)
    } else {
      assert.equal(catalog?.entries?.[0]?.slug, testCase.expectedSlug, testCase.name)
      assert.equal(
        customModelCatalogEntry(testCase.expectedSlug, { codexHome })?.slug,
        testCase.expectedSlug,
        testCase.name,
      )
    }
  } finally {
    resetCustomModelCatalogCache()
    await rm(root, { recursive: true, force: true })
  }
}

const tomlCatalogCases = [
  {
    id: 'baseline',
    name: 'TOML catalog baseline: no config.toml selects no custom catalog',
    expectedSlug: undefined,
  },
  {
    id: 'A',
    name: 'TOML catalog A: basic string with hash and trailing comment',
    catalog: ({ payload }) => join(payload, 'double#dir', 'models#double.json'),
    config: (_, target) => `model_catalog_json = ${JSON.stringify(target)} # trailing comment\n`,
    expectedSlug: 'cmp-model',
  },
  {
    id: 'B',
    name: 'TOML catalog B: literal string with hash and trailing comment',
    catalog: ({ payload }) => join(payload, 'single#dir', 'models#single.json'),
    config: (_, target) => `model_catalog_json = '${target}' # trailing comment\n`,
    expectedSlug: 'cmp-model',
  },
  {
    id: 'C',
    name: 'TOML catalog C: escaped quote before hash in basic string',
    catalog: ({ payload }) => join(payload, 'escaped"#dir', 'models#escaped.json'),
    config: (_, target) => `model_catalog_json = ${JSON.stringify(target)} # trailing comment\n`,
    expectedSlug: 'cmp-model',
  },
  {
    id: 'D',
    name: 'TOML catalog D: \\u0023 unicode scalar escape',
    catalog: ({ payload }) => join(payload, 'u#dir', 'models#u.json'),
    config: (_, target) => `model_catalog_json = "${JSON.stringify(target).slice(1, -1).replaceAll('#', '\\u0023')}"\n`,
    expectedSlug: 'cmp-model',
  },
  {
    id: 'E',
    name: 'TOML catalog E: \\U00000023 unicode scalar escape',
    catalog: ({ payload }) => join(payload, 'U#dir', 'models#U.json'),
    config: (_, target) => `model_catalog_json = "${JSON.stringify(target).slice(1, -1).replaceAll('#', '\\U00000023')}"\n`,
    expectedSlug: 'cmp-model',
  },
  {
    id: 'F',
    name: 'TOML catalog F: escaped backslash in basic string',
    catalog: ({ payload }) => join(payload, 'back\\slash', 'models.json'),
    config: (_, target) => `model_catalog_json = ${JSON.stringify(target)}\n`,
    expectedSlug: 'cmp-model',
  },
  {
    id: 'G',
    name: 'TOML catalog G: literal string keeps backslash unescaped',
    catalog: ({ payload }) => join(payload, 'lit\\slash', 'models.json'),
    config: (_, target) => `model_catalog_json = '${target}'\n`,
    expectedSlug: 'cmp-model',
  },
  {
    id: 'H',
    name: 'TOML catalog H: invalid \\/ escape is rejected',
    catalog: ({ payload }) => join(payload, 'inv', 'models.json'),
    config: (_, target) => `model_catalog_json = "${target.replaceAll('/', '\\/')}"\n`,
    expectedSlug: undefined,
  },
  {
    id: 'I',
    name: 'TOML catalog I: multiline basic string with hash',
    catalog: ({ payload }) => join(payload, 'multi#dir', 'models#multi.json'),
    config: (_, target) => `model_catalog_json = """${target}"""\n`,
    expectedSlug: 'cmp-model',
  },
  {
    id: 'J',
    name: 'TOML catalog J: key only under [profiles.p1] is ignored',
    catalog: ({ payload }) => join(payload, 'prof#dir', 'models#prof.json'),
    config: (_, target) => `[profiles.p1]\nmodel_catalog_json = ${JSON.stringify(target)}\n`,
    expectedSlug: undefined,
  },
  {
    id: 'K',
    name: 'TOML catalog K: relative path with hash resolves against CODEX_HOME',
    catalog: ({ codexHome }) => join(codexHome, 'rel#dir', 'models#rel.json'),
    config: () => 'model_catalog_json = "rel#dir/models#rel.json" # c\n',
    expectedSlug: 'cmp-model',
  },
  {
    id: 'L',
    name: 'TOML catalog L: trailing comment with escaped quote and hash',
    catalog: ({ payload }) => join(payload, 'bs#dir', 'models#bs.json'),
    config: (_, target) => `model_catalog_json = ${JSON.stringify(target)} # comment with \\" quote and # hash\n`,
    expectedSlug: 'cmp-model',
  },
  {
    id: 'M',
    name: 'TOML catalog M: raw UTF-8 unicode scalars and hash',
    catalog: ({ payload }) => join(payload, 'unicodé-😀#目录', 'models#uni.json'),
    config: (_, target) => `model_catalog_json = ${JSON.stringify(target)}\n`,
    expectedSlug: 'cmp-model',
  },
  {
    id: 'N',
    name: 'TOML catalog N: multiline basic line-ending backslash continuation',
    catalog: ({ payload }) => join(payload, 'multi#dir', 'models#cont.json'),
    config: ({ payload }) => [
      'model_catalog_json = """' + join(payload, 'multi') + '\\',
      '    #dir/models#cont.json"""',
      '',
    ].join('\n'),
    expectedSlug: 'cmp-model',
  },
  {
    id: 'O',
    name: 'TOML catalog O: invalid \\q escape is rejected',
    catalog: ({ payload }) => join(payload, 'inv\\q', 'models.json'),
    config: (_, target) => `model_catalog_json = "${target}"\n`,
    expectedSlug: undefined,
  },
  {
    id: 'P',
    name: 'TOML catalog P: literal string with backslash and hash',
    catalog: ({ payload }) => join(payload, 'lit\\slash#dir', 'models#lit.json'),
    config: (_, target) => `model_catalog_json = '${target}'\n`,
    expectedSlug: 'cmp-model',
  },
  {
    id: 'Q',
    name: 'TOML catalog Q: comment decoy then real key with quote/hash comment',
    catalog: ({ payload }) => join(payload, 'comment#dir', 'models#comment.json'),
    config: (_, target) => [
      '# model_catalog_json = "/nonexistent/comment-decoy.json" # "quote # hash',
      `model_catalog_json = ${JSON.stringify(target)} # trailing \\" quote and # hash`,
      '',
    ].join('\n'),
    expectedSlug: 'cmp-model',
  },
  {
    id: 'R',
    name: 'TOML catalog R: pseudo keys only are ignored',
    catalog: ({ payload }) => join(payload, 'pseudo#dir', 'models#pseudo.json'),
    config: (_, target) => [
      `model_catalog_json_extra = ${JSON.stringify(target)}`,
      `some.model_catalog_json = ${JSON.stringify(target)}`,
      '[profiles.p1]',
      `model_catalog_json = ${JSON.stringify(target)}`,
      '',
    ].join('\n'),
    expectedSlug: undefined,
  },
  {
    id: 'S',
    name: 'TOML catalog S: duplicate top-level keys are rejected',
    catalog: ({ payload }) => join(payload, 'first#dir', 'models#first.json'),
    extraCatalogs: [
      ({ payload }) => ({
        path: join(payload, 'second#dir', 'models#second.json'),
        slug: 'cmp-model-second',
      }),
    ],
    config: ({ payload }, target) => {
      const second = join(payload, 'second#dir', 'models#second.json')
      return `model_catalog_json = ${JSON.stringify(target)}\nmodel_catalog_json = ${JSON.stringify(second)}\n`
    },
    expectedSlug: undefined,
  },
]

test('model catalog config parses TOML path matrix A-S', async (t) => {
  for (const testCase of tomlCatalogCases) {
    await t.test(testCase.name, async () => {
      await runTomlCatalogCase(testCase)
    })
  }
})

const tomlCatalogExtensionCases = [
  {
    id: 'x_escape',
    name: 'TOML catalog extension: \\xHH escape decodes a path',
    catalog: ({ payload }) => join(payload, 'x#dir', 'models#x.json'),
    config: (_, target) => `model_catalog_json = "${JSON.stringify(target).slice(1, -1).replaceAll('#', '\\x23')}"\n`,
    expectedSlug: 'cmp-model',
  },
  {
    id: 'e_escape',
    name: 'TOML catalog extension: \\e escape decodes a path',
    catalog: ({ payload }) => join(payload, 'esc\u001bdir', 'models.json'),
    config: (_, target) => `model_catalog_json = "${JSON.stringify(target).slice(1, -1).replace('\\u001b', '\\e')}"\n`,
    expectedSlug: 'cmp-model',
  },
  {
    id: 'emoji_escape',
    name: 'TOML catalog extension: \\U escape decodes a non-BMP scalar',
    catalog: ({ payload }) => join(payload, 'emoji-😀#dir', 'models.json'),
    config: (_, target) => `model_catalog_json = "${JSON.stringify(target).slice(1, -1).replace('😀', '\\U0001F600').replaceAll('#', '\\u0023')}"\n`,
    expectedSlug: 'cmp-model',
  },
  {
    id: 'quoted_key',
    name: 'TOML catalog extension: quoted top-level key is recognized',
    catalog: ({ payload }) => join(payload, 'quoted#dir', 'models.json'),
    config: (_, target) => `"model_catalog_json" = ${JSON.stringify(target)}\n`,
    expectedSlug: 'cmp-model',
  },
  {
    id: 'multiline_literal',
    name: 'TOML catalog extension: multiline literal string decodes a path',
    catalog: ({ payload }) => join(payload, 'lit#dir', 'models#lit-multi.json'),
    config: (_, target) => `model_catalog_json = '''${target}'''\n`,
    expectedSlug: 'cmp-model',
  },
  {
    id: 'multiline_literal_initial_newline',
    name: 'TOML catalog extension: multiline literal trims its first newline',
    catalog: ({ payload }) => join(payload, 'lit#dir', 'models#lit-newline.json'),
    config: (_, target) => `model_catalog_json = '''\n${target}'''\n`,
    expectedSlug: 'cmp-model',
  },
  {
    id: 'multiline_basic_initial_newline',
    name: 'TOML catalog extension: multiline basic trims its first newline',
    catalog: ({ payload }) => join(payload, 'multi#dir', 'models#multi-newline.json'),
    config: (_, target) => `model_catalog_json = """\n${target}"""\n`,
    expectedSlug: 'cmp-model',
  },
  {
    id: 'phantom_multiline_basic',
    name: 'TOML catalog extension: phantom key inside unrelated multiline basic string is ignored',
    catalog: ({ payload }) => join(payload, 'real#dir', 'models.json'),
    extraCatalogs: [
      ({ payload }) => ({ path: join(payload, 'phantom.json'), slug: 'phantom-model' }),
    ],
    config: ({ payload }, target) => {
      const phantom = join(payload, 'phantom.json')
      return [
        'description = """',
        `model_catalog_json = ${JSON.stringify(phantom)}`,
        '[profiles.p1]',
        '"""',
        `model_catalog_json = ${JSON.stringify(target)}`,
        '',
      ].join('\n')
    },
    expectedSlug: 'cmp-model',
  },
  {
    id: 'phantom_multiline_literal',
    name: 'TOML catalog extension: phantom key inside unrelated multiline literal string is ignored',
    catalog: ({ payload }) => join(payload, 'real#dir', 'models.json'),
    extraCatalogs: [
      ({ payload }) => ({ path: join(payload, 'phantom-literal.json'), slug: 'phantom-model' }),
    ],
    config: ({ payload }, target) => {
      const phantom = join(payload, 'phantom-literal.json')
      return [
        "description = '''",
        `model_catalog_json = ${JSON.stringify(phantom)}`,
        "'''",
        `model_catalog_json = ${JSON.stringify(target)}`,
        '',
      ].join('\n')
    },
    expectedSlug: 'cmp-model',
  },
  {
    id: 'phantom_only',
    name: 'TOML catalog extension: phantom key inside multiline value does not load a catalog',
    catalog: ({ payload }) => join(payload, 'phantom-only.json'),
    config: ({ payload }) => {
      const phantom = join(payload, 'phantom-only.json')
      return [
        'description = """',
        `model_catalog_json = ${JSON.stringify(phantom)}`,
        '"""',
        '',
      ].join('\n')
    },
    expectedSlug: undefined,
  },
  {
    id: 'phantom_array',
    name: 'TOML catalog extension: key-like string inside an array is ignored',
    catalog: ({ payload }) => join(payload, 'real-array#dir', 'models.json'),
    config: ({ payload }, target) => {
      const phantom = join(payload, 'phantom-array.json')
      return [
        'notes = [',
        `  ${JSON.stringify(`model_catalog_json = ${phantom}`)},`,
        ']',
        `model_catalog_json = ${JSON.stringify(target)}`,
        '',
      ].join('\n')
    },
    expectedSlug: 'cmp-model',
  },
  {
    id: 'duplicate_after_multiline',
    name: 'TOML catalog extension: duplicate key after multiline value is rejected',
    catalog: ({ payload }) => join(payload, 'dup-first#dir', 'models.json'),
    config: ({ payload }) => {
      const first = join(payload, 'dup-first#dir', 'models.json')
      const second = join(payload, 'dup-second#dir', 'models.json')
      return [
        `model_catalog_json = ${JSON.stringify(first)}`,
        'description = """',
        'model_catalog_json = "/phantom/inside.json"',
        '"""',
        `model_catalog_json = ${JSON.stringify(second)}`,
        '',
      ].join('\n')
    },
    expectedSlug: undefined,
  },
  {
    id: 'crlf',
    name: 'TOML catalog extension: CRLF comment lines are accepted',
    catalog: ({ payload }) => join(payload, 'crlf#dir', 'models.json'),
    config: (_, target) => `# leading comment\r\nmodel_catalog_json = ${JSON.stringify(target)} # trailing\r\n`,
    expectedSlug: 'cmp-model',
  },
  {
    id: 'invalid_non_string',
    name: 'TOML catalog extension: non-string value is rejected without guessing a path',
    catalog: ({ codexHome }) => join(codexHome, '123'),
    config: () => 'model_catalog_json = 123\n',
    expectedSlug: undefined,
  },
  {
    id: 'invalid_short_hex',
    name: 'TOML catalog extension: short \\x escape is rejected',
    catalog: ({ payload }) => join(payload, 'bad\\x2', 'models.json'),
    config: (_, target) => `model_catalog_json = "${target}"\n`,
    expectedSlug: undefined,
  },
  {
    id: 'invalid_incomplete_unicode',
    name: 'TOML catalog extension: incomplete \\u escape is rejected',
    catalog: ({ payload }) => join(payload, 'bad\\u12', 'models.json'),
    config: (_, target) => `model_catalog_json = "${target}"\n`,
    expectedSlug: undefined,
  },
  {
    id: 'invalid_surrogate',
    name: 'TOML catalog extension: surrogate unicode escape is rejected',
    catalog: ({ payload }) => join(payload, 'sur\uFFFDrogate', 'models.json'),
    config: (_, target) => `model_catalog_json = "${JSON.stringify(target).slice(1, -1).replace('\uFFFD', '\\uD800')}"\n`,
    expectedSlug: undefined,
  },
  {
    id: 'invalid_out_of_range',
    name: 'TOML catalog extension: out-of-range unicode scalar is rejected',
    catalog: ({ payload }) => join(payload, 'bad\\U00110000', 'models.json'),
    config: (_, target) => `model_catalog_json = "${target}"\n`,
    expectedSlug: undefined,
  },
  {
    id: 'invalid_trailing_garbage',
    name: 'TOML catalog extension: trailing garbage after string is rejected',
    catalog: ({ payload }) => join(payload, 'garbage#dir', 'models.json'),
    config: (_, target) => `model_catalog_json = ${JSON.stringify(target)} trailing\n`,
    expectedSlug: undefined,
  },
  {
    id: 'invalid_unterminated',
    name: 'TOML catalog extension: unterminated basic string is rejected',
    catalog: ({ payload }) => join(payload, 'unterminated#dir', 'models.json'),
    config: (_, target) => `model_catalog_json = "${target}\n`,
    expectedSlug: undefined,
  },
  {
    id: 'bom_leading',
    name: 'TOML catalog extension: single leading UTF-8 BOM is skipped',
    catalog: ({ payload }) => join(payload, 'bom#dir', 'models#bom.json'),
    config: (_, target) => `\uFEFFmodel_catalog_json = ${JSON.stringify(target)} # trailing comment\n`,
    expectedSlug: 'cmp-model',
  },
  {
    id: 'bom_control',
    name: 'TOML catalog extension: non-BOM control still loads the same path form',
    catalog: ({ payload }) => join(payload, 'control#dir', 'models#control.json'),
    config: (_, target) => `model_catalog_json = ${JSON.stringify(target)} # trailing comment\n`,
    expectedSlug: 'cmp-model',
  },
  {
    id: 'bom_value_edge',
    name: 'TOML catalog extension: leading BOM is skipped but BOM inside quoted path is preserved',
    catalog: ({ codexHome }) => join(codexHome, '\uFEFFbom#dir', 'models\uFEFF.json'),
    config: () => {
      const value = '\uFEFFbom#dir/models\uFEFF.json'
      return `\uFEFFmodel_catalog_json = ${JSON.stringify(value)} # trailing comment\n`
    },
    expectedSlug: 'cmp-model',
  },
  {
    id: 'bom_double_rejected',
    name: 'TOML catalog extension: only one leading BOM is accepted',
    catalog: ({ payload }) => join(payload, 'double-bom#dir', 'models.json'),
    config: (_, target) => `\uFEFF\uFEFFmodel_catalog_json = ${JSON.stringify(target)}\n`,
    expectedSlug: undefined,
  },
]

test('model catalog config supports extended TOML forms and rejects malformed input', async (t) => {
  for (const testCase of tomlCatalogExtensionCases) {
    await t.test(testCase.name, async () => {
      await runTomlCatalogCase(testCase)
    })
  }
})

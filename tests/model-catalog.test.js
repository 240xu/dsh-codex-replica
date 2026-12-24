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

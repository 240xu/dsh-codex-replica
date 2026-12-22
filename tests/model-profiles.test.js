import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import {
  SYNTHETIC_MODEL_PROFILE,
  classicInstructionsText,
  codexInstructionsForModel,
  effectiveMultiAgentVersion,
  findModelProfileMatch,
  getModelProfile,
  multiAgentModeTextForModel,
  multiAgentRoleBlockForModel,
  multiAgentRoleTextForModel,
  normalizeReasoningEffortForModel,
  persistentInstructionsForModel,
  persistentTurnBudgetForModel,
  profileFor,
  renderPersistentModeInstructions,
  renderPersistentTurnBudget,
  requiresResponsesLite,
  resolveModelAssetSlug,
  resolveReasoningEffortForModel,
  supportedReasoningLevelsFor,
  syntheticInstructionsText,
  withoutUpdatePlanInstructions,
  loadGpt6Assets,
} from '../src/model-profiles.js'
import {
  apply as applyPromptInstructions,
  inject as promptInstructionsInject,
} from '../src/prompt-instructions-entry.js'
import { buildModelSwitchBlocks } from '../src/model-switch.js'
import {
  buildRliteAdditionalTools,
  rliteDeferredToolNamespaces,
  rliteMultiAgentSurface,
} from '../src/rlite-tools.js'

test('official model profiles distinguish classic gpt-5.5 from gpt-6 Responses Lite models', () => {
  const gpt6 = getModelProfile('gpt-6.3-astra')
  assert.equal(gpt6.useResponsesLite, true)
  assert.equal(gpt6.supportsImageDetailOriginal, true)
  assert.equal(gpt6.toolMode, 'code_mode_only')
  assert.equal(gpt6.multiAgentVersion, 'v2')
  assert.equal(gpt6.includeSkillsUsageInstructions, false)
  assert.equal(gpt6.defaultReasoningLevel, 'low')
  assert.equal(gpt6.displayName, 'GPT-6.3-Astra')
  assert.equal(gpt6.description, 'Our most capable and intuitive model.')
  assert.equal(gpt6.showInPicker, true)
  assert.deepEqual(gpt6.serviceTiers, [{ id: 'priority', name: 'Fast', description: '2x speed, increased usage' }])
  assert.deepEqual(gpt6.supportedReasoningEfforts[0], { effort: 'low', description: 'Fast responses with lighter reasoning' })
  assert.equal(gpt6.defaultReasoningSummary, 'none')
  assert.equal(requiresResponsesLite('gpt-6.3-astra'), true)
  assert.deepEqual(gpt6.inputModalities, ['text', 'image', 'audio'])
  assert.equal(requiresResponsesLite('gpt-5.6-luna'), true)

  const gpt55 = getModelProfile('gpt-5.5')
  assert.equal(gpt55.useResponsesLite, false)
  assert.equal(gpt55.supportsImageDetailOriginal, true)
  assert.equal(gpt55.toolMode, null)
  assert.equal(gpt55.defaultReasoningLevel, 'medium')
  assert.equal(gpt55.displayName, 'GPT-5.5')
  assert.equal(gpt55.description, 'Legacy coding model.')
  assert.equal(gpt55.showInPicker, true)
  assert.equal(requiresResponsesLite('gpt-5.5'), false)
  assert.deepEqual(gpt55.inputModalities, ['text', 'image'])

  assert.equal(getModelProfile('unknown-model'), null)
  assert.equal(profileFor('unknown-model').useResponsesLite, false)
  assert.equal(profileFor('unknown-model').supportsImageDetailOriginal, false)
  assert.equal(profileFor('unknown-model').synthetic, true)
  assert.equal(profileFor('unknown-model').defaultReasoningLevel, null)
  assert.equal(profileFor('unknown-model').defaultReasoningSummary, 'auto')
  assert.equal(profileFor('unknown-model').supportVerbosity, false)
  assert.equal(profileFor('unknown-model').defaultVerbosity, null)
  assert.equal(profileFor('unknown-model').applyPatchToolType, null)
  assert.equal(profileFor('unknown-model').webSearchToolType, 'text')
  assert.deepEqual(profileFor('unknown-model').supportedReasoningLevels, [])
  assert.equal(profileFor('unknown-model').supportsSearchTool, false)
  assert.equal(profileFor('unknown-model').includeSkillsUsageInstructions, false)
  assert.equal(profileFor('unknown-model').contextWindow, 272000)
  assert.equal(profileFor('unknown-model').maxContextWindow, 272000)
  assert.equal(profileFor('unknown-model').effectiveContextWindowPercent, 95)
  assert.deepEqual(profileFor('unknown-model').truncationPolicy, { mode: 'bytes', limit: 10000 })
  assert.equal(SYNTHETIC_MODEL_PROFILE.priority, 99)
  assert.equal(SYNTHETIC_MODEL_PROFILE.visibility, 'none')
  assert.equal(SYNTHETIC_MODEL_PROFILE.supportsReasoningSummaryParameter, true)
})

test('model profile lookup matches official longest-prefix and single-namespace rules', () => {
  assert.equal(getModelProfile('gpt-5.5-2026')?.displayName, 'GPT-5.5')
  assert.equal(getModelProfile('gpt-6.3-astra-preview')?.useResponsesLite, true)
  assert.equal(getModelProfile('custom/gpt-5.5')?.displayName, 'GPT-5.5')
  assert.equal(getModelProfile('openai-codex/gpt-6.3-astra')?.useResponsesLite, true)
  assert.equal(getModelProfile('foo/bar/gpt-5.5'), null)
  assert.equal(getModelProfile('GPT-5.5'), null)
  assert.equal(getModelProfile('/gpt-5.5'), null)
  assert.equal(getModelProfile('custom/'), null)
  assert.equal(profileFor('foo/bar/gpt-5.5').supportsImageDetailOriginal, false)
  assert.equal(profileFor('custom/gpt-5.5').supportsImageDetailOriginal, true)
})

test('pinned GPT-6 assets carry the official instructions, multi-agent blocks, and RLite tool namespaces', () => {
  const assets = loadGpt6Assets()
  assert.equal(assets.instructions.length, 18141)
  assert.ok(assets.instructions.startsWith('You are Codex, an agent based on GPT-6.'))
  assert.ok(assets.multiAgentRole.startsWith('<multi_agent_role>You are `/root`'))
  assert.ok(assets.multiAgentMode.startsWith('<multi_agent_mode>'))
  assert.deepEqual(assets.additionalTools.map((namespace) => namespace.name), ['functions', 'clock', 'collaboration'])
  const functionTools = assets.additionalTools.find((namespace) => namespace.name === 'functions').tools
  assert.ok(functionTools.some((tool) => tool.type === 'custom' && tool.name === 'exec'))
  assert.ok(functionTools.some((tool) => tool.name === 'list_agent_models'))
  assert.ok(assets.additionalTools.find((namespace) => namespace.name === 'collaboration').tools.some((tool) => tool.name === 'spawn_agent'))
  const gpt62 = loadGpt6Assets('gpt-6.2-astra')
  assert.equal(gpt62.instructions.length, 25933)
  assert.notEqual(gpt62.instructions, assets.instructions)
  const sol = loadGpt6Assets('gpt-6.2-sol')
  assert.ok(sol.roleRoot.includes('There are 4 available concurrency slots'))
  assert.ok(sol.roleRoot.endsWith('set `fork_turns` to `"none"`.'))
})

test('model-visible Codex base instructions follow the selected model profile', () => {
  const classic = classicInstructionsText(false)
  assert.ok(classic.startsWith('You are Codex, a coding agent based on GPT-5.'))
  assert.ok(codexInstructionsForModel('gpt-6-luna').startsWith('You are Codex, an agent based on GPT-6.'))
  assert.equal(codexInstructionsForModel('gpt-6.3-astra'), loadGpt6Assets('gpt-6.3-astra').instructions)
  assert.equal(codexInstructionsForModel('gpt-5.5'), classic)
  assert.equal(codexInstructionsForModel('unknown-model'), syntheticInstructionsText(false))
  assert.notEqual(codexInstructionsForModel('unknown-model'), classic)
  assert.ok(codexInstructionsForModel('unknown-model').startsWith('You are a coding agent running in the Codex CLI, a terminal-based coding assistant.'))
  assert.equal(
    codexInstructionsForModel('gpt-5.5', { updatePlanEnabled: true }),
    classicInstructionsText(true),
  )
  assert.equal(
    codexInstructionsForModel('unknown-model', { updatePlanEnabled: true }),
    syntheticInstructionsText(true),
  )
  assert.equal(codexInstructionsForModel('foo/bar/unknown-model'), syntheticInstructionsText(false))
  assert.equal(codexInstructionsForModel('openai/gpt-9'), syntheticInstructionsText(false))
  assert.equal(codexInstructionsForModel('gpt-6-luna-preview'), loadGpt6Assets('gpt-6-luna').instructions)
  assert.equal(codexInstructionsForModel('custom/gpt-6.2-sol'), loadGpt6Assets('gpt-6.2-sol').instructions)
  assert.equal(codexInstructionsForModel('openai-codex/gpt-6-luna'), loadGpt6Assets('gpt-6-luna').instructions)
  assert.match(codexInstructionsForModel('unknown-model', { updatePlanEnabled: true }), /## `update_plan`/)
  assert.doesNotMatch(codexInstructionsForModel('unknown-model'), /## Planning|## `update_plan`|update_plan/)
})

test('prompt instructions row registers the model-specific DSH prompt variable', () => {
  assert.deepEqual(Array.from(promptInstructionsInject), ['systemPrompt'])
  let provider
  let effectLabel
  const ctx = {
    systemPrompt: {
      variable(name, resolve) {
        assert.equal(name, 'codex_instructions')
        provider = resolve
        return () => {}
      },
    },
    effect(callback, label) {
      effectLabel = label
      return callback()
    },
  }
  applyPromptInstructions(ctx, { enableUpdatePlan: false })
  assert.equal(typeof provider, 'function')
  assert.match(effectLabel, /model-specific Codex instructions/)
  assert.ok(provider({ modelSelection: { model: 'gpt-6-luna' } }).startsWith('You are Codex, an agent based on GPT-6.'))
  assert.ok(provider({ modelSelection: { model: 'gpt-5.5' } }).startsWith('You are Codex, a coding agent based on GPT-5.'))
})

test('all official RLite models are covered and provenance hashes match the assets', async () => {
  const profiles = JSON.parse(await readFile(new URL('../assets/model-profiles.json', import.meta.url), 'utf8'))
  assert.equal(Object.keys(profiles.models).length, 15)
  const rlite = Object.entries(profiles.models).filter(([, profile]) => profile.useResponsesLite)
  assert.equal(rlite.length, 14)
  for (const slug of ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-daybreak-blue-latest', 'gpt-daybreak-red-latest', 'codex-auto-review']) {
    assert.equal(requiresResponsesLite(slug), true, `${slug} must be RLite`)
    assert.ok(loadGpt6Assets(slug).instructions.length > 0)
  }
  assert.equal(getModelProfile('gpt-5.6-luna').multiAgentVersion, 'v1')
  assert.equal(getModelProfile('gpt-6.3-astra').nodeReplAutoReviewRequired, true)
  assert.equal(loadGpt6Assets('gpt-6.3-astra').roleRoot.startsWith('<multi_agent_role>'), true)
  assert.equal(loadGpt6Assets('gpt-6.3-astra').modeExplicit.startsWith('<multi_agent_mode>'), true)
  assert.ok(loadGpt6Assets('gpt-6.3-astra').modeProactive.includes('Proactive multi-agent delegation is active.'))
  assert.equal(loadGpt6Assets('gpt-6.3-astra').roleSubagent.includes('You are an agent in a team'), true)

  const provenance = JSON.parse(await readFile(new URL('../assets/gpt-6/provenance.json', import.meta.url), 'utf8'))
  assert.equal(provenance.upstream.commit, 'def35dcf1e9d26e96d542cbe87d9db15d088cb6b')
  assert.ok(Object.keys(provenance.assets).length >= 19)
  for (const [relative, entry] of Object.entries(provenance.assets)) {
    const data = await readFile(new URL(`../${relative}`, import.meta.url))
    const hash = createHash('sha256').update(data).digest('hex')
    assert.equal(hash, entry.sha256, `${relative} hash must match provenance`)
  }
})

test('matched slugs address per-model GPT-6 assets for namespaced and prefix slugs', () => {
  assert.equal(findModelProfileMatch('openai-codex/gpt-6-luna')?.slug, 'gpt-6-luna')
  assert.equal(findModelProfileMatch('gpt-6-luna-preview')?.slug, 'gpt-6-luna')
  assert.equal(findModelProfileMatch('custom/gpt-6.2-sol')?.slug, 'gpt-6.2-sol')
  assert.equal(resolveModelAssetSlug('openai-codex/gpt-6-luna'), 'gpt-6-luna')
  assert.equal(resolveModelAssetSlug('gpt-6-luna-preview'), 'gpt-6-luna')
  assert.equal(resolveModelAssetSlug('custom/gpt-6.2-sol'), 'gpt-6.2-sol')
  assert.equal(resolveModelAssetSlug('gpt-5.5'), 'gpt-5.5')
  assert.equal(resolveModelAssetSlug('unknown-model'), undefined)

  const astra = loadGpt6Assets('gpt-6.3-astra')
  const luna = loadGpt6Assets('gpt-6-luna')
  for (const slug of ['openai-codex/gpt-6-luna', 'gpt-6-luna-preview']) {
    const assets = loadGpt6Assets(slug)
    assert.equal(assets.matchedSlug, 'gpt-6-luna', `${slug} matched slug`)
    assert.equal(assets.instructions, luna.instructions, `${slug} instructions`)
    assert.equal(assets.roleRoot, luna.roleRoot, `${slug} role root`)
    assert.equal(assets.roleSubagent, luna.roleSubagent, `${slug} role subagent`)
    assert.deepEqual(assets.additionalTools, luna.additionalTools, `${slug} additional tools`)
    assert.notEqual(assets.instructions, astra.instructions, `${slug} must not use gpt-6.3 assets`)
    assert.notEqual(assets.roleRoot, astra.roleRoot, `${slug} must not use gpt-6.3 role`)
  }
  const sol = loadGpt6Assets('gpt-6.2-sol')
  for (const slug of ['custom/gpt-6.2-sol', 'gpt-6.2-sol-preview']) {
    const assets = loadGpt6Assets(slug)
    assert.equal(assets.matchedSlug, 'gpt-6.2-sol')
    assert.equal(assets.instructions, sol.instructions)
    assert.notEqual(assets.instructions, astra.instructions)
  }
})

test('synthetic prompt asset and stripping mirror official models-manager/prompt.md', async () => {
  const prompt = await readFile(new URL('../assets/synthetic/prompt.md', import.meta.url), 'utf8')
  assert.equal(Buffer.byteLength(prompt, 'utf8'), 20903)
  assert.ok(prompt.startsWith('You are a coding agent running in the Codex CLI'))
  assert.equal(syntheticInstructionsText(true), prompt)
  assert.equal(syntheticInstructionsText(false), withoutUpdatePlanInstructions(prompt))
  assert.equal(syntheticInstructionsText(), withoutUpdatePlanInstructions(prompt))
  assert.equal(syntheticInstructionsText(false).includes('## Planning'), false)
  assert.equal(syntheticInstructionsText(false).includes('update_plan'), false)
  assert.equal(syntheticInstructionsText(false).length, 16979)
  const provenance = JSON.parse(await readFile(new URL('../assets/synthetic/provenance.json', import.meta.url), 'utf8'))
  const entry = provenance.assets['assets/synthetic/prompt.md']
  assert.equal(entry.sha256, createHash('sha256').update(Buffer.from(prompt, 'utf8')).digest('hex'))
  assert.equal(provenance.upstream.commit, 'def35dcf1e9d26e96d542cbe87d9db15d088cb6b')
  assert.equal(
    withoutUpdatePlanInstructions(
      'Before.\n\n## Planning\nYou have access to an `update_plan` tool which tracks steps.\n\n### Examples\nKeep steps current.\n\n## Work\nImplement.\n\n## `update_plan`\nUpdate the checklist.\n\n# Next\n## Planning\nDiscuss architecture and inspect update_plan before editing.\n',
    ),
    'Before.\n\n## Work\nImplement.\n\n# Next\n## Planning\nDiscuss architecture and inspect update_plan before editing.\n',
  )
  assert.equal(
    withoutUpdatePlanInstructions(
      '# Plan Mode\nKeep planning.\n\n## Plan Mode vs update_plan tool\nThe tools are separate.\n\n## Execution\nDo not edit.\n\n## Plan tool\nWhen using the planning tool:\n- Update steps.\n',
    ),
    '# Plan Mode\nKeep planning.\n\n## Execution\nDo not edit.\n\n',
  )
  assert.equal(
    withoutUpdatePlanInstructions(
      'Keep working.\n- Use the plan tool to explain the work\n    - Skip simple tasks.\n    - Keep steps current.\n- Explain discoveries.\n- If you create a checklist or task list, update its statuses.\n\nProgress visibility:\nIf update_plan is available, use it for complex work.\n\nCompletion:\nVerify the result.\n',
    ),
    'Keep working.\n- Explain discoveries.\n\nCompletion:\nVerify the result.\n',
  )
})

test('extracted per-model capabilities and role/mode assets match models.json', async () => {
  const astra = getModelProfile('gpt-6.3-astra')
  assert.deepEqual(astra.experimentalSupportedTools, [
    'request_user_input_async',
    'send_message_to_user_async',
    'clock',
    'literature_search_query',
    'multi_agent_v2_in_code_mode',
  ])
  assert.equal(astra.multiAgentReasoningEffort, 'xhigh')
  assert.ok(astra.persistentInstructions.startsWith('## Overview'))
  assert.equal(astra.persistentTurnBudget.deadlineTemplate, 'The task deadline is {{ deadline }}.')
  assert.equal(astra.persistentTurnBudget.budgetSeconds, 86400)
  assert.equal(astra.persistentTurnBudget.refreshIntervalSeconds, 43200)
  assert.ok(astra.multiAgentRole.root.startsWith('You are `/root`'))
  assert.ok(astra.multiAgentRole.subagent.startsWith('You are an agent in a team'))
  assert.equal(astra.multiAgentMode, null)

  const astra6 = getModelProfile('gpt-6-astra')
  assert.deepEqual(astra6.experimentalSupportedTools, ['send_user_message_async', 'clock'])
  assert.equal(astra6.multiAgentReasoningEffort, 'xhigh')
  assert.ok(astra6.persistentInstructions.startsWith('## Overview'))
  assert.equal(astra6.persistentTurnBudget, null)

  const sol = getModelProfile('gpt-5.6-sol')
  assert.deepEqual(sol.experimentalSupportedTools, [])
  assert.equal(sol.multiAgentVersion, 'v2')
  assert.equal(sol.multiAgentReasoningEffort, null)
  assert.equal(sol.persistentInstructions, null)
  assert.equal(sol.persistentTurnBudget, null)
  assert.equal(sol.multiAgentRole, null)
  assert.equal(getModelProfile('gpt-5.6-luna').multiAgentVersion, 'v1')
  assert.equal(getModelProfile('gpt-5.6-luna').multiAgentRole, null)

  const defaultRoot = await readFile(new URL('../assets/gpt-6/defaults/role_root.md', import.meta.url), 'utf8')
  const defaultSubagent = await readFile(new URL('../assets/gpt-6/defaults/role_subagent.md', import.meta.url), 'utf8')
  const solAssets = loadGpt6Assets('gpt-5.6-sol')
  assert.ok(solAssets.roleRoot.startsWith(defaultRoot))
  assert.ok(solAssets.roleRoot.includes('You can spawn sub-agents to handle subtasks'))
  assert.ok(solAssets.roleRoot.includes('All agents share the same directory'))
  assert.ok(solAssets.roleRoot.includes('There are 4 available concurrency slots'))
  assert.ok(solAssets.roleRoot.endsWith('set `fork_turns` to `"none"`.'))
  assert.ok(solAssets.roleSubagent.startsWith(defaultSubagent))
  assert.ok(solAssets.roleSubagent.includes('You can spawn sub-agents to handle subtasks'))
  assert.ok(solAssets.roleSubagent.includes('There are 4 available concurrency slots'))
  assert.notEqual(solAssets.roleRoot, loadGpt6Assets('gpt-6.3-astra').roleRoot)
  assert.equal(multiAgentRoleTextForModel('gpt-5.6-sol').length, 2235)
  assert.equal(multiAgentRoleBlockForModel('gpt-5.6-sol').length, 2272)
  assert.equal(multiAgentRoleBlockForModel('gpt-6-astra').length, 2400)
  assert.equal(multiAgentRoleBlockForModel('gpt-6.3-astra'), loadGpt6Assets('gpt-6.3-astra').roleRoot)

  const explicit = multiAgentModeTextForModel('gpt-6.3-astra', 'low')
  const proactive = multiAgentModeTextForModel('gpt-6.3-astra', 'ultra')
  assert.equal(explicit.length, 234)
  assert.ok(explicit.startsWith('Any earlier instruction enabling proactive multi-agent delegation'))
  assert.equal(proactive.length, 483)
  assert.ok(proactive.startsWith('Proactive multi-agent delegation is active.'))

  assert.deepEqual(
    loadGpt6Assets('gpt-6-astra').additionalTools.map((namespace) => [namespace.name, namespace.tools.map((tool) => tool.name)]),
    [
      ['functions', ['exec', 'wait', 'request_user_input_async', 'list_agent_models']],
      ['clock', ['sleep']],
      ['collaboration', ['followup_task', 'interrupt_agent', 'list_agents', 'send_message', 'spawn_agent', 'wait_agent']],
    ],
  )
  assert.deepEqual(
    loadGpt6Assets('gpt-5.6-sol').additionalTools.map((namespace) => [namespace.name, namespace.tools.map((tool) => tool.name)]),
    [
      ['functions', ['exec', 'wait', 'list_agent_models']],
      ['collaboration', ['followup_task', 'interrupt_agent', 'list_agents', 'send_message', 'spawn_agent', 'wait_agent']],
    ],
  )
  assert.deepEqual(
    loadGpt6Assets('gpt-5.6-luna').additionalTools.map((namespace) => [namespace.name, namespace.tools.map((tool) => tool.name)]),
    [['functions', ['exec', 'wait']]],
  )
})

test('persistent and ultra helpers follow official effort and catalog data', () => {
  assert.deepEqual(supportedReasoningLevelsFor('gpt-6.3-astra'), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])
  assert.deepEqual(supportedReasoningLevelsFor('gpt-5.6-luna'), ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(supportedReasoningLevelsFor('unknown-model'), [])
  assert.equal(resolveReasoningEffortForModel('gpt-6.3-astra', 'persistent'), 'disabled')
  assert.equal(resolveReasoningEffortForModel('gpt-6.3-astra', 'ultra'), 'xhigh')
  assert.equal(resolveReasoningEffortForModel('gpt-6.3-astra', 'high'), 'high')
  assert.equal(resolveReasoningEffortForModel('gpt-6.3-astra', 'max'), 'max')
  assert.equal(resolveReasoningEffortForModel('gpt-6-sol', 'ultra'), 'max')
  assert.equal(resolveReasoningEffortForModel('gpt-5.6-sol', 'ultra'), 'max')
  assert.equal(resolveReasoningEffortForModel('gpt-5.6-luna', 'ultra'), 'max')
  assert.equal(resolveReasoningEffortForModel('unknown-model', 'persistent'), 'disabled')
  assert.equal(resolveReasoningEffortForModel('unknown-model', 'ultra'), 'medium')
  assert.equal(normalizeReasoningEffortForModel('gpt-6.3-astra', 'ultra'), 'ultra')
  assert.equal(normalizeReasoningEffortForModel('gpt-6.3-astra', 'persistent'), 'persistent')
  assert.equal(normalizeReasoningEffortForModel('gpt-5.6-sol', 'persistent'), 'low')
  assert.equal(normalizeReasoningEffortForModel('gpt-5.6-luna', 'persistent'), 'medium')
  assert.equal(normalizeReasoningEffortForModel('unknown-model', 'persistent'), 'persistent')

  assert.ok(persistentInstructionsForModel('gpt-6.3-astra').startsWith('## Overview'))
  assert.ok(persistentInstructionsForModel('gpt-5.6-sol').startsWith('## Proactivity'))
  const rendered = renderPersistentModeInstructions('gpt-6.3-astra', {
    approvalRequestTool: 'functions.request_user_input_async',
    asyncMessageTool: 'functions.send_message_to_user_async',
  })
  assert.equal(rendered.includes('{{'), false)
  assert.ok(rendered.includes('functions.send_message_to_user_async'))
  const builtinRendered = renderPersistentModeInstructions('gpt-5.6-sol', {
    approvalRequestTool: 'functions.request_user_input_async',
    asyncMessageTool: 'functions.send_message_to_user_async',
  })
  assert.equal(builtinRendered.includes('{{'), false)
  assert.ok(builtinRendered.includes('via functions.request_user_input_async'))
  assert.ok(builtinRendered.includes('`functions.send_message_to_user_async`'))
  assert.deepEqual(persistentTurnBudgetForModel('gpt-6.3-astra'), {
    instructions: getModelProfile('gpt-6.3-astra').persistentTurnBudget.instructions,
    deadlineTemplate: 'The task deadline is {{ deadline }}.',
    budgetSeconds: 86400,
    refreshIntervalSeconds: 43200,
  })
  assert.equal(persistentTurnBudgetForModel('gpt-5.6-sol'), null)
  assert.deepEqual(renderPersistentTurnBudget('gpt-6.3-astra', '2026-01-02T03:04:05Z'), {
    instructions: getModelProfile('gpt-6.3-astra').persistentTurnBudget.instructions,
    deadlineMessage: 'The task deadline is 2026-01-02T03:04:05Z.',
  })
  assert.equal(renderPersistentTurnBudget('gpt-5.6-sol', '2026-01-02T03:04:05Z'), null)
})

test('effective multi-agent version honors model profile and config overrides', () => {
  assert.equal(effectiveMultiAgentVersion('gpt-6.3-astra'), 'v2')
  assert.equal(effectiveMultiAgentVersion('gpt-5.6-luna'), 'v1')
  assert.equal(effectiveMultiAgentVersion('gpt-5.5'), 'v1')
  assert.equal(effectiveMultiAgentVersion('unknown-model'), 'v1')
  assert.equal(effectiveMultiAgentVersion('gpt-6.3-astra', { multiAgentConfig: { agentsEnabled: false } }), 'disabled')
  assert.equal(effectiveMultiAgentVersion('gpt-5.5', { multiAgentConfig: { v2: { enabled: true } } }), 'v2')
  assert.equal(effectiveMultiAgentVersion('gpt-5.6-luna', { multiAgentConfig: { v2: { enabled: true } } }), 'v2')
  assert.equal(effectiveMultiAgentVersion('gpt-6.3-astra', { multiAgentConfig: { v2: { enabled: true }, agentsEnabled: false } }), 'v2')
  assert.equal(effectiveMultiAgentVersion('gpt-5.5', { multiAgentConfig: { multiAgentEnabled: false } }), 'disabled')
  assert.equal(effectiveMultiAgentVersion('gpt-6.3-astra', { multiAgentConfig: { multiAgentEnabled: false } }), 'v2')
})

test('RLite additional tools follow per-model experimental tools and V1/V2 surfaces', () => {
  const names = [
    'exec', 'wait', 'request_user_input_async', 'send_message_to_user_async', 'list_agent_models',
    'sleep', 'clock__curr_time', 'followup_task', 'interrupt_agent', 'list_agents', 'send_message',
    'spawn_agent', 'wait_agent', 'send_input', 'resume_agent', 'close_agent',
    'get_goal', 'create_goal', 'update_goal', 'request_user_input',
  ]
  const tools = names.map((name) => ({ name, description: name, parameters: { type: 'object', properties: {} } }))
  const build = (model, overrides = {}) => buildRliteAdditionalTools({
    rlite: loadGpt6Assets(model),
    options: { tools },
    config: {},
    modelProfile: getModelProfile(model),
    ...overrides,
  })
  const namespaces = (definitions) => definitions.map((namespace) => [
    namespace.name,
    namespace.tools.map((tool) => tool.name),
  ])
  const execDescription = (definitions) => definitions
    .find((namespace) => namespace.name === 'functions')
    ?.tools.find((tool) => tool.name === 'exec')?.description ?? ''

  const astra = build('gpt-6.3-astra')
  assert.deepEqual(namespaces(astra), [
    ['functions', ['exec', 'wait', 'request_user_input_async', 'send_message_to_user_async', 'list_agent_models']],
    ['clock', ['sleep']],
    ['collaboration', ['followup_task', 'interrupt_agent', 'list_agents', 'send_message', 'spawn_agent', 'wait_agent']],
  ])
  assert.equal(execDescription(astra).includes('clock__curr_time'), true)
  assert.equal(execDescription(astra).includes('### `list_agent_models`'), false)

  const astra6 = build('gpt-6-astra')
  assert.deepEqual(namespaces(astra6), [
    ['functions', ['exec', 'wait', 'request_user_input_async', 'list_agent_models']],
    ['clock', ['sleep']],
    ['collaboration', ['followup_task', 'interrupt_agent', 'list_agents', 'send_message', 'spawn_agent', 'wait_agent']],
  ])
  assert.equal(execDescription(astra6).includes('clock__curr_time'), true)

  const sol = build('gpt-5.6-sol')
  assert.deepEqual(namespaces(sol), [
    ['functions', ['exec', 'wait', 'list_agent_models']],
    ['collaboration', ['followup_task', 'interrupt_agent', 'list_agents', 'send_message', 'spawn_agent', 'wait_agent']],
  ])
  assert.equal(execDescription(sol).includes('clock__curr_time'), false)
  assert.equal(execDescription(sol).includes('## clock'), false)
  assert.equal(execDescription(sol).includes('### `list_agent_models`'), false)

  const luna = build('gpt-5.6-luna')
  assert.deepEqual(namespaces(luna), [['functions', ['exec', 'wait']]])
  assert.equal(execDescription(luna).includes('### `list_agent_models`'), true)
  assert.equal(execDescription(luna).includes('clock__curr_time'), false)
  assert.equal(execDescription(luna).includes('## clock'), false)
  assert.equal(rliteMultiAgentSurface({ modelProfile: getModelProfile('gpt-5.6-luna') }), 'v1')
  assert.deepEqual(rliteDeferredToolNamespaces({ modelProfile: getModelProfile('gpt-5.6-luna') }), {
    multi_agent_v1: 'Tools for spawning and managing sub-agents.',
  })
  assert.equal(rliteMultiAgentSurface({ modelProfile: getModelProfile('gpt-6.3-astra') }), 'v2')
  assert.deepEqual(rliteDeferredToolNamespaces({ modelProfile: getModelProfile('gpt-6.3-astra') }), {})

  const autoReview = build('codex-auto-review')
  assert.deepEqual(namespaces(autoReview), [['functions', ['exec', 'wait']]])
  assert.equal(execDescription(autoReview).includes('### `list_agent_models`'), true)
  assert.equal(rliteMultiAgentSurface({ modelProfile: getModelProfile('codex-auto-review') }), 'v1')

  const lunaV2 = build('gpt-5.6-luna', { config: { multiAgentConfig: { v2: { enabled: true } } } })
  assert.deepEqual(namespaces(lunaV2), [
    ['functions', ['exec', 'wait', 'list_agent_models']],
    ['collaboration', ['followup_task', 'interrupt_agent', 'list_agents', 'send_message', 'spawn_agent', 'wait_agent']],
  ])
  assert.equal(execDescription(lunaV2).includes('### `list_agent_models`'), false)

  const disabled = build('gpt-6.3-astra', { config: { multiAgentConfig: { agentsEnabled: false } } })
  assert.deepEqual(namespaces(disabled), [
    ['functions', ['exec', 'wait', 'request_user_input_async', 'send_message_to_user_async']],
    ['clock', ['sleep']],
  ])
  assert.deepEqual(rliteDeferredToolNamespaces({
    modelProfile: getModelProfile('gpt-6.3-astra'),
    config: { multiAgentConfig: { agentsEnabled: false } },
  }), {})
  const disableNative = build('gpt-6.3-astra', { config: { multiAgentConfig: { v2: { disableNativeTools: true } } } })
  assert.equal(rliteMultiAgentSurface({
    modelProfile: getModelProfile('gpt-6.3-astra'),
    config: { multiAgentConfig: { v2: { disableNativeTools: true } } },
  }), 'disabled')
  assert.equal(namespaces(disableNative).some(([name]) => name === 'collaboration'), false)

  const review = build('gpt-6.3-astra', { isReview: true })
  assert.deepEqual(namespaces(review), [
    ['functions', ['exec', 'wait']],
    ['clock', ['sleep']],
  ])
  assert.equal(execDescription(review).includes('### `list_agent_models`'), false)
  assert.deepEqual(rliteDeferredToolNamespaces({
    modelProfile: getModelProfile('gpt-6.3-astra'),
    isReview: true,
  }), {})

  const v2Child = build('gpt-6.3-astra', { isSubagent: true })
  assert.deepEqual(namespaces(v2Child), [
    ['functions', ['exec', 'wait', 'list_agent_models']],
    ['clock', ['sleep']],
    ['collaboration', ['followup_task', 'interrupt_agent', 'list_agents', 'send_message', 'spawn_agent', 'wait_agent']],
  ])
  const v1Child = build('gpt-5.6-luna', { isSubagent: true })
  assert.deepEqual(namespaces(v1Child), [['functions', ['exec', 'wait']]])
  assert.equal(execDescription(v1Child).includes('### `list_agent_models`'), false)
  assert.deepEqual(rliteDeferredToolNamespaces({
    modelProfile: getModelProfile('gpt-5.6-luna'),
    isSubagent: true,
  }), {})

  const legacy = build('gpt-6.3-astra', { legacyRliteSurface: true })
  assert.deepEqual(namespaces(legacy), [
    ['functions', ['exec', 'wait', 'request_user_input_async', 'send_message_to_user_async']],
    ['clock', ['sleep']],
  ])
  assert.equal(execDescription(legacy).includes('### `list_agent_models`'), true)
  assert.deepEqual(rliteDeferredToolNamespaces({
    modelProfile: getModelProfile('gpt-6.3-astra'),
    legacyRliteSurface: true,
  }), { multi_agent_v1: 'Tools for spawning and managing sub-agents.' })

  const namespacedLuna = build('openai-codex/gpt-6-luna', {
    rlite: loadGpt6Assets('openai-codex/gpt-6-luna'),
    modelProfile: getModelProfile('openai-codex/gpt-6-luna'),
  })
  assert.deepEqual(namespaces(namespacedLuna), [
    ['functions', ['exec', 'wait', 'request_user_input_async', 'list_agent_models']],
    ['clock', ['sleep']],
    ['collaboration', ['followup_task', 'interrupt_agent', 'list_agents', 'send_message', 'spawn_agent', 'wait_agent']],
  ])
})

test('model switch handles effort-only ultra mode updates and target model assets', () => {
  const astra = loadGpt6Assets('gpt-6.3-astra')
  const proactiveBlock = `<multi_agent_mode>${astra.modeProactive}</multi_agent_mode>`
  const explicitBlock = astra.modeExplicit
  assert.deepEqual(buildModelSwitchBlocks({
    previousModel: 'gpt-6.3-astra',
    currentModel: 'gpt-6.3-astra',
    previousEffort: 'low',
    currentEffort: 'ultra',
  }), [proactiveBlock])
  assert.deepEqual(buildModelSwitchBlocks({
    previousModel: 'gpt-6.3-astra',
    currentModel: 'gpt-6.3-astra',
    previousEffort: 'ultra',
    currentEffort: 'high',
  }), [explicitBlock])
  assert.deepEqual(buildModelSwitchBlocks({
    previousModel: 'gpt-6.3-astra',
    currentModel: 'gpt-6.3-astra',
    previousEffort: 'ultra',
    currentEffort: 'low',
  }), [explicitBlock])
  assert.deepEqual(buildModelSwitchBlocks({
    previousModel: 'gpt-6.3-astra',
    currentModel: 'gpt-6.3-astra',
    previousEffort: 'low',
    currentEffort: 'medium',
  }), [])
  assert.deepEqual(buildModelSwitchBlocks({
    previousModel: 'gpt-6.3-astra',
    currentModel: 'gpt-6.3-astra',
    previousEffort: 'ultra',
    currentEffort: 'ultra',
  }), [])
  assert.deepEqual(buildModelSwitchBlocks({
    previousModel: 'gpt-6.3-astra',
    currentModel: 'gpt-6.3-astra',
    previousEffort: 'low',
    currentEffort: 'ultra',
    modeHintText: 'Use custom delegation policy.',
  }), [])
  assert.deepEqual(buildModelSwitchBlocks({
    previousModel: 'gpt-6.3-astra',
    currentModel: 'gpt-6.3-astra',
    previousEffort: 'low',
    currentEffort: 'ultra',
    modeHintText: '',
  }), [])
  assert.deepEqual(buildModelSwitchBlocks({
    previousModel: 'gpt-5.6-luna',
    currentModel: 'gpt-5.6-luna',
    previousEffort: 'low',
    currentEffort: 'ultra',
  }), [])
  assert.deepEqual(buildModelSwitchBlocks({
    previousModel: 'gpt-5.5',
    currentModel: 'gpt-5.5',
    previousEffort: 'low',
    currentEffort: 'ultra',
  }), [])

  const luna = loadGpt6Assets('gpt-6-luna')
  const switched = buildModelSwitchBlocks({
    previousModel: 'gpt-6.3-astra',
    currentModel: 'gpt-6-luna-preview',
    previousEffort: 'low',
    currentEffort: 'low',
  })
  assert.equal(switched.length, 3)
  assert.ok(switched[0].includes(luna.instructions))
  assert.equal(switched[0].includes(astra.instructions), false)
  assert.equal(switched[1], `<multi_agent_role>${luna.roleRoot}</multi_agent_role>`)

  const v1Switch = buildModelSwitchBlocks({
    previousModel: 'gpt-6.3-astra',
    currentModel: 'gpt-5.6-luna',
    previousEffort: 'low',
    currentEffort: 'low',
  })
  assert.equal(v1Switch.length, 1)
  assert.ok(v1Switch[0].startsWith('<model_instructions>'))
  assert.ok(v1Switch[0].includes(loadGpt6Assets('gpt-5.6-luna').instructions))
  assert.equal(v1Switch[0].includes('<multi_agent_role>'), false)
  assert.equal(v1Switch[0].includes('<multi_agent_mode>'), false)

  const v1ToV2 = buildModelSwitchBlocks({
    previousModel: 'gpt-5.6-luna',
    currentModel: 'gpt-5.6-sol',
    previousEffort: 'low',
    currentEffort: 'low',
  })
  assert.equal(v1ToV2.length, 3)
  assert.ok(v1ToV2[1].startsWith('<multi_agent_role>You are `/root`'))
  assert.ok(v1ToV2[2].startsWith('<multi_agent_mode>Any earlier'))
})

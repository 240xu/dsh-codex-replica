import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import {
  classicInstructionsText,
  codexInstructionsForModel,
  getModelProfile,
  profileFor,
  requiresResponsesLite,
  loadGpt6Assets,
} from '../src/model-profiles.js'
import {
  apply as applyPromptInstructions,
  inject as promptInstructionsInject,
} from '../src/prompt-instructions-entry.js'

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
  assert.equal(codexInstructionsForModel('unknown-model'), classic)
  assert.equal(
    codexInstructionsForModel('gpt-5.5', { updatePlanEnabled: true }),
    classicInstructionsText(true),
  )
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

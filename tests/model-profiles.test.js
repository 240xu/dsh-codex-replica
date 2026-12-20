import test from 'node:test'
import assert from 'node:assert/strict'
import { getModelProfile, profileFor, requiresResponsesLite, loadGpt6Assets } from '../src/model-profiles.js'

test('official model profiles distinguish classic gpt-5.5 from gpt-6 Responses Lite models', () => {
  const gpt6 = getModelProfile('gpt-6.3-astra')
  assert.equal(gpt6.useResponsesLite, true)
  assert.equal(gpt6.toolMode, 'code_mode_only')
  assert.equal(gpt6.multiAgentVersion, 'v2')
  assert.equal(gpt6.includeSkillsUsageInstructions, false)
  assert.equal(gpt6.defaultReasoningLevel, 'low')
  assert.equal(gpt6.defaultReasoningSummary, 'none')
  assert.equal(requiresResponsesLite('gpt-6.3-astra'), true)
  assert.equal(requiresResponsesLite('gpt-5.6-luna'), true)

  const gpt55 = getModelProfile('gpt-5.5')
  assert.equal(gpt55.useResponsesLite, false)
  assert.equal(gpt55.toolMode, null)
  assert.equal(gpt55.defaultReasoningLevel, 'medium')
  assert.equal(requiresResponsesLite('gpt-5.5'), false)

  assert.equal(getModelProfile('unknown-model'), null)
  assert.equal(profileFor('unknown-model').useResponsesLite, false)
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
})

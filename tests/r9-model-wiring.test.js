import { isolatedTestEnv } from './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { buildResponsesRequest } from '../src/responses-transport.js'
import { normalizeCompactionPolicyConfig, resolveModelCompactionProfile } from '../src/compaction-policy.js'
import { resetTokenBudgetRuntime, resolveTokenBudgetForModel } from '../src/token-budget-runtime.js'
import { profileFor } from '../src/model-profiles.js'
import {
  catalogListingProfiles,
  pickerVisibleCatalogProfiles,
  resetCustomModelCatalogCache,
} from '../src/model-catalog.js'
import {
  shadowBaseInstructions,
  shadowCompHash,
  shadowModelCatalogHashes,
} from '../src/shadow-context.js'
import { formatAgentModelOverrides } from '../src/agent-models.js'
import { wrapMcpToolDefinition } from '../src/mcp-runtime.js'
import {
  resetPresetTransportConfig,
  setPresetTransportConfig,
} from '../src/preset-config.js'

const msgs = [
  { role: 'system', content: [{ type: 'text', text: 'Base system' }] },
  { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
]

function transportConfig(modelCatalogJson, extra = {}) {
  return {
    provider: 'p',
    upstreamProvider: 'u',
    auth: 'api-key',
    baseURL: 'http://127.0.0.1:1',
    apiKeyEnv: 'X',
    modelCatalogJson,
    includeDshSkills: false,
    ...extra,
  }
}

function tempDir(prefix) {
  return mkdtempSync(join(isolatedTestEnv.temp, prefix))
}

test('classic, RLite and auxiliary requests follow profile support_verbosity/default_verbosity', () => {
  const doc = { models: [
    { slug: 'v-high', support_verbosity: true, default_verbosity: 'high' },
    { slug: 'v-null', support_verbosity: true, default_verbosity: null },
    { slug: 'v-off', support_verbosity: false, default_verbosity: 'high' },
    { slug: 'v-high-lite', use_responses_lite: true, support_verbosity: true, default_verbosity: 'high' },
    { slug: 'v-null-lite', use_responses_lite: true, support_verbosity: true, default_verbosity: null },
  ] }
  const classic = (model) => buildResponsesRequest({
    model, sessionId: `s-${model}`, messages: msgs, tools: [], reasoningEffort: 'medium',
  }, transportConfig(doc)).text
  assert.deepEqual(classic('v-high'), { verbosity: 'high' })
  assert.equal(classic('v-null'), undefined)
  assert.equal(classic('v-off'), undefined)
  assert.deepEqual(classic('v-high-lite'), { verbosity: 'high' })
  assert.equal(classic('v-null-lite'), undefined)

  const auxiliary = (model) => buildResponsesRequest({
    model,
    sessionId: `s-aux-${model}`,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'summarize' }] }],
    tools: [],
    purpose: 'session-title',
  }, transportConfig(doc)).text
  assert.deepEqual(auxiliary('v-high'), { verbosity: 'high' })
  assert.equal(auxiliary('v-null'), undefined)
  assert.equal(auxiliary('v-off'), undefined)
  assert.equal(auxiliary('unknown-model'), undefined)

  // Bundled profiles retain the official default (support true, default low).
  const bundled = buildResponsesRequest({
    model: 'gpt-5.5', sessionId: 's-bundled', messages: msgs, tools: [], reasoningEffort: 'medium',
  }, transportConfig(undefined))
  assert.deepEqual(bundled.text, { verbosity: 'low' })
})

test('custom catalog compaction profile overrides context window, limit and comp_hash', () => {
  const doc = { models: [
    { slug: 'gpt-5.5', context_window: 500000, max_context_window: 500000, auto_compact_token_limit: 400000, comp_hash: 'OVR5' },
    { slug: 'custom-ctx', context_window: 100000, max_context_window: 100000, auto_compact_token_limit: 80000, comp_hash: 'CCCC' },
  ] }
  const options = { modelCatalogJson: doc }
  const policy = normalizeCompactionPolicyConfig({})
  const overridden = resolveModelCompactionProfile('gpt-5.5', policy, options)
  assert.equal(overridden.known, true)
  assert.equal(overridden.contextWindow, 500000)
  assert.equal(overridden.autoCompactTokenLimit, 400000)
  assert.equal(overridden.compHash, 'OVR5')

  const custom = resolveModelCompactionProfile('custom-ctx', policy, options)
  assert.equal(custom.known, true)
  assert.equal(custom.contextWindow, 100000)
  assert.equal(custom.autoCompactTokenLimit, 80000)
  assert.equal(custom.compHash, 'CCCC')

  // Policy-captured catalog options keep callers without an explicit third argument wired.
  const policyWithCatalog = normalizeCompactionPolicyConfig({
    modelCatalogJson: doc,
  })
  assert.equal(resolveModelCompactionProfile('gpt-5.5', policyWithCatalog).contextWindow, 500000)
  assert.equal(resolveModelCompactionProfile('custom-ctx', policyWithCatalog).known, true)
})

test('custom catalog model_messages.token_budget defaults resolve and merge with official defaults', () => {
  const doc = { models: [
    { slug: 'custom-tb', model_messages: { token_budget: { enabled: true, use_history_notes_extension: true, reminder_threshold_tokens: 1234 } } },
    { slug: 'gpt-6.3-astra', model_messages: { token_budget: { enabled: true, use_history_notes_extension: true } } },
    { slug: 'custom-astragone', model_messages: { token_budget: null } },
  ] }
  const options = { modelCatalogJson: doc }
  resetTokenBudgetRuntime()
  try {
    assert.equal(profileFor('custom-tb', options).tokenBudget.enabled, true)
    const custom = resolveTokenBudgetForModel('custom-tb', { config: {}, catalogOptions: options })
    assert.ok(custom)
    assert.equal(custom.enabled, true)
    assert.equal(custom.useHistoryNotesExtension, true)
    assert.equal(custom.reminderThresholdTokens, 1234)
    assert.ok(typeof custom.reminderMessageTemplate === 'string' && custom.reminderMessageTemplate.length > 0)

    // Config-carried catalog options are derived without an explicit catalogOptions argument.
    const derived = resolveTokenBudgetForModel('custom-tb', { config: { modelCatalogJson: doc } })
    assert.equal(derived?.enabled, true)
    assert.equal(derived?.useHistoryNotesExtension, true)

    const astra = resolveTokenBudgetForModel('gpt-6.3-astra', { config: {}, catalogOptions: options })
    assert.equal(astra?.enabled, true)
    assert.equal(astra?.useHistoryNotesExtension, true)
    assert.ok(typeof astra?.reminderMessageTemplate === 'string' && astra.reminderMessageTemplate.length > 0)
    assert.equal(profileFor('custom-astragone', options).tokenBudget, null)
  } finally {
    resetTokenBudgetRuntime()
  }
})

test('shadow, tools, agent-models and MCP consumers share catalog listing and profile semantics', async () => {
  const sparse = { modelCatalogJson: { models: [
    { slug: 'custom-low', description: 'CUSTOM LOW', priority: -5, visibility: 'list' },
    { slug: 'gpt-5.5', description: 'HIDDEN 55', visibility: 'hide' },
  ] } }
  const visible = pickerVisibleCatalogProfiles(sparse)
  assert.ok(visible.some(({ slug }) => slug === 'custom-low'))
  assert.ok(visible.some(({ slug }) => slug === 'gpt-5.5') === false)
  assert.ok(visible.some(({ slug }) => slug === 'gpt-6.3-astra'))

  // Shadow hash uses the same overlay listing for an in-memory sparse catalog.
  const shadow = shadowModelCatalogHashes(sparse)
  const lines = visible.slice(0, 16).map((entry) => {
    const efforts = (entry.profile.supportedReasoningEfforts ?? [])
      .map((preset) => `${preset.effort}${preset.effort === entry.profile.defaultReasoningLevel ? ' (default)' : ''}`)
      .join(', ')
    const effortSuffix = efforts.length > 0 ? ` Reasoning efforts: ${efforts}.` : ''
    return `- \`${entry.slug}\`: ${entry.profile.description ?? ''}${effortSuffix}`
  })
  const listing = `Available model overrides (optional; inherited parent model is preferred):\n${lines.join('\n')}`
  const expectedHash = createHash('sha1').update(listing, 'utf8').digest('hex')
  assert.equal(shadow.modelCatalogChange, expectedHash)

  // agent-models uses the same listing options and parent profile lookup.
  const agentListing = formatAgentModelOverrides('gpt-5.5', {
    modelCatalogJson: {
      models: [
        { slug: 'custom-pick', description: 'PICK ME', priority: -10, visibility: 'list' },
        { slug: 'gpt-5.5', description: 'HIDDEN 55', visibility: 'hide' },
      ],
    },
  })
  assert.match(agentListing, /- `custom-pick`: PICK ME/)
  assert.doesNotMatch(agentListing, /- `gpt-5\.5`:/)
  assert.match(agentListing, /- `gpt-6\.3-astra`:/)

  // MCP content sanitization honors custom input_modalities from the active preset catalog.
  const mdoc = { models: [{ slug: 'custom-textonly', input_modalities: ['text'], description: 'TEXT ONLY' }] }
  resetPresetTransportConfig()
  try {
    setPresetTransportConfig({ modelCatalogJson: mdoc })
    const wrapped = wrapMcpToolDefinition({
      name: 'mcp__srv__echo',
      description: 'echo',
      parameters: { type: 'object', properties: {} },
      async execute() {
        return { content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }] }
      },
    }, ['srv'])
    const result = await wrapped.execute({}, {
      agent: { session: { requestHeader: () => ({ config: { model: 'custom-textonly' } }) } },
      toolCallId: 'call-1',
    })
    assert.equal(result.content[0].type, 'text')
    assert.match(result.content[0].text, /image content omitted because you do not support image input/)
  } finally {
    resetPresetTransportConfig()
  }

  // Explicit show_in_picker input does not override visibility (official ModelPreset rule).
  const explicit = { modelCatalogJson: { models: [
    { slug: 'hidden-explicit', visibility: 'hide', show_in_picker: true },
    { slug: 'list-explicit', visibility: 'list', show_in_picker: false },
  ] } }
  assert.equal(profileFor('hidden-explicit', explicit).showInPicker, false)
  assert.equal(profileFor('list-explicit', explicit).showInPicker, true)
  assert.equal(pickerVisibleCatalogProfiles(explicit).some(({ slug }) => slug === 'hidden-explicit'), false)
  assert.equal(pickerVisibleCatalogProfiles(explicit).some(({ slug }) => slug === 'list-explicit'), true)
})

test('catalogPath drives shadow hashes and official file catalogs replace bundled listing', () => {
  const dir = tempDir('r9-shadow-catalog-')
  const home = join(dir, 'home')
  mkdirSync(home, { recursive: true })
  const catalogPath = join(home, 'catalog.json')
  writeFileSync(catalogPath, JSON.stringify({
    models: [{ slug: 'gpt-5.5', description: 'only', visibility: 'list' }],
  }), 'utf8')
  resetCustomModelCatalogCache()
  try {
    const byPath = shadowModelCatalogHashes({ catalogPath })
    const objectOptions = {
      modelCatalogJson: { models: [{ slug: 'gpt-5.5', description: 'only', visibility: 'list' }] },
    }
    const byObject = shadowModelCatalogHashes(objectOptions)
    assert.notEqual(byPath.modelCatalogChange, byObject.modelCatalogChange)
    const pathVisible = pickerVisibleCatalogProfiles({ catalogPath })
    assert.equal(pathVisible.length, 1)
    const pathLines = pathVisible.map((entry) => {
      const efforts = (entry.profile.supportedReasoningEfforts ?? [])
        .map((preset) => `${preset.effort}${preset.effort === entry.profile.defaultReasoningLevel ? ' (default)' : ''}`)
        .join(', ')
      const effortSuffix = efforts.length > 0 ? ` Reasoning efforts: ${efforts}.` : ''
      return `- \`${entry.slug}\`: ${entry.profile.description ?? ''}${effortSuffix}`
    })
    const pathListing = `Available model overrides (optional; inherited parent model is preferred):\n${pathLines.join('\n')}`
    assert.equal(
      byPath.modelCatalogChange,
      createHash('sha1').update(pathListing, 'utf8').digest('hex'),
    )
    assert.equal(catalogListingProfiles({ catalogPath }).length, 1)
    assert.ok(catalogListingProfiles(objectOptions).length > 1)
  } finally {
    resetCustomModelCatalogCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('shadow catalog helpers tolerate null options', () => {
  assert.ok(shadowBaseInstructions('gpt-5.5', null).length > 0)
  assert.equal(typeof shadowCompHash('gpt-5.5', null), 'string')
  assert.ok(typeof shadowModelCatalogHashes(null).modelCatalogChange === 'string')
})

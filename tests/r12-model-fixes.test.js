import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { apply as applyCompaction } from '../src/compaction-entry.js'
import { getCompactionEffort, resetCompactionTriggerMetadataForTests } from '../src/compaction-state.js'
import { normalizeCompactionPolicyConfig, resolveModelCompactionProfile } from '../src/compaction-policy.js'
import { registerBridgeCatalogOptions, resetPresetTransportConfig } from '../src/preset-config.js'
import { formatAgentModelOverrides } from '../src/agent-models.js'
import {
  catalogListingProfiles,
  customModelCatalogMode,
  pickerVisibleCatalogProfiles,
  resetCustomModelCatalogCache,
} from '../src/model-catalog.js'
import {
  codexInstructionsForModel,
  getModelProfile,
  loadGpt6Assets,
  profileFor,
  resolveModelAssetSlug,
  resolveReviewModelProfile,
  syntheticInstructionsText,
  tokenBudgetDefaultsFor,
} from '../src/model-profiles.js'
import {
  shadowBaseInstructions,
  shadowCompHash,
  shadowModelCatalogHashes,
  shadowMultiAgentVersion,
} from '../src/shadow-context.js'
import { resetTokenBudgetRuntime, resolveTokenBudgetForModel } from '../src/token-budget-runtime.js'
import { isolatedTestEnv } from './helpers/isolated-env.js'

function modelSwitchCatalog(levels, expectedCompHash = '1111') {
  return {
    models: [
      {
        slug: 'gpt-5.5',
        supported_reasoning_levels: levels.map((effort) => ({ effort, description: effort })),
        default_reasoning_level: levels[levels.length - 1],
        comp_hash: expectedCompHash,
      },
      {
        slug: 'gpt-6.3-astra',
        use_responses_lite: true,
        supported_reasoning_levels: levels.map((effort) => ({ effort, description: effort })),
        default_reasoning_level: levels[levels.length - 1],
        comp_hash: '2222',
        context_window: 272000,
        max_context_window: 272000,
      },
    ],
  }
}

async function runModelSwitchCase({ provider, config }) {
  resetCompactionTriggerMetadataForTests()
  const observed = []
  const sessionId = `r12-b1-${provider}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const engine = {
    async compactPressure() { return 'fallback-original' },
    async compactIfNeeded() { return null },
    async compactNow() { return null },
    async compactRegion() {
      observed.push(getCompactionEffort(sessionId))
      return 'compacted'
    },
  }
  const session = {
    id: sessionId,
    surface: { nodes: [1, 2] },
    eventAt: (seq) => ({ type: 'message', seq }),
    snapshotEvents: () => [],
    requestHeader: () => ({ config: { model: 'gpt-5.5', provider } }),
  }
  const agent = {
    session,
    model: { current: () => ({ model: 'gpt-6.3-astra' }) },
  }
  const ctx = {
    compaction: engine,
    get(name) {
      if (name === 'tokenMeter') return { measure: () => ({ totalTokens: 1234 }) }
      return undefined
    },
  }
  applyCompaction(ctx, { ...config, hooksEnabled: false, hooks: false })
  const result = await engine.compactPressure(agent, {
    config: { model: 'gpt-6.3-astra', reasoningEffort: 'xhigh', provider },
  }, undefined, false)
  return { result, observed }
}

test('B-MODEL-1: model-switch compaction clamps previous-model effort with the preset catalog', async () => {
  const expectedByLevels = [
    [['low', 'high'], 'low'],
    [['low', 'high', 'max'], 'high'],
  ]
  for (const [levels, expected] of expectedByLevels) {
    const catalog = modelSwitchCatalog(levels)
    const { result, observed } = await runModelSwitchCase({
      provider: 'r12-b1-preset-provider',
      config: { modelCatalogJson: catalog },
    })
    assert.equal(result, 'compacted')
    assert.deepEqual(observed, [expected], `levels ${levels.join(',')} must clamp to ${expected}`)
  }
})

test('B-MODEL-1: model-switch compaction clamps previous-model effort with a binding catalog', async () => {
  const catalog = modelSwitchCatalog(['low', 'high'])
  resetPresetTransportConfig()
  const provider = `r12-b1-binding-${process.pid}`
  const unregister = registerBridgeCatalogOptions(provider, { modelCatalogJson: catalog })
  try {
    const { result, observed } = await runModelSwitchCase({
      provider,
      config: {},
    })
    assert.equal(result, 'compacted')
    assert.deepEqual(observed, ['low'])
  } finally {
    unregister()
    resetPresetTransportConfig()
  }
})

const MULTI_AGENT_CATALOG = {
  models: [
    {
      slug: 'custom-v3',
      display_name: 'Custom V3 Parent',
      description: 'V3 parent model',
      multi_agent_version: 'v3',
      visibility: 'list',
      supported_reasoning_levels: [{ effort: 'high', description: 'High' }],
      default_reasoning_level: 'high',
    },
    {
      slug: 'disabled-child',
      display_name: 'Disabled Child',
      description: 'DISABLED CHILD',
      multi_agent_version: 'disabled',
      visibility: 'list',
      priority: 2,
      supported_reasoning_levels: [{ effort: 'low', description: 'Low' }],
      default_reasoning_level: 'low',
    },
  ],
}

function catalogListingHash(visible) {
  const lines = visible.slice(0, 16).map(({ slug, profile }) => {
    const efforts = (profile.supportedReasoningEfforts ?? [])
      .map((preset) => `${preset.effort}${preset.effort === profile.defaultReasoningLevel ? ' (default)' : ''}`)
      .join(', ')
    const effortSuffix = efforts.length > 0 ? ` Reasoning efforts: ${efforts}.` : ''
    return `- \`${slug}\`: ${profile.description ?? ''}${effortSuffix}`
  })
  return `Available model overrides (optional; inherited parent model is preferred):\n${lines.join('\n')}`
}

function listingHash(entries) {
  return createHash('sha1').update(catalogListingHash(entries), 'utf8').digest('hex')
}

test('B-MODEL-2: v3 parent and features.multi_agent_v2 filter disabled models from spawn listing and shadow hash', async () => {
  const dir = await mkdtemp(join(isolatedTestEnv.temp, 'r12-b2-'))
  try {
    const catalogOptions = { modelCatalogJson: MULTI_AGENT_CATALOG }

    // v3 model: effective version is v3, which uses the V2 runtime.
    assert.equal(shadowMultiAgentVersion('custom-v3', catalogOptions), 'v3')
    const v3Listing = formatAgentModelOverrides('custom-v3', catalogOptions)
    assert.match(v3Listing, /custom-v3/)
    assert.doesNotMatch(v3Listing, /disabled-child/)
    const visible = pickerVisibleCatalogProfiles(catalogOptions)
    const filtered = visible.filter(({ profile }) => profile.multiAgentVersion !== 'disabled')
    assert.equal(
      shadowModelCatalogHashes({ ...catalogOptions, model: 'custom-v3' }).modelCatalogChange,
      listingHash(filtered),
    )
    assert.notEqual(
      shadowModelCatalogHashes({ ...catalogOptions, model: 'custom-v3' }).modelCatalogChange,
      listingHash(visible),
    )

    // features.multi_agent_v2 forces V2 runtime even for gpt-5.5 (v1 default).
    const homeV2 = join(dir, 'home-v2')
    await mkdir(homeV2, { recursive: true })
    await writeFile(join(homeV2, 'config.toml'), '[features.multi_agent_v2]\nenabled = true\n', 'utf8')
    const v2Options = { ...catalogOptions, codexHome: homeV2, env: {} }
    assert.equal(shadowMultiAgentVersion('gpt-5.5', v2Options), 'v2')
    const v2Listing = formatAgentModelOverrides('gpt-5.5', v2Options)
    assert.doesNotMatch(v2Listing, /disabled-child/)
    assert.equal(
      shadowModelCatalogHashes(v2Options).modelCatalogChange,
      listingHash(filtered),
    )
    assert.notEqual(
      shadowModelCatalogHashes(v2Options).modelCatalogChange,
      listingHash(visible),
    )

    // Control: default V1 runtime keeps disabled models available.
    assert.equal(shadowMultiAgentVersion('gpt-5.5', catalogOptions), 'v1')
    assert.match(formatAgentModelOverrides('gpt-5.5', catalogOptions), /disabled-child/)
    assert.equal(shadowModelCatalogHashes(catalogOptions).modelCatalogChange, listingHash(visible))
  } finally {
    resetCustomModelCatalogCache()
    await rm(dir, { recursive: true, force: true })
  }
})

test('B-MODEL-3: file-backed catalog replaces lookup, instructions, assets, compaction, and token budget', async () => {
  const dir = await mkdtemp(join(isolatedTestEnv.temp, 'r12-b3-'))
  resetCustomModelCatalogCache()
  try {
    const catalogPath = join(dir, 'custom.json')
    await writeFile(catalogPath, JSON.stringify({
      models: [{
        slug: 'custom-only',
        display_name: 'Custom Only',
        description: 'CUSTOM ONLY',
        visibility: 'list',
        priority: -1,
        supported_reasoning_levels: [{ effort: 'high', description: 'High' }],
        default_reasoning_level: 'high',
        context_window: 400000,
        max_context_window: 400000,
      }],
    }), 'utf8')
    const options = { catalogPath, env: {} }
    assert.equal(customModelCatalogMode(options), 'replace')
    assert.deepEqual(catalogListingProfiles(options).map((entry) => entry.slug), ['custom-only'])

    // Absent bundled slug resolves to the synthetic profile, not the bundled one.
    assert.equal(getModelProfile('gpt-6.3-astra', options), null)
    const astra = profileFor('gpt-6.3-astra', options)
    assert.equal(astra.synthetic, true)
    assert.equal(astra.useResponsesLite, false)
    assert.equal(astra.compHash, null)
    assert.equal(astra.contextWindow, 272000)
    assert.equal(astra.displayName, null)
    assert.equal(resolveModelAssetSlug('gpt-6.3-astra', options), undefined)
    assert.equal(resolveReviewModelProfile('gpt-6.3-astra', options).synthetic, true)
    assert.equal(resolveReviewModelProfile('gpt-6.3-astra', options).matchedSlug, undefined)

    // Instructions and assets do not fall back to the bundled GPT-6 bundle.
    const instructions = codexInstructionsForModel('gpt-6.3-astra', options)
    assert.equal(instructions, syntheticInstructionsText(false))
    assert.equal(loadGpt6Assets('gpt-6.3-astra', options), undefined)
    assert.equal(shadowBaseInstructions('gpt-6.3-astra', options), syntheticInstructionsText(false))
    assert.equal(shadowCompHash('gpt-6.3-astra', options), null)

    // Compaction and token-budget defaults do not inherit bundled metadata.
    const compaction = resolveModelCompactionProfile(
      'gpt-6.3-astra',
      normalizeCompactionPolicyConfig({}),
      options,
    )
    assert.equal(compaction.known, false)
    assert.equal(compaction.contextWindow, undefined)
    assert.equal(compaction.autoCompactTokenLimit, undefined)
    assert.equal(compaction.compHash, undefined)
    assert.equal(tokenBudgetDefaultsFor('gpt-6.3-astra', options), undefined)
    resetTokenBudgetRuntime()
    const runtimeFileBudget = resolveTokenBudgetForModel('gpt-6.3-astra', {
      config: { features: { token_budget: { enabled: true } } },
      catalogOptions: options,
    })
    assert.equal(runtimeFileBudget?.enabled, true)
    assert.equal(runtimeFileBudget?.guidanceMessage, undefined)

    // $CODEX_HOME/config.toml model_catalog_json has the same replace semantics.
    const home = join(dir, 'home')
    await mkdir(home, { recursive: true })
    await writeFile(join(home, 'config.toml'), `model_catalog_json = ${JSON.stringify(catalogPath)}\n`, 'utf8')
    resetCustomModelCatalogCache()
    assert.equal(getModelProfile('gpt-6.3-astra', { codexHome: home, env: {} }), null)
    assert.equal(profileFor('gpt-6.3-astra', { codexHome: home, env: {} }).synthetic, true)

    // In-memory object catalogs keep overlay semantics.
    const objectOptions = {
      modelCatalogJson: {
        models: [{ slug: 'custom-only', description: 'CUSTOM ONLY', visibility: 'list' }],
      },
    }
    assert.equal(customModelCatalogMode(objectOptions), 'overlay')
    assert.equal(profileFor('gpt-6.3-astra', objectOptions).useResponsesLite, true)
    assert.notEqual(getModelProfile('gpt-6.3-astra', objectOptions), null)
    assert.equal(codexInstructionsForModel('gpt-6.3-astra', objectOptions).length, 18141)
    assert.equal(loadGpt6Assets('gpt-6.3-astra', objectOptions).instructions.length, 18141)
    assert.equal(shadowCompHash('gpt-6.3-astra', objectOptions), '3000')
    assert.notEqual(tokenBudgetDefaultsFor('gpt-6.3-astra', objectOptions), undefined)
    resetTokenBudgetRuntime()
    const runtimeOverlayBudget = resolveTokenBudgetForModel('gpt-6.3-astra', {
      config: { features: { token_budget: { enabled: true } } },
      catalogOptions: objectOptions,
    })
    assert.equal(typeof runtimeOverlayBudget?.guidanceMessage, 'string')
    assert.equal(
      resolveModelCompactionProfile('gpt-6.3-astra', normalizeCompactionPolicyConfig({}), objectOptions).contextWindow,
      272000,
    )

    // Present file-catalog entries keep sparse merge with the bundled base.
    const overridePath = join(dir, 'override.json')
    await writeFile(overridePath, JSON.stringify({
      models: [{
        slug: 'gpt-6.3-astra',
        description: 'ASTRA FILE OVERRIDE',
      }],
    }), 'utf8')
    resetCustomModelCatalogCache()
    const overrideOptions = { catalogPath: overridePath, env: {} }
    assert.equal(customModelCatalogMode(overrideOptions), 'replace')
    const merged = profileFor('gpt-6.3-astra', overrideOptions)
    assert.equal(merged.synthetic, undefined)
    assert.equal(merged.description, 'ASTRA FILE OVERRIDE')
    assert.equal(merged.useResponsesLite, true)
    assert.equal(merged.contextWindow, 272000)
    assert.notEqual(getModelProfile('gpt-6.3-astra', overrideOptions), null)
    assert.equal(codexInstructionsForModel('gpt-6.3-astra', overrideOptions).length, 18141)
    assert.equal(loadGpt6Assets('gpt-6.3-astra', overrideOptions).instructions.length, 18141)
  } finally {
    resetTokenBudgetRuntime()
    resetCustomModelCatalogCache()
    await rm(dir, { recursive: true, force: true })
  }
})

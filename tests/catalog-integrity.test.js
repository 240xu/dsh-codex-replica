import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import net from 'node:net'
import * as modelCatalog from '../src/model-catalog.js'
import {
  MODEL_PROFILES,
  getModelProfile,
  loadGpt6Assets,
  multiAgentModeTextForModel,
  multiAgentRoleBlockForModel,
  multiAgentRoleTextForModel,
  profileFor,
  resolveReviewModelProfile,
} from '../src/model-profiles.js'
import { adjustReviewEffort } from '../src/review.js'
import {
  applyCodexTransportDefaults,
  buildResponsesRequest,
  createCodexResponsesAdapter,
} from '../src/responses-transport.js'

net.Socket.prototype.connect = function blockedConnect() {
  throw new Error('network access is blocked in catalog-integrity tests')
}
globalThis.fetch = async function blockedFetch() {
  throw new Error('network access is blocked in catalog-integrity tests')
}

const {
  customModelCatalog,
  customModelCatalogEntry,
  resetCustomModelCatalogCache,
  snapshotModelCatalog,
} = modelCatalog

function adapterFor(model, catalog) {
  const upstream = {
    id: model,
    provider: 'openai-codex',
    name: `Upstream ${model}`,
    context: { contextWindow: 999 },
  }
  const ctx = {
    get() { return undefined },
    llm: {
      async listModels() { return [structuredClone(upstream)] },
      async resolveModelInfo(_route, requested) {
        return structuredClone({ ...upstream, id: requested })
      },
    },
  }
  return createCodexResponsesAdapter(ctx, {
    provider: 'codex-replica-subscription',
    upstreamProvider: 'openai-codex',
    auth: 'subscription',
    baseURL: 'https://chatgpt.com/backend-api',
    modelCatalogJson: catalog,
  })
}

test('duplicate supported reasoning levels collapse to one selectable level', async () => {
  const doc = {
    models: [{
      slug: 'gpt-6.3-astra',
      supported_reasoning_levels: [
        { effort: 'high', description: 'First high' },
        { effort: 'high', description: 'Duplicate high' },
      ],
      default_reasoning_level: 'high',
    }],
  }
  const profile = profileFor('gpt-6.3-astra', { modelCatalogJson: doc })
  assert.deepEqual(profile.supportedReasoningLevels, ['high'])
  assert.deepEqual(profile.supportedReasoningEfforts, [{ effort: 'high', description: 'First high' }])
  assert.equal(profile.defaultReasoningLevel, 'high')
  const resolved = await adapterFor('gpt-6.3-astra', doc).resolveModel('codex-replica-subscription', 'gpt-6.3-astra')
  assert.deepEqual(resolved.reasoning.efforts.map((effort) => effort.id), ['high'])
})

test('catalog defaults without a matching supported level have no effective default', async () => {
  for (const entry of [
    { slug: 'gpt-6.3-astra', supported_reasoning_levels: [], default_reasoning_level: 'low' },
    { slug: 'gpt-6.3-astra', supported_reasoning_levels: [{ effort: 'high' }], default_reasoning_level: 'low' },
    { slug: 'custom-no-levels', default_reasoning_level: 'low' },
  ]) {
    const options = { modelCatalogJson: { models: [entry] } }
    const profile = profileFor(entry.slug, options)
    assert.equal(profile.defaultReasoningLevel, null, entry.slug)
    const body = buildResponsesRequest({ model: entry.slug, messages: [] }, options)
    assert.equal(body.reasoning?.effort, undefined, entry.slug)
  }
  const astra = await adapterFor('gpt-6.3-astra', {
    models: [{
      slug: 'gpt-6.3-astra',
      supported_reasoning_levels: [{ effort: 'high' }],
      default_reasoning_level: 'low',
    }],
  }).resolveModel('codex-replica-subscription', 'gpt-6.3-astra')
  assert.deepEqual(astra.reasoning.efforts.map((effort) => effort.id), ['high'])
  assert.equal(astra.reasoning.defaultEffort, undefined)
})

test('omitted levels inherit bundled defaults while supported binding defaults still work', async () => {
  const base = MODEL_PROFILES['gpt-6.3-astra']
  const labelOnly = profileFor('gpt-6.3-astra', {
    modelCatalogJson: { models: [{ slug: 'gpt-6.3-astra', description: 'local label' }] },
  })
  assert.deepEqual(labelOnly.supportedReasoningLevels, base.supportedReasoningLevels)
  assert.equal(labelOnly.defaultReasoningLevel, base.defaultReasoningLevel)

  const inheritedHigh = {
    models: [{ slug: 'gpt-6.3-astra', default_reasoning_level: 'high' }],
  }
  const profile = profileFor('gpt-6.3-astra', { modelCatalogJson: inheritedHigh })
  assert.deepEqual(profile.supportedReasoningLevels, base.supportedReasoningLevels)
  assert.equal(profile.defaultReasoningLevel, 'high')

  const allowedBinding = await adapterFor('gpt-6.3-astra', inheritedHigh)
    .resolveModel('codex-replica-subscription', 'gpt-6.3-astra')
  assert.equal(allowedBinding.reasoning.defaultEffort, 'high')

  const explicitLevels = {
    models: [{
      slug: 'gpt-6.3-astra',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
      default_reasoning_level: null,
    }],
  }
  const unbound = await adapterFor('gpt-6.3-astra', explicitLevels)
    .resolveModel('codex-replica-subscription', 'gpt-6.3-astra')
  assert.equal(unbound.reasoning.defaultEffort, undefined)

  // Binding default high is still selectable even without a catalog default.
  const boundAdapter = createCodexResponsesAdapter({
    get() { return undefined },
    llm: {
      async listModels() { return [] },
      async resolveModelInfo(_route, model) {
        return { provider: 'openai-codex', id: model, name: model, context: { contextWindow: 999 } }
      },
    },
  }, {
    provider: 'codex-replica-subscription',
    upstreamProvider: 'openai-codex',
    auth: 'subscription',
    baseURL: 'https://chatgpt.com/backend-api',
    reasoningEffort: 'high',
    modelCatalogJson: explicitLevels,
  })
  assert.equal(
    (await boundAdapter.resolveModel('codex-replica-subscription', 'gpt-6.3-astra')).reasoning.defaultEffort,
    'high',
  )
})

test('sparse nested role, mode, hint, and template overrides respect inherited fields', () => {
  const baseProfile = getModelProfile('gpt-6.3-astra')
  const baseAssets = loadGpt6Assets('gpt-6.3-astra')
  const options = {
    modelCatalogJson: {
      models: [{
        slug: 'gpt-6.3-astra',
        description: 'local sparse',
        model_messages: {
          instructions_template: 'CUSTOM SPARSE TEMPLATE',
          multi_agent: {
            role: { root: 'CUSTOM SPARSE ROOT' },
            mode: { explicit: 'CUSTOM SPARSE MODE' },
          },
        },
      }],
    },
  }
  const profile = profileFor('gpt-6.3-astra', options)
  assert.equal(profile.displayName, 'GPT-6.3-Astra')
  assert.equal(profile.description, 'local sparse')
  assert.equal(profile.useResponsesLite, true)
  assert.equal(profile.defaultReasoningLevel, 'low')
  assert.deepEqual(profile.supportedReasoningLevels, baseProfile.supportedReasoningLevels)
  assert.equal(profile.contextWindow, baseProfile.contextWindow)
  assert.equal(profile.persistentInstructions, baseProfile.persistentInstructions)
  assert.equal(profile.instructionsTemplate, 'CUSTOM SPARSE TEMPLATE')
  assert.equal(profile.multiAgentRole.root, 'CUSTOM SPARSE ROOT')
  assert.equal(profile.multiAgentRole.subagent, baseProfile.multiAgentRole.subagent)
  assert.equal(profile.multiAgentMode.explicit, 'CUSTOM SPARSE MODE')
  assert.equal(profile.multiAgentMode.proactive, undefined)
  assert.equal(profile.multiAgentMode.hintText, undefined)

  const text = multiAgentRoleTextForModel('gpt-6.3-astra', options)
  assert.ok(text.startsWith('CUSTOM SPARSE ROOT\n'))
  assert.equal(
    multiAgentRoleBlockForModel('gpt-6.3-astra', { ...options, isSubagent: true }),
    multiAgentRoleBlockForModel('gpt-6.3-astra', { isSubagent: true }),
  )
  assert.equal(multiAgentModeTextForModel('gpt-6.3-astra', 'low', options), 'CUSTOM SPARSE MODE')

  const assets = loadGpt6Assets('gpt-6.3-astra', options)
  assert.equal(assets.instructions, 'CUSTOM SPARSE TEMPLATE')
  assert.ok(assets.roleRoot.includes('CUSTOM SPARSE ROOT'))
  assert.equal(assets.roleSubagent, baseAssets.roleSubagent)
  assert.ok(assets.modeExplicit.includes('CUSTOM SPARSE MODE'))
  assert.equal(assets.modeProactive, baseAssets.modeProactive)
  assert.equal(assets.matchedSlug, 'gpt-6.3-astra')
  assert.deepEqual(assets.additionalTools, baseAssets.additionalTools)

  const hintOptions = {
    modelCatalogJson: {
      models: [{
        slug: 'gpt-6.3-astra',
        model_messages: { multi_agent: { mode: { hint_text: 'CUSTOM SPARSE HINT' } } },
      }],
    },
  }
  const hintProfile = profileFor('gpt-6.3-astra', hintOptions)
  assert.equal(hintProfile.multiAgentMode.hintText, 'CUSTOM SPARSE HINT')
  assert.deepEqual(hintProfile.multiAgentRole, baseProfile.multiAgentRole)
  assert.equal(multiAgentModeTextForModel('gpt-6.3-astra', 'low', hintOptions), 'CUSTOM SPARSE HINT')
  assert.equal(multiAgentModeTextForModel('gpt-6.3-astra', 'ultra', hintOptions), 'CUSTOM SPARSE HINT')
  assert.equal(loadGpt6Assets('gpt-6.3-astra', hintOptions), baseAssets)

  const labelOptions = {
    modelCatalogJson: { models: [{ slug: 'gpt-6.3-astra', description: 'label only' }] },
  }
  assert.equal(loadGpt6Assets('gpt-6.3-astra', labelOptions), baseAssets)

  const customPartialOptions = {
    modelCatalogJson: {
      models: [{
        slug: 'custom-partial',
        use_responses_lite: true,
        multi_agent_version: 'v2',
        supported_reasoning_levels: [{ effort: 'low' }],
        default_reasoning_level: 'low',
        model_messages: {
          multi_agent: {
            role: { root: 'PARTIAL ROOT' },
            mode: { hint_text: 'PARTIAL HINT' },
          },
        },
      }],
    },
  }
  const partialAssets = loadGpt6Assets('custom-partial', customPartialOptions)
  assert.ok(partialAssets.roleRoot.startsWith('PARTIAL ROOT\n'))
  assert.ok(partialAssets.roleSubagent.includes('You are an agent in a team'))
  assert.equal(multiAgentModeTextForModel('custom-partial', 'low', customPartialOptions), 'PARTIAL HINT')

  const shortPrefixOptions = {
    modelCatalogJson: {
      models: [{
        slug: 'gpt-6',
        model_messages: { instructions_template: 'PREFIX TEMPLATE' },
      }],
    },
  }
  const astraPrefix = loadGpt6Assets('gpt-6.3-astra', shortPrefixOptions)
  const lunaPrefix = loadGpt6Assets('gpt-6-luna', shortPrefixOptions)
  assert.equal(astraPrefix.matchedSlug, 'gpt-6.3-astra')
  assert.equal(lunaPrefix.matchedSlug, 'gpt-6-luna')
  assert.equal(astraPrefix.instructions, 'PREFIX TEMPLATE')
  assert.equal(lunaPrefix.instructions, 'PREFIX TEMPLATE')
})

test('review model resolution uses custom catalog profiles while unknown models stay synthetic', () => {
  const doc = {
    models: [
      {
        slug: 'custom-sol',
        use_responses_lite: true,
        supported_reasoning_levels: [{ effort: 'high' }],
        default_reasoning_level: 'high',
      },
      {
        slug: 'gpt-6.3-astra',
        use_responses_lite: false,
        supported_reasoning_levels: [{ effort: 'high' }],
        default_reasoning_level: 'high',
      },
    ],
  }
  const catalogOptions = { modelCatalogJson: doc }
  const custom = resolveReviewModelProfile('custom-sol', catalogOptions)
  assert.equal(custom.synthetic, false)
  assert.equal(custom.matchedSlug, 'custom-sol')
  assert.equal(custom.profile.useResponsesLite, true)
  assert.equal(custom.profile.defaultReasoningLevel, 'high')
  assert.deepEqual(custom.profile.supportedReasoningLevels, ['high'])

  assert.equal(adjustReviewEffort({
    parentModel: 'gpt-5.5',
    reviewModel: 'custom-sol',
    effort: 'low',
    catalogOptions,
  }), 'high')
  assert.equal(adjustReviewEffort({
    parentModel: 'gpt-5.5',
    reviewModel: 'custom-sol',
    defaulted: true,
    catalogOptions,
  }), 'high')

  const sparseKnown = resolveReviewModelProfile('gpt-6.3-astra', catalogOptions)
  assert.equal(sparseKnown.synthetic, false)
  assert.equal(sparseKnown.matchedSlug, 'gpt-6.3-astra')
  assert.equal(sparseKnown.profile.useResponsesLite, false)
  assert.equal(sparseKnown.profile.defaultReasoningLevel, 'high')

  const unknown = resolveReviewModelProfile('nonexistent-model', catalogOptions)
  assert.equal(unknown.synthetic, true)
  assert.equal(unknown.matchedSlug, undefined)
  assert.equal(unknown.profile.defaultReasoningLevel, null)
  assert.equal(adjustReviewEffort({
    parentModel: 'gpt-5.5',
    reviewModel: 'nonexistent-model',
    defaulted: true,
    catalogOptions,
  }), undefined)
  assert.equal(adjustReviewEffort({
    parentModel: 'gpt-5.5',
    reviewModel: 'nonexistent-model',
    effort: 'high',
    catalogOptions,
  }), 'high')

  const bundled = resolveReviewModelProfile('gpt-6.3-astra')
  assert.equal(bundled.synthetic, false)
  assert.equal(bundled.profile.useResponsesLite, true)
  assert.equal(adjustReviewEffort({ parentModel: 'gpt-5.5', reviewModel: 'gpt-6.3-astra', defaulted: true }), 'low')
})

test('standalone custom classic models default supportsImageDetailOriginal to false', () => {
  const doc = {
    models: [
      {
        slug: 'custom-classic',
        use_responses_lite: false,
        supported_reasoning_levels: [{ effort: 'medium' }],
        default_reasoning_level: 'medium',
      },
      {
        slug: 'custom-classic-original',
        use_responses_lite: false,
        supports_image_detail_original: true,
        supported_reasoning_levels: [{ effort: 'medium' }],
        default_reasoning_level: 'medium',
      },
    ],
  }
  const options = { modelCatalogJson: doc }
  assert.equal(profileFor('custom-classic', options).supportsImageDetailOriginal, false)
  assert.equal(profileFor('custom-classic-original', options).supportsImageDetailOriginal, true)
  assert.equal(profileFor('gpt-5.5', {
    modelCatalogJson: { models: [{ slug: 'gpt-5.5', description: 'label' }] },
  }).supportsImageDetailOriginal, true)

  const messages = [{
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', name: 'pic.png' } }],
  }]
  const resolve = (attachment) => `data:${attachment.mediaType};base64,AA==`
  const body = buildResponsesRequest({ model: 'custom-classic', messages }, options, resolve)
  const image = body.input.find((item) => item.role === 'user').content.find((part) => part.type === 'input_image')
  assert.equal(image.detail, 'high')
  const originalBody = buildResponsesRequest({ model: 'gpt-5.5', messages }, {}, resolve)
  const originalImage = originalBody.input.find((item) => item.role === 'user').content.find((part) => part.type === 'input_image')
  assert.equal(originalImage.detail, 'original')
})

test('invalid context windows are ignored and sparse overrides inherit valid windows', async () => {
  for (const invalid of [0, -1, 12.5, '272000', null, Number.NaN, Number.POSITIVE_INFINITY]) {
    const standalone = profileFor('custom-window', {
      modelCatalogJson: {
        models: [{
          slug: 'custom-window',
          context_window: invalid,
          max_context_window: invalid,
        }],
      },
    })
    assert.equal(standalone.contextWindow, undefined, String(invalid))
    assert.equal(standalone.maxContextWindow, undefined, String(invalid))
  }
  const base = MODEL_PROFILES['gpt-6.3-astra']
  for (const invalid of [0, -5, 12.5, null]) {
    const profile = profileFor('gpt-6.3-astra', {
      modelCatalogJson: {
        models: [{
          slug: 'gpt-6.3-astra',
          context_window: invalid,
          max_context_window: invalid,
        }],
      },
    })
    assert.equal(profile.contextWindow, base.contextWindow, String(invalid))
    assert.equal(profile.maxContextWindow, base.maxContextWindow, String(invalid))
  }
  const valid = profileFor('gpt-6.3-astra', {
    modelCatalogJson: {
      models: [{
        slug: 'gpt-6.3-astra',
        context_window: 500000,
        max_context_window: 600000,
      }],
    },
  })
  assert.equal(valid.contextWindow, 500000)
  assert.equal(valid.maxContextWindow, 600000)

  const standaloneResolved = await adapterFor('custom-window', {
    models: [{ slug: 'custom-window', context_window: 0 }],
  }).resolveModel('codex-replica-subscription', 'custom-window')
  assert.equal(standaloneResolved.context.contextWindow, 999)
  const sparseResolved = await adapterFor('gpt-6.3-astra', {
    models: [{ slug: 'gpt-6.3-astra', context_window: 0 }],
  }).resolveModel('codex-replica-subscription', 'gpt-6.3-astra')
  assert.equal(sparseResolved.context.contextWindow, base.contextWindow)
})

test('snapshotModelCatalog freezes an isolated object catalog usable as modelCatalogJson', () => {
  assert.equal(typeof snapshotModelCatalog, 'function', 'snapshotModelCatalog must be exported')
  const raw = {
    models: [{
      slug: 'custom-snap',
      use_responses_lite: true,
      supported_reasoning_levels: [
        { effort: 'low', description: 'Low' },
        { effort: 'low', description: 'Duplicate low' },
        { effort: 'high', description: 'High' },
      ],
      default_reasoning_level: 'high',
      context_window: 500000,
      service_tiers: [{ id: 'priority', name: 'Fast' }],
      truncation_policy: { mode: 'tokens', limit: 1000 },
      model_messages: {
        instructions_template: 'SNAP TEMPLATE',
        multi_agent: { role: { root: 'SNAP ROOT' } },
      },
    }],
  }
  const before = structuredClone(raw)
  const snapshot = snapshotModelCatalog({ modelCatalogJson: raw })
  assert.equal(snapshot !== undefined, true)
  assert.equal(typeof snapshot, 'object')
  assert.equal(Object.isFrozen(snapshot), true)
  assert.deepEqual(raw, before)

  raw.models[0].supported_reasoning_levels.push({ effort: 'max' })
  raw.models[0].default_reasoning_level = 'low'
  raw.models[0].service_tiers[0].name = 'MUTATED'
  raw.models[0].truncation_policy.limit = 1
  raw.models[0].model_messages.multi_agent.role.root = 'MUTATED ROOT'

  const catalog = customModelCatalog({ modelCatalogJson: snapshot })
  assert.equal(catalog, customModelCatalog({ modelCatalogJson: snapshot }))
  assert.deepEqual(catalog.entries.map((entry) => entry.slug), ['custom-snap'])
  const profile = profileFor('custom-snap', { modelCatalogJson: snapshot })
  assert.deepEqual(profile.supportedReasoningLevels, ['low', 'high'])
  assert.equal(profile.defaultReasoningLevel, 'high')
  assert.equal(profile.contextWindow, 500000)
  assert.equal(profile.serviceTiers[0].name, 'Fast')
  assert.equal(profile.truncationPolicy.limit, 1000)
  assert.equal(profile.multiAgentRole.root, 'SNAP ROOT')
  assert.equal(customModelCatalogEntry('custom-snap', { modelCatalogJson: snapshot })?.slug, 'custom-snap')
  assert.equal(loadGpt6Assets('custom-snap', { modelCatalogJson: snapshot }).instructions, 'SNAP TEMPLATE')
  assert.equal(snapshotModelCatalog({ modelCatalogJson: snapshot }), snapshot)
})

test('snapshotModelCatalog captures file and config.toml catalogs without later disk reads', async () => {
  assert.equal(typeof snapshotModelCatalog, 'function', 'snapshotModelCatalog must be exported')
  const root = await mkdtemp(join(tmpdir(), 'catalog-snapshot-'))
  try {
    const codexHome = join(root, 'codex-home')
    await mkdir(codexHome, { recursive: true })
    const catalogPath = join(codexHome, 'models.json')
    const writeCatalog = (defaultEffort, level) => writeFile(catalogPath, JSON.stringify({
      models: [{
        slug: 'custom-snap',
        use_responses_lite: true,
        supported_reasoning_levels: [{ effort: level }],
        default_reasoning_level: defaultEffort,
      }],
    }), 'utf8')
    await writeCatalog('high', 'high')
    await writeFile(join(codexHome, 'config.toml'), 'model_catalog_json = "models.json"\n', 'utf8')
    resetCustomModelCatalogCache()

    const fromConfig = snapshotModelCatalog({ codexHome })
    const fromFile = snapshotModelCatalog({ codexHome, modelCatalogJson: catalogPath })
    const fromCatalogPath = snapshotModelCatalog({ catalogPath })
    for (const snapshot of [fromConfig, fromFile, fromCatalogPath]) {
      const profile = profileFor('custom-snap', { modelCatalogJson: snapshot })
      assert.deepEqual(profile.supportedReasoningLevels, ['high'])
      assert.equal(profile.defaultReasoningLevel, 'high')
      assert.equal(profile.useResponsesLite, true)
    }

    await writeCatalog('low', 'low')
    resetCustomModelCatalogCache()
    for (const snapshot of [fromConfig, fromFile, fromCatalogPath]) {
      const profile = profileFor('custom-snap', { modelCatalogJson: snapshot })
      assert.deepEqual(profile.supportedReasoningLevels, ['high'])
      assert.equal(profile.defaultReasoningLevel, 'high')
    }
    const live = profileFor('custom-snap', { codexHome })
    assert.deepEqual(live.supportedReasoningLevels, ['low'])
    assert.equal(live.defaultReasoningLevel, 'low')

    await rm(catalogPath)
    await rm(join(codexHome, 'config.toml'))
    resetCustomModelCatalogCache()
    for (const snapshot of [fromConfig, fromFile, fromCatalogPath]) {
      assert.equal(profileFor('custom-snap', { modelCatalogJson: snapshot }).defaultReasoningLevel, 'high')
    }
    assert.equal(getModelProfile('custom-snap', { codexHome }), null)
    // A file-backed snapshot keeps complete-catalog (replace) semantics even
    // after the catalog file is removed: absent bundled slugs resolve to the
    // synthetic fallback instead of the bundled catalog.
    assert.equal(profileFor('gpt-6.3-astra', { modelCatalogJson: fromConfig }).synthetic, true)
    assert.equal(loadGpt6Assets('gpt-6.3-astra', { modelCatalogJson: fromConfig }), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('snapshotModelCatalog preserves absent semantics against later catalog creation', async () => {
  assert.equal(typeof snapshotModelCatalog, 'function', 'snapshotModelCatalog must be exported')
  const root = await mkdtemp(join(tmpdir(), 'catalog-absent-'))
  try {
    const codexHome = join(root, 'empty-codex')
    await mkdir(codexHome, { recursive: true })
    resetCustomModelCatalogCache()
    const absent = snapshotModelCatalog({ codexHome })
    assert.equal(absent !== undefined, true)
    assert.equal(typeof absent, 'object')
    assert.equal(Object.isFrozen(absent), true)
    assert.equal(customModelCatalog({ modelCatalogJson: absent }), undefined)
    assert.equal(getModelProfile('custom-late', { modelCatalogJson: absent }), null)
    assert.equal(profileFor('gpt-6.3-astra', { modelCatalogJson: absent }).defaultReasoningLevel, 'low')
    assert.equal(snapshotModelCatalog({ modelCatalogJson: absent }), absent)

    const emptyDoc = snapshotModelCatalog({ modelCatalogJson: { models: [] } })
    assert.notEqual(emptyDoc, absent)
    assert.deepEqual(customModelCatalog({ modelCatalogJson: emptyDoc }), { entries: [] })

    const catalogPath = join(root, 'late.json')
    await writeFile(catalogPath, JSON.stringify({
      models: [{
        slug: 'custom-late',
        use_responses_lite: true,
        supported_reasoning_levels: [{ effort: 'high' }],
        default_reasoning_level: 'high',
      }],
    }), 'utf8')
    await writeFile(join(codexHome, 'config.toml'), `model_catalog_json = ${JSON.stringify(catalogPath)}\n`, 'utf8')
    resetCustomModelCatalogCache()
    assert.equal(customModelCatalog({ modelCatalogJson: absent }), undefined)
    assert.equal(getModelProfile('custom-late', { modelCatalogJson: absent }), null)
    assert.equal(customModelCatalogEntry('custom-late', { modelCatalogJson: absent }), undefined)
    assert.equal(profileFor('custom-late', { codexHome }).defaultReasoningLevel, 'high')
    assert.deepEqual(customModelCatalog({ codexHome }).entries.map((entry) => entry.slug), ['custom-late'])

    const fromEnv = snapshotModelCatalog({ env: { ...process.env, CODEX_HOME: codexHome } })
    assert.equal(profileFor('custom-late', { modelCatalogJson: fromEnv }).defaultReasoningLevel, 'high')
    await rm(catalogPath)
    await rm(join(codexHome, 'config.toml'))
    assert.equal(profileFor('custom-late', { modelCatalogJson: fromEnv }).defaultReasoningLevel, 'high')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('snapshotModelCatalog flows through review and allowed binding resolution', () => {
  assert.equal(typeof snapshotModelCatalog, 'function', 'snapshotModelCatalog must be exported')
  const snapshot = snapshotModelCatalog({
    modelCatalogJson: {
      models: [
        {
          slug: 'custom-sol',
          use_responses_lite: true,
          supported_reasoning_levels: [{ effort: 'high' }],
          default_reasoning_level: 'high',
        },
      ],
    },
  })
  const catalogOptions = { modelCatalogJson: snapshot }
  assert.equal(snapshotModelCatalog(snapshot), snapshot)
  assert.equal(customModelCatalog(snapshot), customModelCatalog(catalogOptions))
  assert.equal(profileFor('custom-sol', snapshot).useResponsesLite, true)
  const review = resolveReviewModelProfile('custom-sol', catalogOptions)
  assert.equal(review.synthetic, false)
  assert.equal(review.profile.useResponsesLite, true)
  assert.equal(review.profile.defaultReasoningLevel, 'high')
  assert.equal(adjustReviewEffort({
    parentModel: 'gpt-5.5',
    reviewModel: 'custom-sol',
    effort: 'low',
    catalogOptions,
  }), 'high')
  assert.equal(adjustReviewEffort({
    parentModel: 'gpt-5.5',
    reviewModel: 'custom-sol',
    effort: 'low',
    catalogOptions: snapshot,
  }), 'high')
  const resolved = createCodexResponsesAdapter({
    get() { return undefined },
    llm: {
      async listModels() { return [] },
      async resolveModelInfo(_route, model) {
        return { provider: 'openai-codex', id: model, name: model, context: { contextWindow: 999 } }
      },
    },
  }, {
    provider: 'codex-replica-subscription',
    upstreamProvider: 'openai-codex',
    auth: 'subscription',
    baseURL: 'https://chatgpt.com/backend-api',
    reasoningEffort: 'high',
    modelCatalogJson: snapshot,
  })
  return resolved.resolveModel('codex-replica-subscription', 'custom-sol').then((info) => {
    assert.equal(info.reasoning.defaultEffort, 'high')
    assert.equal(info.context.contextWindow, 999)
  })
})

test('wide prefix entries inherit the concrete matched bundled model explicitly', () => {
  const astraBase = MODEL_PROFILES['gpt-6.3-astra']
  const lunaBase = MODEL_PROFILES['gpt-6-luna']
  const doc = {
    models: [{
      slug: 'gpt-6',
      model_messages: { instructions_template: 'WIDE TEMPLATE' },
    }],
  }
  const options = { modelCatalogJson: doc }

  const astra = profileFor('gpt-6.3-astra', options)
  assert.equal(astra.useResponsesLite, true)
  assert.deepEqual(astra.supportedReasoningLevels, astraBase.supportedReasoningLevels)
  assert.equal(astra.defaultReasoningLevel, astraBase.defaultReasoningLevel)
  assert.equal(astra.contextWindow, astraBase.contextWindow)
  assert.equal(astra.multiAgentVersion, 'v2')
  assert.equal(astra.supportsImageDetailOriginal, true)
  assert.equal(astra.displayName, astraBase.displayName)
  assert.deepEqual(astra.multiAgentRole, astraBase.multiAgentRole)
  assert.equal(astra.persistentInstructions, astraBase.persistentInstructions)
  assert.equal(astra.instructionsTemplate, 'WIDE TEMPLATE')

  const entry = customModelCatalogEntry('gpt-6.3-astra', options)
  assert.equal(entry.slug, 'gpt-6')
  assert.equal(entry.profile.useResponsesLite, true)
  assert.deepEqual(entry.profile.supportedReasoningLevels, astraBase.supportedReasoningLevels)
  assert.equal(entry.profile.defaultReasoningLevel, astraBase.defaultReasoningLevel)
  assert.equal(entry.profile.instructionsTemplate, 'WIDE TEMPLATE')

  const luna = profileFor('gpt-6-luna', options)
  assert.equal(luna.useResponsesLite, true)
  assert.deepEqual(luna.supportedReasoningLevels, lunaBase.supportedReasoningLevels)
  assert.equal(luna.defaultReasoningLevel, lunaBase.defaultReasoningLevel)
  assert.equal(luna.displayName, lunaBase.displayName)
  assert.equal(luna.instructionsTemplate, 'WIDE TEMPLATE')

  const standalone = profileFor('gpt-6', options)
  assert.equal(standalone.useResponsesLite, false)
  assert.deepEqual(standalone.supportedReasoningLevels, [])
  assert.equal(standalone.defaultReasoningLevel, null)
  assert.equal(standalone.contextWindow, undefined)
  assert.equal(standalone.supportsImageDetailOriginal, false)
  assert.equal(standalone.displayName, 'gpt-6')
  assert.equal(standalone.instructionsTemplate, 'WIDE TEMPLATE')

  const namespaced = profileFor('openai/gpt-6.3-astra', options)
  assert.equal(namespaced.useResponsesLite, true)
  assert.deepEqual(namespaced.supportedReasoningLevels, astraBase.supportedReasoningLevels)
  assert.equal(namespaced.instructionsTemplate, 'WIDE TEMPLATE')
  const namespacedStandalone = profileFor('openai/gpt-6', options)
  assert.equal(namespacedStandalone.useResponsesLite, false)
  assert.deepEqual(namespacedStandalone.supportedReasoningLevels, [])
  assert.equal(namespacedStandalone.defaultReasoningLevel, null)

  const emptyLevels = {
    models: [{
      slug: 'gpt-6',
      supported_reasoning_levels: [],
      model_messages: { instructions_template: 'WIDE EMPTY' },
    }],
  }
  const astraEmpty = profileFor('gpt-6.3-astra', { modelCatalogJson: emptyLevels })
  assert.equal(astraEmpty.useResponsesLite, true)
  assert.deepEqual(astraEmpty.supportedReasoningLevels, [])
  assert.deepEqual(astraEmpty.supportedReasoningEfforts, [])
  assert.equal(astraEmpty.defaultReasoningLevel, null)
  assert.equal(astraEmpty.contextWindow, astraBase.contextWindow)
  assert.equal(astraEmpty.instructionsTemplate, 'WIDE EMPTY')

  const explicitDefault = {
    models: [{ slug: 'gpt-6', default_reasoning_level: 'high' }],
  }
  assert.equal(profileFor('gpt-6.3-astra', { modelCatalogJson: explicitDefault }).defaultReasoningLevel, 'high')
  assert.equal(profileFor('gpt-6-luna', { modelCatalogJson: explicitDefault }).defaultReasoningLevel, 'high')

  const persistentDefault = {
    models: [{ slug: 'gpt-6', default_reasoning_level: 'persistent' }],
  }
  assert.equal(
    profileFor('gpt-6.3-astra', { modelCatalogJson: persistentDefault }).defaultReasoningLevel,
    'persistent',
  )
  assert.equal(
    profileFor('gpt-6-luna', { modelCatalogJson: persistentDefault }).defaultReasoningLevel,
    null,
  )

  const longest = {
    models: [
      { slug: 'gpt-6', model_messages: { instructions_template: 'WIDE TEMPLATE' } },
      { slug: 'gpt-6.3-astra', default_reasoning_level: 'high' },
    ],
  }
  const longestAstra = profileFor('gpt-6.3-astra', { modelCatalogJson: longest })
  assert.equal(longestAstra.instructionsTemplate, undefined)
  assert.equal(longestAstra.defaultReasoningLevel, 'high')
  assert.equal(longestAstra.useResponsesLite, true)
  const longestLuna = profileFor('gpt-6-luna', { modelCatalogJson: longest })
  assert.equal(longestLuna.instructionsTemplate, 'WIDE TEMPLATE')
  assert.equal(longestLuna.defaultReasoningLevel, lunaBase.defaultReasoningLevel)
  assert.equal(longestLuna.useResponsesLite, true)
  const longestExtra = profileFor('gpt-6.3-astra-extra', { modelCatalogJson: longest })
  assert.equal(longestExtra.instructionsTemplate, undefined)
  assert.equal(longestExtra.defaultReasoningLevel, 'high')
  assert.equal(longestExtra.useResponsesLite, true)

  assert.equal(loadGpt6Assets('gpt-6.3-astra', options).instructions, 'WIDE TEMPLATE')
  assert.equal(loadGpt6Assets('gpt-6.3-astra', options).roleRoot,
    loadGpt6Assets('gpt-6.3-astra').roleRoot)
  assert.equal(loadGpt6Assets('gpt-6', options).matchedSlug, 'gpt-6')

  const snapshot = snapshotModelCatalog({ modelCatalogJson: doc })
  const snapshotAstra = profileFor('gpt-6.3-astra', { modelCatalogJson: snapshot })
  assert.equal(snapshotAstra.useResponsesLite, true)
  assert.deepEqual(snapshotAstra.supportedReasoningLevels, astraBase.supportedReasoningLevels)
  assert.equal(snapshotAstra.defaultReasoningLevel, astraBase.defaultReasoningLevel)
  assert.equal(snapshotAstra.instructionsTemplate, 'WIDE TEMPLATE')
  assert.equal(customModelCatalogEntry('gpt-6.3-astra', { modelCatalogJson: snapshot }).profile.useResponsesLite, true)
  doc.models[0].model_messages.instructions_template = 'MUTATED'
  assert.equal(
    profileFor('gpt-6.3-astra', { modelCatalogJson: snapshot }).instructionsTemplate,
    'WIDE TEMPLATE',
  )
})

test('explicit empty mode and proactive strings suppress mode instead of empty tags', () => {
  const baseAssets = loadGpt6Assets('gpt-6.3-astra')
  const transportConfig = {
    ...applyCodexTransportDefaults({}),
    skillsInstructions: false,
  }
  const build = (model, catalog, reasoningEffort) => buildResponsesRequest({
    model,
    system: 'BASE\n\nFilesystem sandboxing defines which files can be read or written.',
    messages: [{
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'go' }],
    }],
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }, { ...transportConfig, modelCatalogJson: catalog })

  const explicitEmpty = {
    models: [{
      slug: 'gpt-6.3-astra',
      model_messages: { multi_agent: { mode: { explicit: '' } } },
    }],
  }
  const explicitAssets = loadGpt6Assets('gpt-6.3-astra', { modelCatalogJson: explicitEmpty })
  assert.equal(explicitAssets.modeExplicit, '')
  assert.equal(explicitAssets.modeProactive, baseAssets.modeProactive)
  assert.equal(explicitAssets.roleRoot, baseAssets.roleRoot)
  assert.equal(explicitAssets.instructions, baseAssets.instructions)
  assert.equal(multiAgentModeTextForModel('gpt-6.3-astra', 'low', { modelCatalogJson: explicitEmpty }), undefined)
  const explicitBody = build('gpt-6.3-astra', explicitEmpty)
  assert.equal(JSON.stringify(explicitBody).includes('<multi_agent_mode>'), false)
  assert.equal(
    JSON.stringify(explicitBody).includes('You are `/root`, the primary agent in a team of agents'),
    true,
  )

  const proactiveEmpty = {
    models: [{
      slug: 'gpt-6.3-astra',
      model_messages: { multi_agent: { mode: { proactive: '' } } },
    }],
  }
  const proactiveAssets = loadGpt6Assets('gpt-6.3-astra', { modelCatalogJson: proactiveEmpty })
  assert.equal(proactiveAssets.modeProactive, '')
  assert.equal(proactiveAssets.modeExplicit, baseAssets.modeExplicit)
  const proactiveBody = build('gpt-6.3-astra', proactiveEmpty, 'ultra')
  assert.equal(JSON.stringify(proactiveBody).includes('<multi_agent_mode>'), false)
  assert.equal(
    JSON.stringify(proactiveBody).includes('You are `/root`, the primary agent in a team of agents'),
    true,
  )

  const labelOnly = loadGpt6Assets('gpt-6.3-astra', {
    modelCatalogJson: { models: [{ slug: 'gpt-6.3-astra', description: 'label' }] },
  })
  assert.equal(labelOnly, baseAssets)

  const snapshot = snapshotModelCatalog({ modelCatalogJson: explicitEmpty })
  assert.equal(loadGpt6Assets('gpt-6.3-astra', { modelCatalogJson: snapshot }).modeExplicit, '')

  const customEmpty = {
    models: [{
      slug: 'custom-empty-mode',
      use_responses_lite: true,
      multi_agent_version: 'v2',
      supported_reasoning_levels: [{ effort: 'low' }],
      default_reasoning_level: 'low',
      model_messages: { multi_agent: { mode: { explicit: '', proactive: '' } } },
    }],
  }
  const customAssets = loadGpt6Assets('custom-empty-mode', { modelCatalogJson: customEmpty })
  assert.equal(customAssets.modeExplicit, '')
  assert.equal(customAssets.modeProactive, '')
  const customBody = build('custom-empty-mode', customEmpty)
  assert.equal(JSON.stringify(customBody).includes('<multi_agent_mode>'), false)
  assert.equal(
    JSON.stringify(customBody).includes('You are `/root`, the primary agent in a team of agents'),
    true,
  )
})

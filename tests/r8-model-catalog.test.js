import { isolatedTestEnv } from './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import {
  customInstructionsTemplate,
  customModelCatalog,
  customModelCatalogEntries,
  resetCustomModelCatalogCache,
} from '../src/model-catalog.js'
import { codexInstructionsForModel, loadGpt6Assets, profileFor } from '../src/model-profiles.js'
import {
  effectiveCatalogOptions,
  presetConfigOverrides,
  resetPresetTransportConfig,
  setPresetTransportConfig,
} from '../src/preset-config.js'

const FIXED_TIME = new Date('2026-01-01T00:00:00Z')

function tempDir(prefix) {
  return mkdtempSync(join(isolatedTestEnv.temp, prefix))
}

function writeFixed(path, text) {
  writeFileSync(path, text, 'utf8')
  utimesSync(path, FIXED_TIME, FIXED_TIME)
}

test('preset codexProfile is inherited by effectiveCatalogOptions and preset overrides only when binding omits it', () => {
  resetPresetTransportConfig()
  try {
    setPresetTransportConfig({ codexProfile: 'work' })
    assert.equal(effectiveCatalogOptions({}).codexProfile, 'work')
    assert.equal(effectiveCatalogOptions({ codexProfile: 'binding' }).codexProfile, 'binding')
    assert.equal(presetConfigOverrides({}).codexProfile, 'work')
    assert.equal(presetConfigOverrides({ codexProfile: 'binding' }).codexProfile, 'binding')
  } finally {
    resetPresetTransportConfig()
  }
})

test('preset codexProfile selects the profile catalog for instructions on a binding with no explicit profile', () => {
  const dir = tempDir('r8-profile-catalog-')
  const home = join(dir, 'home')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'config.toml'), 'model_catalog_json = "top.json"\n', 'utf8')
  writeFileSync(join(home, 'top.json'), JSON.stringify({ models: [{ slug: 'gpt-5.5', model_messages: { instructions_template: 'TOP_TEMPLATE' } }] }), 'utf8')
  writeFileSync(join(home, 'p1.config.toml'), 'model_catalog_json = "prof.json"\n', 'utf8')
  writeFileSync(join(home, 'prof.json'), JSON.stringify({ models: [{ slug: 'gpt-5.5', model_messages: { instructions_template: 'PROF_TEMPLATE' } }] }), 'utf8')
  resetPresetTransportConfig()
  resetCustomModelCatalogCache()
  try {
    setPresetTransportConfig({ codexHome: home, codexProfile: 'p1' })
    const options = effectiveCatalogOptions({ codexHome: home })
    assert.equal(options.codexProfile, 'p1')
    assert.equal(codexInstructionsForModel('gpt-5.5', options), 'PROF_TEMPLATE')
  } finally {
    resetPresetTransportConfig()
    resetCustomModelCatalogCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('custom catalog normalizes support_verbosity and default_verbosity with null and sparse inheritance', () => {
  const doc = {
    models: [
      { slug: 'custom-verb', support_verbosity: true, default_verbosity: 'high' },
      { slug: 'custom-off', support_verbosity: false, default_verbosity: null },
      { slug: 'custom-camel', supportVerbosity: true, defaultVerbosity: 'medium' },
      { slug: 'custom-defaults' },
    ],
  }
  const options = { modelCatalogJson: doc }
  const verb = profileFor('custom-verb', options)
  assert.equal(verb.supportVerbosity, true)
  assert.equal(verb.defaultVerbosity, 'high')
  const off = profileFor('custom-off', options)
  assert.equal(off.supportVerbosity, false)
  assert.equal(off.defaultVerbosity, null)
  const camel = profileFor('custom-camel', options)
  assert.equal(camel.supportVerbosity, true)
  assert.equal(camel.defaultVerbosity, 'medium')
  const defaults = profileFor('custom-defaults', options)
  assert.equal(defaults.supportVerbosity, false)
  assert.equal(defaults.defaultVerbosity, null)

  assert.equal(profileFor('gpt-5.5').supportVerbosity, true)
  const inherited = profileFor('gpt-6.3-astra', { modelCatalogJson: { models: [{ slug: 'gpt-6.3-astra', description: 'label' }] } })
  assert.equal(inherited.supportVerbosity, true)
  assert.equal(inherited.defaultVerbosity, 'low')
  const cleared = profileFor('gpt-6.3-astra', { modelCatalogJson: { models: [{ slug: 'gpt-6.3-astra', support_verbosity: false, default_verbosity: null }] } })
  assert.equal(cleared.supportVerbosity, false)
  assert.equal(cleared.defaultVerbosity, null)
})

test('custom catalog defaults web_search_tool_type to text and derives showInPicker from visibility', () => {
  const doc = {
    models: [
      { slug: 'ws-default' },
      { slug: 'ws-text-image', web_search_tool_type: 'text_and_image' },
      { slug: 'visible-model' },
      { slug: 'hidden-model', visibility: 'hide' },
      { slug: 'explicit-hidden', visibility: 'list', show_in_picker: false },
    ],
  }
  const options = { modelCatalogJson: doc }
  assert.equal(profileFor('ws-default', options).webSearchToolType, 'text')
  assert.equal(profileFor('ws-text-image', options).webSearchToolType, 'text_and_image')
  assert.equal(profileFor('visible-model', options).showInPicker, true)
  assert.equal(profileFor('hidden-model', options).showInPicker, false)
  // Official ModelPreset derives show_in_picker solely from visibility.
  assert.equal(profileFor('explicit-hidden', options).showInPicker, true)

  const inherited = profileFor('gpt-6.3-astra', { modelCatalogJson: { models: [{ slug: 'gpt-6.3-astra', description: 'label' }] } })
  assert.equal(inherited.webSearchToolType, 'text_and_image')
  const overridden = profileFor('gpt-6.3-astra', { modelCatalogJson: { models: [{ slug: 'gpt-6.3-astra', web_search_tool_type: 'text' }] } })
  assert.equal(overridden.webSearchToolType, 'text')
  const partialHide = profileFor('gpt-6.3-astra', { modelCatalogJson: { models: [{ slug: 'gpt-6.3-astra', visibility: 'hide' }] } })
  assert.equal(partialHide.visibility, 'hide')
  assert.equal(partialHide.showInPicker, false)
})

test('customModelCatalog accepts null as no catalog without throwing', () => {
  assert.equal(customModelCatalog(null), undefined)
  assert.equal(customModelCatalogEntries(null), undefined)
  assert.equal(customInstructionsTemplate('gpt-5.5', null), undefined)
})

test('explicit null instructions_template clears instructions while omitted templates still inherit or fall back', () => {
  const options = {
    modelCatalogJson: {
      models: [
        { slug: 'custom-null-template', model_messages: { instructions_template: null } },
        { slug: 'gpt-6.3-astra', model_messages: { instructions_template: null } },
      ],
    },
  }
  assert.equal(profileFor('custom-null-template', options).instructionsTemplate, '')
  assert.equal(codexInstructionsForModel('custom-null-template', options), '')
  assert.equal(profileFor('gpt-6.3-astra', options).instructionsTemplate, '')
  assert.equal(codexInstructionsForModel('gpt-6.3-astra', options), '')
  assert.equal(loadGpt6Assets('gpt-6.3-astra', options).instructions, '')

  const omitted = { modelCatalogJson: { models: [{ slug: 'gpt-6.3-astra', description: 'label' }] } }
  assert.equal(profileFor('gpt-6.3-astra', omitted).instructionsTemplate, undefined)
  assert.ok(codexInstructionsForModel('gpt-6.3-astra', omitted).length > 0)
})

test('non-snapshot catalog and config cache detects same-size same-mtime rewrites', () => {
  const dir = tempDir('r8-catalog-cache-')
  const home = join(dir, 'home')
  mkdirSync(home, { recursive: true })
  const catalogPath = join(home, 'cache.json')
  const firstCatalog = JSON.stringify({ models: [{ slug: 'cache-model', model_messages: { instructions_template: 'AAA' } }] })
  const secondCatalog = JSON.stringify({ models: [{ slug: 'cache-model', model_messages: { instructions_template: 'BBB' } }] })
  const thirdCatalog = JSON.stringify({ models: [{ slug: 'cache-model', model_messages: { instructions_template: 'CCC' } }] })
  assert.equal(Buffer.byteLength(firstCatalog), Buffer.byteLength(secondCatalog))
  const configA = 'model_catalog_json = "cache.json"\n'
  const configB = 'model_catalog_json = "other.json"\n'
  assert.equal(Buffer.byteLength(configA), Buffer.byteLength(configB))
  writeFixed(catalogPath, firstCatalog)
  writeFixed(join(home, 'other.json'), thirdCatalog)
  writeFixed(join(home, 'config.toml'), configA)
  resetCustomModelCatalogCache()
  try {
    const options = { codexHome: home }
    assert.equal(customInstructionsTemplate('cache-model', options), 'AAA')
    writeFixed(catalogPath, secondCatalog)
    assert.equal(customInstructionsTemplate('cache-model', options), 'BBB')
    writeFixed(join(home, 'config.toml'), configB)
    assert.equal(customInstructionsTemplate('cache-model', options), 'CCC')
  } finally {
    resetCustomModelCatalogCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('catalog listing helper merges sparse custom entries or replaces the bundled catalog explicitly', async () => {
  const mod = await import('../src/model-catalog.js')
  assert.equal(typeof mod.catalogListingProfiles, 'function')
  assert.equal(typeof mod.pickerVisibleCatalogProfiles, 'function')
  const options = {
    modelCatalogJson: {
      models: [
        { slug: 'custom-low', description: 'custom', priority: -5, visibility: 'list' },
        { slug: 'gpt-6.3-astra', visibility: 'hide', description: 'hidden override' },
      ],
    },
  }
  const overlay = mod.catalogListingProfiles(options)
  assert.equal(overlay[0].slug, 'custom-low')
  assert.ok(overlay.some((entry) => entry.slug === 'gpt-5.5'))
  const astra = overlay.find((entry) => entry.slug === 'gpt-6.3-astra')
  assert.equal(astra.profile.description, 'hidden override')
  assert.equal(astra.profile.showInPicker, false)
  const visible = mod.pickerVisibleCatalogProfiles(options).map((entry) => entry.slug)
  assert.ok(visible.includes('gpt-5.5'))
  assert.ok(visible.includes('custom-low'))
  assert.equal(visible.includes('gpt-6.3-astra'), false)
  const replaced = mod.catalogListingProfiles(options, { mode: 'replace' }).map((entry) => entry.slug)
  assert.deepEqual([...replaced].sort(), ['custom-low', 'gpt-6.3-astra'])
  assert.ok(mod.catalogListingProfiles({}).some((entry) => entry.slug === 'gpt-5.5'))
  assert.throws(() => mod.catalogListingProfiles({}, { mode: 'bogus' }))
})

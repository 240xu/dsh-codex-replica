import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

test('static bridge environment timezone wins over preset default auto', async () => {
  const {
    setPresetTransportConfig,
    resetPresetTransportConfig,
    registerBridgeEnvironmentTimezone,
    getConfiguredEnvironmentTimezone,
    getDefaultConfiguredEnvironmentTimezone,
  } = await import('../src/preset-config.js')
  resetPresetTransportConfig()
  setPresetTransportConfig({ environmentTimezone: 'auto' })
  const dispose = registerBridgeEnvironmentTimezone('codex-replica-subscription', 'America/New_York')
  assert.equal(getConfiguredEnvironmentTimezone('codex-replica-subscription'), 'America/New_York')
  assert.equal(getDefaultConfiguredEnvironmentTimezone(), 'America/New_York')
  dispose()
  resetPresetTransportConfig()
})

test('prompt instructions row reads update plan and catalog config from the main preset row', async () => {
  const {
    setPresetTransportConfig,
    resetPresetTransportConfig,
  } = await import('../src/preset-config.js')
  const { apply } = await import('../src/prompt-instructions-entry.js')
  resetPresetTransportConfig()
  setPresetTransportConfig({ updatePlanEnabled: true, codexHome: '/tmp/custom-codex-home' })
  let provider
  apply({
    systemPrompt: {
      variable(_name, resolve) {
        provider = resolve
        return () => {}
      },
    },
    effect(callback) {
      return callback()
    },
  }, {})
  assert.equal(typeof provider, 'function')
  const instructions = provider({ modelSelection: { model: 'gpt-5.5' } })
  assert.match(instructions, /update item statuses incrementally/)
  resetPresetTransportConfig()
})

test('prompt instructions row is ordered after the main preset row with a single update-plan config source', async () => {
  const source = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  const block = source.slice(source.indexOf('- id: preset-codex'), source.indexOf('- id: codex-replica-bridge'))
  const mainIndex = block.indexOf('- id: codex-replica\n')
  const promptIndex = block.indexOf('- id: codex-prompt-instructions\n')
  assert.ok(mainIndex >= 0 && promptIndex > mainIndex)
  const promptRow = block.slice(promptIndex, block.indexOf('- id: compaction', promptIndex))
  assert.doesNotMatch(promptRow, /enableUpdatePlan/)
  assert.match(block, /- id: codex-replica\n\s+name: '@local\/dsh-codex-replica'\n\s+config:\n\s+enableUpdatePlan: false/)
})

// Preset-scoped prompt row: supplies the model-specific Codex base
// instructions to the preset's dsh-persona complete section through DSH's
// prompt variable registry. Kept as its own module specifier so a long-lived
// Host can load it without relying on HMR replacing the main preset plugin.

import * as modelProfilesModule from './model-profiles.js'
import * as presetConfigModule from './preset-config.js'
import * as modelCatalogModule from './model-catalog.js'

export const name = 'codex-replica-prompt-instructions'
export const inject = ['systemPrompt']

const getPresetTransportConfig = typeof presetConfigModule.getPresetTransportConfig === 'function'
  ? presetConfigModule.getPresetTransportConfig
  : () => ({})

const resolveAgentProvider = typeof presetConfigModule.resolveAgentProvider === 'function'
  ? presetConfigModule.resolveAgentProvider
  : undefined

const getBridgeCatalogOptions = typeof presetConfigModule.getBridgeCatalogOptions === 'function'
  ? presetConfigModule.getBridgeCatalogOptions
  : undefined

const effectiveCatalogOptions = typeof presetConfigModule.effectiveCatalogOptions === 'function'
  ? presetConfigModule.effectiveCatalogOptions
  : undefined

const snapshotModelCatalog = typeof modelCatalogModule.snapshotModelCatalog === 'function'
  ? modelCatalogModule.snapshotModelCatalog
  : undefined

const codexInstructionsForModel = typeof modelProfilesModule.codexInstructionsForModel === 'function'
  ? modelProfilesModule.codexInstructionsForModel
  : (model, options = {}) => {
    const profile = modelProfilesModule.profileFor(model)
    if (profile?.useResponsesLite === true) return modelProfilesModule.loadGpt6Assets(model).instructions
    return modelProfilesModule.classicInstructionsText(options.updatePlanEnabled === true)
  }

function bindingCatalogOptionsForContext(context) {
  if (resolveAgentProvider === undefined
    || getBridgeCatalogOptions === undefined
    || effectiveCatalogOptions === undefined) return undefined
  let provider
  try {
    provider = resolveAgentProvider(context?.agent, context?.modelSelection)
  } catch {
    provider = undefined
  }
  if (typeof provider !== 'string' || provider.length === 0) return undefined
  let binding
  try {
    binding = getBridgeCatalogOptions(provider)
  } catch {
    binding = undefined
  }
  if (binding === undefined) return undefined
  let options
  try {
    options = effectiveCatalogOptions(binding)
  } catch {
    return undefined
  }
  return withFreshCatalogSnapshot(options)
}

function withFreshCatalogSnapshot(options) {
  if (snapshotModelCatalog === undefined) return { ...options }
  try {
    const snapshot = snapshotModelCatalog(options)
    return { ...options, modelCatalogJson: snapshot }
  } catch {
    return { ...options }
  }
}

export function apply(ctx, config = {}) {
  const shared = getPresetTransportConfig() ?? {}
  const updatePlanEnabled = typeof shared.updatePlanEnabled === 'boolean'
    ? shared.updatePlanEnabled
    : config.enableUpdatePlan === true
  const effective = { ...config, ...shared }
  ctx.effect(() => {
    try {
      return ctx.systemPrompt.variable('codex_instructions', (context) => {
    let model = context?.modelSelection?.model
    if (typeof model !== 'string' || model.length === 0) {
      try { model = context?.agent?.model?.current?.()?.model } catch { model = undefined }
    }
    if (typeof model !== 'string' || model.length === 0) model = context?.agent?.options?.model
    const bindingOptions = bindingCatalogOptionsForContext(context)
    if (bindingOptions !== undefined) {
      return codexInstructionsForModel(model, { ...bindingOptions, updatePlanEnabled })
    }
    return codexInstructionsForModel(model, withFreshCatalogSnapshot({
      updatePlanEnabled,
      ...(typeof effective.codexHome === 'string' ? { codexHome: effective.codexHome } : {}),
      ...(typeof effective.codexProfile === 'string' ? { codexProfile: effective.codexProfile } : {}),
      ...(effective.modelCatalogJson === undefined ? {} : { modelCatalogJson: effective.modelCatalogJson }),
      ...(effective.env === undefined ? {} : { env: effective.env }),
    }))
      })
    } catch (error) {
      if (/already registered in this scope|already registered/i.test(String(error?.message ?? error))) {
        return () => {}
      }
      throw error
    }
  }, 'codex-replica: model-specific Codex instructions')
}

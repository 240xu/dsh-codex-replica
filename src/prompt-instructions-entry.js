// Preset-scoped prompt row: supplies the model-specific Codex base
// instructions to the preset's dsh-persona complete section through DSH's
// prompt variable registry. Kept as its own module specifier so a long-lived
// Host can load it without relying on HMR replacing the main preset plugin.

import * as modelProfilesModule from './model-profiles.js'

export const name = 'codex-replica-prompt-instructions'
export const inject = ['systemPrompt']

const codexInstructionsForModel = typeof modelProfilesModule.codexInstructionsForModel === 'function'
  ? modelProfilesModule.codexInstructionsForModel
  : (model, options = {}) => {
    const profile = modelProfilesModule.profileFor(model)
    if (profile?.useResponsesLite === true) return modelProfilesModule.loadGpt6Assets(model).instructions
    return modelProfilesModule.classicInstructionsText(options.updatePlanEnabled === true)
  }

export function apply(ctx, config = {}) {
  ctx.effect(() => ctx.systemPrompt.variable('codex_instructions', (context) => {
    let model = context?.modelSelection?.model
    if (typeof model !== 'string' || model.length === 0) {
      try { model = context?.agent?.model?.current?.()?.model } catch { model = undefined }
    }
    if (typeof model !== 'string' || model.length === 0) model = context?.agent?.options?.model
    return codexInstructionsForModel(model, {
      updatePlanEnabled: config.enableUpdatePlan === true,
      ...(typeof config.codexHome === 'string' ? { codexHome: config.codexHome } : {}),
      ...(typeof config.codexProfile === 'string' ? { codexProfile: config.codexProfile } : {}),
      ...(config.modelCatalogJson === undefined ? {} : { modelCatalogJson: config.modelCatalogJson }),
      ...(config.env === undefined ? {} : { env: config.env }),
    })
  }), 'codex-replica: model-specific Codex instructions')
}

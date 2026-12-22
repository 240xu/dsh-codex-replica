// Codex 0.179.0 world-state model-switch fragments.
//
// Official Codex tracks the model visible in the current context window and
// emits a developer world-state diff when the model changes:
// - Ordinary (classic) windows append a standalone `<model_switch>` developer
//   message containing the new model's base instructions.
// - Incremental-tools / Responses Lite windows append `<model_instructions>`
//   with the new model id and replacement base instructions, then the changed
//   `<multi_agent_role>` and `<multi_agent_mode>` fragments.
// - An effort-only change on the same V2 model emits only a new
//   `<multi_agent_mode>` fragment when entering/leaving `ultra`.
//
// The fragments are persisted as DSH user-role world-state messages and
// converted to developer messages by the Responses transport.

import {
  codexInstructionsForModel,
  effectiveMultiAgentVersion,
  multiAgentModeTextForModel,
  multiAgentRoleBlockForModel,
  profileFor,
  requiresResponsesLite,
} from './model-profiles.js'

export const MODEL_SWITCH_SOURCE_KIND = 'codex-model-switch'

function wrapTag(text, tag) {
  const value = String(text ?? '')
  if (value.includes(`<${tag}>`) || value.includes(`</${tag}>`)) return value
  return `<${tag}>${value}</${tag}>`
}

function catalogOptionsFrom(input = {}) {
  const out = {}
  for (const key of ['modelCatalogJson', 'catalogPath', 'codexHome', 'codexProfile', 'env']) {
    if (input?.[key] !== undefined) out[key] = input[key]
  }
  return out
}

function roleBlockFor(model, catalogOptions, isSubagent) {
  return multiAgentRoleBlockForModel(model, { ...catalogOptions, isSubagent })
}

function modeBlockFor(model, effort, input, catalogOptions) {
  if (typeof effort !== 'string' || effort.length === 0) return undefined
  const options = {
    ...catalogOptions,
    ...(input.modeHintText !== undefined ? { modeHintText: input.modeHintText } : {}),
    ...(input.multiAgentConfig !== undefined ? { multiAgentConfig: input.multiAgentConfig } : {}),
  }
  const text = multiAgentModeTextForModel(model, effort, options)
  if (text === undefined || text.length === 0) return undefined
  return wrapTag(text, 'multi_agent_mode')
}

/**
 * Render the developer message bodies Codex appends on a non-compacting model
 * switch or effort-only mode transition. Returns an empty array when no model
 * change (or mode change) occurred or the current model has no instructions to
 * announce.
 * @param {{
 *   previousModel?: string,
 *   currentModel?: string,
 *   previousEffort?: string,
 *   currentEffort?: string,
 *   isSubagent?: boolean,
 *   updatePlanEnabled?: boolean,
 *   modeHintText?: string,
 *   multiAgentConfig?: object,
 *   modelCatalogJson?: string | object,
 *   codexHome?: string,
 * }} input
 * @returns {string[]}
 */
export function buildModelSwitchBlocks(input = {}) {
  const {
    previousModel,
    currentModel,
    previousEffort,
    currentEffort,
    isSubagent = false,
    updatePlanEnabled = false,
  } = input
  if (typeof previousModel !== 'string' || previousModel.length === 0) return []
  if (typeof currentModel !== 'string' || currentModel.length === 0) return []
  const catalogOptions = catalogOptionsFrom(input)

  if (previousModel === currentModel) {
    const currentMode = modeBlockFor(currentModel, currentEffort, input, catalogOptions)
    if (currentMode === undefined) return []
    const previousMode = modeBlockFor(currentModel, previousEffort, input, catalogOptions)
    return previousMode === currentMode ? [] : [currentMode]
  }

  if (requiresResponsesLite(currentModel, catalogOptions)) {
    const previousIsLite = requiresResponsesLite(previousModel, catalogOptions)
    const currentProfile = profileFor(currentModel, catalogOptions)
    const currentV2 = effectiveMultiAgentVersion(currentModel, {
      ...catalogOptions,
      modelProfile: currentProfile,
      multiAgentConfig: input.multiAgentConfig,
    }) === 'v2'
    const currentInstructions = codexInstructionsForModel(currentModel, {
      ...catalogOptions,
      updatePlanEnabled,
    })
    const previousInstructions = previousIsLite
      ? codexInstructionsForModel(previousModel, { ...catalogOptions, updatePlanEnabled })
      : undefined
    const instructionsChanged = !previousIsLite
      || previousInstructions !== currentInstructions
    const blocks = []
    const modelLine = `\nThe current model is ${currentModel}.\n`
    if (instructionsChanged) {
      blocks.push(
        `<model_instructions>${modelLine}The following instructions replace the previous base instructions:\n\n${currentInstructions}\n</model_instructions>`,
      )
    } else {
      blocks.push(`<model_instructions>${modelLine}</model_instructions>`)
    }
    if (!currentV2) return blocks
    const previousV2 = previousIsLite && effectiveMultiAgentVersion(previousModel, {
      ...catalogOptions,
      multiAgentConfig: input.multiAgentConfig,
    }) === 'v2'
    const currentRole = roleBlockFor(currentModel, catalogOptions, isSubagent)
    const previousRole = !previousV2
      ? undefined
      : roleBlockFor(previousModel, catalogOptions, isSubagent)
    const roleChanged = previousRole !== currentRole
    if (roleChanged && currentRole.length > 0) blocks.push(currentRole)
    const currentMode = modeBlockFor(currentModel, currentEffort, input, catalogOptions)
    const previousMode = !previousV2
      ? undefined
      : modeBlockFor(previousModel, previousEffort, input, catalogOptions)
    if ((roleChanged || previousMode !== currentMode) && currentMode !== undefined) {
      blocks.push(currentMode)
    }
    return blocks
  }

  const instructions = codexInstructionsForModel(currentModel, {
    ...catalogOptions,
    updatePlanEnabled: updatePlanEnabled === true,
  })
  if (instructions.length === 0) return []
  return [
    `<model_switch>\nThe user was previously using a different model. Please continue the conversation according to the following instructions:\n\n${instructions}\n</model_switch>`,
  ]
}

/**
 * Build one wrapped `<multi_agent_mode>` block for a model/effort (or
 * undefined when the surface is not V2 or the mode message is suppressed).
 * Useful for callers that track mode snapshots across turns.
 */
export function buildMultiAgentModeBlock(model, effort, options = {}) {
  return modeBlockFor(model, effort, options, catalogOptionsFrom(options))
}

/**
 * Build the persisted DSH world-state message carrying model-switch blocks.
 * @param {string[]} blocks
 * @returns {object | undefined}
 */
export function makeModelSwitchMessage(blocks, id) {
  if (!Array.isArray(blocks) || blocks.length === 0) return undefined
  return {
    id,
    role: 'user',
    source: { kind: MODEL_SWITCH_SOURCE_KIND, form: 'world-state' },
    content: blocks.map((text) => ({ type: 'text', text })),
  }
}

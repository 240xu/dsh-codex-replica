// Codex 0.179.0 world-state model-switch fragments.
//
// Official Codex tracks the model visible in the current context window and
// emits a developer world-state diff when the model changes:
// - Ordinary (classic) windows append a standalone `<model_switch>` developer
//   message containing the new model's base instructions.
// - Incremental-tools / Responses Lite windows append `<model_instructions>`
//   with the new model id and replacement base instructions, then the changed
//   `<multi_agent_role>` and `<multi_agent_mode>` fragments.
//
// The fragments are persisted as DSH user-role world-state messages and
// converted to developer messages by the Responses transport.

import {
  classicInstructionsText,
  loadGpt6Assets,
  requiresResponsesLite,
} from './model-profiles.js'

export const MODEL_SWITCH_SOURCE_KIND = 'codex-model-switch'

function wrapTag(text, tag) {
  const value = String(text ?? '')
  if (value.includes(`<${tag}>`) || value.includes(`</${tag}>`)) return value
  return `<${tag}>${value}</${tag}>`
}

function roleFor(assets, isSubagent) {
  return wrapTag(isSubagent ? assets.roleSubagent : assets.roleRoot, 'multi_agent_role')
}

function modeFor(assets, effort) {
  return wrapTag(effort === 'ultra' ? assets.modeProactive : assets.modeExplicit, 'multi_agent_mode')
}

function loadAssetsFor(model) {
  try {
    return loadGpt6Assets(model)
  } catch {
    return undefined
  }
}

/**
 * Render the developer message bodies Codex appends on a non-compacting model
 * switch. Returns an empty array when no model change occurred or the current
 * model has no instructions to announce.
 * @param {{
 *   previousModel?: string,
 *   currentModel?: string,
 *   previousEffort?: string,
 *   currentEffort?: string,
 *   isSubagent?: boolean,
 *   updatePlanEnabled?: boolean,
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
  if (previousModel === currentModel) return []

  if (requiresResponsesLite(currentModel)) {
    const currentAssets = loadGpt6Assets(currentModel)
    const previousAssets = requiresResponsesLite(previousModel)
      ? loadAssetsFor(previousModel)
      : undefined
    const instructionsChanged = previousAssets === undefined
      || previousAssets.instructions !== currentAssets.instructions
    const blocks = []
    const modelLine = `\nThe current model is ${currentModel}.\n`
    if (instructionsChanged) {
      blocks.push(
        `<model_instructions>${modelLine}The following instructions replace the previous base instructions:\n\n${currentAssets.instructions}\n</model_instructions>`,
      )
    } else {
      blocks.push(`<model_instructions>${modelLine}</model_instructions>`)
    }
    const currentRole = roleFor(currentAssets, isSubagent)
    const previousRole = previousAssets === undefined
      ? undefined
      : roleFor(previousAssets, isSubagent)
    const roleChanged = previousRole !== currentRole
    if (roleChanged) blocks.push(currentRole)
    const currentMode = modeFor(currentAssets, currentEffort)
    const previousMode = previousAssets === undefined
      ? undefined
      : modeFor(previousAssets, previousEffort)
    if (roleChanged || previousMode !== currentMode) blocks.push(currentMode)
    return blocks
  }

  const instructions = classicInstructionsText(updatePlanEnabled === true)
  if (instructions.length === 0) return []
  return [
    `<model_switch>\nThe user was previously using a different model. Please continue the conversation according to the following instructions:\n\n${instructions}\n</model_switch>`,
  ]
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

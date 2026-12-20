// Bridge between the codex preset plugin row and the separate provider/bridge
// row. The preset owns model-facing integration switches (`mcpTools`,
// `extraTools`, `includeDshSkills`); the bridge adapter reads them at request
// time so both the filtered tool root and the Responses transport use one
// source of truth.

import { snapshotMcpServerInstructions } from './mcp-state.js'
import { codeModeAllToolsSchemaEnabled } from './all-tools.js'

let presetTransportConfig = {}

export function setPresetTransportConfig(config = {}) {
  const next = {}
  if (config.mcpTools !== undefined) next.mcpTools = config.mcpTools
  if (config.extraTools !== undefined) next.extraTools = Array.isArray(config.extraTools) ? [...config.extraTools] : []
  if (config.includeDshSkills !== undefined) next.includeDshSkills = config.includeDshSkills !== false
  if (config.updatePlanEnabled !== undefined) next.updatePlanEnabled = config.updatePlanEnabled === true
  if (config.codeModeAllToolsSchema !== undefined || config.features?.code_mode_all_tools_schema !== undefined) {
    next.codeModeAllToolsSchema = codeModeAllToolsSchemaEnabled(config)
  }
  const reviewModel = config.reviewModel ?? config.review_model
  // Preserve the exact configured slug: official model lookup is case- and
  // whitespace-sensitive (longest prefix / namespaced suffix matching).
  if (typeof reviewModel === 'string') next.reviewModel = reviewModel
  if (config.hooksEnabled !== undefined) next.hooksEnabled = config.hooksEnabled === true
  if (typeof config.hookModel === 'string') next.hookModel = config.hookModel
  if (config.hooksTrustProject !== undefined) next.hooksTrustProject = config.hooksTrustProject === true
  if (config.hooksBypassTrust !== undefined) next.hooksBypassTrust = config.hooksBypassTrust
  if (config.hookStates !== undefined) next.hookStates = config.hookStates
  if (typeof config.hookOutputDir === 'string') next.hookOutputDir = config.hookOutputDir
  presetTransportConfig = next
  return next
}

export function getPresetTransportConfig() {
  return presetTransportConfig
}

export function resetPresetTransportConfig() {
  presetTransportConfig = {}
}

export function presetConfigOverrides(config = {}) {
  const preset = getPresetTransportConfig()
  const overrides = {}
  for (const key of [
    'mcpTools', 'extraTools', 'includeDshSkills', 'updatePlanEnabled', 'codeModeAllToolsSchema', 'reviewModel',
    'hooksEnabled', 'hookModel', 'hooksTrustProject', 'hooksBypassTrust', 'hookStates', 'hookOutputDir',
  ]) {
    if (preset[key] !== undefined) overrides[key] = preset[key]
  }
  const instructions = snapshotMcpServerInstructions()
  if (Object.keys(instructions).length > 0) overrides.mcpServerInstructions = instructions
  return { ...config, ...overrides }
}

// Official Codex spawn_agent model override listing, built from the pinned
// model-profiles.json metadata extracted from models.json.

import { getModelProfile } from './model-profiles.js'
import { pickerVisibleCatalogProfiles } from './model-catalog.js'
import { loadMultiAgentConfig, resolveMultiAgentVersion } from './multi-agent-config.js'

export const MAX_SPAWN_AGENT_MODEL_OVERRIDES = 16
const MAX_REASONING_EFFORT_CHARS = 64

export function formatAgentModelOverrides(parentModel, options = {}) {
  const settings = options ?? {}
  const catalogOptions = settings.catalogOptions ?? settings
  const parentProfile = getModelProfile(parentModel, catalogOptions)
  const multiAgentConfig = settings.multiAgentConfig
    ?? settings.config?.multiAgentConfig
    ?? loadMultiAgentConfig({
      codexHome: settings.codexHome ?? catalogOptions.codexHome,
      profile: settings.codexProfile ?? catalogOptions.codexProfile,
      env: settings.env ?? catalogOptions.env ?? process.env,
      sessionFlagsToml: settings.sessionFlagsToml,
    })
  const multiAgentVersion = resolveMultiAgentVersion(multiAgentConfig, parentProfile?.multiAgentVersion)
  const usesV2Runtime = multiAgentVersion === 'v2' || multiAgentVersion === 'v3'
  const visible = pickerVisibleCatalogProfiles(catalogOptions)
    .filter(({ profile }) => !usesV2Runtime || profile.multiAgentVersion !== 'disabled')
    .slice(0, MAX_SPAWN_AGENT_MODEL_OVERRIDES)
    .map(({ slug, profile }) => [slug, profile])
  if (visible.length === 0) return 'No picker-visible model overrides are currently loaded.'
  const descriptions = visible.map(([slug, profile]) => {
    const efforts = (Array.isArray(profile.supportedReasoningLevels) ? profile.supportedReasoningLevels : [])
      .filter((effort) => typeof effort === 'string')
      .map((effort) => effort.length > MAX_REASONING_EFFORT_CHARS ? effort.slice(0, MAX_REASONING_EFFORT_CHARS) : effort)
      .map((effort) => effort === profile.defaultReasoningLevel ? `${effort} (default)` : effort)
      .join(', ')
    const reasoningSuffix = efforts.length > 0 ? ` Reasoning efforts: ${efforts}.` : ''
    const tiers = settings.exposeServiceTiers === true
      ? (Array.isArray(profile.serviceTiers) ? profile.serviceTiers : [])
        .map((tier) => tier?.id)
        .filter((id) => typeof id === 'string' && id.length > 0)
        .join(', ')
      : ''
    const tiersSuffix = tiers.length > 0 ? ` Service tiers: ${tiers}.` : ''
    return `- \`${slug}\`: ${profile.description ?? ''}${reasoningSuffix}${tiersSuffix}`
  })
  return `Available model overrides (optional; inherited parent model is preferred):\n${descriptions.join('\n')}`
}

export function parentModelFromAgent(agent) {
  const candidates = []
  try {
    const current = agent?.model?.current?.()
    if (typeof current === 'string' && current.length > 0) candidates.push(current)
    if (typeof current?.model === 'string' && current.model.length > 0) candidates.push(current.model)
  } catch {
    // Real DSH AgentModel accessors may throw while the agent is detaching.
  }
  try {
    const headerModel = agent?.session?.requestHeader?.()?.config?.model
    if (typeof headerModel === 'string' && headerModel.length > 0) candidates.push(headerModel)
  } catch {
    // Fall through to the durable session header.
  }
  try {
    const headerModel = agent?.session?.header?.config?.model
    if (typeof headerModel === 'string' && headerModel.length > 0) candidates.push(headerModel)
  } catch {
    // Best effort only.
  }
  const sessionModel = agent?.session?.model
  if (typeof sessionModel === 'string' && sessionModel.length > 0) candidates.push(sessionModel)
  if (typeof agent?.model === 'string' && agent.model.length > 0) candidates.push(agent.model)
  const optionsModel = agent?.options?.model
  if (typeof optionsModel === 'string' && optionsModel.length > 0) candidates.push(optionsModel)
  return candidates[0]
}

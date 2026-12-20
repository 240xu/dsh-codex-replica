// Official Codex spawn_agent model override listing, built from the pinned
// model-profiles.json metadata extracted from models.json.

import { MODEL_PROFILES, getModelProfile } from './model-profiles.js'

export const MAX_SPAWN_AGENT_MODEL_OVERRIDES = 16
const MAX_REASONING_EFFORT_CHARS = 64

export function formatAgentModelOverrides(parentModel, options = {}) {
  const parentProfile = getModelProfile(parentModel)
  const multiAgentVersion = typeof parentProfile?.multiAgentVersion === 'string'
    ? parentProfile.multiAgentVersion
    : undefined
  const visible = Object.entries(MODEL_PROFILES)
    .map(([slug, profile], index) => ({ slug, profile, index }))
    .filter(({ profile }) => profile?.showInPicker === true)
    .filter(({ profile }) => multiAgentVersion !== 'v2' || profile.multiAgentVersion !== 'disabled')
    .sort((left, right) => {
      const leftPriority = Number.isInteger(left.profile?.priority) ? left.profile.priority : Number.POSITIVE_INFINITY
      const rightPriority = Number.isInteger(right.profile?.priority) ? right.profile.priority : Number.POSITIVE_INFINITY
      if (leftPriority !== rightPriority) return leftPriority - rightPriority
      return left.index - right.index
    })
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
    const tiers = options.exposeServiceTiers === true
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
  return agent?.session?.header?.config?.model
    ?? agent?.session?.model
    ?? agent?.model
}

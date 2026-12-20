// Official Codex 0.179.0 model profiles and pinned GPT-6 Responses Lite assets.
// Profile fields come from codex-rs/models-manager/models.json at rust-v0.179.0.

import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const PROFILES_URL = new URL('../assets/model-profiles.json', import.meta.url)
const profiled = JSON.parse(readFileSync(fileURLToPath(PROFILES_URL), 'utf8'))
export const MODEL_PROFILES = Object.freeze(profiled.models)

export const CLASSIC_MODEL_PROFILE = Object.freeze({
  useResponsesLite: false,
  inputModalities: ['text', 'image'],
  toolMode: null,
  multiAgentVersion: null,
  includeSkillsUsageInstructions: true,
  defaultReasoningLevel: 'medium',
  defaultReasoningSummary: 'none',
  defaultVerbosity: 'low',
})

// Official `model_info_from_slug` fallback for slugs that match no catalog
// entry (codex-rs/models-manager/src/model_info.rs). The origin is Synthetic,
// so review.rs skips reasoning-effort clamping and the request keeps the
// classic Responses shape with the synthetic metadata defaults.
export const SYNTHETIC_MODEL_PROFILE = Object.freeze({
  synthetic: true,
  useResponsesLite: false,
  inputModalities: ['text', 'image'],
  toolMode: null,
  multiAgentVersion: null,
  includeSkillsUsageInstructions: false,
  defaultReasoningLevel: null,
  defaultReasoningSummary: 'auto',
  supportsReasoningSummaryParameter: true,
  supportedReasoningLevels: [],
  defaultVerbosity: null,
  supportVerbosity: false,
  applyPatchToolType: null,
  supportsImageDetailOriginal: false,
  webSearchToolType: 'text',
  supportsSearchTool: false,
  deferredMessageUserTools: false,
  nodeReplAutoReviewRequired: false,
  nodeReplDisabled: false,
  supportsReasoningEffortUpdates: false,
  truncationPolicy: { mode: 'bytes', limit: 10000 },
})

const MODEL_SLUGS = Object.keys(MODEL_PROFILES)

function longestPrefixMatch(model) {
  let best
  for (const slug of MODEL_SLUGS) {
    if (!model.startsWith(slug)) continue
    if (best === undefined || slug.length > best.slug.length) {
      best = { slug, profile: MODEL_PROFILES[slug] }
    }
  }
  return best
}

// Official `find_model_from_candidates`: longest prefix match first, then a
// single namespaced suffix retry (`namespace/slug`) when the namespace looks
// like a simple provider id.
export function findModelProfileMatch(model) {
  if (typeof model !== 'string' || model.length === 0) return undefined
  const direct = longestPrefixMatch(model)
  if (direct !== undefined) return direct
  const slash = model.indexOf('/')
  if (slash === -1) return undefined
  const namespace = model.slice(0, slash)
  const suffix = model.slice(slash + 1)
  if (suffix.includes('/')) return undefined
  if (namespace.length === 0 || !/^[A-Za-z0-9_-]+$/.test(namespace)) return undefined
  return longestPrefixMatch(suffix)
}

export function resolveReviewModelProfile(model) {
  const match = findModelProfileMatch(model)
  if (match === undefined) {
    return { profile: SYNTHETIC_MODEL_PROFILE, matchedSlug: undefined, synthetic: true }
  }
  return { profile: match.profile, matchedSlug: match.slug, synthetic: false }
}

export function getModelProfile(model) {
  if (typeof model !== 'string' || model.length === 0) return null
  return Object.prototype.hasOwnProperty.call(MODEL_PROFILES, model) ? MODEL_PROFILES[model] : null
}

export function profileFor(model) {
  return getModelProfile(model) ?? CLASSIC_MODEL_PROFILE
}

export function requiresResponsesLite(model) {
  return getModelProfile(model)?.useResponsesLite === true
}

function readText(name) {
  return readFileSync(fileURLToPath(new URL(`../assets/gpt-6.3-astra/${name}`, import.meta.url)), 'utf8')
}

function safeSlug(model) {
  return typeof model === 'string' && /^[A-Za-z0-9._-]+$/.test(model) ? model : 'gpt-6.3-astra'
}

function readAsset(slug, name) {
  const candidate = fileURLToPath(new URL(`../assets/gpt-6/${slug}/${name}`, import.meta.url))
  return existsSync(candidate) ? readFileSync(candidate, 'utf8') : undefined
}

function modelInstructions(slug) {
  return readAsset(slug, 'instructions.md') ?? readText('instructions.md')
}

const assetsCache = new Map()

export function loadGpt6Assets(model = 'gpt-6.3-astra') {
  const slug = safeSlug(model)
  const cached = assetsCache.get(slug)
  if (cached !== undefined) return cached
  const roleRoot = slug === 'gpt-6.3-astra'
    ? readText('role_root.md')
    : (readAsset(slug, 'role_root.md') ?? readText('role_root.md'))
  const roleSubagent = slug === 'gpt-6.3-astra'
    ? readText('role_subagent.md')
    : (readAsset(slug, 'role_subagent.md') ?? readAsset('gpt-6.3-astra', 'role_subagent.md') ?? readText('role_root.md'))
  const assets = Object.freeze({
    instructions: modelInstructions(slug),
    roleRoot,
    roleSubagent,
    modeExplicit: readText('mode_explicit.md'),
    modeProactive: readText('mode_proactive.md'),
    // Back-compat aliases used by earlier tests and external callers.
    multiAgentRole: roleRoot,
    multiAgentMode: readText('mode_explicit.md'),
    additionalTools: JSON.parse(readText('additional_tools.json')),
  })
  assetsCache.set(slug, assets)
  return assets
}

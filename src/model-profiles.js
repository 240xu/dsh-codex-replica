// Official Codex 0.179.0 model profiles and pinned GPT-6 Responses Lite assets.
// Profile fields come from codex-rs/models-manager/models.json at rust-v0.179.0.

import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { customInstructionsTemplate, customModelCatalogEntry } from './model-catalog.js'

const PROFILES_URL = new URL('../assets/model-profiles.json', import.meta.url)
const profiled = JSON.parse(readFileSync(fileURLToPath(PROFILES_URL), 'utf8'))
export const MODEL_PROFILES = Object.freeze(profiled.models)

export const CLASSIC_MODEL_PROFILE = Object.freeze({
  useResponsesLite: false,
  // Official model_info_from_slug (unknown/fallback models) defaults this to
  // false; shipped catalog profiles carry their own catalog value.
  supportsImageDetailOriginal: false,
  inputModalities: ['text', 'image'],
  toolMode: null,
  multiAgentVersion: null,
  includeSkillsUsageInstructions: true,
  defaultReasoningLevel: 'medium',
  defaultReasoningSummary: 'none',
  defaultVerbosity: 'low',
  truncationPolicy: { mode: 'bytes', limit: 10000 },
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
  const custom = customModelCatalogEntry(model)
  if (custom !== undefined) {
    const base = matchModelProfile(model)
    return base === null ? custom.profile : { ...base, ...custom.profile }
  }
  return matchModelProfile(model)
}

const TOKEN_BUDGET_DEFAULTS_URL = new URL('../assets/token-budget-defaults.json', import.meta.url)
let tokenBudgetDefaultsAsset
function loadTokenBudgetDefaultsAsset() {
  if (tokenBudgetDefaultsAsset !== undefined) return tokenBudgetDefaultsAsset
  try {
    tokenBudgetDefaultsAsset = JSON.parse(readFileSync(fileURLToPath(TOKEN_BUDGET_DEFAULTS_URL), 'utf8'))
  } catch {
    tokenBudgetDefaultsAsset = null
  }
  return tokenBudgetDefaultsAsset
}

function matchTokenBudgetDefaultSlug(models, model) {
  const keys = Object.keys(models)
  const longest = (value) => {
    let best
    for (const slug of keys) {
      if (!value.startsWith(slug)) continue
      if (best === undefined || slug.length > best.length) best = slug
    }
    return best
  }
  const direct = longest(model)
  if (direct !== undefined) return direct
  const slash = model.indexOf('/')
  if (slash <= 0) return undefined
  const namespace = model.slice(0, slash)
  const suffix = model.slice(slash + 1)
  if (suffix.length === 0 || suffix.includes('/') || !/^[A-Za-z0-9_-]+$/.test(namespace)) return undefined
  return longest(suffix)
}

/**
 * Model-owned `model_messages.token_budget` defaults from Codex's
 * models-manager/models.json (extracted to assets/token-budget-defaults.json).
 * Returns undefined for models without token-budget defaults (for example
 * gpt-5.5).
 * @param {string} model
 */
export function tokenBudgetDefaultsFor(model) {
  if (typeof model !== 'string' || model.length === 0) return undefined
  const asset = loadTokenBudgetDefaultsAsset()
  if (asset === null || typeof asset !== 'object') return undefined
  const slug = matchTokenBudgetDefaultSlug(asset.models ?? {}, model)
  if (slug === undefined) return undefined
  const flags = asset.models[slug] ?? {}
  return {
    ...(asset.defaults ?? {}),
    enabled: flags.enabled === true,
    use_history_notes_extension: flags.use_history_notes_extension === true,
  }
}

function longestPrefixProfile(model) {
  let bestSlug
  for (const slug of Object.keys(MODEL_PROFILES)) {
    if (!model.startsWith(slug)) continue
    if (bestSlug === undefined || slug.length > bestSlug.length) bestSlug = slug
  }
  return bestSlug === undefined ? null : MODEL_PROFILES[bestSlug]
}

// Matches official models-manager lookup: longest prefix over catalog slugs,
// then a single leading provider namespace like `custom/gpt-5.5` when the
// namespace is a simple provider id and the suffix has no further slash.
function matchModelProfile(model) {
  const direct = longestPrefixProfile(model)
  if (direct !== null) return direct
  const slash = model.indexOf('/')
  if (slash <= 0) return null
  const namespace = model.slice(0, slash)
  const suffix = model.slice(slash + 1)
  if (suffix.length === 0 || suffix.includes('/')) return null
  if (!/^[A-Za-z0-9_-]+$/.test(namespace)) return null
  return longestPrefixProfile(suffix)
}

export function profileFor(model) {
  return getModelProfile(model) ?? CLASSIC_MODEL_PROFILE
}

export function requiresResponsesLite(model) {
  return getModelProfile(model)?.useResponsesLite === true
}

/**
 * Model-visible Codex base instructions for one selected model.
 *
 * Official Codex selects `model_messages.instructions_template` from the
 * model profile: classic models use the pinned GPT-5.5 prompt, while
 * Responses Lite models (GPT-6.x / GPT-5.6) use the pinned per-model GPT-6
 * prompt. A custom `model_catalog_json` instructions template takes precedence
 * just as it does in the Responses transport.
 */
export function codexInstructionsForModel(model, options = {}) {
  const custom = customInstructionsTemplate(model, options)
  if (custom !== undefined) return custom
  const customEntry = customModelCatalogEntry(model, options)
  const profile = customEntry === undefined
    ? profileFor(model)
    : { ...profileFor(model), ...customEntry.profile }
  return profile?.useResponsesLite === true
    ? loadGpt6Assets(model).instructions
    : classicInstructionsText(options.updatePlanEnabled === true)
}

const CLASSIC_INSTRUCTIONS_PATH = fileURLToPath(
  new URL('../assets/gpt-5.5/instructions.md', import.meta.url),
)
const UPDATE_PLAN_CHECKLIST_LINE =
  '- If you create a checklist or task list, you update item statuses incrementally as each item is completed rather than marking every item done only at the end.'
let classicInstructions

// Official classic (non-Responses-Lite) model instructions for the bundled
// gpt-5.5 profile. Codex renders the model's instructions_template and, when
// update_plan is disabled, strips the planning sections; the shipped asset is
// the normalized gpt-5.5 prompt.
export function classicInstructionsText(updatePlanEnabled = false) {
  if (classicInstructions === undefined) {
    try {
      classicInstructions = readFileSync(CLASSIC_INSTRUCTIONS_PATH, 'utf8')
    } catch {
      classicInstructions = null
    }
  }
  if (classicInstructions === null) return ''
  if (updatePlanEnabled === true && !classicInstructions.includes(UPDATE_PLAN_CHECKLIST_LINE)) {
    const anchor = '- Once you have enough context, and if the work is substantial, you offer a longer plan. This is the only user update that may run past two sentences and include formatting.\n'
    if (classicInstructions.includes(anchor)) {
      return classicInstructions.replace(anchor, `${anchor}${UPDATE_PLAN_CHECKLIST_LINE}\n`)
    }
  }
  return classicInstructions
}

export function supportedReasoningLevelsFor(model) {
  const levels = getModelProfile(model)?.supportedReasoningLevels
  return Array.isArray(levels) ? [...levels] : []
}

export function defaultReasoningLevelFor(model) {
  const profile = getModelProfile(model)
  if (typeof profile?.defaultReasoningLevel === 'string') return profile.defaultReasoningLevel
  return profileFor(model).defaultReasoningLevel
}

function readText(name) {
  return readFileSync(fileURLToPath(new URL(`../assets/gpt-6.3-astra/${name}`, import.meta.url)), 'utf8')
}

// Port of Codex rust-v0.179.0 prompts/src/multi_agent_instructions.rs
// MultiAgentRoleInstructions::Composed for default runtime capabilities
// (4 concurrency slots, wait_agent enabled, model overrides exposed, config
// tools disabled). gpt-6.3-astra ships a precomposed runtime capture; other
// catalog models ship their raw models.json role base and compose here.
const MULTI_AGENT_V2_SHARED_HINT = `Note that collaboration tools cannot be called from inside \`functions.exec\`. Call \`spawn_agent\`, \`send_message\`, \`followup_task\`, \`wait_agent\`, \`interrupt_agent\`, and \`list_agents\` only as direct tool calls using the recipient shown in their tool definitions, such as \`to=functions.collaboration.spawn_agent\`, since they are intentionally absent from the \`functions.exec\` \`tools.*\` namespace. Available tools in \`functions.exec\` are explicitly described with a \`tools\` namespace in the developer message.

All agents share the same directory. In detail:
- All agents have access to the same container and filesystem as you.
- All agents use the same current working directory.
- As a result, edits made by one agent are immediately visible to all other agents.
`
const MULTI_AGENT_V2_WAIT_HINT = 'When calling `wait_agent`, prefer longer waits (minutes) to avoid busy polling.'
const MULTI_AGENT_V2_MODEL_OVERRIDE_HINT = 'Full-history forks (`fork_turns` omitted or `"all"`) inherit the parent model and reasoning effort and do not accept overrides. Only set `model` or `reasoning_effort` when explicitly requested by the user, applicable `AGENTS.md` instructions, or skill instructions; when doing so, set `fork_turns` to `"none"`.'

function composeMultiAgentRole(base) {
  return `${String(base)}\n${MULTI_AGENT_V2_SHARED_HINT}\n${MULTI_AGENT_V2_WAIT_HINT}\n\nThere are 4 available concurrency slots, meaning that up to 4 agents can be active at once, including you.\n\n${MULTI_AGENT_V2_MODEL_OVERRIDE_HINT}`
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
  const baseRoleRoot = slug === 'gpt-6.3-astra' ? undefined : readAsset(slug, 'role_root.md')
  const roleRoot = slug === 'gpt-6.3-astra'
    ? readText('role_root.md')
    : baseRoleRoot !== undefined
      ? composeMultiAgentRole(baseRoleRoot)
      : readText('role_root.md')
  const baseRoleSubagent = slug === 'gpt-6.3-astra' ? undefined : readAsset(slug, 'role_subagent.md')
  const roleSubagent = slug === 'gpt-6.3-astra'
    ? readText('role_subagent.md')
    : baseRoleSubagent !== undefined
      ? composeMultiAgentRole(baseRoleSubagent)
      : (readAsset('gpt-6.3-astra', 'role_subagent.md') ?? readText('role_root.md'))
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

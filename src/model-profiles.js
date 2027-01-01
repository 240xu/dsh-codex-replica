// Official Codex 0.179.0 model profiles and pinned GPT-6 Responses Lite assets.
// Profile fields come from codex-rs/models-manager/models.json at rust-v0.179.0.

import * as modelCatalogModule from './model-catalog.js'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  catalogProfileSource,
  customInstructionsTemplate,
  customModelCatalogEntry,
  findModelProfileMatch,
  isModelCatalogSnapshot,
  MODEL_PROFILES,
} from './model-catalog.js'

const customModelCatalogMode = typeof modelCatalogModule.customModelCatalogMode === 'function'
  ? modelCatalogModule.customModelCatalogMode
  : (options = {}) => (options?.catalogPath !== undefined ? 'replace' : 'overlay')
export { findModelProfileMatch, MODEL_PROFILES }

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
  slug: null,
  displayName: null,
  description: null,
  shellType: 'unified_exec',
  visibility: 'none',
  showInPicker: false,
  supportedInApi: true,
  priority: 99,
  additionalSpeedTiers: [],
  serviceTiers: [],
  defaultServiceTier: null,
  availableAccessPrograms: null,
  availabilityNux: null,
  upgrade: null,
  useResponsesLite: false,
  inputModalities: ['text', 'image'],
  toolMode: null,
  multiAgentVersion: null,
  multiAgentReasoningEffort: null,
  multiAgentToolsInCodeMode: null,
  codeModeAllToolsSchema: null,
  compressSkillPaths: null,
  pathlessHostSkills: null,
  experimentalSupportedTools: [],
  includeSkillsUsageInstructions: false,
  includePluginUsageInstructions: false,
  includeAppsUsageInstructions: false,
  supportsReasoningSummaryParameter: true,
  defaultReasoningLevel: null,
  defaultReasoningSummary: 'auto',
  supportedReasoningLevels: [],
  supportedReasoningEfforts: [],
  defaultVerbosity: null,
  supportVerbosity: false,
  applyPatchToolType: null,
  webSearchToolType: 'text',
  supportsImageDetailOriginal: false,
  supportsSearchTool: false,
  deferredMessageUserTools: false,
  deferEnvironmentContext: false,
  supportsExperimentalContext: false,
  contextWindow: 272000,
  maxContextWindow: 272000,
  autoCompactTokenLimit: null,
  compHash: null,
  effectiveContextWindowPercent: 95,
  nodeReplAutoReviewRequired: false,
  nodeReplDisabled: false,
  supportsReasoningEffortUpdates: false,
  guardian: null,
  autoReviewModelOverride: null,
  modelSpecialty: null,
  persistentInstructions: null,
  persistentTurnBudget: null,
  multiAgentRole: null,
  multiAgentMode: null,
  truncationPolicy: { mode: 'bytes', limit: 10000 },
})

function catalogOptionsFrom(options = {}) {
  if (isModelCatalogSnapshot(options)) return { modelCatalogJson: options }
  const out = {}
  for (const key of ['modelCatalogJson', 'catalogPath', 'codexHome', 'codexProfile', 'env']) {
    if (options?.[key] !== undefined) out[key] = options[key]
  }
  return out
}

function catalogReplacesBundled(catalogOptions) {
  return customModelCatalogMode(catalogOptions) === 'replace'
}

/**
 * Resolve the bundled/custom catalog slug that owns GPT-6 assets for a model.
 * Mirrors official `find_model_from_candidates` longest-prefix and single
 * namespace-suffix lookup.
 */
export function resolveModelAssetSlug(model, options = {}) {
  if (typeof model !== 'string' || model.length === 0) return undefined
  const catalogOptions = catalogOptionsFrom(options)
  const custom = customModelCatalogEntry(model, catalogOptions)
  if (catalogReplacesBundled(catalogOptions)) return custom?.slug
  const bundled = findModelProfileMatch(model)
  if (bundled !== undefined) return bundled.slug
  if (custom !== undefined) return custom.slug
  return undefined
}

export function resolveReviewModelProfile(model, options = {}) {
  const catalogOptions = catalogOptionsFrom(options)
  const custom = customModelCatalogEntry(model, catalogOptions)
  if (custom !== undefined) {
    return { profile: custom.profile, matchedSlug: custom.slug, synthetic: false }
  }
  if (catalogReplacesBundled(catalogOptions)) {
    return { profile: SYNTHETIC_MODEL_PROFILE, matchedSlug: undefined, synthetic: true }
  }
  const bundled = findModelProfileMatch(model)
  if (bundled === undefined) {
    return { profile: SYNTHETIC_MODEL_PROFILE, matchedSlug: undefined, synthetic: true }
  }
  return { profile: bundled.profile, matchedSlug: bundled.slug, synthetic: false }
}

export function getModelProfile(model, options = {}) {
  if (typeof model !== 'string' || model.length === 0) return null
  const catalogOptions = catalogOptionsFrom(options)
  const custom = customModelCatalogEntry(model, catalogOptions)
  if (custom !== undefined) return custom.profile
  if (catalogReplacesBundled(catalogOptions)) return null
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
 * gpt-5.5). When catalogOptions are supplied, custom model catalog token_budget
 * defaults (and explicit null opt-outs) are merged like the runtime resolver.
 * @param {string} model
 * @param {Record<string, any>} [catalogOptions]
 */
export function tokenBudgetDefaultsFor(model, catalogOptions = undefined) {
  if (typeof model !== 'string' || model.length === 0) return undefined
  const asset = loadTokenBudgetDefaultsAsset()
  if (asset === null || typeof asset !== 'object') return undefined
  const slug = matchTokenBudgetDefaultSlug(asset.models ?? {}, model)
  const staticDefaults = slug === undefined
    ? undefined
    : {
      ...(asset.defaults ?? {}),
      enabled: (asset.models[slug] ?? {}).enabled === true,
      use_history_notes_extension: (asset.models[slug] ?? {}).use_history_notes_extension === true,
    }
  if (catalogOptions === undefined || catalogOptions === null) return staticDefaults
  const profile = getModelProfile(model, catalogOptions)
  const custom = profile !== null && profile !== undefined && Object.hasOwn(profile, 'tokenBudget')
    ? profile.tokenBudget
    : undefined
  if (custom === undefined) {
    return profile === null && catalogReplacesBundled(catalogOptions) ? undefined : staticDefaults
  }
  if (custom === null) return undefined
  if (staticDefaults !== undefined) return { ...staticDefaults, ...custom }
  const defaults = asset.defaults ?? {}
  return { ...defaults, enabled: false, use_history_notes_extension: false, ...custom }
}

function longestPrefixProfile(model) {
  const match = findModelProfileMatch(model)
  return match === undefined ? null : match.profile
}

// Matches official models-manager lookup: longest prefix over catalog slugs,
// then a single leading provider namespace like `custom/gpt-5.5` when the
// namespace is a simple provider id and the suffix has no further slash.
function matchModelProfile(model) {
  return longestPrefixProfile(model)
}

export function profileFor(model, options = {}) {
  return getModelProfile(model, options) ?? SYNTHETIC_MODEL_PROFILE
}

export function requiresResponsesLite(model, options = {}) {
  return getModelProfile(model, options)?.useResponsesLite === true
}

/**
 * Model-visible Codex base instructions for one selected model.
 *
 * Matched classic models use the pinned GPT-5.5 prompt, matched Responses Lite
 * models use the matched per-model GPT-6 prompt, and unmatched slugs use the
 * official synthetic prompt.md template. A custom `model_catalog_json`
 * instructions template takes precedence just as it does in the Responses
 * transport.
 */
export function codexInstructionsForModel(model, options = {}) {
  options = options ?? {}
  const custom = customInstructionsTemplate(model, options)
  if (custom !== undefined) return custom
  const profile = profileFor(model, options)
  if (profile?.useResponsesLite === true) {
    return loadGpt6Assets(model, catalogOptionsFrom(options)).instructions
  }
  if (profile?.synthetic === true) {
    return syntheticInstructionsText(options.updatePlanEnabled === true)
  }
  return classicInstructionsText(options.updatePlanEnabled === true)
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

const SYNTHETIC_PROMPT_PATH = fileURLToPath(new URL('../assets/synthetic/prompt.md', import.meta.url))
const SYNTHETIC_PERSISTENT_PATH = fileURLToPath(new URL('../assets/synthetic/persistent_mode.md', import.meta.url))
let syntheticPrompt
let syntheticPersistentMode

function loadSyntheticPrompt() {
  if (syntheticPrompt === undefined) {
    try {
      syntheticPrompt = readFileSync(SYNTHETIC_PROMPT_PATH, 'utf8')
    } catch {
      syntheticPrompt = null
    }
  }
  return syntheticPrompt
}

/** Official prompts/src/update_plan_instructions.rs port (update_plan disabled). */
export function withoutUpdatePlanInstructions(instructions) {
  const text = String(instructions ?? '')
  const lines = []
  let start = 0
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') {
      lines.push(text.slice(start, index + 1))
      start = index + 1
    }
  }
  if (start < text.length) lines.push(text.slice(start))
  let rendered = ''
  let index = 0
  const isSectionStart = (line) => line.startsWith('# ') || line.startsWith('## ')
  while (index < lines.length) {
    const line = lines[index].trimEnd()
    if (line === '## Planning'
      || line === '## `update_plan`'
      || line === '## Plan tool'
      || line === '## Plan Mode vs update_plan tool') {
      let end = index + 1
      while (end < lines.length && !isSectionStart(lines[end])) end += 1
      const isChecklistSection = line !== '## Planning'
        || lines.slice(index, end).some((candidate) =>
          candidate.startsWith('You have access to an `update_plan` tool')
          || candidate.startsWith('When `update_plan` is available, follow this section'))
      if (isChecklistSection) {
        index = end
        continue
      }
    }
    if (line === 'Progress visibility:'
      && lines[index + 1]?.startsWith('If update_plan is available')) {
      index += 2
      if (lines[index] !== undefined && lines[index].trim() === '') index += 1
      continue
    }
    if (line.startsWith('- Use the plan tool ')
      || line.startsWith('- If you create a checklist or task list,')) {
      index += 1
      while (index < lines.length
        && (lines[index].startsWith(' ') || lines[index].startsWith('\t'))) {
        index += 1
      }
      continue
    }
    rendered += lines[index]
    index += 1
  }
  return rendered
}

/** Official models-manager/prompt.md template for synthetic/unknown models. */
export function syntheticInstructionsText(updatePlanEnabled = false) {
  const prompt = loadSyntheticPrompt()
  if (prompt === null) return ''
  return updatePlanEnabled === true ? prompt : withoutUpdatePlanInstructions(prompt)
}

const EFFORT_RANK = Object.freeze({
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
})

export function supportedReasoningLevelsFor(model, options = {}) {
  const levels = getModelProfile(model, options)?.supportedReasoningLevels
  return Array.isArray(levels) ? [...levels] : []
}

export function defaultReasoningLevelFor(model, options = {}) {
  const profile = getModelProfile(model, options)
  if (typeof profile?.defaultReasoningLevel === 'string') return profile.defaultReasoningLevel
  return profileFor(model, options).defaultReasoningLevel
}

/**
 * Official model_catalog_settings::normalize effort clamping for a known model.
 * Unknown/synthetic slugs leave the selected effort untouched.
 */
export function normalizeReasoningEffortForModel(model, effort, options = {}) {
  if (typeof effort !== 'string' || effort.length === 0) return effort
  const profile = getModelProfile(model, options)
  if (profile === null) return effort
  const allowed = Array.isArray(profile.supportedReasoningLevels) ? profile.supportedReasoningLevels : []
  if (allowed.length === 0 || allowed.includes(effort)) return effort
  const rank = EFFORT_RANK[effort]
  let replacement
  if (rank !== undefined) {
    let best
    for (const candidate of allowed) {
      const candidateRank = EFFORT_RANK[candidate]
      if (candidateRank === undefined || candidateRank > rank) continue
      if (best === undefined || candidateRank > best.rank) best = { effort: candidate, rank: candidateRank }
    }
    if (best !== undefined) replacement = best.effort
  }
  if (replacement === undefined && (effort === 'ultra' || effort === 'persistent')) {
    const fallback = profile.defaultReasoningLevel
    if (typeof fallback === 'string' && fallback.length > 0 && allowed.includes(fallback)) {
      replacement = fallback
    }
  }
  return replacement ?? effort
}

/**
 * Official ModelInfo::resolve_reasoning_effort: Ultra maps to the model's
 * multi_agent_reasoning_effort (or max / highest non-ultra level), and
 * Persistent maps to the Responses wire value "disabled".
 */
export function resolveReasoningEffortForModel(model, effort, options = {}) {
  if (typeof effort !== 'string' || effort.length === 0) return effort
  if (effort === 'persistent') return 'disabled'
  if (effort !== 'ultra') return effort
  const profile = getModelProfile(model, options)
  if (profile === null) return 'medium'
  const levels = Array.isArray(profile.supportedReasoningLevels) ? profile.supportedReasoningLevels : []
  const multiAgentEffort = profile.multiAgentReasoningEffort
  if (typeof multiAgentEffort === 'string'
    && multiAgentEffort !== 'ultra'
    && levels.includes(multiAgentEffort)) {
    return multiAgentEffort
  }
  if (levels.includes('max')) return 'max'
  for (let index = levels.length - 1; index >= 0; index -= 1) {
    const candidate = levels[index]
    if (typeof candidate === 'string' && candidate !== 'ultra') return candidate
  }
  return 'medium'
}

function normalizePersistentTurnBudget(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const instructions = raw.instructions
  const deadlineTemplate = raw.deadlineTemplate ?? raw.deadline_template
  const budgetSeconds = raw.budgetSeconds ?? raw.budget_seconds
  if (typeof instructions !== 'string' || typeof deadlineTemplate !== 'string'
    || !Number.isFinite(budgetSeconds)) {
    return null
  }
  const refresh = raw.refreshIntervalSeconds ?? raw.refresh_interval_seconds
  return {
    instructions,
    deadlineTemplate,
    budgetSeconds,
    ...(Number.isFinite(refresh) ? { refreshIntervalSeconds: refresh } : {}),
  }
}

/** Catalog persistent-mode instructions with official built-in template fallback. */
export function persistentInstructionsForModel(model, options = {}) {
  const profile = getModelProfile(model, options)
  if (typeof profile?.persistentInstructions === 'string') return profile.persistentInstructions
  if (syntheticPersistentMode === undefined) {
    try {
      syntheticPersistentMode = readFileSync(SYNTHETIC_PERSISTENT_PATH, 'utf8')
    } catch {
      syntheticPersistentMode = null
    }
  }
  return syntheticPersistentMode ?? ''
}

/** Catalog PersistentTurnBudget data (gpt-6.3-astra) or null. */
export function persistentTurnBudgetForModel(model, options = {}) {
  const profile = getModelProfile(model, options)
  return normalizePersistentTurnBudget(profile?.persistentTurnBudget)
}

/**
 * Render persistent-mode instructions like official PersistentModeState::new
 * (trimmed template with approval_request_channel / async_message_tool filled).
 */
export function renderPersistentModeInstructions(model, options = {}) {
  options = options ?? {}
  const profile = getModelProfile(model, options)
  const template = persistentInstructionsForModel(model, options)
  const approvalTool = typeof options.approvalRequestTool === 'string' && options.approvalRequestTool.length > 0
    ? options.approvalRequestTool
    : undefined
  const channel = approvalTool === undefined ? '' : ` via ${approvalTool}`
  const asyncTool = typeof options.asyncMessageTool === 'string' && options.asyncMessageTool.length > 0
    ? options.asyncMessageTool
    : (profile?.deferredMessageUserTools === true
      ? 'message_user.send_message_to_user_async'
      : 'functions.send_message_to_user_async')
  return template
    .trim()
    .replaceAll('{{ approval_request_channel }}', channel)
    .replaceAll('{{ async_message_tool }}', asyncTool)
}

/** Render PersistentTurnBudget instructions + deadline_template exactly as official. */
export function renderPersistentTurnBudget(model, deadline, options = {}) {
  const budget = persistentTurnBudgetForModel(model, options)
  if (budget === null) return null
  const deadlineText = deadline === undefined || deadline === null ? '' : String(deadline)
  return {
    instructions: budget.instructions,
    deadlineMessage: budget.deadlineTemplate.replaceAll('{{ deadline }}', deadlineText),
  }
}

/**
 * Resolve the effective multi-agent runtime version for a model following
 * official Config::multi_agent_version_for_model precedence:
 * features.multi_agent_v2 forces V2 (unless a selected V2 runtime version),
 * disabled agents force Disabled, otherwise the model's catalog version wins,
 * then features.multi_agent defaults to V1.
 */
export function effectiveMultiAgentVersion(model, options = {}) {
  options = options ?? {}
  const profile = options.modelProfile
    ?? options.profile
    ?? (model !== null && typeof model === 'object' ? model : profileFor(model, options))
  const config = options.multiAgentConfig ?? options.config?.multiAgentConfig
  const rawVersion = typeof profile?.multiAgentVersion === 'string'
    ? profile.multiAgentVersion.toLowerCase()
    : null
  const modelVersion = rawVersion === 'v1' || rawVersion === 'v2' || rawVersion === 'v3' || rawVersion === 'disabled'
    ? rawVersion
    : null
  const selectedUsesV2 = modelVersion === 'v2' || modelVersion === 'v3'
  const v2Enabled = config?.v2?.enabled === true
    || config?.features?.multiAgentV2 === true
    || config?.features?.multi_agent_v2 === true
  const agentsEnabled = config?.agentsEnabled
    ?? config?.agents?.enabled
    ?? config?.enabled
  const multiAgentEnabled = config?.multiAgentEnabled
    ?? config?.collabEnabled
    ?? config?.features?.multiAgent
    ?? config?.features?.multi_agent
  let resolved
  if (v2Enabled) resolved = selectedUsesV2 ? 'v2' : 'v2'
  else if (agentsEnabled === false) resolved = 'disabled'
  else if (modelVersion !== null) resolved = modelVersion
  else if (multiAgentEnabled === false) resolved = 'disabled'
  else resolved = 'v1'
  if (resolved === 'v3') return 'v2'
  return resolved
}

/**
 * Resolve a model's effective Responses Lite model profile including custom
 * model_catalog_json overrides.
 */
function effectiveProfile(model, options = {}) {
  return profileFor(model, catalogOptionsFrom(options))
}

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

const GPT6_DEFAULTS_URL = new URL('../assets/gpt-6/defaults/', import.meta.url)
function readGpt6Default(name) {
  try {
    return readFileSync(fileURLToPath(new URL(name, GPT6_DEFAULTS_URL)), 'utf8')
  } catch {
    return ''
  }
}

function wrapTag(text, tag) {
  const value = String(text ?? '')
  if (value.includes(`<${tag}>`) || value.includes(`</${tag}>`)) return value
  return `<${tag}>${value}</${tag}>`
}

function stripTag(text, tag) {
  const value = String(text ?? '')
  const open = `<${tag}>`
  const close = `</${tag}>`
  if (value.startsWith(open) && value.endsWith(close)) {
    return value.slice(open.length, -close.length)
  }
  return value
}

/**
 * Effective multi-agent role body for a model (custom catalog role override,
 * matched bundled role asset composed with official runtime guidance, or the
 * official default V2 role composed with that guidance). Unwrapped.
 */
export function multiAgentRoleTextForModel(model, options = {}) {
  options = options ?? {}
  const { isSubagent = false, ...rest } = options
  const catalogOptions = catalogOptionsFrom(rest)
  const profile = effectiveProfile(model, rest)
  const roleKey = isSubagent ? 'subagent' : 'root'
  const override = profile?.multiAgentRole?.[roleKey]
  if (typeof override === 'string') return composeMultiAgentRole(override)
  const slug = resolveModelAssetSlug(model, catalogOptions)
  if (slug !== undefined && MODEL_PROFILES[slug]?.useResponsesLite === true) {
    const assets = loadGpt6Assets(model, catalogOptions)
    return stripTag(isSubagent ? assets.roleSubagent : assets.roleRoot, 'multi_agent_role')
  }
  return composeMultiAgentRole(readGpt6Default(isSubagent ? 'role_subagent.md' : 'role_root.md'))
}

/** Wrapped `<multi_agent_role>` developer block for a model. */
export function multiAgentRoleBlockForModel(model, options = {}) {
  options = options ?? {}
  return wrapTag(multiAgentRoleTextForModel(model, options), 'multi_agent_role')
}

/**
 * Effective multi-agent mode body for an effort (Ultra selects the proactive
 * variant). Returns undefined for non-V2 runtime or when a catalog/config hint
 * or mode override suppresses the message (empty string).
 */
export function multiAgentModeTextForModel(model, effort, options = {}) {
  options = options ?? {}
  const catalogOptions = catalogOptionsFrom(options)
  const profile = effectiveProfile(model, options)
  if (effectiveMultiAgentVersion(model, { ...options, modelProfile: profile }) !== 'v2') {
    return undefined
  }
  const catalogHint = profile?.multiAgentMode?.hintText
  let hint
  if (typeof options.modeHintText === 'string') hint = options.modeHintText
  else if (typeof options.multiAgentConfig?.v2?.multiAgentModeHintText === 'string') {
    hint = options.multiAgentConfig.v2.multiAgentModeHintText
  } else if (typeof catalogHint === 'string') hint = catalogHint
  if (hint !== undefined) return hint.length > 0 ? hint : undefined
  const catalogMode = profile?.multiAgentMode
  const override = effort === 'ultra' ? catalogMode?.proactive : catalogMode?.explicit
  if (typeof override === 'string') return override.length > 0 ? override : undefined
  const text = readGpt6Default(effort === 'ultra' ? 'mode_proactive.md' : 'mode_explicit.md')
  return text.length > 0 ? text : undefined
}

const assetsCache = new Map()
const customAssetsCache = new WeakMap()

function formatAssetLikeBase(baseValue, body, tag) {
  const value = String(body ?? '')
  if (value.length === 0) return ''
  return String(baseValue ?? '').startsWith(`<${tag}>`) ? wrapTag(value, tag) : value
}

function overlayGpt6Assets(baseAssets, custom) {
  const cachedByBase = customAssetsCache.get(custom.profile)
  if (cachedByBase?.has(baseAssets)) return cachedByBase.get(baseAssets)
  const supplied = catalogProfileSource(custom.profile)?.supplied
  const role = custom.profile.multiAgentRole
  const mode = custom.profile.multiAgentMode
  let instructions = baseAssets.instructions
  let roleRoot = baseAssets.roleRoot
  let roleSubagent = baseAssets.roleSubagent
  let modeExplicit = baseAssets.modeExplicit
  let modeProactive = baseAssets.modeProactive

  if (supplied?.has('multiAgentRole') && role !== null && typeof role === 'object') {
    if (typeof role.root === 'string') {
      roleRoot = formatAssetLikeBase(baseAssets.roleRoot, composeMultiAgentRole(role.root), 'multi_agent_role')
    }
    if (typeof role.subagent === 'string') {
      roleSubagent = formatAssetLikeBase(
        baseAssets.roleSubagent,
        composeMultiAgentRole(role.subagent),
        'multi_agent_role',
      )
    }
  }
  if (supplied?.has('multiAgentMode') && mode !== null && typeof mode === 'object') {
    if (typeof mode.explicit === 'string') {
      modeExplicit = formatAssetLikeBase(baseAssets.modeExplicit, mode.explicit, 'multi_agent_mode')
    }
    if (typeof mode.proactive === 'string') {
      modeProactive = formatAssetLikeBase(baseAssets.modeProactive, mode.proactive, 'multi_agent_mode')
    }
  }
  if (supplied?.has('instructionsTemplate')
    && typeof custom.profile.instructionsTemplate === 'string') {
    instructions = custom.profile.instructionsTemplate
  }

  if (instructions === baseAssets.instructions
    && roleRoot === baseAssets.roleRoot
    && roleSubagent === baseAssets.roleSubagent
    && modeExplicit === baseAssets.modeExplicit
    && modeProactive === baseAssets.modeProactive) {
    const byBase = cachedByBase ?? new WeakMap()
    byBase.set(baseAssets, baseAssets)
    if (cachedByBase === undefined) customAssetsCache.set(custom.profile, byBase)
    return baseAssets
  }
  const assets = Object.freeze({
    ...baseAssets,
    matchedSlug: baseAssets.matchedSlug,
    instructions,
    roleRoot,
    roleSubagent,
    modeExplicit,
    modeProactive,
    multiAgentRole: roleRoot,
    multiAgentMode: modeExplicit,
  })
  const byBase = cachedByBase ?? new WeakMap()
  byBase.set(baseAssets, assets)
  if (cachedByBase === undefined) customAssetsCache.set(custom.profile, byBase)
  return assets
}

function buildCustomGpt6Assets(profile, slug) {
  const roleBase = (key, fallbackName) => typeof profile?.multiAgentRole?.[key] === 'string'
    ? profile.multiAgentRole[key]
    : readGpt6Default(fallbackName)
  const roleRoot = composeMultiAgentRole(roleBase('root', 'role_root.md'))
  const roleSubagent = composeMultiAgentRole(roleBase('subagent', 'role_subagent.md'))
  const explicit = typeof profile?.multiAgentMode?.explicit === 'string'
    ? profile.multiAgentMode.explicit
    : readGpt6Default('mode_explicit.md')
  const proactive = typeof profile?.multiAgentMode?.proactive === 'string'
    ? profile.multiAgentMode.proactive
    : readGpt6Default('mode_proactive.md')
  const modeExplicit = explicit.length > 0 ? wrapTag(explicit, 'multi_agent_mode') : ''
  return Object.freeze({
    matchedSlug: slug,
    instructions: typeof profile?.instructionsTemplate === 'string' ? profile.instructionsTemplate : '',
    roleRoot,
    roleSubagent,
    modeExplicit,
    modeProactive: proactive,
    multiAgentRole: roleRoot,
    multiAgentMode: modeExplicit,
    additionalTools: JSON.parse(readGpt6GoldenAsset('additional_tools.json')),
  })
}

function loadBundledGpt6Assets(slug) {
  const cached = assetsCache.get(slug)
  if (cached !== undefined) return cached
  const baseSlug = slug === 'gpt-6.3-astra'
  const roleRoot = baseSlug
    ? readGpt6GoldenAsset('role_root.md')
    : composeMultiAgentRole(readAsset(slug, 'role_root.md') ?? readGpt6Default('role_root.md'))
  const roleSubagent = baseSlug
    ? readGpt6GoldenAsset('role_subagent.md')
    : composeMultiAgentRole(readAsset(slug, 'role_subagent.md') ?? readGpt6Default('role_subagent.md'))
  const perSlugExplicit = baseSlug ? undefined : readAsset(slug, 'mode_explicit.md')
  const perSlugProactive = baseSlug ? undefined : readAsset(slug, 'mode_proactive.md')
  const modeExplicit = baseSlug
    ? readGpt6GoldenAsset('mode_explicit.md')
    : wrapTag(perSlugExplicit ?? readGpt6Default('mode_explicit.md'), 'multi_agent_mode')
  const modeProactive = baseSlug
    ? readGpt6GoldenAsset('mode_proactive.md')
    : (perSlugProactive ?? readGpt6Default('mode_proactive.md'))
  const toolsText = baseSlug
    ? readGpt6GoldenAsset('additional_tools.json')
    : (readAsset(slug, 'additional_tools.json') ?? readGpt6GoldenAsset('additional_tools.json'))
  const assets = Object.freeze({
    matchedSlug: slug,
    instructions: modelInstructions(slug),
    roleRoot,
    roleSubagent,
    modeExplicit,
    modeProactive,
    // Back-compat aliases used by earlier tests and external callers.
    multiAgentRole: roleRoot,
    multiAgentMode: modeExplicit,
    additionalTools: JSON.parse(toolsText),
  })
  assetsCache.set(slug, assets)
  return assets
}

export function loadGpt6Assets(model = 'gpt-6.3-astra', options = {}) {
  const requested = typeof model === 'string' && model.length > 0 ? model : 'gpt-6.3-astra'
  const catalogOptions = catalogOptionsFrom(options)
  const replacesBundled = catalogReplacesBundled(catalogOptions)
  const bundled = findModelProfileMatch(requested)
  const custom = customModelCatalogEntry(requested, catalogOptions)
  if (replacesBundled && custom === undefined) return undefined
  if (bundled === undefined) {
    if (custom !== undefined) return buildCustomGpt6Assets(custom.profile, custom.slug)
    return loadBundledGpt6Assets(MODEL_PROFILES[requested] !== undefined ? requested : 'gpt-6.3-astra')
  }
  const base = loadBundledGpt6Assets(bundled.slug)
  if (custom === undefined) return base
  return overlayGpt6Assets(base, custom)
}

const GPT6_GOLDEN_ROOT_URL = new URL('../assets/gpt-6.3-astra/', import.meta.url)
function readGpt6GoldenAsset(name) {
  try {
    return readFileSync(fileURLToPath(new URL(name, GPT6_GOLDEN_ROOT_URL)), 'utf8')
  } catch {
    return ''
  }
}

function readAsset(slug, name) {
  if (typeof slug !== 'string' || !/^[A-Za-z0-9._-]+$/.test(slug)) return undefined
  const candidate = fileURLToPath(new URL(`../assets/gpt-6/${slug}/${name}`, import.meta.url))
  return existsSync(candidate) ? readFileSync(candidate, 'utf8') : undefined
}

function modelInstructions(slug) {
  return readAsset(slug, 'instructions.md') ?? readGpt6GoldenAsset('instructions.md')
}

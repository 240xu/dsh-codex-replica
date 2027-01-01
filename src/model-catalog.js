// Official Codex `model_catalog_json` support for the shadow transcript and
// request shaping. Official loads a JSON model catalog at startup and uses its
// `model_messages.instructions_template`, picker metadata, comp_hash, and
// model catalog listing.

import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { readTopLevelTomlString } from './toml-path.js'

const profilesUrl = new URL('../assets/model-profiles.json', import.meta.url)
const assetProfiles = JSON.parse(readFileSync(profilesUrl, 'utf8')).models
// All 15 bundled profiles in the pinned official models.json declare
// support_verbosity: true. The extracted asset omits that boolean, so fill
// the official catalog value here without changing the pinned asset file.
export const MODEL_PROFILES = Object.freeze(Object.fromEntries(
  Object.entries(assetProfiles).map(([slug, profile]) => [
    slug,
    Object.hasOwn(profile, 'supportVerbosity')
      ? profile
      : { ...profile, supportVerbosity: true },
  ]),
))
const bundledEntries = Object.entries(MODEL_PROFILES).map(([slug, profile]) => ({ slug, profile }))
const catalogProfileSources = new WeakMap()
const catalogSnapshots = new WeakMap()
const mergedProfileCache = new WeakMap()
const catalogOrigins = new WeakMap()

/** Internal metadata recording which fields a custom catalog entry supplied. */
export function catalogProfileSource(profile) {
  return catalogProfileSources.get(profile)
}

export function findModelProfileMatch(model) {
  return matchEntry(bundledEntries, model)
}

const MAX_CATALOG_CACHE_ENTRIES = 8
const configPathCache = new Map()
const catalogFileCache = new Map()

// Stat signatures keep the fast path fresh across same-size/same-mtime
// rewrites: ctimeNs changes on every write and ino catches atomic replace.
function fileStatSignature(path) {
  try {
    const stat = statSync(path, { bigint: true })
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
  } catch {
    return undefined
  }
}

function cacheLookup(cache, key) {
  const entry = cache.get(key)
  if (entry === undefined) return undefined
  cache.delete(key)
  cache.set(key, entry)
  return entry
}

function cacheStore(cache, key, entry) {
  cache.delete(key)
  cache.set(key, entry)
  while (cache.size > MAX_CATALOG_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

function readModelCatalogJsonPathFromConfig(codexHome, { fresh = false, codexProfile = undefined } = {}) {
  if (typeof codexHome !== 'string' || codexHome.length === 0) return undefined
  const configPath = typeof codexProfile === 'string' && codexProfile.length > 0
    ? join(codexHome, `${codexProfile}.config.toml`)
    : join(codexHome, 'config.toml')
  const signature = fileStatSignature(configPath)
  if (signature !== undefined) {
    const cached = cacheLookup(configPathCache, configPath)
    if (cached !== undefined && cached.signature === signature) return cached.value
  }
  let text
  try {
    text = readFileSync(configPath, 'utf8')
  } catch {
    return undefined
  }
  const afterSignature = fileStatSignature(configPath)
  let result
  try {
    const value = readTopLevelTomlString(text, 'model_catalog_json')
    if (typeof value === 'string' && value.length > 0) {
      result = isAbsolute(value) ? value : resolve(dirname(configPath), value)
    }
  } catch {
    result = undefined
  }
  if (afterSignature !== undefined && (signature === undefined || afterSignature === signature)) {
    cacheStore(configPathCache, configPath, { signature: afterSignature, value: result })
  }
  return result
}

function normalizeReasoningEfforts(levels) {
  if (!Array.isArray(levels)) return []
  const efforts = []
  const seen = new Set()
  for (const entry of levels) {
    if (entry === null || typeof entry !== 'object'
      || typeof entry.effort !== 'string' || entry.effort.length === 0
      || seen.has(entry.effort)) {
      continue
    }
    seen.add(entry.effort)
    efforts.push({
      effort: entry.effort,
      ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
    })
  }
  return efforts
}

function normalizeStringArray(value) {
  if (!Array.isArray(value)) return []
  return value.filter((item) => typeof item === 'string' && item.length > 0)
}

function normalizePositiveIntegerWindow(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

function normalizeMultiAgentVersion(value) {
  if (typeof value !== 'string') return null
  const normalized = value.toLowerCase()
  return normalized === 'disabled' || normalized === 'v1' || normalized === 'v2' || normalized === 'v3'
    ? normalized
    : null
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

function normalizeModelTokenBudget(raw) {
  if (raw === null) return null
  if (raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const budget = {}
  if (typeof raw.enabled === 'boolean') budget.enabled = raw.enabled
  const history = raw.use_history_notes_extension ?? raw.useHistoryNotesExtension
  if (typeof history === 'boolean') budget.use_history_notes_extension = history
  const reminderThreshold = raw.reminder_threshold_tokens ?? raw.reminderThresholdTokens
  if (typeof reminderThreshold === 'number' && Number.isFinite(reminderThreshold)) {
    budget.reminder_threshold_tokens = reminderThreshold
  }
  const reminderTemplate = raw.reminder_message_template ?? raw.reminderMessageTemplate
  if (typeof reminderTemplate === 'string') budget.reminder_message_template = reminderTemplate
  const guidance = raw.guidance_message ?? raw.guidanceMessage
  if (typeof guidance === 'string') budget.guidance_message = guidance
  const fallbackPrompt = raw.auto_compact_fallback_prompt ?? raw.autoCompactFallbackPrompt
  if (typeof fallbackPrompt === 'string') budget.auto_compact_fallback_prompt = fallbackPrompt
  const fallbackBuffer = raw.auto_compact_fallback_buffer_tokens ?? raw.autoCompactFallbackBufferTokens
  if (typeof fallbackBuffer === 'number' && Number.isFinite(fallbackBuffer)) {
    budget.auto_compact_fallback_buffer_tokens = fallbackBuffer
  }
  return budget
}

function normalizeMultiAgentRole(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const role = {}
  for (const key of ['root', 'subagent']) {
    if (typeof raw[key] === 'string') role[key] = raw[key]
  }
  return Object.keys(role).length > 0 ? role : null
}

function normalizeMultiAgentMode(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const mode = {}
  if (typeof raw.explicit === 'string') mode.explicit = raw.explicit
  if (typeof raw.proactive === 'string') mode.proactive = raw.proactive
  const hint = raw.hintText ?? raw.hint_text
  if (typeof hint === 'string') mode.hintText = hint
  return Object.keys(mode).length > 0 ? mode : null
}

function normalizeCatalogProfile(entry) {
  if (entry === null || typeof entry !== 'object' || typeof entry.slug !== 'string' || entry.slug.length === 0) {
    return undefined
  }
  const levels = entry.supported_reasoning_levels ?? entry.supportedReasoningEfforts
  const efforts = normalizeReasoningEfforts(levels)
  const serviceTiers = Array.isArray(entry.service_tiers ?? entry.serviceTiers)
    ? (entry.service_tiers ?? entry.serviceTiers).filter((tier) => tier !== null && typeof tier === 'object')
    : []
  const modelMessages = entry.model_messages ?? entry.modelMessages ?? {}
  const multiAgent = modelMessages?.multi_agent ?? modelMessages?.multiAgent ?? entry.multi_agent ?? entry.multiAgent ?? {}
  let instructionsTemplate
  if (modelMessages !== null && typeof modelMessages === 'object') {
    if (Object.prototype.hasOwnProperty.call(modelMessages, 'instructions_template')) {
      const raw = modelMessages.instructions_template
      instructionsTemplate = typeof raw === 'string' ? raw : (raw === null ? '' : undefined)
    } else if (Object.prototype.hasOwnProperty.call(modelMessages, 'instructionsTemplate')) {
      const raw = modelMessages.instructionsTemplate
      instructionsTemplate = typeof raw === 'string' ? raw : (raw === null ? '' : undefined)
    }
  }
  const rawContentFilterGuidance = modelMessages?.content_filter_guidance
    ?? modelMessages?.contentFilterGuidance
  const contentFilterGuidance = typeof rawContentFilterGuidance === 'string'
    ? rawContentFilterGuidance
    : null
  const persistentInstructions = typeof modelMessages?.persistent_instructions === 'string'
    ? modelMessages.persistent_instructions
    : (typeof modelMessages?.persistentInstructions === 'string'
      ? modelMessages.persistentInstructions
      : (typeof entry.persistent_instructions === 'string'
        ? entry.persistent_instructions
        : (typeof entry.persistentInstructions === 'string' ? entry.persistentInstructions : null)))
  const persistentTurnBudget = normalizePersistentTurnBudget(
    modelMessages?.persistent_turn_budget
      ?? modelMessages?.persistentTurnBudget
      ?? entry.persistent_turn_budget
      ?? entry.persistentTurnBudget,
  )
  const modelMessagesHasTokenBudget = modelMessages !== null && typeof modelMessages === 'object'
    && (Object.prototype.hasOwnProperty.call(modelMessages, 'token_budget')
      || Object.prototype.hasOwnProperty.call(modelMessages, 'tokenBudget'))
  const entryHasTokenBudget = Object.prototype.hasOwnProperty.call(entry, 'token_budget')
    || Object.prototype.hasOwnProperty.call(entry, 'tokenBudget')
  const hasTokenBudgetField = modelMessagesHasTokenBudget || entryHasTokenBudget
  const rawTokenBudget = modelMessagesHasTokenBudget
    ? (Object.prototype.hasOwnProperty.call(modelMessages, 'token_budget')
      ? modelMessages.token_budget
      : modelMessages.tokenBudget)
    : (Object.prototype.hasOwnProperty.call(entry, 'token_budget')
      ? entry.token_budget
      : entry.tokenBudget)
  const tokenBudget = hasTokenBudgetField ? normalizeModelTokenBudget(rawTokenBudget) : undefined
  const multiAgentRole = normalizeMultiAgentRole(multiAgent?.role ?? entry.multi_agent_role ?? entry.multiAgentRole)
  const multiAgentMode = normalizeMultiAgentMode(multiAgent?.mode ?? entry.multi_agent_mode ?? entry.multiAgentMode)
  const contextWindow = normalizePositiveIntegerWindow(entry.context_window ?? entry.contextWindow)
  const maxContextWindow = normalizePositiveIntegerWindow(entry.max_context_window ?? entry.maxContextWindow)
  const rawImageDetailOriginal = entry.supports_image_detail_original ?? entry.supportsImageDetailOriginal
  const supportsImageDetailOriginal = rawImageDetailOriginal === true
  const rawSupportVerbosity = entry.support_verbosity ?? entry.supportVerbosity
  const supportVerbosity = rawSupportVerbosity === true
  const hasDefaultVerbosityKey = Object.prototype.hasOwnProperty.call(entry, 'default_verbosity')
    || Object.prototype.hasOwnProperty.call(entry, 'defaultVerbosity')
  const rawDefaultVerbosity = Object.prototype.hasOwnProperty.call(entry, 'default_verbosity')
    ? entry.default_verbosity
    : entry.defaultVerbosity
  const defaultVerbosity = typeof rawDefaultVerbosity === 'string' ? rawDefaultVerbosity : null
  const rawWebSearchToolType = entry.web_search_tool_type ?? entry.webSearchToolType
  const webSearchToolType = typeof rawWebSearchToolType === 'string' && rawWebSearchToolType.length > 0
    ? rawWebSearchToolType
    : 'text'
  const visibility = typeof entry.visibility === 'string' ? entry.visibility : 'list'
  // Official ModelPreset.show_in_picker is derived solely from visibility
  // (`info.visibility == ModelVisibility::List`); an input show_in_picker
  // field is not part of official ModelInfo and must not override it.
  const showInPicker = visibility === 'list'
  const profile = {
    useResponsesLite: entry.use_responses_lite === true || entry.useResponsesLite === true,
    supportsImageDetailOriginal,
    inputModalities: Array.isArray(entry.input_modalities ?? entry.inputModalities)
      ? [...(entry.input_modalities ?? entry.inputModalities)]
      : ['text', 'image'],
    toolMode: entry.tool_mode ?? entry.toolMode ?? null,
    multiAgentVersion: normalizeMultiAgentVersion(entry.multi_agent_version ?? entry.multiAgentVersion),
    multiAgentReasoningEffort: entry.multi_agent_reasoning_effort ?? entry.multiAgentReasoningEffort ?? null,
    multiAgentToolsInCodeMode: typeof (entry.multi_agent_tools_in_code_mode ?? entry.multiAgentToolsInCodeMode) === 'boolean'
      ? (entry.multi_agent_tools_in_code_mode ?? entry.multiAgentToolsInCodeMode)
      : null,
    experimentalSupportedTools: normalizeStringArray(entry.experimental_supported_tools ?? entry.experimentalSupportedTools),
    includeSkillsUsageInstructions: entry.include_skills_usage_instructions === true
      || entry.includeSkillsUsageInstructions === true,
    includePluginUsageInstructions: entry.include_plugin_usage_instructions === true
      || entry.includePluginUsageInstructions === true,
    includeAppsUsageInstructions: entry.include_apps_usage_instructions !== false
      && entry.includeAppsUsageInstructions !== false,
    supportVerbosity,
    supportsReasoningSummaryParameter: entry.supports_reasoning_summary_parameter !== false
      && entry.supportsReasoningSummaryParameter !== false,
    supportsSearchTool: entry.supports_search_tool === true || entry.supportsSearchTool === true,
    deferredMessageUserTools: entry.deferred_message_user_tools === true || entry.deferredMessageUserTools === true,
    deferEnvironmentContext: entry.defer_environment_context === true || entry.deferEnvironmentContext === true,
    supportsExperimentalContext: entry.supports_experimental_context === true || entry.supportsExperimentalContext === true,
    defaultReasoningLevel: entry.default_reasoning_level ?? entry.defaultReasoningLevel ?? null,
    defaultReasoningSummary: entry.default_reasoning_summary ?? entry.defaultReasoningSummary ?? 'none',
    defaultVerbosity,
    applyPatchToolType: entry.apply_patch_tool_type ?? entry.applyPatchToolType ?? null,
    webSearchToolType,
    truncationPolicy: entry.truncation_policy ?? entry.truncationPolicy ?? { mode: 'bytes', limit: 10000 },
    contextWindow,
    maxContextWindow,
    autoCompactTokenLimit: entry.auto_compact_token_limit ?? entry.autoCompactTokenLimit ?? null,
    effectiveContextWindowPercent: Number.isFinite(entry.effective_context_window_percent ?? entry.effectiveContextWindowPercent)
      ? (entry.effective_context_window_percent ?? entry.effectiveContextWindowPercent)
      : 95,
    compHash: entry.comp_hash ?? entry.compHash,
    visibility,
    showInPicker,
    nodeReplAutoReviewRequired: (entry.node_repl_auto_review_required ?? entry.nodeReplAutoReviewRequired) === true,
    nodeReplDisabled: (entry.node_repl_disabled ?? entry.nodeReplDisabled) === true,
    supportsReasoningEffortUpdates: (entry.supports_reasoning_effort_updates ?? entry.supportsReasoningEffortUpdates) === true,
    supportedReasoningLevels: efforts.map((item) => item.effort),
    supportedReasoningEfforts: efforts,
    displayName: entry.display_name ?? entry.displayName ?? entry.slug,
    description: entry.description ?? '',
    priority: entry.priority ?? 0,
    defaultServiceTier: entry.default_service_tier ?? entry.defaultServiceTier ?? null,
    serviceTiers,
    instructionsTemplate,
    contentFilterGuidance,
    modelSpecialty: entry.model_specialty ?? entry.modelSpecialty ?? null,
    codeModeAllToolsSchema: typeof (entry.code_mode_all_tools_schema ?? entry.codeModeAllToolsSchema) === 'boolean'
      ? (entry.code_mode_all_tools_schema ?? entry.codeModeAllToolsSchema)
      : null,
    compressSkillPaths: typeof (entry.compress_skill_paths ?? entry.compressSkillPaths) === 'boolean'
      ? (entry.compress_skill_paths ?? entry.compressSkillPaths)
      : null,
    pathlessHostSkills: typeof (entry.pathless_host_skills ?? entry.pathlessHostSkills) === 'boolean'
      ? (entry.pathless_host_skills ?? entry.pathlessHostSkills)
      : null,
    persistentInstructions,
    persistentTurnBudget,
    tokenBudget,
    multiAgentRole,
    multiAgentMode,
  }
  // Standalone custom models use the defaults above. A partial override of a
  // shipped model must instead inherit omitted fields, including in listings
  // consumed directly by hooks and subagent tools.
  const base = findModelProfileMatch(entry.slug)?.profile
  const supplied = new Set(Object.keys(entry).map(key => key.replace(/_([a-z])/g, (_, c) => c.toUpperCase())))
  if (Array.isArray(levels)) {
    // Even [] replaces the whole contract, not just the list of options.
    supplied.add('supportedReasoningLevels')
    supplied.add('supportedReasoningEfforts')
    supplied.add('defaultReasoningLevel')
  } else {
    // A null/missing list cannot supply just one of these derived fields.
    supplied.delete('supportedReasoningLevels')
    supplied.delete('supportedReasoningEfforts')
  }
  if (instructionsTemplate !== undefined) supplied.add('instructionsTemplate')
  if (contentFilterGuidance !== null) supplied.add('contentFilterGuidance')
  if (modelMessages.persistent_instructions !== undefined || modelMessages.persistentInstructions !== undefined) supplied.add('persistentInstructions')
  if (modelMessages.persistent_turn_budget !== undefined || modelMessages.persistentTurnBudget !== undefined) supplied.add('persistentTurnBudget')
  if (hasTokenBudgetField && (rawTokenBudget === null
    || (typeof rawTokenBudget === 'object' && !Array.isArray(rawTokenBudget)))) {
    supplied.add('tokenBudget')
  } else {
    supplied.delete('tokenBudget')
  }
  if (multiAgent?.role !== undefined) supplied.add('multiAgentRole')
  if (multiAgent?.mode !== undefined) supplied.add('multiAgentMode')
  if (contextWindow === undefined) supplied.delete('contextWindow')
  if (maxContextWindow === undefined) supplied.delete('maxContextWindow')
  if (rawImageDetailOriginal !== true && rawImageDetailOriginal !== false) {
    supplied.delete('supportsImageDetailOriginal')
  }
  if (rawSupportVerbosity !== true && rawSupportVerbosity !== false) {
    supplied.delete('supportVerbosity')
  }
  if (!hasDefaultVerbosityKey
    || (rawDefaultVerbosity !== null && typeof rawDefaultVerbosity !== 'string')) {
    supplied.delete('defaultVerbosity')
  }
  if (typeof rawWebSearchToolType !== 'string' || rawWebSearchToolType.length === 0) {
    supplied.delete('webSearchToolType')
  }
  if (typeof entry.visibility !== 'string') supplied.delete('visibility')
  // Derive show_in_picker from visibility; only a visibility override replaces
  // an inherited showInPicker value.
  supplied.delete('showInPicker')
  if (typeof entry.visibility === 'string') supplied.add('showInPicker')
  const explicit = {}
  for (const key of Object.keys(profile)) {
    if (supplied.has(key)) explicit[key] = profile[key]
  }
  if (base !== undefined) {
    for (const key of Object.keys(profile)) {
      if (!supplied.has(key) && Object.hasOwn(base, key)) profile[key] = base[key]
    }
    if (supplied.has('multiAgentRole') && profile.multiAgentRole !== null
      && base.multiAgentRole !== null && typeof base.multiAgentRole === 'object') {
      profile.multiAgentRole = { ...base.multiAgentRole, ...profile.multiAgentRole }
    }
    if (supplied.has('multiAgentMode') && profile.multiAgentMode !== null
      && base.multiAgentMode !== null && typeof base.multiAgentMode === 'object') {
      profile.multiAgentMode = { ...base.multiAgentMode, ...profile.multiAgentMode }
    }
  }
  const supportedLevels = Array.isArray(profile.supportedReasoningLevels)
    ? profile.supportedReasoningLevels
    : []
  if (typeof profile.defaultReasoningLevel !== 'string'
    || !supportedLevels.includes(profile.defaultReasoningLevel)) {
    profile.defaultReasoningLevel = null
  }
  catalogProfileSources.set(profile, {
    supplied,
    explicit,
    baseSlug: base === undefined ? undefined : entry.slug,
  })
  return profile
}

function mergeSparseProfile(baseProfile, customProfile) {
  const meta = catalogProfileSources.get(customProfile)
  if (meta?.explicit === undefined) return { ...baseProfile, ...customProfile }
  let cacheByBase = mergedProfileCache.get(customProfile)
  if (cacheByBase?.has(baseProfile)) return cacheByBase.get(baseProfile)
  const merged = { ...baseProfile }
  for (const [key, value] of Object.entries(meta.explicit)) merged[key] = value
  if (meta.supplied?.has('multiAgentRole')) {
    const role = meta.explicit.multiAgentRole
    if (role !== null && typeof role === 'object'
      && baseProfile.multiAgentRole !== null && typeof baseProfile.multiAgentRole === 'object') {
      merged.multiAgentRole = { ...baseProfile.multiAgentRole, ...role }
    }
  }
  if (meta.supplied?.has('multiAgentMode')) {
    const mode = meta.explicit.multiAgentMode
    if (mode !== null && typeof mode === 'object'
      && baseProfile.multiAgentMode !== null && typeof baseProfile.multiAgentMode === 'object') {
      merged.multiAgentMode = { ...baseProfile.multiAgentMode, ...mode }
    }
  }
  const supportedLevels = Array.isArray(merged.supportedReasoningLevels)
    ? merged.supportedReasoningLevels
    : []
  if (typeof merged.defaultReasoningLevel !== 'string'
    || !supportedLevels.includes(merged.defaultReasoningLevel)) {
    merged.defaultReasoningLevel = null
  }
  catalogProfileSources.set(merged, meta)
  const byBase = cacheByBase ?? new WeakMap()
  byBase.set(baseProfile, merged)
  if (cacheByBase === undefined) mergedProfileCache.set(customProfile, byBase)
  return merged
}

function loadCatalogFile(catalogPath, { fresh = false } = {}) {
  const signature = fileStatSignature(catalogPath)
  if (signature !== undefined) {
    const cached = cacheLookup(catalogFileCache, catalogPath)
    if (cached !== undefined && cached.signature === signature) return cached.value
  }
  let text
  try {
    text = readFileSync(catalogPath, 'utf8')
  } catch {
    return undefined
  }
  const afterSignature = fileStatSignature(catalogPath)
  let result
  try {
    const parsed = JSON.parse(text)
    result = normalizeCatalogDocument(parsed, 'file')
  } catch {
    result = undefined
  }
  if (afterSignature !== undefined && (signature === undefined || afterSignature === signature)) {
    cacheStore(catalogFileCache, catalogPath, { signature: afterSignature, value: result })
  }
  return result
}

function normalizeCatalogDocument(document, origin = 'object') {
  const rawModels = Array.isArray(document)
    ? document
    : (Array.isArray(document?.models) ? document.models : undefined)
  if (rawModels === undefined) return undefined
  const entries = []
  for (const raw of rawModels) {
    const profile = normalizeCatalogProfile(raw)
    if (profile !== undefined) entries.push({ slug: raw.slug, profile })
  }
  const catalog = { entries }
  catalogOrigins.set(catalog, origin)
  return catalog
}

export function resetCustomModelCatalogCache() {
  configPathCache.clear()
  catalogFileCache.clear()
}

function codexHomeForCatalog(options = {}) {
  if (typeof options?.codexHome === 'string' && options.codexHome.length > 0) return options.codexHome
  const envHome = options?.env?.CODEX_HOME
  if (typeof envHome === 'string' && envHome.length > 0) return envHome
  // An explicit env object replaces process.env; do not leak the host's
  // CODEX_HOME into a binding that deliberately supplied its own env.
  if (options?.env !== undefined && options?.env !== null) return join(homedir(), '.codex')
  if (typeof process.env.CODEX_HOME === 'string' && process.env.CODEX_HOME.length > 0) return process.env.CODEX_HOME
  return join(homedir(), '.codex')
}

function resolveCatalog(options = {}, { fresh = false } = {}) {
  if (isSnapshotHandle(options)) return catalogSnapshots.get(options)
  const source = options !== null && typeof options === 'object' ? options : {}
  const explicit = source.modelCatalogJson ?? source.catalogPath
  if (explicit !== undefined && explicit !== null) {
    if (isSnapshotHandle(explicit)) return catalogSnapshots.get(explicit)
    if (typeof explicit === 'object') return normalizeCatalogDocument(explicit)
    if (typeof explicit === 'string' && explicit.length > 0) {
      return loadCatalogFile(isAbsolute(explicit) ? explicit : resolve(explicit), { fresh })
    }
  }
  const codexHome = codexHomeForCatalog(source)
  if (!existsSync(codexHome)) return undefined
  let catalogPath
  if (typeof source.codexProfile === 'string' && source.codexProfile.length > 0) {
    catalogPath = readModelCatalogJsonPathFromConfig(codexHome, { fresh, codexProfile: source.codexProfile })
  }
  if (catalogPath === undefined) catalogPath = readModelCatalogJsonPathFromConfig(codexHome, { fresh })
  if (catalogPath === undefined) return undefined
  return loadCatalogFile(catalogPath, { fresh })
}

function isSnapshotHandle(value) {
  return value !== null && typeof value === 'object' && catalogSnapshots.has(value)
}

/** Whether a value is a private handle produced by snapshotModelCatalog. */
export function isModelCatalogSnapshot(value) {
  return isSnapshotHandle(value)
}

function cloneJsonValue(value, seen = new WeakMap()) {
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return seen.get(value)
  if (Array.isArray(value)) {
    const copy = []
    seen.set(value, copy)
    for (const item of value) copy.push(cloneJsonValue(item, seen))
    return copy
  }
  const copy = {}
  seen.set(value, copy)
  for (const key of Object.keys(value)) copy[key] = cloneJsonValue(value[key], seen)
  return copy
}

function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value
  seen.add(value)
  for (const key of Object.keys(value)) deepFreeze(value[key], seen)
  return Object.freeze(value)
}

/**
 * Resolve the configured official `model_catalog_json` (an explicit path or
 * object, or `$CODEX_HOME/config.toml` top-level `model_catalog_json`).
 */
export function customModelCatalog(options = {}) {
  if (isSnapshotHandle(options)) return catalogSnapshots.get(options)
  if (options !== null && typeof options === 'object') {
    if (isSnapshotHandle(options.modelCatalogJson)) return catalogSnapshots.get(options.modelCatalogJson)
    if (isSnapshotHandle(options.catalogPath)) return catalogSnapshots.get(options.catalogPath)
  }
  return resolveCatalog(options)
}

/**
 * Capture the current catalog selection as a stable value usable wherever
 * `modelCatalogJson` is accepted. The private handle freezes the normalized
 * entries, never re-reads the source later, and preserves absent vs empty
 * catalog semantics without exposing mutable raw document references.
 */
export function snapshotModelCatalog(options = {}) {
  if (isSnapshotHandle(options)) return options
  if (options !== null && typeof options === 'object') {
    if (isSnapshotHandle(options.modelCatalogJson)) return options.modelCatalogJson
    if (isSnapshotHandle(options.catalogPath)) return options.catalogPath
  }
  const prepared = options !== null && typeof options === 'object' ? { ...options } : {}
  for (const key of ['modelCatalogJson', 'catalogPath']) {
    const value = prepared[key]
    if (value !== null && typeof value === 'object') prepared[key] = cloneJsonValue(value)
  }
  const catalog = resolveCatalog(prepared, { fresh: true })
  const stable = catalog === undefined ? undefined : deepFreeze(catalog)
  const handle = Object.freeze({})
  catalogSnapshots.set(handle, stable)
  return handle
}

function longestPrefixMatch(entries, model) {
  let best
  for (const entry of entries) {
    if (!model.startsWith(entry.slug)) continue
    if (best === undefined || entry.slug.length > best.slug.length) best = entry
  }
  return best
}

// Official longest prefix match, then one simple provider/slug suffix retry.
function matchEntry(entries, model) {
  if (typeof model !== 'string' || model.length === 0) return undefined
  const direct = longestPrefixMatch(entries, model)
  if (direct !== undefined) return direct
  const slash = model.indexOf('/')
  if (slash <= 0) return undefined
  const namespace = model.slice(0, slash)
  const suffix = model.slice(slash + 1)
  if (suffix.length === 0 || suffix.includes('/') || !/^[A-Za-z0-9_-]+$/.test(namespace)) return undefined
  return longestPrefixMatch(entries, suffix)
}

export function customModelCatalogEntry(model, options = {}) {
  const catalog = customModelCatalog(options)
  if (catalog === undefined) return undefined
  const entry = matchEntry(catalog.entries, model)
  if (entry === undefined) return undefined
  const base = findModelProfileMatch(model)?.profile
  if (base === undefined) return entry
  return { ...entry, profile: mergeSparseProfile(base, entry.profile) }
}

export function customModelCatalogEntries(options = {}) {
  return customModelCatalog(options)?.entries ?? undefined
}

export function customInstructionsTemplate(model, options = {}) {
  const entry = customModelCatalogEntry(model, options)
  return typeof entry?.profile?.instructionsTemplate === 'string'
    ? entry.profile.instructionsTemplate
    : undefined
}

/**
 * Shared model listing for picker, shadow world-state, and spawn_agent
 * consumers. `overlay` keeps bundled profiles and replaces matching slugs with
 * sparse custom entries; `replace` uses only custom entries when a catalog is
 * configured and falls back to bundled profiles when no custom catalog exists.
 * `auto` (default) treats a file-backed `model_catalog_json` catalog (config.toml
 * or catalogPath) as the official complete catalog (`replace`), while an
 * in-memory `modelCatalogJson` object is a sparse overlay (`overlay`).
 */
/**
 * Whether the active custom model catalog replaces the bundled catalog
 * (file-backed official `model_catalog_json`) or overlays it (in-memory
 * object catalog / no catalog configured).
 */
function catalogResolutionMode(catalog) {
  return catalog !== undefined && catalogOrigins.get(catalog) === 'file' ? 'replace' : 'overlay'
}

export function customModelCatalogMode(options = {}) {
  return catalogResolutionMode(customModelCatalog(options))
}

export function catalogListingProfiles(options = {}, { mode = 'auto' } = {}) {
  if (mode !== 'auto' && mode !== 'overlay' && mode !== 'replace') {
    throw new Error(`model catalog listing mode must be "auto", "overlay" or "replace" (got ${JSON.stringify(mode)})`)
  }
  const catalog = customModelCatalog(options)
  const customEntries = catalog?.entries
  const effectiveMode = mode === 'auto'
    ? catalogResolutionMode(catalog)
    : mode
  const bySlug = new Map()
  let nextIndex = 0
  const addEntry = (slug, profile) => {
    const existing = bySlug.get(slug)
    bySlug.set(slug, { slug, profile, index: existing === undefined ? nextIndex++ : existing.index })
  }
  if (effectiveMode === 'overlay' || customEntries === undefined) {
    for (const [slug, profile] of Object.entries(MODEL_PROFILES)) addEntry(slug, profile)
  }
  for (const entry of customEntries ?? []) addEntry(entry.slug, entry.profile)
  return [...bySlug.values()].sort((left, right) => {
    const leftPriority = Number.isInteger(left.profile?.priority) ? left.profile.priority : Number.POSITIVE_INFINITY
    const rightPriority = Number.isInteger(right.profile?.priority) ? right.profile.priority : Number.POSITIVE_INFINITY
    if (leftPriority !== rightPriority) return leftPriority - rightPriority
    return left.index - right.index
  })
}

/** Picker-visible subset of catalogListingProfiles (official show_in_picker). */
export function pickerVisibleCatalogProfiles(options = {}, listingOptions = {}) {
  return catalogListingProfiles(options, listingOptions)
    .filter(({ profile }) => profile?.visibility === 'list' && profile?.showInPicker !== false)
}

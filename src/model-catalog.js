// Official Codex `model_catalog_json` support for the shadow transcript and
// request shaping. Official loads a JSON model catalog at startup and uses its
// `model_messages.instructions_template`, picker metadata, comp_hash, and
// model catalog listing.

import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

let lastConfigKey
let lastConfigResult
let lastCatalogKey
let lastCatalogResult

function parseConfigString(text) {
  const trimmed = String(text ?? '').trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed)
    } catch {
      return trimmed.slice(1, -1)
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'")
  }
  return trimmed
}

function readModelCatalogJsonPathFromConfig(codexHome) {
  if (typeof codexHome !== 'string' || codexHome.length === 0) return undefined
  const configPath = join(codexHome, 'config.toml')
  let key
  try {
    const stats = statSync(configPath)
    key = `${configPath}|${stats.mtimeMs}|${stats.size}`
  } catch {
    return undefined
  }
  if (key === lastConfigKey) return lastConfigResult
  let result
  try {
    const text = readFileSync(configPath, 'utf8')
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed.startsWith('[')) break
      if (trimmed.length === 0 || trimmed.startsWith('#')) continue
      const match = /^model_catalog_json\s*=\s*(.+?)\s*(?:#.*)?$/.exec(trimmed)
      if (match === null) continue
      const value = parseConfigString(match[1])
      if (typeof value === 'string' && value.length > 0) {
        result = isAbsolute(value) ? value : resolve(dirname(configPath), value)
      }
      break
    }
  } catch {
    result = undefined
  }
  lastConfigKey = key
  lastConfigResult = result
  return result
}

function normalizeReasoningEfforts(levels) {
  if (!Array.isArray(levels)) return []
  return levels
    .filter((entry) => entry !== null && typeof entry === 'object'
      && typeof entry.effort === 'string' && entry.effort.length > 0)
    .map((entry) => ({
      effort: entry.effort,
      ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
    }))
}

function normalizeStringArray(value) {
  if (!Array.isArray(value)) return []
  return value.filter((item) => typeof item === 'string' && item.length > 0)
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
  const efforts = normalizeReasoningEfforts(entry.supported_reasoning_levels ?? entry.supportedReasoningEfforts)
  const serviceTiers = Array.isArray(entry.service_tiers ?? entry.serviceTiers)
    ? (entry.service_tiers ?? entry.serviceTiers).filter((tier) => tier !== null && typeof tier === 'object')
    : []
  const modelMessages = entry.model_messages ?? entry.modelMessages ?? {}
  const multiAgent = modelMessages?.multi_agent ?? modelMessages?.multiAgent ?? entry.multi_agent ?? entry.multiAgent ?? {}
  const instructionsTemplate = typeof modelMessages?.instructions_template === 'string'
    ? modelMessages.instructions_template
    : (typeof modelMessages?.instructionsTemplate === 'string' ? modelMessages.instructionsTemplate : undefined)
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
  const multiAgentRole = normalizeMultiAgentRole(multiAgent?.role ?? entry.multi_agent_role ?? entry.multiAgentRole)
  const multiAgentMode = normalizeMultiAgentMode(multiAgent?.mode ?? entry.multi_agent_mode ?? entry.multiAgentMode)
  return {
    useResponsesLite: entry.use_responses_lite === true || entry.useResponsesLite === true,
    supportsImageDetailOriginal: entry.supports_image_detail_original !== false,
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
    includeSkillsUsageInstructions: entry.include_skills_usage_instructions !== false
      && entry.includeSkillsUsageInstructions !== false,
    includePluginUsageInstructions: entry.include_plugin_usage_instructions === true
      || entry.includePluginUsageInstructions === true,
    includeAppsUsageInstructions: entry.include_apps_usage_instructions !== false
      && entry.includeAppsUsageInstructions !== false,
    supportsReasoningSummaryParameter: entry.supports_reasoning_summary_parameter !== false
      && entry.supportsReasoningSummaryParameter !== false,
    supportsSearchTool: entry.supports_search_tool === true || entry.supportsSearchTool === true,
    deferredMessageUserTools: entry.deferred_message_user_tools === true || entry.deferredMessageUserTools === true,
    deferEnvironmentContext: entry.defer_environment_context === true || entry.deferEnvironmentContext === true,
    supportsExperimentalContext: entry.supports_experimental_context === true || entry.supportsExperimentalContext === true,
    defaultReasoningLevel: entry.default_reasoning_level ?? entry.defaultReasoningLevel ?? null,
    defaultReasoningSummary: entry.default_reasoning_summary ?? entry.defaultReasoningSummary ?? 'none',
    defaultVerbosity: entry.default_verbosity ?? entry.defaultVerbosity ?? 'low',
    applyPatchToolType: entry.apply_patch_tool_type ?? entry.applyPatchToolType ?? null,
    webSearchToolType: entry.web_search_tool_type ?? entry.webSearchToolType ?? null,
    truncationPolicy: entry.truncation_policy ?? entry.truncationPolicy ?? { mode: 'bytes', limit: 10000 },
    contextWindow: entry.context_window ?? entry.contextWindow,
    maxContextWindow: entry.max_context_window ?? entry.maxContextWindow,
    autoCompactTokenLimit: entry.auto_compact_token_limit ?? entry.autoCompactTokenLimit ?? null,
    effectiveContextWindowPercent: Number.isFinite(entry.effective_context_window_percent ?? entry.effectiveContextWindowPercent)
      ? (entry.effective_context_window_percent ?? entry.effectiveContextWindowPercent)
      : 95,
    compHash: entry.comp_hash ?? entry.compHash,
    visibility: entry.visibility ?? 'list',
    showInPicker: entry.show_in_picker ?? entry.showInPicker ?? true,
    nodeReplAutoReviewRequired: entry.node_repl_auto_review_required === true,
    nodeReplDisabled: entry.node_repl_disabled === true,
    supportsReasoningEffortUpdates: entry.supports_reasoning_effort_updates === true,
    supportedReasoningLevels: efforts.map((item) => item.effort),
    supportedReasoningEfforts: efforts,
    displayName: entry.display_name ?? entry.displayName ?? entry.slug,
    description: entry.description ?? '',
    priority: entry.priority ?? 0,
    defaultServiceTier: entry.default_service_tier ?? entry.defaultServiceTier ?? null,
    serviceTiers,
    instructionsTemplate,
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
    multiAgentRole,
    multiAgentMode,
  }
}

function loadCatalogFile(catalogPath) {
  let key
  try {
    const stats = statSync(catalogPath)
    key = `${catalogPath}|${stats.mtimeMs}|${stats.size}`
  } catch {
    return undefined
  }
  if (key === lastCatalogKey) return lastCatalogResult
  let result
  try {
    const parsed = JSON.parse(readFileSync(catalogPath, 'utf8'))
    result = normalizeCatalogDocument(parsed)
  } catch {
    result = undefined
  }
  lastCatalogKey = key
  lastCatalogResult = result
  return result
}

function normalizeCatalogDocument(document) {
  const rawModels = Array.isArray(document)
    ? document
    : (Array.isArray(document?.models) ? document.models : undefined)
  if (rawModels === undefined) return undefined
  const entries = []
  for (const raw of rawModels) {
    const profile = normalizeCatalogProfile(raw)
    if (profile !== undefined) entries.push({ slug: raw.slug, profile })
  }
  return { entries }
}

export function resetCustomModelCatalogCache() {
  lastConfigKey = undefined
  lastConfigResult = undefined
  lastCatalogKey = undefined
  lastCatalogResult = undefined
}

/**
 * Resolve the configured official `model_catalog_json` (an explicit path or
 * object, or `$CODEX_HOME/config.toml` top-level `model_catalog_json`).
 */
export function customModelCatalog(options = {}) {
  const explicit = options.modelCatalogJson ?? options.catalogPath
  if (explicit !== undefined && explicit !== null) {
    if (typeof explicit === 'object') {
      return normalizeCatalogDocument(explicit)
    }
    if (typeof explicit === 'string' && explicit.length > 0) {
      return loadCatalogFile(isAbsolute(explicit) ? explicit : resolve(explicit))
    }
  }
  const codexHome = typeof options.codexHome === 'string' && options.codexHome.length > 0
    ? options.codexHome
    : (process.env.CODEX_HOME || join(homedir(), '.codex'))
  if (!existsSync(codexHome)) return undefined
  const catalogPath = readModelCatalogJsonPathFromConfig(codexHome)
  if (catalogPath === undefined) return undefined
  return loadCatalogFile(catalogPath)
}

function longestCustomSlug(entries, model) {
  let best
  for (const entry of entries) {
    if (!model.startsWith(entry.slug)) continue
    if (best === undefined || entry.slug.length > best.slug.length) best = entry
  }
  return best
}

export function customModelCatalogEntry(model, options = {}) {
  if (typeof model !== 'string' || model.length === 0) return undefined
  const catalog = customModelCatalog(options)
  if (catalog === undefined) return undefined
  const direct = longestCustomSlug(catalog.entries, model)
  if (direct !== undefined) return direct
  const slash = model.indexOf('/')
  if (slash <= 0) return undefined
  const namespace = model.slice(0, slash)
  const suffix = model.slice(slash + 1)
  if (suffix.length === 0 || suffix.includes('/') || !/^[A-Za-z0-9_-]+$/.test(namespace)) return undefined
  return longestCustomSlug(catalog.entries, suffix)
}

export function customModelCatalogEntries(options = {}) {
  return customModelCatalog(options)?.entries ?? undefined
}

export function customInstructionsTemplate(model, options = {}) {
  const entry = customModelCatalogEntry(model, options)
  return typeof entry?.profile?.instructionsTemplate === 'string' && entry.profile.instructionsTemplate.length > 0
    ? entry.profile.instructionsTemplate
    : undefined
}

// Read the small Codex `config.toml` subset that shapes the multi-agent
// spawn tool and role overrides: `[features.multi_agent_v2]`, `[features]`
// fast_mode, and `[agents.<role>]` declarations plus their role config files.

import { lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { stripTomlComment } from './toml-comment.js'

export const BUILTIN_AGENT_ROLES = Object.freeze({
  default: Object.freeze({
    description: 'Default agent.',
    config_file: undefined,
    config: undefined,
  }),
  explorer: Object.freeze({
    description: 'Use `explorer` for specific codebase questions.\n'
      + 'Explorers are fast and authoritative.\n'
      + 'They must be used to ask specific, well-scoped questions on the codebase.\n'
      + 'Rules:\n'
      + '- In order to avoid redundant work, you should avoid exploring the same problem that explorers have already covered. Typically, you should trust the explorer results without additional verification. You are still allowed to inspect the code yourself to gain the needed context!\n'
      + '- You are encouraged to spawn up multiple explorers in parallel when you have multiple distinct questions to ask about the codebase that can be answered independently. This allows you to get more information faster without waiting for one question to finish before asking the next. While waiting for the explorer results, you can continue working on other local tasks that do not depend on those results. This parallelism is a key advantage of delegation, so use it whenever you have multiple questions to ask.\n'
      + '- Reuse existing explorers for related questions.',
    config_file: 'explorer.toml',
    config: Object.freeze({}),
  }),
  worker: Object.freeze({
    description: 'Use for execution and production work.\n'
      + 'Typical tasks:\n'
      + '- Implement part of a feature\n'
      + '- Fix tests or bugs\n'
      + '- Split large refactors into independent chunks\n'
      + 'Rules:\n'
      + '- Explicitly assign **ownership** of the task (files / responsibility). When the subtask involves code changes, you should clearly specify which files or modules the worker is responsible for. This helps avoid merge conflicts and ensures accountability. For example, you can say "Worker 1 is responsible for updating the authentication module, while Worker 2 will handle the database layer." By defining clear ownership, you can delegate more effectively and reduce coordination overhead.\n'
      + '- Always tell workers they are **not alone in the codebase**, and they should not revert the edits made by others, and they should adjust their implementation to accommodate the changes made by others. This is important because there may be multiple workers making changes in parallel, and they need to be aware of each other\'s work to avoid conflicts and ensure a cohesive final product.',
    config_file: undefined,
    config: undefined,
  }),
})

const AGENTS_SCALAR_FIELDS = new Set([
  'enabled',
  'max_concurrent_threads_per_session',
  'max_threads',
  'max_depth',
  'default_subagent_model',
  'default_subagent_reasoning_effort',
  'job_max_runtime_seconds',
  'interrupt_message',
])

const ROLE_CONFIG_KEYS = new Set([
  'developer_instructions',
  'model',
  'model_reasoning_effort',
  'model_reasoning_summary',
  'model_verbosity',
  'personality',
  'service_tier',
])

const UNSAFE_TOML_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isUnsafeTomlKey(key) {
  return typeof key === 'string' && UNSAFE_TOML_KEYS.has(key)
}

function parseKeyPath(raw) {
  const parts = []
  let current = ''
  let quote = null
  let escaped = false
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]
    if (quote !== null) {
      if (escaped) {
        current += char
        escaped = false
      } else if (char === '\\' && quote === '"') {
        escaped = true
      } else if (char === quote) {
        quote = null
      } else {
        current += char
      }
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '.') {
      parts.push(current.trim())
      current = ''
      continue
    }
    current += char
  }
  parts.push(current.trim())
  const filtered = parts.filter((part) => part.length > 0)
  if (filtered.some(isUnsafeTomlKey)) return []
  return filtered
}

function splitTopLevel(raw, delimiter = ',') {
  const parts = []
  let current = ''
  let quote = null
  let escaped = false
  let depth = 0
  for (const char of raw) {
    if (quote !== null) {
      current += char
      if (escaped) escaped = false
      else if (char === '\\' && quote === '"') escaped = true
      else if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current += char
      continue
    }
    if (char === '[' || char === '{') depth += 1
    else if (char === ']' || char === '}') depth -= 1
    if (char === delimiter && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += char
  }
  parts.push(current)
  return parts
}

function parseTomlValue(raw) {
  const text = String(raw ?? '').trim()
  if (text.length === 0) return undefined
  if (text === 'true') return true
  if (text === 'false') return false
  if (/^-?\d+$/.test(text)) return Number(text)
  if (text.startsWith('"') && text.endsWith('"')) {
    try {
      return JSON.parse(text)
    } catch {
      return text.slice(1, -1)
    }
  }
  if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replaceAll("''", "'")
  if (text.startsWith('[') && text.endsWith(']')) {
    return splitTopLevel(text.slice(1, -1))
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
      .map((part) => parseTomlValue(part))
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const object = {}
    for (const part of splitTopLevel(text.slice(1, -1))) {
      const trimmed = part.trim()
      if (trimmed.length === 0) continue
      const eq = findAssignmentEquals(trimmed)
      if (eq === -1) continue
      const path = parseKeyPath(trimmed.slice(0, eq))
      assignPath(object, path, parseTomlValue(trimmed.slice(eq + 1)))
    }
    return object
  }
  return undefined
}

function findAssignmentEquals(line) {
  let quote = null
  let escaped = false
  let depth = 0
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quote !== null) {
      if (escaped) escaped = false
      else if (char === '\\' && quote === '"') escaped = true
      else if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '[' || char === '{') depth += 1
    else if (char === ']' || char === '}') depth -= 1
    else if (char === '=' && depth === 0) return index
  }
  return -1
}

function assignPath(object, path, value) {
  if (!Array.isArray(path) || path.length === 0) return
  if (path.some(isUnsafeTomlKey)) return
  let current = object
  for (const key of path.slice(0, -1)) {
    if (current[key] === null || typeof current[key] !== 'object' || Array.isArray(current[key])) {
      current[key] = {}
    }
    current = current[key]
  }
  current[path.at(-1)] = value
}

export function parseTomlDocument(text) {
  const root = {}
  let current = root
  const lines = String(text ?? '').split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    let line = stripTomlComment(lines[index]).trim()
    if (line.length === 0) continue
    const header = /^\[(.+)\]$/.exec(line)
    if (header !== null && !line.startsWith('[[')) {
      const path = parseKeyPath(header[1])
      if (path.length === 0 || path.some(isUnsafeTomlKey)) continue
      current = root
      for (const key of path) {
        if (current[key] === null || typeof current[key] !== 'object' || Array.isArray(current[key])) {
          current[key] = {}
        }
        current = current[key]
      }
      continue
    }
    const equals = findAssignmentEquals(line)
    if (equals === -1) continue
    const path = parseKeyPath(line.slice(0, equals))
    if (path.length === 0 || path.some(isUnsafeTomlKey)) continue
    let rawValue = line.slice(equals + 1).trim()
    let depth = bracketDelta(rawValue)
    while (depth > 0 && index + 1 < lines.length) {
      index += 1
      const next = stripTomlComment(lines[index]).trim()
      rawValue += ` ${next}`
      depth += bracketDelta(next)
    }
    const value = parseTomlValue(rawValue)
    if (value === undefined) continue
    assignPath(current, path, value)
  }
  return root
}

function bracketDelta(text) {
  let quote = null
  let escaped = false
  let delta = 0
  for (const char of text) {
    if (quote !== null) {
      if (escaped) escaped = false
      else if (char === '\\' && quote === '"') escaped = true
      else if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") quote = char
    else if (char === '[' || char === '{') delta += 1
    else if (char === ']' || char === '}') delta -= 1
  }
  return delta
}

function mergeConfigObjects(base, overlay) {
  if (overlay === null || typeof overlay !== 'object' || Array.isArray(overlay)) return overlay
  const result = base !== null && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {}
  for (const [key, value] of Object.entries(overlay)) {
    if (isUnsafeTomlKey(key)) continue
    if (value !== null && typeof value === 'object' && !Array.isArray(value)
      && result[key] !== null && typeof result[key] === 'object' && !Array.isArray(result[key])) {
      result[key] = mergeConfigObjects(result[key], value)
    } else {
      result[key] = value
    }
  }
  return result
}

function readLayerConfig(path) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return { parsed: {}, dir: dirname(path) }
  }
  return { parsed: parseTomlDocument(text), dir: dirname(path) }
}

function parseRoleConfigFile(path) {
  let text
  try {
    const stats = lstatSync(path)
    if (!stats.isFile()) return { error: 'unavailable' }
    if (stats.isSymbolicLink()) return { error: 'unavailable' }
    text = readFileSync(path, 'utf8')
  } catch {
    return { error: 'unavailable' }
  }
  const parsed = parseTomlDocument(text)
  const config = {}
  for (const [key, value] of Object.entries(parsed)) {
    if (ROLE_CONFIG_KEYS.has(key)) {
      if (typeof value === 'string' || typeof value === 'boolean') config[key] = value
      continue
    }
    if (key === 'features' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const flags = {}
      for (const [flag, enabled] of Object.entries(value)) {
        if (typeof enabled === 'boolean') flags[flag] = enabled
      }
      if (Object.keys(flags).length > 0) config.features = flags
    }
    if (key === 'skills' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const skills = {}
      if (typeof value.include_instructions === 'boolean') skills.includeInstructions = value.include_instructions
      if (value.bundled !== null && typeof value.bundled === 'object' && typeof value.bundled.enabled === 'boolean') {
        skills.bundledEnabled = value.bundled.enabled
      }
      const disabledNames = []
      const disabledPaths = []
      if (Array.isArray(value.config)) {
        for (const entry of value.config) {
          if (entry === null || typeof entry !== 'object' || entry.enabled !== false) continue
          if (typeof entry.name === 'string' && entry.name.length > 0) disabledNames.push(entry.name)
          if (typeof entry.path === 'string' && entry.path.length > 0) disabledPaths.push(entry.path)
        }
      }
      if (disabledNames.length > 0) skills.disabledNames = [...new Set(disabledNames)]
      if (disabledPaths.length > 0) skills.disabledPaths = [...new Set(disabledPaths)]
      if (Object.keys(skills).length > 0) config.skills = skills
    }
  }
  return { config, text }
}

function layerRoles(agents, baseDir) {
  const roles = {}
  if (agents === null || typeof agents !== 'object' || Array.isArray(agents)) return roles
  for (const [name, raw] of Object.entries(agents)) {
    if (AGENTS_SCALAR_FIELDS.has(name)) continue
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const role = { name }
    if (typeof raw.description === 'string' && raw.description.length > 0) role.description = raw.description
    if (typeof raw.config_file === 'string' && raw.config_file.length > 0) {
      const absolute = isAbsolute(raw.config_file) ? raw.config_file : resolve(baseDir, raw.config_file)
      const file = parseRoleConfigFile(absolute)
      if (file.error !== undefined) {
        role.unavailable = true
      } else {
        role.config_file = absolute
        role.config = file.config
        role.configText = file.text
        if (role.description === undefined) {
          const parsedDescription = parseTomlDocument(file.text ?? '').description
          if (typeof parsedDescription === 'string' && parsedDescription.length > 0) {
            role.description = parsedDescription
          }
        }
      }
    }
    if (Array.isArray(raw.nickname_candidates)) {
      role.nickname_candidates = raw.nickname_candidates.filter((entry) => typeof entry === 'string')
    }
    roles[name] = role
  }
  return roles
}

function mergeLayerRoles(base, overlay) {
  const merged = { ...base }
  for (const [key, value] of Object.entries(overlay)) {
    if (key === 'name' || value === undefined) continue
    merged[key] = value
  }
  // If an overlay points at an unreadable/invalid config_file, do not keep
  // the base role's parsed config as if it were still active.
  if (overlay.config_file !== undefined && overlay.unavailable === true) {
    merged.unavailable = true
    delete merged.config
    delete merged.configText
  }
  return merged
}

export function formatAgentTypeDescription(roles) {
  const userRoles = roles.userRoles instanceof Map ? roles.userRoles : new Map(Object.entries(roles.userRoles ?? {}))
  const seen = new Set()
  const formatted = []
  for (const name of [...userRoles.keys()].sort()) {
    const role = userRoles.get(name)
    if (role.description === undefined) {
      formatted.push(`${name}: no description`)
      continue
    }
    seen.add(name)
    const model = typeof role.config?.model === 'string' ? role.config.model : undefined
    const effort = typeof role.config?.model_reasoning_effort === 'string' ? role.config.model_reasoning_effort : undefined
    let note = ''
    if (model !== undefined && effort !== undefined) {
      note = `\n- This role's model is set to \`${model}\` and its reasoning effort is set to \`${effort}\`. These settings cannot be changed.`
    } else if (model !== undefined) {
      note = `\n- This role's model is set to \`${model}\` and cannot be changed.`
    } else if (effort !== undefined) {
      note = `\n- This role's reasoning effort is set to \`${effort}\` and cannot be changed.`
    }
    formatted.push(`${name}: {\n${role.description}${note}\n}`)
  }
  for (const name of Object.keys(BUILTIN_AGENT_ROLES).sort()) {
    if (seen.has(name)) continue
    const role = BUILTIN_AGENT_ROLES[name]
    formatted.push(`${name}: {\n${role.description}\n}`)
  }
  return `Available roles:\n${formatted.join('\n')}`
}

export function resolveCodexHome(options = {}) {
  const env = options.env ?? process.env
  if (typeof options.codexHome === 'string' && options.codexHome.length > 0) return options.codexHome
  if (typeof env.CODEX_HOME === 'string' && env.CODEX_HOME.length > 0) return env.CODEX_HOME
  return join(homedir(), '.codex')
}

function featureToggleValue(value) {
  if (typeof value === 'boolean') return value
  if (value !== null && typeof value === 'object' && !Array.isArray(value)
    && typeof value.enabled === 'boolean') {
    return value.enabled
  }
  return undefined
}

function normalizedVersion(version) {
  if (typeof version !== 'string') return undefined
  const lower = version.trim().toLowerCase()
  if (lower === 'disabled' || lower === 'v1' || lower === 'v2' || lower === 'v3') return lower
  return undefined
}

function usesV2Runtime(version) {
  return version === 'v2' || version === 'v3'
}

function versionOverride(config, selected) {
  if (config?.features?.multiAgentV2 === true) {
    return usesV2Runtime(selected) ? selected : 'v2'
  }
  if (config?.agentsEnabled === false) return 'disabled'
  return undefined
}

/**
 * Official `Config::multi_agent_version_for_model` resolution:
 * - an enabled `features.multi_agent_v2` forces the shared V2 runtime;
 * - `[agents].enabled = false` disables subagent tools when V2 is off;
 * - otherwise an explicit model-selected version wins, then
 *   `features.multi_agent` enables the V1 fallback.
 */
export function resolveMultiAgentVersion(config, selectedVersion) {
  const selected = normalizedVersion(selectedVersion)
  const override = versionOverride(config, selected)
  if (override !== undefined) return override
  if (selected !== undefined) return selected
  return config?.features?.multiAgent === false ? 'disabled' : 'v1'
}

export function multiAgentVersionFromFeatures(config) {
  return resolveMultiAgentVersion(config, undefined)
}

/**
 * Official `Features::service_tier_enabled`: flex is always available,
 * ultrafast follows `features.ultrafast_mode`, and every other routing tier
 * (including priority/fast) follows `features.fast_mode`. Both feature flags
 * default on.
 */
export function isServiceTierEnabled(configOrFeatures, tier) {
  const config = configOrFeatures
  const features = config?.features ?? config ?? {}
  const readToggle = (camel, snake) => {
    if (typeof features[camel] === 'boolean') return features[camel]
    if (typeof features[snake] === 'boolean') return features[snake]
    if (typeof config?.[camel] === 'boolean') return config[camel]
    if (typeof config?.[snake] === 'boolean') return config[snake]
    return undefined
  }
  const fastMode = readToggle('fastMode', 'fast_mode') ?? true
  const ultrafastMode = readToggle('ultrafastMode', 'ultrafast_mode') ?? true
  if (tier === 'flex') return true
  if (tier === 'ultrafast') return ultrafastMode
  return fastMode
}

export function loadMultiAgentConfig(options = {}) {
  const env = options.env ?? process.env
  const codexHome = resolveCodexHome(options)
  const layers = [readLayerConfig(join(codexHome, 'config.toml'))]
  if (typeof options.profile === 'string' && options.profile.length > 0) {
    layers.push(readLayerConfig(join(codexHome, `${options.profile}.config.toml`)))
  }
  if (typeof options.sessionFlagsToml === 'string' && options.sessionFlagsToml.trim().length > 0) {
    layers.push({ parsed: parseTomlDocument(options.sessionFlagsToml), dir: codexHome })
  }
  let merged = {}
  const userRoles = new Map()
  for (const layer of layers) {
    merged = mergeConfigObjects(merged, layer.parsed)
    for (const [name, role] of Object.entries(layerRoles(layer.parsed.agents, layer.dir))) {
      const existing = userRoles.get(name)
      userRoles.set(name, existing === undefined ? role : mergeLayerRoles(existing, role))
    }
  }
  for (const [name, role] of [...userRoles]) {
    if (role.description === undefined) userRoles.delete(name)
  }
  const features = merged.features ?? {}
  const v2Raw = features.multi_agent_v2
  const v2Table = v2Raw !== null && typeof v2Raw === 'object' && !Array.isArray(v2Raw) ? v2Raw : {}
  const fastModeToggle = featureToggleValue(features.fast_mode)
    ?? featureToggleValue(merged.fast_mode)
  const fastMode = fastModeToggle === undefined ? true : fastModeToggle
  const ultrafastModeToggle = featureToggleValue(features.ultrafast_mode)
    ?? featureToggleValue(merged.ultrafast_mode)
  const ultrafastMode = ultrafastModeToggle === undefined ? true : ultrafastModeToggle
  const legacyMultiAgentToggle = featureToggleValue(features.multi_agent)
    ?? featureToggleValue(merged.multi_agent)
  const legacyMultiAgentEnabled = legacyMultiAgentToggle === undefined ? true : legacyMultiAgentToggle
  const agentsTable = merged.agents !== null && typeof merged.agents === 'object' && !Array.isArray(merged.agents)
    ? merged.agents
    : {}
  const agentsEnabled = typeof agentsTable.enabled === 'boolean' ? agentsTable.enabled : true
  const defaultSubagentModel = typeof agentsTable.default_subagent_model === 'string'
    && agentsTable.default_subagent_model.length > 0
    ? agentsTable.default_subagent_model
    : undefined
  const defaultSubagentReasoningEffort = typeof agentsTable.default_subagent_reasoning_effort === 'string'
    && agentsTable.default_subagent_reasoning_effort.length > 0
    ? agentsTable.default_subagent_reasoning_effort
    : undefined
  const goalsTable = merged.goals !== null && typeof merged.goals === 'object' && !Array.isArray(merged.goals)
    ? merged.goals
    : {}
  const rawGoalBudget = goalsTable.max_goal_token_budget
  const maxGoalTokenBudget = Number.isSafeInteger(rawGoalBudget) && rawGoalBudget > 0
    ? rawGoalBudget
    : undefined
  const v2Enabled = featureToggleValue(v2Raw) === true
  const v2 = {
    enabled: v2Enabled,
    hideSpawnAgentMetadata: typeof v2Table.hide_spawn_agent_metadata === 'boolean'
      ? v2Table.hide_spawn_agent_metadata
      : true,
    hideSpawnAgentMetadataExplicit: typeof v2Table.hide_spawn_agent_metadata === 'boolean'
      ? v2Table.hide_spawn_agent_metadata
      : undefined,
    exposeSpawnAgentModelOverrides: v2Table.expose_spawn_agent_model_overrides !== false,
    exposeSpawnAgentServiceTier: v2Table.expose_spawn_agent_service_tier === true,
    exposeSpawnAgentEnvironmentIds: v2Table.expose_spawn_agent_environment_ids === true,
    waitAgentEnabled: v2Table.wait_agent_enabled !== false,
    minWaitTimeoutMs: typeof v2Table.min_wait_timeout_ms === 'number' ? v2Table.min_wait_timeout_ms : undefined,
    maxWaitTimeoutMs: typeof v2Table.max_wait_timeout_ms === 'number' ? v2Table.max_wait_timeout_ms : undefined,
    defaultWaitTimeoutMs: typeof v2Table.default_wait_timeout_ms === 'number' ? v2Table.default_wait_timeout_ms : undefined,
    maxConcurrentThreadsPerSession: typeof v2Table.max_concurrent_threads_per_session === 'number'
      ? v2Table.max_concurrent_threads_per_session
      : undefined,
    usageHintText: typeof v2Table.usage_hint_text === 'string' ? v2Table.usage_hint_text : undefined,
    rootAgentUsageHintText: typeof v2Table.root_agent_usage_hint_text === 'string' ? v2Table.root_agent_usage_hint_text : undefined,
    subagentUsageHintText: typeof v2Table.subagent_usage_hint_text === 'string' ? v2Table.subagent_usage_hint_text : undefined,
    subagentDeveloperInstructions: typeof v2Table.subagent_developer_instructions === 'string'
      ? v2Table.subagent_developer_instructions.trim()
      : undefined,
    preserveForkPrefix: v2Table.preserve_fork_prefix !== false,
    disableDirectMessage: v2Table.disable_direct_message === true,
    toolNamespace: typeof v2Table.tool_namespace === 'string' && v2Table.tool_namespace.length > 0
      ? v2Table.tool_namespace
      : undefined,
    multiAgentModeHintText: typeof v2Table.multi_agent_mode_hint_text === 'string' ? v2Table.multi_agent_mode_hint_text : undefined,
    raw: v2Table,
  }
  const featuresConfig = {
    multiAgent: legacyMultiAgentEnabled,
    multiAgentV2: v2Enabled,
    fastMode,
    ultrafastMode,
  }
  const config = {
    codexHome,
    v2,
    fastMode,
    ultrafastMode,
    features: featuresConfig,
    agentsEnabled,
    legacyMultiAgentEnabled,
    multiAgentEnabled: legacyMultiAgentEnabled,
    collabEnabled: legacyMultiAgentEnabled,
    defaultSubagentModel,
    defaultSubagentReasoningEffort,
    goals: { maxGoalTokenBudget },
    maxGoalTokenBudget,
    exposeSpawnAgentServiceTier: v2.exposeSpawnAgentServiceTier,
    userRoles,
    rolesExposed: userRoles.size > 0,
    roles: { userRoles, builtins: BUILTIN_AGENT_ROLES },
    serviceTierEnabled: (tier) => isServiceTierEnabled(config, tier),
  }
  config.multiAgentVersion = multiAgentVersionFromFeatures(config)
  config.effectiveMultiAgentVersion = config.multiAgentVersion
  config.multiAgentVersionForModel = (modelVersion) => resolveMultiAgentVersion(config, modelVersion)
  return config
}

export function resolveAgentRole(config, name) {
  if (name === undefined || name === null) {
    return { name: 'default', ...BUILTIN_AGENT_ROLES.default, builtin: true }
  }
  const roleName = String(name).trim()
  if (roleName.length === 0) {
    return { name: 'default', ...BUILTIN_AGENT_ROLES.default, builtin: true }
  }
  if (config?.userRoles?.has(roleName)) {
    return { ...config.userRoles.get(roleName), name: roleName, builtin: false }
  }
  if (Object.prototype.hasOwnProperty.call(BUILTIN_AGENT_ROLES, roleName)) {
    return { name: roleName, ...BUILTIN_AGENT_ROLES[roleName], builtin: true }
  }
  return undefined
}

const SPAWN_AGENT_TYPE_OVERRIDE_DESCRIPTION_V1 =
  'Agent type override for the new agent. Omit to inherit the parent agent type with a full-history fork; otherwise, `default` is used.'
const SPAWN_AGENT_TYPE_OVERRIDE_DESCRIPTION_V2 =
  'Agent type override for the new agent. Omit unless explicitly asked. The selected role applies regardless of how much parent history is inherited.'
const SPAWN_AGENT_MODEL_GUIDANCE_V2 =
  'Spawned agents inherit your current model by default. Do not set the `model` field unless the user explicitly asks for a different model.'
const SPAWN_SERVICE_TIER_DESCRIPTION =
  'Service tier override for this agent. Use `default` or a tier supported by its model. Omit unless explicitly requested.'
const SPAWN_ENVIRONMENT_IDS_DESCRIPTION =
  'Limit the child and its descendants to these ready, inheritable environment IDs. Omit to inherit as usual. An empty list grants no execution environments.'

export function agentTypeDescriptionForVersion(config, version) {
  const description = formatAgentTypeDescription({
    userRoles: config?.userRoles instanceof Map ? config.userRoles : new Map(),
  })
  return `${version === 'v1' ? SPAWN_AGENT_TYPE_OVERRIDE_DESCRIPTION_V1 : SPAWN_AGENT_TYPE_OVERRIDE_DESCRIPTION_V2}\n${description}`
}

/**
 * Apply config.toml-driven spawn_agent schema fields to an RLite V2 function
 * tool spec without mutating the shared asset object.
 */
export function applyV2SpawnToolSpec(tool, config) {
  if (tool?.name !== 'spawn_agent' || tool.parameters === null || typeof tool.parameters !== 'object') return tool
  const next = structuredClone(tool)
  const properties = next.parameters.properties ?? (next.parameters.properties = {})
  if (config?.rolesExposed) {
    properties.agent_type = {
      type: 'string',
      description: agentTypeDescriptionForVersion(config, 'v2'),
    }
  } else {
    delete properties.agent_type
  }
  if (config?.v2?.exposeSpawnAgentEnvironmentIds) {
    properties.environment_ids = {
      type: 'array',
      description: SPAWN_ENVIRONMENT_IDS_DESCRIPTION,
      items: { type: 'string' },
    }
  } else {
    delete properties.environment_ids
  }
  if (config?.v2?.exposeSpawnAgentModelOverrides === false) {
    delete properties.model
    delete properties.reasoning_effort
    delete properties.service_tier
    if (typeof next.description === 'string') {
      next.description = next.description.replace(SPAWN_AGENT_MODEL_GUIDANCE_V2, '')
    }
  } else if (config?.v2?.exposeSpawnAgentServiceTier === true) {
    properties.service_tier = { type: 'string', description: SPAWN_SERVICE_TIER_DESCRIPTION }
  } else {
    delete properties.service_tier
  }
  if (typeof config?.v2?.usageHintText === 'string') {
    next.description = `\n        ${next.description}\n${config.v2.usageHintText}`
  }
  return next
}

const DEFAULT_WAIT_TIMEOUTS = Object.freeze({ defaultMs: 30000, minMs: 10000, maxMs: 3600000 })

export function waitTimeoutValues(config) {
  const v2 = config?.v2 ?? {}
  return {
    defaultMs: Number.isFinite(v2.defaultWaitTimeoutMs) ? Number(v2.defaultWaitTimeoutMs) : DEFAULT_WAIT_TIMEOUTS.defaultMs,
    minMs: Number.isFinite(v2.minWaitTimeoutMs) ? Number(v2.minWaitTimeoutMs) : DEFAULT_WAIT_TIMEOUTS.minMs,
    maxMs: Number.isFinite(v2.maxWaitTimeoutMs) ? Number(v2.maxWaitTimeoutMs) : DEFAULT_WAIT_TIMEOUTS.maxMs,
  }
}

export function applyV2WaitToolSpec(tool, config) {
  if (tool?.name !== 'wait_agent' || tool.parameters === null || typeof tool.parameters !== 'object') return tool
  const { defaultMs, minMs, maxMs } = waitTimeoutValues(config)
  if (defaultMs === DEFAULT_WAIT_TIMEOUTS.defaultMs
    && minMs === DEFAULT_WAIT_TIMEOUTS.minMs
    && maxMs === DEFAULT_WAIT_TIMEOUTS.maxMs) {
    return tool
  }
  const next = structuredClone(tool)
  const timeout = next.parameters.properties?.timeout_ms
  if (timeout !== null && typeof timeout === 'object') {
    timeout.description = `Timeout in milliseconds. Defaults to ${defaultMs}, min ${minMs}, max ${maxMs}.`
  }
  return next
}

const WAIT_AGENT_GUIDANCE = 'When calling `wait_agent`, prefer longer waits (minutes) to avoid busy polling.\n\n'
const MODEL_OVERRIDE_GUIDANCE = /\n\nFull-history forks \(`fork_turns` omitted or `"all"`\) inherit the parent model and reasoning effort and do not accept overrides\.[\s\S]*?set `fork_turns` to `"none"`\./

/**
 * Apply runtime capability flags to the bundled default role instructions
 * (configured root/subagent role hints are used verbatim by official Codex).
 */
export function applyRoleTextConfig(text, config) {
  if (typeof text !== 'string' || text.length === 0) return text
  const v2 = config?.v2
  if (v2 === undefined) return text
  let next = text
  if (Number.isFinite(v2.maxConcurrentThreadsPerSession) && Number(v2.maxConcurrentThreadsPerSession) !== 4) {
    const slots = Number(v2.maxConcurrentThreadsPerSession)
    next = next.replace(
      'There are 4 available concurrency slots, meaning that up to 4 agents can be active at once, including you.',
      `There are ${slots} available concurrency slots, meaning that up to ${slots} agents can be active at once, including you.`,
    )
  }
  if (v2.waitAgentEnabled === false) next = next.replace(WAIT_AGENT_GUIDANCE, '')
  if (v2.exposeSpawnAgentModelOverrides === false) next = next.replace(MODEL_OVERRIDE_GUIDANCE, '')
  return next
}

export function applyV1SpawnProperties(properties, config) {
  if (config?.rolesExposed && config?.v2?.hideSpawnAgentMetadataExplicit !== true) {
    properties.agent_type = {
      type: 'string',
      description: agentTypeDescriptionForVersion(config, 'v1'),
    }
  } else {
    delete properties.agent_type
  }
  if (config?.v2?.hideSpawnAgentMetadataExplicit === true) {
    delete properties.model
    delete properties.reasoning_effort
    delete properties.service_tier
  } else if (config?.v2?.exposeSpawnAgentServiceTier === true) {
    properties.service_tier = { type: 'string', description: SPAWN_SERVICE_TIER_DESCRIPTION }
  } else {
    delete properties.service_tier
  }
  return properties
}

// Official Codex rollout context builders for the hook shadow transcript:
// initial developer message (skills/permissions/tools developer context),
// environment_context user message, world_state snapshot, and deterministic
// world-state fragment hashes.

import * as modelCatalogModule from './model-catalog.js'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSkillsInstructions, dshSkillsFromMessages } from './skills-instructions.js'
import {
  environmentPermissionParts,
  normalizedWorkspaceRoots,
  permissionTextFor,
} from './policy.js'
import {
  classicInstructionsText,
  loadGpt6Assets,
  persistentTurnBudgetForModel,
  profileFor,
  renderPersistentModeInstructions,
  renderPersistentTurnBudget,
  syntheticInstructionsText,
} from './model-profiles.js'
import { hookTurnUuid } from './hook-turn.js'
import {
  customInstructionsTemplate,
  customModelCatalogEntry,
  pickerVisibleCatalogProfiles,
} from './model-catalog.js'
import {
  CODEX_TRANSPORT_DEFAULTS,
  buildRliteAdditionalTools,
  topLevelToolsHashes,
  wrapMultiAgentTag,
} from './rlite-tools.js'
import { contextWindowIdsFor, getTokenBudgetRuntimeConfig, uuidFrom } from './token-budget-runtime.js'
import { renderContextWindowBlocks } from './token-budget.js'
import {
  environmentTimezoneProxyModeForProvider,
  getConfiguredEnvironmentTimezone,
  getDefaultConfiguredEnvironmentTimezone,
  getPresetTransportConfig,
  getResolvedEnvironmentTimezone,
  rememberResolvedEnvironmentTimezone,
  resolveAgentProvider,
} from './preset-config.js'
import {
  hostTimeZone,
  isAutoEnvironmentTimezone,
  localDateInTimezone,
  resolveEnvironmentTimezone,
} from './environment-timezone.js'
import {
  rememberSessionEnvironmentTimezone,
  resolveProxyTimezoneForSession,
  sessionEnvironmentProxy,
  sessionEnvironmentTimezone,
} from './proxy-timezone.js'
import { subagentProxyIndexForSession } from './subagent-proxy.js'
import { isSubagentHeader } from './subscription-proxy.js'
import { lookupSubagentPath, subagentRosterLines } from './subagent-paths.js'
import * as multiAgentConfigModule from './multi-agent-config.js'

const customModelCatalogMode = typeof modelCatalogModule.customModelCatalogMode === 'function'
  ? modelCatalogModule.customModelCatalogMode
  : (options = {}) => (options?.catalogPath !== undefined ? 'replace' : 'overlay')

// HMR can re-import this file while the Host still has the previous
// multi-agent-config namespace; keep the import link safe and degrade to the
// default role text when the newer helper is absent.
const loadMultiAgentConfig = multiAgentConfigModule.loadMultiAgentConfig
const resolveMultiAgentVersion = typeof multiAgentConfigModule.resolveMultiAgentVersion === 'function'
  ? multiAgentConfigModule.resolveMultiAgentVersion
  : undefined
const applyRoleTextConfig = typeof multiAgentConfigModule.applyRoleTextConfig === 'function'
  ? multiAgentConfigModule.applyRoleTextConfig
  : (text) => text

function xmlEscape(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function localDate(timezone) {
  return localDateInTimezone(timezone)
}

function localTimeZone(timezone) {
  return resolveEnvironmentTimezone(timezone)
}

function catalogOptionsFor(options = {}) {
  options = options ?? {}
  const out = {}
  if (typeof options.codexHome === 'string' && options.codexHome.length > 0) out.codexHome = options.codexHome
  if (options.modelCatalogJson !== undefined) out.modelCatalogJson = options.modelCatalogJson
  if (options.catalogPath !== undefined) out.catalogPath = options.catalogPath
  if (typeof options.codexProfile === 'string' && options.codexProfile.length > 0) out.codexProfile = options.codexProfile
  if (options.env !== undefined) out.env = options.env
  return out
}

function shadowMultiAgentConfigFor(options = {}) {
  options = options ?? {}
  const provided = options.multiAgentConfig ?? options.config?.multiAgentConfig
  if (provided !== undefined) return provided
  return loadMultiAgentConfig({
    codexHome: options.codexHome,
    profile: options.codexProfile,
    env: options.env ?? process.env,
    sessionFlagsToml: options.sessionFlagsToml,
  })
}

function usesV2RuntimeVersion(version) {
  return version === 'v2' || version === 'v3'
}

function shadowEffectiveMultiAgentVersion(model, options = {}) {
  options = options ?? {}
  const catalogOptions = catalogOptionsFor(options)
  const profile = options.modelProfile
    ?? (options.profile !== null && typeof options.profile === 'object' ? options.profile : undefined)
    ?? profileFor(model, catalogOptions)
  const config = shadowMultiAgentConfigFor(options)
  if (resolveMultiAgentVersion !== undefined) {
    return resolveMultiAgentVersion(config, profile?.multiAgentVersion)
  }
  // HMR fallback when an older multi-agent-config namespace lacks the helper.
  const selected = typeof profile?.multiAgentVersion === 'string'
    ? profile.multiAgentVersion.toLowerCase()
    : undefined
  if (config?.features?.multiAgentV2 === true || config?.v2?.enabled === true) {
    return selected === 'v3' ? 'v3' : 'v2'
  }
  if (config?.agentsEnabled === false) return 'disabled'
  if (selected === 'v1' || selected === 'v2' || selected === 'v3' || selected === 'disabled') return selected
  return config?.features?.multiAgent === false ? 'disabled' : 'v1'
}

function formatPersistentDeadline(ms) {
  const date = new Date(ms)
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} `
    + `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} UTC`
}

function shadowTurnStartMs(options, events) {
  const explicit = options.turnStartedAt ?? options.turnStartTime
  if (Number.isFinite(explicit)) return Number(explicit)
  if (Number.isFinite(options.time)) {
    const value = Number(options.time)
    return value >= 1e12 ? value : value * 1000
  }
  for (const event of events ?? []) {
    if (event?.type === 'turn/start' && Number.isFinite(Number(event.time))) {
      return Number(event.time)
    }
  }
  return Date.now()
}

function shadowPersistentAnchorMs(options, events, intervalSeconds) {
  let anchor = shadowTurnStartMs(options, events)
  if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) return anchor
  const intervalMs = intervalSeconds * 1000
  for (const event of events ?? []) {
    if (event?.type !== 'step/start') continue
    const time = Number(event?.time)
    if (Number.isFinite(time) && time - anchor >= intervalMs) anchor = time
  }
  const explicitNow = Number.isFinite(options.now)
    ? Number(options.now)
    : (Number.isFinite(options.time) ? (Number(options.time) >= 1e12 ? Number(options.time) : Number(options.time) * 1000) : undefined)
  if (explicitNow !== undefined && explicitNow - anchor >= intervalMs) anchor = explicitNow
  return anchor
}

function shadowTurnUuid(sessionId, turnNumber, timeMs) {
  return hookTurnUuid(sessionId, turnNumber, timeMs)
}

function shadowTurnNumber(options, events) {
  if (options.turn !== undefined && Number.isFinite(Number(options.turn))) {
    return Math.max(1, Math.trunc(Number(options.turn)))
  }
  for (let index = (events ?? []).length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'turn/start') continue
    if (Number.isFinite(Number(event.data?.turn))) {
      return Math.max(1, Math.trunc(Number(event.data.turn)))
    }
  }
  return 1
}

function defaultShadowTimezone(sessionId) {
  const session = sessionEnvironmentTimezone(sessionId)
  if (session !== undefined) return session
  const configured = getDefaultConfiguredEnvironmentTimezone()
  if (typeof configured === 'string' && configured.trim().length > 0 && !isAutoEnvironmentTimezone(configured)) {
    return configured
  }
  return undefined
}

/** Official Codex environment_context fields (context.js-equivalent). */
export function shadowEnvironmentParts(cwd, policy, timezone, options = {}) {
  const resolvedTimezone = localTimeZone(
    timezone
      ?? options.environmentTimezone
      ?? defaultShadowTimezone(options.sessionId),
  )
  const subagents = typeof options.subagents === 'string' && options.subagents.length > 0
    ? options.subagents
    : undefined
  const noEnvironment = options.unavailableEnvironment === true
    || options.noEnvironment === true
    || options.environmentUnavailable === true
    || (Array.isArray(options.environmentIds) && !options.environmentIds.includes('local'))
  if (noEnvironment) {
    return {
      unavailableEnvironment: true,
      current_date: localDate(resolvedTimezone),
      timezone: xmlEscape(resolvedTimezone),
      rawTimezone: resolvedTimezone,
      ...(subagents === undefined ? {} : { subagents }),
    }
  }
  const shell = basename(process.env.SHELL || 'bash')
  const roots = normalizedWorkspaceRoots(policy, cwd)
  const renderedRoots = roots.length > 0 ? roots : [cwd]
  const workspaceRoots = renderedRoots.map((root) => `<root>${xmlEscape(root)}</root>`).join('')
  const filesystem = `<filesystem><workspace_roots>${workspaceRoots}</workspace_roots>`
    + `${environmentPermissionParts(policy, cwd)}</filesystem>`
  return {
    cwd: xmlEscape(cwd),
    rawCwd: cwd,
    shell: xmlEscape(shell),
    rawShell: shell,
    current_date: localDate(resolvedTimezone),
    timezone: xmlEscape(resolvedTimezone),
    rawTimezone: resolvedTimezone,
    filesystem,
    ...(subagents === undefined ? {} : { subagents }),
  }
}

export function shadowEnvironmentContext(cwd, parts = shadowEnvironmentParts(cwd)) {
  const lines = ['<environment_context>']
  if (parts.unavailableEnvironment !== true) {
    lines.push(`  <cwd>${parts.cwd}</cwd>`)
    lines.push(`  <shell>${parts.shell}</shell>`)
  }
  lines.push(`  <current_date>${parts.current_date}</current_date>`)
  lines.push(`  <timezone>${parts.timezone}</timezone>`)
  if (parts.unavailableEnvironment !== true) lines.push(`  ${parts.filesystem}`)
  if (typeof parts.subagents === 'string' && parts.subagents.length > 0) {
    lines.push('  <subagents>')
    for (const line of parts.subagents.split('\n')) lines.push(`    ${line}`)
    lines.push('  </subagents>')
  }
  lines.push('</environment_context>')
  return lines.join('\n')
}

/**
 * Resolve the session environment timezone for hook shadow transcripts.
 * SessionStart/UserPromptSubmit hooks run before the context pre-step, so
 * cold-process shadow rollouts resolve the proxy timezone asynchronously from
 * the existing disk cache (or fall back to static/host zones).
 */
export async function resolveShadowEnvironmentTimezone(ctx, sessionId, options = {}) {
  const id = sessionId === undefined || sessionId === null ? '' : String(sessionId)
  const preset = getPresetTransportConfig() ?? {}
  const rawConfig = options.rawConfig ?? preset
  const raw = rawConfig?.environmentTimezone ?? rawConfig?.environment_timezone
  const session = options.session
  const agent = options.agent ?? (session !== undefined ? { session } : undefined)
  let provider
  try {
    provider = resolveAgentProvider(agent, options.modelSelection)
  } catch {
    provider = undefined
  }
  if (typeof provider !== 'string' || provider.length === 0) {
    try {
      provider = session?.requestHeader?.()?.config?.provider
    } catch {
      provider = undefined
    }
  }
  let configured
  try {
    configured = getConfiguredEnvironmentTimezone(provider)
  } catch {
    configured = undefined
  }
  if (typeof configured === 'string' && configured.trim().length > 0 && !isAutoEnvironmentTimezone(configured)) {
    return configured.trim()
  }
  if (typeof raw === 'string' && raw.trim().length > 0 && !isAutoEnvironmentTimezone(raw)) {
    return raw.trim()
  }
  const proxyMode = environmentTimezoneProxyModeForProvider(provider)
  const knownProvider = typeof provider === 'string' && provider.length > 0
  const auto = isAutoEnvironmentTimezone(raw) || isAutoEnvironmentTimezone(configured)
  if (!auto) {
    // A known API-key/stock route follows context.js host local time even when
    // no preset/static timezone is configured; return it explicitly so
    // shadowEnvironmentParts cannot revive a stale session cache.
    return proxyMode === undefined && knownProvider ? hostTimeZone() : undefined
  }
  if (proxyMode === undefined) {
    // Match context.js: a known API-key/stock provider stays on host local
    // time even if the session previously resolved a subscription proxy
    // zone. Only an unknown/absent route keeps the cache recovery fallback.
    if (knownProvider) return hostTimeZone()
    return sessionEnvironmentTimezone(id)
      ?? (typeof provider === 'string' ? getResolvedEnvironmentTimezone(provider) : undefined)
  }
  const header = session?.header
  const isSubagent = options.isSubagent === true
    || isSubagentHeader(header)
    || subagentProxyIndexForSession(id) !== undefined
  try {
    const resolved = await resolveProxyTimezoneForSession(ctx, {
      sessionId: id,
      isSubagent,
      env: rawConfig?.env,
      provider,
      proxyMode,
    })
    if (typeof resolved === 'string' && resolved.length > 0) {
      const proxy = proxyMode === 'bridge' ? sessionEnvironmentProxy(id) : undefined
      // Alias the agent id only when the agent actually belongs to this
      // session; parent/child shadow calls can pass a parent agent for a child
      // transcript and must not overwrite the parent's cached timezone.
      const aliasIds = new Set([id])
      const agentId = options.agent?.id
      const agentSessionId = options.agent?.session?.id
      if (typeof agentId === 'string' && agentId.length > 0
        && (agentId === id || String(agentSessionId ?? '') === id)) {
        aliasIds.add(agentId)
      }
      if (typeof agentSessionId === 'string' && agentSessionId.length > 0
        && (agentSessionId === id || String(agentId ?? '') === id)) {
        aliasIds.add(agentSessionId)
      }
      rememberSessionEnvironmentTimezone([...aliasIds], resolved, proxy === undefined ? {} : { proxy })
      if (typeof provider === 'string' && provider.length > 0) {
        rememberResolvedEnvironmentTimezone(provider, resolved)
      }
      return resolved
    }
  } catch {
    // Proxy lookup failure falls back to host-local time below.
  }
  // Known selected subscription routes reuse only matching proxy stale data
  // (handled inside the resolver) or fall back to host time; never revive a
  // mismatched session or sibling-session provider cache.
  return hostTimeZone()
}

function sha1Fragment(role, text) {
  const hash = createHash('sha1')
  hash.update('codex-world-state-fragment-v1\0')
  const component = (value) => {
    const buffer = Buffer.from(String(value), 'utf8')
    const length = Buffer.alloc(8)
    length.writeBigUInt64BE(BigInt(buffer.length))
    hash.update(length)
    hash.update(buffer)
  }
  component(role)
  component(String(text).replaceAll('\r\n', '\n'))
  return hash.digest('hex')
}

/** WorldStateHash::from_fragment for a developer input_text fragment. */
export function shadowFragmentHash(role, text) {
  return sha1Fragment(role, text)
}

let modelCatalogProfiles

function loadModelCatalogProfiles() {
  if (modelCatalogProfiles !== undefined) return modelCatalogProfiles
  try {
    const path = fileURLToPath(new URL('../assets/model-profiles.json', import.meta.url))
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    modelCatalogProfiles = parsed?.models ?? {}
  } catch {
    modelCatalogProfiles = {}
  }
  return modelCatalogProfiles
}

/**
 * Official world_state model_catalog / model_catalog_change hashes.
 *
 * Default Codex config has `hide_model_catalog_in_context` enabled, so the
 * model_catalog section snapshots the empty/default state fragment; the
 * model_catalog_change section hashes `spawn_agent_models_description` built
 * from the picker models sorted by priority (service tiers are omitted unless
 * `multi_agent_v2.expose_spawn_agent_service_tier` is enabled, which defaults
 * to false).
 */
export function shadowModelCatalogHashes(options = {}) {
  options = options ?? {}
  const catalogOptions = catalogOptionsFor(options)
  const modelCatalog = shadowFragmentHash(
    'developer',
    '<model_catalog>\nThe previous spawn_agent model catalog no longer applies.\n</model_catalog>',
  )
  const model = typeof options.model === 'string' && options.model.length > 0 ? options.model : undefined
  const v2Runtime = usesV2RuntimeVersion(shadowEffectiveMultiAgentVersion(model, options))
  const visible = pickerVisibleCatalogProfiles(catalogOptions)
    .filter(({ profile }) => !v2Runtime || profile.multiAgentVersion !== 'disabled')
    .map(({ slug, profile }) => ({ slug, ...profile }))
    .slice(0, 16)
  let listing
  if (visible.length === 0) {
    listing = 'No picker-visible model overrides are currently loaded.'
  } else {
    const lines = visible.map((entry) => {
      const efforts = (entry.supportedReasoningEfforts ?? [])
        .map((preset) => `${preset.effort}${preset.effort === entry.defaultReasoningLevel ? ' (default)' : ''}`)
        .join(', ')
      const effortSuffix = efforts.length > 0 ? ` Reasoning efforts: ${efforts}.` : ''
      const tiers = options.exposeSpawnAgentServiceTier === true
        ? (entry.serviceTiers ?? []).map((tier) => tier.id).join(', ')
        : ''
      const tierSuffix = tiers.length > 0 ? ` Service tiers: ${tiers}.` : ''
      return `- \`${entry.slug}\`: ${entry.description ?? ''}${effortSuffix}${tierSuffix}`
    })
    listing = `Available model overrides (optional; inherited parent model is preferred):\n${lines.join('\n')}`
  }
  const modelCatalogChange = createHash('sha1').update(listing, 'utf8').digest('hex')
  return { modelCatalog, modelCatalogChange }
}

/** Official base_instructions text for the rollout session_meta record. */
export function shadowBaseInstructions(model, options = {}) {
  options = options ?? {}
  const catalogOptions = catalogOptionsFor(options)
  const customTemplate = customInstructionsTemplate(model, catalogOptions)
  if (customTemplate !== undefined) return customTemplate
  const profile = profileFor(model, catalogOptions)
  if (profile?.useResponsesLite === true) {
    try {
      const instructions = loadGpt6Assets(model, catalogOptions)?.instructions
      if (typeof instructions === 'string' && instructions.length > 0) return instructions
    } catch {
      // Fall through to the synthetic/classic instructions.
    }
  }
  if (profile?.synthetic === true) {
    return syntheticInstructionsText(options?.updatePlanEnabled === true)
  }
  return classicInstructionsText(true)
}

let summaryPrefix

export function shadowSummaryPrefix() {
  if (summaryPrefix !== undefined) return summaryPrefix
  try {
    summaryPrefix = readFileSync(
      fileURLToPath(new URL('../assets/gpt-5.5/compact/summary_prefix.md', import.meta.url)),
      'utf8',
    )
  } catch {
    summaryPrefix = ''
  }
  return summaryPrefix
}

export function shadowSummaryMessage(summary) {
  return `${shadowSummaryPrefix()}\n${String(summary ?? '')}`
}

export function shadowCompHash(model, options = {}) {
  options = options ?? {}
  const catalogOptions = catalogOptionsFor(options)
  const customEntry = customModelCatalogEntry(model, catalogOptions)
  if (typeof customEntry?.profile?.compHash === 'string' && customEntry.profile.compHash.length > 0) {
    return customEntry.profile.compHash
  }
  if (customModelCatalogMode(catalogOptions) === 'replace') {
    const profile = profileFor(model, catalogOptions)
    return typeof profile?.compHash === 'string' && profile.compHash.length > 0 ? profile.compHash : null
  }
  const profiles = loadModelCatalogProfiles()
  const entry = profiles[model]
  if (typeof entry?.compHash === 'string' && entry.compHash.length > 0) return entry.compHash
  return profileFor(model, catalogOptions)?.compHash ?? null
}

export function shadowMultiAgentVersion(model, options = {}) {
  return shadowEffectiveMultiAgentVersion(model, options)
}

export function shadowRetainedRevision(seed) {
  const hex = createHash('sha256').update(String(seed)).digest('hex')
  return `retained_${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

const PROJECT_DOC_MAX_BYTES = 32_768
const PROJECT_DOC_SEPARATOR = '\n\n--- project-doc ---\n\n'

function findProjectRoot(cwd) {
  let current = cwd
  while (true) {
    if (existsSync(join(current, '.git'))) return current
    const parent = dirname(current)
    if (parent === current) return cwd
    current = parent
  }
}

function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function readAgentsChain(cwd) {
  const root = findProjectRoot(cwd)
  const directories = []
  let current = cwd
  while (true) {
    directories.push(current)
    if (current === root) break
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  directories.reverse()
  const chain = []
  for (const directory of directories) {
    const override = join(directory, 'AGENTS.override.md')
    const standard = join(directory, 'AGENTS.md')
    if (isFile(override)) chain.push(override)
    else if (isFile(standard)) chain.push(standard)
  }
  return chain
}

function defaultCodexHome(options = {}) {
  if (typeof options.codexHome === 'string' && options.codexHome.length > 0) return options.codexHome
  const configured = getPresetTransportConfig()?.codexHome
  if (typeof configured === 'string' && configured.length > 0) return configured
  if (typeof process.env.CODEX_HOME === 'string' && process.env.CODEX_HOME.length > 0) return process.env.CODEX_HOME
  return join(homedir(), '.codex')
}

function readGlobalAgentsInstructions(codexHome) {
  for (const name of ['AGENTS.override.md', 'AGENTS.md']) {
    const file = join(codexHome, name)
    if (!isFile(file)) continue
    try {
      const text = readFileSync(file, 'utf8').trim()
      if (text.length > 0) return text
    } catch {
      // Discovery/read errors fall through to the next candidate.
    }
  }
  return undefined
}

function utf8Prefix(bytes) {
  let end = bytes.length
  if (end === 0) return bytes
  let index = end - 1
  while (index >= 0 && (bytes[index] & 0xc0) === 0x80 && end - index <= 4) index -= 1
  if (index < 0) return bytes
  const lead = bytes[index]
  const expected = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1
  if (end - index < expected) end = index
  return bytes.subarray(0, end)
}

/** Official AgentsMdSnapshot plus the model-visible AGENTS user message text. */
export function shadowAgentsMd(cwd, options = {}) {
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  const globalInstructions = readGlobalAgentsInstructions(defaultCodexHome(options))
  let remaining = PROJECT_DOC_MAX_BYTES
  const pieces = []
  for (const file of readAgentsChain(cwd)) {
    if (remaining <= 0) break
    try {
      const buffer = readFileSync(file)
      if (buffer.length === 0) continue
      if (buffer.toString('utf8').trim().length === 0) continue
      const piece = utf8Prefix(buffer.subarray(0, Math.min(buffer.length, remaining))).toString('utf8')
      if (piece.length === 0) continue
      pieces.push(piece)
      remaining -= Buffer.byteLength(piece, 'utf8')
      if (remaining <= 0) break
    } catch {
      // Discovery/read errors are best effort.
    }
  }
  if (globalInstructions === undefined && pieces.length === 0) return undefined
  const parts = []
  if (globalInstructions !== undefined) parts.push(globalInstructions)
  let previousWasProject = false
  for (const piece of pieces) {
    if (parts.length > 0) parts.push(previousWasProject ? '\n\n' : PROJECT_DOC_SEPARATOR)
    parts.push(piece)
    previousWasProject = true
  }
  const text = parts.join('')
  const hasProject = pieces.length > 0
  const userMessageText = hasProject
    ? `# AGENTS.md instructions for ${cwd}\n\n<INSTRUCTIONS>\n${text}\n</INSTRUCTIONS>`
    : `# AGENTS.md instructions\n\n<INSTRUCTIONS>\n${text}\n</INSTRUCTIONS>`
  return {
    snapshot: {
      ...(hasProject ? { directory: cwd } : {}),
      text,
    },
    userMessageText,
  }
}

function deferredToolsMap(model, profile, isSubagent, isReview) {
  const map = {}
  if (profile?.synthetic === true) return map
  if (isReview) {
    map.message_user = 'Ask the user questions.'
    return map
  }
  if (isSubagent) {
    map.goals = 'Tools in the goals namespace.'
    map.message_user = 'Ask the user questions.'
    return map
  }
  if (profile?.useResponsesLite === true) {
    map.goals = 'Tools in the goals namespace.'
    map.message_user = 'Ask the user questions.'
    if (profile?.multiAgentVersion !== 'v2') {
      map.multi_agent_v1 = 'Tools for spawning and managing sub-agents.'
    }
    return map
  }
  map.goals = 'Tools in the goals namespace.'
  map.message_user = 'Ask the user questions.'
  map.multi_agent_v1 = 'Tools for spawning and managing sub-agents.'
  return map
}

function skillsInstructionsFor(options) {
  const root = options.codexHome || process.env.CODEX_HOME || join(homedir(), '.codex')
  const dshSkills = Array.isArray(options.dshSkills) ? options.dshSkills : []
  const pathlessHostSkills = options.pathlessHostSkills === true
  try {
    return buildSkillsInstructions(root, options.includeUsage !== false, dshSkills, {
      cwd: options.cwd,
      pathlessHostSkills,
      trustProject: options.trustProject === true,
      requirementsLayers: options.requirementsLayers,
      requirementsPath: options.requirementsPath,
    })
  } catch {
    return ''
  }
}

function shadowMessageMetadata(kinds, provenances, options = {}) {
  return {
    ...(typeof options.turnId === 'string' && options.turnId.length > 0 ? { turn_id: options.turnId } : {}),
    ...(Number.isFinite(options.time) ? { create_time: options.time } : {}),
    content_item_kinds: kinds,
    content_item_metadata: provenances.map((provenance) => ({ provenance })),
  }
}

/**
 * Build the official-shaped initial developer message, environment context,
 * and world_state snapshot payload for a shadow rollout.
 */
export function buildInitialShadowContext(options = {}) {
  options = options ?? {}
  const cwd = typeof options.cwd === 'string' && options.cwd.length > 0 ? options.cwd : process.cwd()
  const model = typeof options.model === 'string' && options.model.length > 0 ? options.model : 'gpt-5.5'
  const catalogOptions = catalogOptionsFor(options)
  const profile = options.profile ?? profileFor(model, catalogOptions)
  const isSubagent = options.isSubagent === true
  const isReview = options.isReview === true
  const multiAgentConfig = loadMultiAgentConfig({
    codexHome: options.codexHome,
    profile: options.codexProfile,
    env: options.env ?? process.env,
    sessionFlagsToml: options.sessionFlagsToml,
  })
  const policy = options.policy ?? {
    mode: 'read-only',
    workspaceRoot: cwd,
    approval: 'ask',
  }
  const sessionId = String(options.sessionId ?? 'hook-session')
  let environmentIds = Array.isArray(options.environmentIds) ? options.environmentIds : undefined
  if (environmentIds === undefined) {
    const pathInfo = lookupSubagentPath(options.agentId) ?? lookupSubagentPath(sessionId)
    if (Array.isArray(pathInfo?.environmentIds)) environmentIds = pathInfo.environmentIds
  }
  const noEnvironment = options.noEnvironment === true
    || options.environmentUnavailable === true
    || (Array.isArray(environmentIds) && !environmentIds.includes('local'))
  const multiAgentVersion = shadowMultiAgentVersion(model, {
    ...catalogOptions,
    multiAgentConfig,
    modelProfile: profile,
  })
  let subagents = options.subagents
  if (subagents === undefined) {
    subagents = subagentRosterLines([options.agentId, sessionId], { multiAgentVersion })
  }
  if (typeof subagents !== 'string' || subagents.length === 0) subagents = undefined
  const events = Array.isArray(options.events) ? options.events : []
  const skillMessages = events
    .filter((event) => event?.type === 'user/message' && event?.data?.source?.kind === 'codex-skills')
    .map((event) => event.data)
  const dshSkills = options.dshSkills ?? dshSkillsFromMessages(skillMessages)
  const pathlessHostSkills = options.pathlessHostSkills === true
    || dshSkills.some((skill) => skill?.filePath === undefined && skill?.name !== undefined)
  const skillsInstructions = skillsInstructionsFor({
    codexHome: options.codexHome,
    cwd,
    dshSkills,
    pathlessHostSkills,
    includeUsage: profile?.includeSkillsUsageInstructions !== false,
    trustProject: options.trustProject === true,
    requirementsLayers: options.requirementsLayers,
    requirementsPath: options.requirementsPath,
  })
  const permissionsText = permissionTextFor(policy)
  const permissionsFragment = `<permissions instructions>\n${permissionsText}\n</permissions instructions>`
  const toolsMap = options.toolsMapOverride !== undefined && options.toolsMapOverride !== null
    ? { ...options.toolsMapOverride }
    : deferredToolsMap(model, profile, isSubagent, isReview)
  const toolLines = Object.entries(toolsMap).map(([name, description]) => `- ${name}: ${description}`)
  const toolsText = toolLines.length > 0
    ? `<tools>\nDeferred tool namespaces:\n${toolLines.join('\n')}\n</tools>`
    : ''
  const effectiveEffort = typeof options.effort === 'string' && options.effort.length > 0
    ? options.effort
    : (typeof options.reasoningEffort === 'string' && options.reasoningEffort.length > 0
      ? options.reasoningEffort
      : profile?.defaultReasoningLevel)
  const persistentActive = effectiveEffort === 'persistent'
  let persistentInstructions
  if (persistentActive) {
    try {
      persistentInstructions = renderPersistentModeInstructions(model, { ...catalogOptions })
    } catch {
      persistentInstructions = ''
    }
  }
  const persistentModeText = typeof persistentInstructions === 'string' && persistentInstructions.length > 0
    ? `<persistent_mode>\n${persistentInstructions}\n</persistent_mode>`
    : undefined
  let persistentBudgetText
  let persistentBudgetSnapshot
  if (persistentActive) {
    try {
      const budgetProfile = persistentTurnBudgetForModel(model, { ...catalogOptions })
      if (budgetProfile !== null) {
        const deadline = formatPersistentDeadline(
          shadowPersistentAnchorMs(options, events, budgetProfile.refreshIntervalSeconds)
            + budgetProfile.budgetSeconds * 1000,
        )
        const rendered = renderPersistentTurnBudget(model, deadline, { ...catalogOptions })
        if (rendered !== null) {
          persistentBudgetText = `<developer_instructions>${rendered.instructions}</developer_instructions>\n\n${rendered.deadlineMessage}`
          const turnId = typeof options.turnId === 'string' && options.turnId.length > 0
            ? options.turnId
            : shadowTurnUuid(sessionId, shadowTurnNumber(options, events), shadowTurnStartMs(options, events))
          persistentBudgetSnapshot = {
            instructions: createHash('sha1')
              .update(JSON.stringify([turnId, rendered.instructions]), 'utf8')
              .digest('hex'),
            deadline: createHash('sha1').update(rendered.deadlineMessage, 'utf8').digest('hex'),
          }
        }
      }
    } catch {
      // Persistent budget lookups are best-effort.
    }
  }
  const persistentModeSnapshot = persistentModeText === undefined
    ? {}
    : { instructions: shadowFragmentHash('developer', persistentModeText) }
  const content = []
  if (skillsInstructions.length > 0) content.push({ type: 'input_text', text: skillsInstructions })
  content.push({ type: 'input_text', text: permissionsFragment })
  if (persistentModeText !== undefined) content.push({ type: 'input_text', text: persistentModeText })
  if (toolsText.length > 0) content.push({ type: 'input_text', text: toolsText })
  const metaOptions = { turnId: options.turnId, time: Number.isFinite(options.time) ? options.time : undefined }
  const developerKinds = []
  const developerProvenances = []
  if (skillsInstructions.length > 0) {
    developerKinds.push('host_skills.instructions')
    developerProvenances.push({ type: 'skills' })
  }
  developerKinds.push('permissions.instructions')
  developerProvenances.push({ type: 'harness', hook: false })
  if (persistentModeText !== undefined) {
    developerKinds.push('persistent_mode.instructions')
    developerProvenances.push({ type: 'harness', hook: false })
  }
  if (toolsText.length > 0) {
    developerKinds.push('tools.deferred_namespaces')
    developerProvenances.push({ type: 'tool', namespace: 'tool_search' })
  }
  const developerId = `msg_${uuidFrom(`shadow-developer\0${sessionId}\0${model}`)}`
  const developerMessage = {
    type: 'message',
    id: developerId,
    role: 'developer',
    content,
    internal_chat_message_metadata_passthrough: shadowMessageMetadata(
      developerKinds,
      developerProvenances,
      metaOptions,
    ),
  }
  const envParts = shadowEnvironmentParts(cwd, policy, options.environmentTimezone, {
    sessionId,
    unavailableEnvironment: noEnvironment,
    subagents,
  })
  const envContextText = shadowEnvironmentContext(cwd, envParts)
  const agents = options.agentsMd !== undefined
    ? options.agentsMd
    : shadowAgentsMd(cwd, { codexHome: options.codexHome })
  const catalog = shadowModelCatalogHashes({
    exposeSpawnAgentServiceTier: options.exposeSpawnAgentServiceTier === true,
    ...catalogOptions,
    model,
    multiAgentConfig,
  })
  const responsesLite = profile?.useResponsesLite === true
  const legacyRliteSurface = responsesLite
    && !isReview
    && usesV2RuntimeVersion(multiAgentVersion)
    && options.legacyRliteSurface === true
  let rliteAssets
  let rliteUsageHintHash
  if (responsesLite) {
    try {
      rliteAssets = loadGpt6Assets(model, catalogOptions)
      if (!legacyRliteSurface) {
        const defaultRole = isSubagent ? (rliteAssets?.roleSubagent ?? '') : (rliteAssets?.roleRoot ?? '')
        const roleRoot = (isSubagent
          ? multiAgentConfig.v2.subagentUsageHintText
          : multiAgentConfig.v2.rootAgentUsageHintText) ?? applyRoleTextConfig(defaultRole, multiAgentConfig)
        const wrapped = wrapMultiAgentTag(roleRoot, 'multi_agent_role')
        rliteUsageHintHash = shadowFragmentHash('developer', wrapped)
      }
    } catch {
      rliteUsageHintHash = undefined
    }
  }
  let hostSkillsBody = null
  if (skillsInstructions.startsWith('<skills_instructions>') && skillsInstructions.endsWith('</skills_instructions>')) {
    hostSkillsBody = skillsInstructions.slice('<skills_instructions>'.length, -'</skills_instructions>'.length)
  } else if (skillsInstructions.length > 0) {
    hostSkillsBody = skillsInstructions
  }
  const collaborationInstructions = shadowFragmentHash('developer', '<collaboration_mode></collaboration_mode>')
  const permissionsHash = shadowFragmentHash('developer', permissionsFragment)
  const transportConfig = { ...CODEX_TRANSPORT_DEFAULTS, ...(options.transportConfig ?? {}) }
  const hostSkillsRead = transportConfig.hostSkillsRead === true
    || options.pathlessHostSkills === true
  const skillsToolsVisible = (pathlessHostSkills || hostSkillsRead) && transportConfig.skillsInstructions !== false
  const rliteAdditionalTools = responsesLite
    ? buildRliteAdditionalTools({
        rlite: rliteAssets,
        options: { tools: Array.isArray(options.tools) ? options.tools : [] },
        config: transportConfig,
        isReview,
        isSubagent,
        modelProfile: profile,
        legacyRliteSurface,
        skillsToolsVisible,
      })
    : []
  const topLevelTools = responsesLite ? topLevelToolsHashes(rliteAdditionalTools) : undefined
  const rliteModelInstructions = responsesLite ? shadowBaseInstructions(model, catalogOptions) : undefined
  const environmentsState = noEnvironment
    ? {
        environments: {},
        current_date: envParts.current_date,
        timezone: envParts.rawTimezone,
        ...(subagents === undefined ? {} : { subagents }),
      }
    : {
        environments: {
          local: {
            cwd: envParts.rawCwd,
            status: 'available',
            shell: envParts.rawShell,
          },
        },
        current_date: envParts.current_date,
        timezone: envParts.rawTimezone,
        filesystem: envParts.filesystem,
        ...(subagents === undefined ? {} : { subagents }),
      }
  const agentsSnapshot = agents?.snapshot ?? {}
  const tokenBudgetRuntime = getTokenBudgetRuntimeConfig()
  const tokenBudgetActive = tokenBudgetRuntime !== undefined
  const contextWindowAsToolOutput = tokenBudgetRuntime?.contextWindowAsToolOutput === true
  const worldState = {
    full: true,
    state: {
      agents_md: agentsSnapshot,
      apps_instructions: false,
      collaboration_mode: {
        mode: 'default',
        model,
        instructions: collaborationInstructions,
      },
      ...(tokenBudgetActive ? { context_window: options.agentPath ?? '/root' } : {}),
      context_window_guidance: '',
      environments: environmentsState,
      environments_instructions: false,
      git_attribution: false,
      ...(hostSkillsBody === null
        ? { host_skills: { body: null, includeInstructions: false } }
        : { host_skills: { body: hostSkillsBody, includeInstructions: true } }),
      managed_developer_instructions: {},
      model: responsesLite
        ? { model, instructions: shadowFragmentHash('developer', rliteModelInstructions) }
        : model,
      model_catalog: catalog.modelCatalog,
      ...(isSubagent ? {} : { model_catalog_change: catalog.modelCatalogChange }),
      multi_agent_mode: responsesLite && rliteUsageHintHash !== undefined
        ? { mode: 'explicitRequestOnly', usage_hint_hash: rliteUsageHintHash }
        : {},
      ...(responsesLite && rliteUsageHintHash !== undefined ? { multi_agent_usage_hint: rliteUsageHintHash } : {}),
      permissions: {
        instructions: permissionsHash,
        approved_command_prefixes: [],
      },
      persistent_mode: persistentModeSnapshot,
      ...(persistentBudgetSnapshot === undefined ? {} : { persistent_turn_budget: persistentBudgetSnapshot }),
      plugins_instructions: false,
      realtime: { active: false },
      skills: { includeInstructions: skillsInstructions.length > 0 },
      tools: toolsMap,
      ...(responsesLite ? { top_level_tools: topLevelTools } : {}),
    },
  }
  const envUserMessageId = `msg_${uuidFrom(`shadow-env\0${sessionId}\0${model}`)}`
  const envContextUserMessage = {
    type: 'message',
    id: envUserMessageId,
    role: 'user',
    content: [{ type: 'input_text', text: envContextText }],
    internal_chat_message_metadata_passthrough: shadowMessageMetadata(
      ['environments.environment_context'],
      [{ type: 'harness', hook: false }],
      metaOptions,
    ),
  }
  const worldStateWithoutInput = agents === undefined
    ? undefined
    : {
        full: true,
        state: Object.fromEntries(
          Object.entries(worldState.state).filter(([key]) => key !== 'agents_md' && key !== 'environments'),
        ),
      }
  const agentsWorldStatePatch = agents === undefined
    ? undefined
    : {
        full: false,
        state: {
          agents_md: agents.snapshot,
          environments: environmentsState,
        },
      }
  const agentsUserMessage = agents === undefined
    ? undefined
    : {
        type: 'message',
        id: `msg_${uuidFrom(`shadow-agents-env\0${sessionId}\0${model}`)}`,
        role: 'user',
        content: [
          { type: 'input_text', text: agents.userMessageText },
          { type: 'input_text', text: envContextText },
        ],
        internal_chat_message_metadata_passthrough: shadowMessageMetadata(
          ['agents_md.instructions', 'environments.environment_context'],
          [{ type: 'agents_md' }, { type: 'harness', hook: false }],
          metaOptions,
        ),
      }
  const initialResponseItems = []
  if (responsesLite && rliteAdditionalTools.length > 0) {
    initialResponseItems.push({
      type: 'additional_tools',
      id: `at_${uuidFrom(`shadow-additional-tools\0${sessionId}\0${model}`)}`,
      role: 'developer',
      tools: rliteAdditionalTools,
    })
  }
  if (responsesLite) {
    initialResponseItems.push({
      type: 'message',
      id: `msg_${uuidFrom(`shadow-model-instructions\0${sessionId}\0${model}`)}`,
      role: 'developer',
      content: [{ type: 'input_text', text: rliteModelInstructions }],
      internal_chat_message_metadata_passthrough: shadowMessageMetadata(
        ['model.base_instructions'],
        [{ type: 'harness', hook: false }],
        metaOptions,
      ),
    })
  }
  initialResponseItems.push(developerMessage)
  if (responsesLite && usesV2RuntimeVersion(multiAgentVersion) && !isReview && !legacyRliteSurface) {
    const defaultRole = isSubagent ? (rliteAssets?.roleSubagent ?? '') : (rliteAssets?.roleRoot ?? '')
    const roleBase = (isSubagent ? multiAgentConfig.v2.subagentUsageHintText : multiAgentConfig.v2.rootAgentUsageHintText)
      ?? applyRoleTextConfig(defaultRole, multiAgentConfig)
    const roleText = wrapMultiAgentTag(roleBase, 'multi_agent_role')
    const effort = typeof options.effort === 'string' && options.effort.length > 0
      ? options.effort
      : (profile?.defaultReasoningLevel ?? 'medium')
    const catalogModeHint = profile?.multiAgentMode?.hintText
    const modeHint = multiAgentConfig.v2.multiAgentModeHintText
      ?? (typeof catalogModeHint === 'string' ? catalogModeHint : undefined)
    const modeText = modeHint !== undefined
      ? modeHint
      : (effort === 'ultra' ? (rliteAssets?.modeProactive ?? '') : (rliteAssets?.modeExplicit ?? ''))
    if (roleBase.length > 0) {
      initialResponseItems.push({
        type: 'message',
        id: `msg_${uuidFrom(`shadow-multi-agent-role\0${sessionId}\0${model}`)}`,
        role: 'developer',
        content: [{ type: 'input_text', text: roleText }],
        internal_chat_message_metadata_passthrough: shadowMessageMetadata(
          ['multi_agent.role_instructions'],
          [{ type: 'tool', namespace: 'collaboration' }],
          metaOptions,
        ),
      })
    }
    if (modeText.length > 0) {
      initialResponseItems.push({
        type: 'message',
        id: `msg_${uuidFrom(`shadow-multi-agent-mode\0${sessionId}\0${model}`)}`,
        role: 'developer',
        content: [{ type: 'input_text', text: wrapMultiAgentTag(modeText, 'multi_agent_mode') }],
        internal_chat_message_metadata_passthrough: shadowMessageMetadata(
          ['multi_agent.mode_instructions'],
          [{ type: 'tool', namespace: 'collaboration' }],
          metaOptions,
        ),
      })
    }
  }
  let persistentBudgetItem
  if (persistentBudgetText !== undefined) {
    persistentBudgetItem = {
      type: 'message',
      id: `msg_${uuidFrom(`shadow-persistent-budget\0${sessionId}\0${options.turnId ?? ''}`)}`,
      role: 'developer',
      content: [{ type: 'input_text', text: persistentBudgetText }],
      internal_chat_message_metadata_passthrough: shadowMessageMetadata(
        ['persistent_mode.turn_budget'],
        [{ type: 'harness', hook: false }],
        metaOptions,
      ),
    }
    initialResponseItems.push(persistentBudgetItem)
  }
  let initialTokenBudgetItem
  if (tokenBudgetActive && contextWindowAsToolOutput) {
    const windowIds = contextWindowIdsFor(sessionId, 0)
    const output = renderContextWindowBlocks({
      agentPath: options.agentPath ?? '/root',
      ...windowIds,
      contextWindowAsToolOutput: true,
    }).join('\n')
    initialTokenBudgetItem = {
      type: 'function_call_output',
      id: `fco_${uuidFrom(`shadow-token-budget\0${sessionId}\0initial`)}`,
      name: 'thread_hint',
      namespace: 'agent',
      output,
      internal_chat_message_metadata_passthrough: {
        ...(typeof options.turnId === 'string' && options.turnId.length > 0 ? { turn_id: options.turnId } : {}),
        ...(Number.isFinite(options.time) ? { create_time: options.time } : {}),
      },
    }
    initialResponseItems.push(initialTokenBudgetItem)
  }
  return {
    developerMessage,
    initialResponseItems,
    initialTokenBudgetItem,
    persistentModeText,
    persistentBudgetText,
    persistentBudgetItem,
    rliteAdditionalTools,
    rliteModelInstructions,
    envContextText,
    envContextUserMessage,
    agentsMd: agents,
    agentsUserMessage,
    agentsWorldStatePatch,
    worldStateWithoutInput,
    environmentsState,
    worldState,
    skillsInstructions,
    permissionsText,
    toolsText,
    toolsMap,
    subagents,
    environmentUnavailable: noEnvironment,
  }
}

/** Official token-budget context_window developer message. */
export function shadowTokenBudgetContext({
  sessionId,
  windowNumber,
  agentPath = '/root',
  contextWindowAsToolOutput = false,
}) {
  const ids = contextWindowIdsFor(sessionId, windowNumber)
  const blocks = renderContextWindowBlocks({
    agentPath,
    ...ids,
    contextWindowAsToolOutput,
  })
  return {
    type: 'message',
    id: `msg_${uuidFrom(`shadow-token-budget\0${sessionId}\0${windowNumber}`)}`,
    role: 'developer',
    content: blocks.map((text) => ({ type: 'input_text', text })),
  }
}

/** Official-shaped compacted record. */
export function buildCompactedRecord({
  message,
  replacementHistory = null,
  replacementHistoryMetadata = null,
  retainedContext = null,
  windowNumber = null,
  windowIds = null,
  compactionResponseId = null,
  latestTokenUsageRecord = null,
  resumeMetadata = null,
} = {}) {
  return {
    message: String(message ?? ''),
    replacement_history: replacementHistory,
    replacement_history_metadata: replacementHistoryMetadata,
    retained_context: retainedContext,
    window_number: windowNumber,
    first_window_id: windowIds?.firstWindowId ?? null,
    previous_window_id: windowIds?.previousWindowId ?? null,
    window_id: windowIds?.currentWindowId ?? null,
    compaction_response_id: compactionResponseId,
    latest_token_usage_record: latestTokenUsageRecord ?? null,
    resume_metadata: resumeMetadata,
  }
}

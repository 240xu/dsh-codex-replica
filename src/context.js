// Codex-style world-state context injection.
//
// Codex injects a user-role contextual message containing AGENTS.md
// instructions and an <environment_context> snapshot before the first real
// user message. DSH's standard context plugins use different formats and
// timing, so the Codex preset leaves those unmounted and this plugin owns the
// model-visible context instead.

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { collaborationModeMessage, resolveMode } from './modes.js'
import {
  REVIEW_INTERRUPTED_TEXT,
  isEmptyReviewModel,
  parseReviewInput,
  reviewRequestMessageForTarget,
} from './review.js'
import {
  effectiveCatalogOptions,
  environmentTimezoneProxyModeForProvider,
  getBridgeCatalogOptions,
  getConfiguredEnvironmentTimezone,
  getConfiguredReviewModel,
  getPresetTransportConfig,
  isRegisteredBridgeProvider,
  rememberResolvedEnvironmentTimezone,
  resolveAgentProvider,
} from './preset-config.js'
import {
  isAutoEnvironmentTimezone,
  localDateInTimezone,
  resolveEnvironmentTimezone,
} from './environment-timezone.js'
import {
  rememberSessionEnvironmentTimezone,
  resolveProxyTimezoneForSession,
  sessionEnvironmentProxy,
} from './proxy-timezone.js'
import { subagentProxyIndexForSession } from './subagent-proxy.js'
import { isSubagentHeader } from './subscription-proxy.js'
import { spawnedAgentSettings } from './multi-agent-runtime.js'
import { clearGoalTokenBudget, getGoalTokenBudget, goalTimeUsedSeconds, goalTokensUsed, goalTokensUsedCached, goalTokensUsedIncludingPersisted, isGoalBudgetLimited, markGoalBudgetLimited } from './goal-state.js'
import { environmentPermissionParts, normalizedWorkspaceRoots, resolvePolicy } from './policy.js'
import { mirrorDshSkills } from './skills-mirror.js'
import { buildSkillsInstructions } from './skills-instructions.js'
import { mcpStateKeysForAgent, snapshotMcpServerInstructions } from './mcp-state.js'
import { isAllowedPluginRuntimeContext } from './plugin-context.js'
import { skillUsableOnLookupHost, withSkillHostLookup } from './skill-host-lookup.js'
import { ensureCompactionCarryover } from './compaction-state.js'
import { buildModelSwitchBlocks, buildMultiAgentModeBlock, makeModelSwitchMessage } from './model-switch.js'
import {
  defaultReasoningLevelFor,
  multiAgentRoleBlockForModel,
  persistentTurnBudgetForModel,
  profileFor,
  renderPersistentModeInstructions,
  renderPersistentTurnBudget,
} from './model-profiles.js'
import { snapshotModelCatalog } from './model-catalog.js'
import { parentModelFromAgent } from './agent-models.js'
import { lookupSubagentPath, subagentRosterLines } from './subagent-paths.js'
import {
  discardQueuedSessionStartSource,
  markCompactionHooksHandled,
  queueSessionStartSource,
  runCompactSessionStartHook,
  runCompactionHook,
  shadowRequirementsSnapshot,
} from './hooks.js'
import {
  renderAutoCompactFallbackPrompt,
  renderContextWindowBlocks,
  renderTokenBudgetReminder,
  tokenBudgetFallbackDecision,
  tokenBudgetReminderDecision,
} from './token-budget.js'
import {
  completedWindowCount,
  contextWindowIdsFor,
  getTokenBudgetRuntimeConfig,
  getTokenBudgetRuntimePolicy,
  getTokenBudgetRuntimeRawConfig,
  hasAssistantResponseInCurrentWindow,
  resolveTokenBudgetForModel,
  resetTokenBudgetWindowClaims,
  resolveTokenBudgetSessionStatus,
  sessionEventsFor,
  sessionIdFor,
  syncTokenBudgetWindowState,
  takeNewContextWindowRequest,
  tokenBudgetContextAvailable,
  tokenBudgetSessionState,
} from './token-budget-runtime.js'
import { resolveModelCompactionProfile } from './compaction-policy.js'

const PROJECT_DOC_MAX_BYTES = 32_768
const PROJECT_DOC_SEPARATOR = '\n\n--- project-doc ---\n\n'
/** @type {Map<string, Map<object, string>>} */
const contextBaselineStates = new Map()
const registeredContextStates = new Set()
const pendingPostCompactionSteps = new Set()
const pendingPersistentRefreshSteps = new Set()

function registerContextBaselineState(key, agentKey, state) {
  if (key.length === 0) return
  let entries = contextBaselineStates.get(key)
  if (entries === undefined) {
    entries = new Map()
    contextBaselineStates.set(key, entries)
  }
  entries.set(state, agentKey)
}

function postCompactionStepKey(agent) {
  return String(agent?.session?.id ?? agent?.id ?? '')
}

function markPostCompactionStep(agent) {
  const key = postCompactionStepKey(agent)
  if (key.length > 0) pendingPostCompactionSteps.add(key)
}

function consumePostCompactionStep(agent) {
  const key = postCompactionStepKey(agent)
  if (key.length === 0) return false
  return pendingPostCompactionSteps.delete(key)
}

function markPersistentRefreshStep(agent) {
  const key = postCompactionStepKey(agent)
  if (key.length > 0) pendingPersistentRefreshSteps.add(key)
}

function consumePersistentRefreshStep(agent) {
  const key = postCompactionStepKey(agent)
  if (key.length === 0) return false
  return pendingPersistentRefreshSteps.delete(key)
}

/**
 * Release process-local context bookkeeping for disposed agents/sessions:
 * baseline registrations, pending post-compaction steps, and per-state goal
 * budget notice markers keyed by the agent or session id.
 */
export function clearContextStateForSessions(ids) {
  const wanted = []
  for (const id of Array.isArray(ids) ? ids : [ids]) {
    if (id === undefined || id === null) continue
    const key = String(id)
    if (key.length > 0 && !wanted.includes(key)) wanted.push(key)
  }
  if (wanted.length === 0) return
  for (const key of wanted) {
    contextBaselineStates.delete(key)
    pendingPostCompactionSteps.delete(key)
    pendingPersistentRefreshSteps.delete(key)
    for (const state of registeredContextStates) {
      const notices = state?.goalBudgetNotices
      if (notices === undefined || notices === null || typeof notices[Symbol.iterator] !== 'function') continue
      for (const noticeKey of [...notices]) {
        if (typeof noticeKey === 'string' && noticeKey.startsWith(`${key}:`)) notices.delete(noticeKey)
      }
    }
  }
}

export function contextStateForTests() {
  return {
    baselineKeys: [...contextBaselineStates.keys()],
    pendingSteps: [...pendingPostCompactionSteps],
    pendingPersistentRefresh: [...pendingPersistentRefreshSteps],
    registeredStates: registeredContextStates.size,
  }
}

const PERSISTENT_MODE_REPLACEMENT_NOTICE =
  'These persistent-mode instructions replace all previously provided persistent-mode instructions.'
const PERSISTENT_MODE_REMOVAL_NOTICE =
  'The previously provided persistent-mode instructions no longer apply.'
const PERSISTENT_BUDGET_REMOVAL_NOTICE =
  'The previous reasoning budget and deadline no longer apply.'

function xmlEscape(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value
  for (const key of Reflect.ownKeys(value)) deepFreeze(value[key])
  return Object.freeze(value)
}

function localDate(timezone) {
  return localDateInTimezone(timezone)
}

function localTimeZone(timezone) {
  return resolveEnvironmentTimezone(timezone)
}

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

function defaultCodexHome(options = {}) {
  if (typeof options?.codexHome === 'string' && options.codexHome.length > 0) return options.codexHome
  const configured = getPresetTransportConfig()?.codexHome
  if (typeof configured === 'string' && configured.length > 0) return configured
  const envHome = process.env.CODEX_HOME
  if (typeof envHome === 'string' && envHome.length > 0) return envHome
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

export function buildAgentsInstructions(cwd, options = {}) {
  const files = readAgentsChain(cwd)
  const globalInstructions = readGlobalAgentsInstructions(defaultCodexHome(options))
  let remaining = PROJECT_DOC_MAX_BYTES
  const pieces = []
  const utf8Prefix = (bytes) => {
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
  for (const file of files) {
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
      // Discovery/read errors are best-effort; a missing file contributes nothing.
    }
  }
  if (globalInstructions === undefined && pieces.length === 0) return undefined
  const parts = []
  if (globalInstructions !== undefined) parts.push(globalInstructions)
  let previousWasProject = false
  for (const piece of pieces) {
    if (parts.length > 0) {
      // Official Codex only uses the project-doc marker on the transition from
      // global/internal instructions to project docs; project docs chain with
      // plain blank lines.
      parts.push(previousWasProject ? '\n\n' : PROJECT_DOC_SEPARATOR)
    }
    parts.push(piece)
    previousWasProject = true
  }
  const header = pieces.length > 0
    ? `# AGENTS.md instructions for ${cwd}`
    : '# AGENTS.md instructions'
  return `${header}\n\n<INSTRUCTIONS>\n${parts.join('')}\n</INSTRUCTIONS>`
}

function subagentEnvironmentLinesFor(agent, modelOptions = {}) {
  if (agent === undefined || agent === null) return undefined
  let multiAgentVersion = 'v1'
  try {
    const model = parentModelFromAgent(agent)
    if (profileFor(model, modelOptions)?.multiAgentVersion === 'v2') multiAgentVersion = 'v2'
  } catch {
    // Unknown model profiles keep the classic legacy subagent line format.
  }
  return subagentRosterLines([agent?.id, agent?.session?.id], { multiAgentVersion })
}

function agentLacksEnvironment(agent) {
  const info = lookupSubagentPath(agent?.id) ?? lookupSubagentPath(agent?.session?.id)
  return Array.isArray(info?.environmentIds) && !info.environmentIds.includes('local')
}

export function environmentContextParts(cwd, policy, timezone, subagents, noEnvironment = false) {
  const resolvedTimezone = localTimeZone(timezone)
  if (noEnvironment) {
    return {
      unavailableEnvironment: true,
      current_date: localDate(resolvedTimezone),
      timezone: xmlEscape(resolvedTimezone),
      ...(typeof subagents === 'string' && subagents.length > 0 ? { subagents } : {}),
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
    shell: xmlEscape(shell),
    current_date: localDate(resolvedTimezone),
    timezone: xmlEscape(resolvedTimezone),
    filesystem,
    ...(typeof subagents === 'string' && subagents.length > 0 ? { subagents } : {}),
  }
}

export function buildEnvironmentContext(cwd, parts = environmentContextParts(cwd)) {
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
 * Codex world-state environment diffs render only fields that changed.
 * Returns undefined when the environment is unchanged.
 */
export function buildEnvironmentContextDiff(cwd, previous, current = environmentContextParts(cwd)) {
  if (previous === undefined) return buildEnvironmentContext(cwd, current)
  if (current.unavailableEnvironment === true) {
    if (previous.unavailableEnvironment === true
      && previous.current_date === current.current_date
      && previous.timezone === current.timezone) {
      return undefined
    }
    return buildEnvironmentContext(cwd, current)
  }
  const environmentChanged = previous.cwd !== current.cwd || previous.shell !== current.shell
  const turnContextChanged = previous.current_date !== current.current_date
    || previous.timezone !== current.timezone
    || previous.filesystem !== current.filesystem
  if (!environmentChanged && !turnContextChanged) return undefined
  const fields = []
  if (environmentChanged) {
    fields.push(`  <cwd>${current.cwd}</cwd>`)
    fields.push(`  <shell>${current.shell}</shell>`)
  }
  // Codex's environment diff always renders the turn-context fields that
  // remain current whenever a world-state fragment is emitted.
  fields.push(`  <current_date>${current.current_date}</current_date>`)
  fields.push(`  <timezone>${current.timezone}</timezone>`)
  fields.push(`  ${current.filesystem}`)
  if (typeof current.subagents === 'string' && current.subagents.length > 0) {
    fields.push('  <subagents>')
    for (const line of current.subagents.split('\n')) fields.push(`    ${line}`)
    fields.push('  </subagents>')
  }
  return ['<environment_context>', ...fields, '</environment_context>'].join('\n')
}

const AGENTS_REPLACEMENT_NOTICE =
  'These AGENTS.md instructions replace all previously provided AGENTS.md instructions.'
const AGENTS_REMOVAL_NOTICE = 'The previously provided AGENTS.md instructions no longer apply.'

function agentsInnerText(agentsText) {
  if (agentsText === undefined) return undefined
  const start = agentsText.indexOf('<INSTRUCTIONS>\n')
  const end = agentsText.lastIndexOf('\n</INSTRUCTIONS>')
  if (start === -1 || end === -1) return agentsText
  return agentsText.slice(start + '<INSTRUCTIONS>\n'.length, end)
}

export function buildAgentsUpdate(previousAgents, nextAgents, cwd) {
  if (previousAgents === nextAgents) return undefined
  if (nextAgents === undefined) {
    return `# AGENTS.md instructions\n\n<INSTRUCTIONS>\n${AGENTS_REMOVAL_NOTICE}\n</INSTRUCTIONS>`
  }
  if (previousAgents === undefined) return nextAgents
  const inner = agentsInnerText(nextAgents)
  const headerEnd = nextAgents.indexOf('\n\n')
  const parsedHeader = headerEnd === -1 ? undefined : nextAgents.slice(0, headerEnd)
  const header = typeof parsedHeader === 'string'
    && parsedHeader.length > 0
    && parsedHeader.startsWith('# AGENTS.md instructions')
    ? parsedHeader
    : (typeof cwd === 'string' && cwd.length > 0
      ? `# AGENTS.md instructions for ${cwd}`
      : '# AGENTS.md instructions')
  return `${header}\n\n<INSTRUCTIONS>\n${AGENTS_REPLACEMENT_NOTICE}\n\n${inner}\n</INSTRUCTIONS>`
}

function makeCodexContextMessage(cwd, policy, timezone, subagents, noEnvironment = false, agentsOptions = {}) {
  const content = []
  const agents = buildAgentsInstructions(cwd, agentsOptions)
  if (agents !== undefined) content.push({ type: 'text', text: agents })
  content.push({ type: 'text', text: buildEnvironmentContext(cwd, environmentContextParts(cwd, policy, timezone, subagents, noEnvironment)) })
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content,
    source: { kind: 'codex-context', form: 'instructions' },
  })
}

function contextSnapshot(cwd, policy, timezone, subagents, noEnvironment = false, agentsOptions = {}) {
  return {
    cwd,
    agents: buildAgentsInstructions(cwd, agentsOptions),
    environment: environmentContextParts(cwd, policy, timezone, subagents, noEnvironment),
  }
}

function xmlUnescape(value) {
  return String(value)
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&')
}

/**
 * Reconstruct the last effective world-state snapshot from durable
 * codex-context messages so a resumed process can still emit Codex's
 * world-state diff when AGENTS.md or the environment changes.
 */
export function snapshotFromSessionEvents(events) {
  let environment
  let agents
  let sawSnapshot = false
  for (const event of events ?? []) {
    if (event?.type !== 'user/message') continue
    if (event.data?.source?.kind !== 'codex-context') continue
    const content = event.data?.content ?? event.data?.message?.content ?? []
    for (const block of content) {
      if (block?.type !== 'text' || typeof block.text !== 'string') continue
      const text = block.text
      if (text.includes('<environment_context>')) {
        const cwdMatch = /<cwd>([\s\S]*?)<\/cwd>/.exec(text)
        const shellMatch = /<shell>([\s\S]*?)<\/shell>/.exec(text)
        const dateMatch = /<current_date>([\s\S]*?)<\/current_date>/.exec(text)
        const timezoneMatch = /<timezone>([\s\S]*?)<\/timezone>/.exec(text)
        const filesystemMatch = /<filesystem>[\s\S]*?<\/filesystem>/.exec(text)
        if (cwdMatch !== null && shellMatch !== null && dateMatch !== null
          && timezoneMatch !== null && filesystemMatch !== null) {
          environment = {
            cwd: cwdMatch[1],
            shell: shellMatch[1],
            current_date: dateMatch[1],
            timezone: timezoneMatch[1],
            filesystem: filesystemMatch[0],
          }
          sawSnapshot = true
        } else if (environment === undefined
          && cwdMatch === null && shellMatch === null && filesystemMatch === null
          && dateMatch !== null && timezoneMatch !== null) {
          environment = {
            unavailableEnvironment: true,
            current_date: dateMatch[1],
            timezone: timezoneMatch[1],
          }
          sawSnapshot = true
        } else if (environment !== undefined
          && environment.unavailableEnvironment === true
          && cwdMatch === null && shellMatch === null && filesystemMatch === null
          && dateMatch !== null && timezoneMatch !== null) {
          environment.current_date = dateMatch[1]
          environment.timezone = timezoneMatch[1]
          sawSnapshot = true
        } else if (environment !== undefined && environment.unavailableEnvironment !== true) {
          // World-state updates may be partial environment diffs: apply their
          // fields to the last known full snapshot.
          if (cwdMatch !== null) environment.cwd = cwdMatch[1]
          if (shellMatch !== null) environment.shell = shellMatch[1]
          if (dateMatch !== null) environment.current_date = dateMatch[1]
          if (timezoneMatch !== null) environment.timezone = timezoneMatch[1]
          if (filesystemMatch !== null) environment.filesystem = filesystemMatch[0]
          sawSnapshot = true
        }
        continue
      }
      if (text.startsWith('# AGENTS.md instructions')) {
        if (text.includes(AGENTS_REMOVAL_NOTICE)) {
          agents = undefined
        } else if (text.includes(AGENTS_REPLACEMENT_NOTICE)) {
          const noticeIndex = text.indexOf(AGENTS_REPLACEMENT_NOTICE)
          const afterNotice = text.slice(noticeIndex + AGENTS_REPLACEMENT_NOTICE.length)
          const innerStart = afterNotice.indexOf('\n\n')
          const innerEnd = afterNotice.lastIndexOf('\n</INSTRUCTIONS>')
          if (innerStart !== -1 && innerEnd !== -1 && innerEnd > innerStart) {
            const inner = afterNotice.slice(innerStart + 2, innerEnd)
            const headerEnd = text.indexOf('\n\n')
            const header = headerEnd === -1 ? '# AGENTS.md instructions' : text.slice(0, headerEnd)
            agents = `${header}\n\n<INSTRUCTIONS>\n${inner}\n</INSTRUCTIONS>`
          }
        } else {
          agents = text
        }
        sawSnapshot = true
      } else if (text.includes('<INSTRUCTIONS>')) {
        agents = text
        sawSnapshot = true
      }
    }
  }
  if (!sawSnapshot) return undefined
  if (environment === undefined) return undefined
  const hasFullEnvironment = typeof environment.cwd === 'string'
    && typeof environment.shell === 'string'
    && typeof environment.current_date === 'string'
    && typeof environment.timezone === 'string'
    && typeof environment.filesystem === 'string'
  const hasUnavailableEnvironment = environment.unavailableEnvironment === true
    && typeof environment.current_date === 'string'
    && typeof environment.timezone === 'string'
  const hasEnvironment = hasFullEnvironment || hasUnavailableEnvironment
  if (!hasEnvironment) return undefined
  const cwd = hasFullEnvironment ? xmlUnescape(environment.cwd) : undefined
  return {
    ...(cwd === undefined ? {} : { cwd }),
    agents,
    environment,
  }
}

function contextFingerprint(cwd, policy, timezone, noEnvironment = false, agentsOptions = {}) {
  const snapshot = contextSnapshot(cwd, policy, timezone, undefined, noEnvironment, agentsOptions)
  delete snapshot.environment.subagents
  if (snapshot.environment.unavailableEnvironment === true) delete snapshot.cwd
  return JSON.stringify(snapshot)
}

async function configuredEnvironmentTimezoneFor(ctx, payload, options) {
  const raw = options?.rawConfig?.environmentTimezone ?? options?.rawConfig?.environment_timezone
  let provider
  try {
    provider = resolveAgentProvider(payload?.agent, payload?.modelSelection)
  } catch {
    provider = undefined
  }
  let configured
  try {
    configured = getConfiguredEnvironmentTimezone(provider)
  } catch {
    configured = undefined
  }
  if (typeof configured === 'string' && configured.trim().length > 0 && !isAutoEnvironmentTimezone(configured)) {
    return configured
  }
  if (typeof raw === 'string' && raw.trim().length > 0 && !isAutoEnvironmentTimezone(raw)) return raw
  if (!isAutoEnvironmentTimezone(raw) && !isAutoEnvironmentTimezone(configured)) return undefined
  const proxyMode = environmentTimezoneProxyModeForProvider(provider)
  if (proxyMode === undefined) return undefined
  const session = payload?.agent?.session
  const sessionId = String(session?.id ?? payload?.agent?.id ?? '')
  const header = session?.header
  const isSubagent = isSubagentHeader(header)
    || subagentProxyIndexForSession(sessionId) !== undefined
  try {
    const resolved = await resolveProxyTimezoneForSession(ctx, {
      sessionId,
      isSubagent,
      env: options?.rawConfig?.env,
      provider,
      proxyMode,
    })
    if (typeof resolved === 'string' && resolved.length > 0) {
      const proxy = proxyMode === 'bridge' ? sessionEnvironmentProxy(sessionId) : undefined
      rememberSessionEnvironmentTimezone(
        [payload?.agent?.id, session?.id, sessionId],
        resolved,
        proxy === undefined ? {} : { proxy },
      )
      if (typeof provider === 'string' && provider.length > 0) {
        rememberResolvedEnvironmentTimezone(provider, resolved)
      }
      return resolved
    }
  } catch {
    // A proxy plan/lookup failure falls back to host-local time below.
  }
  // Known selected subscription routes must not reuse a timezone from a
  // mismatched session proxy or a sibling session. Matching stale data is
  // handled inside the resolver; otherwise environmentContextParts uses host.
  return undefined
}

function rawConfigFallbackForReset() {
  const raw = getTokenBudgetRuntimeRawConfig()
  if (raw !== undefined && typeof raw === 'object'
    && (raw.environmentTimezone !== undefined
      || raw.environment_timezone !== undefined
      || raw.env !== undefined
      || raw.codexHome !== undefined
      || raw.modelCatalogJson !== undefined)) {
    return raw
  }
  return getPresetTransportConfig()
}

/**
 * Resolve the environment timezone for a cold-process manual token-budget
 * reset. Auto/proxy modes need the async disk-cached proxy lookup so a manual
 * reset matches the model-visible timezone of normal pre-step context.
 */
export async function resolveEnvironmentTimezoneForReset(agent, ctx, options = {}) {
  if (typeof options.environmentTimezone === 'string' && options.environmentTimezone.length > 0) {
    return options.environmentTimezone
  }
  const rawConfig = options.rawConfig ?? rawConfigFallbackForReset()
  return await configuredEnvironmentTimezoneFor(
    ctx,
    { agent, modelSelection: options.modelSelection },
    { ...options, rawConfig },
  )
}

function makeWorldStateMessage(parts) {
  const texts = Array.isArray(parts) ? parts : [parts]
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: texts.map((text) => ({ type: 'text', text })),
    source: { kind: 'codex-context', form: 'instructions' },
  })
}

function sessionHasCodexContext(agent) {
  try {
    const events = agent?.session?.snapshotEvents?.() ?? []
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index]
      if (event?.type !== 'user/message') continue
      if (event.data?.source?.kind === 'codex-context') return true
    }
  } catch {
    // History inspection is best-effort; the in-memory set still prevents
    // duplicate injection within one process lifetime.
  }
  return false
}

// Codex re-injects the canonical initial context after compaction because the
// compaction shadowed it. Detect a checkpoint newer than the last Codex
// context in the durable session log.
function sessionNeedsPostCompactionContext(agent) {
  try {
    const events = agent?.session?.snapshotEvents?.() ?? []
    let lastContext = -1
    let lastCheckpoint = -1
    for (let index = 0; index < events.length; index++) {
      const event = events[index]
      if (event?.type !== 'user/message') continue
      const kind = event.data?.source?.kind
      if (kind === 'codex-context') lastContext = index
      if (kind === 'compact-checkpoint') lastCheckpoint = index
    }
    return lastCheckpoint > lastContext
  } catch {
    return false
  }
}

// Human input, explicit user actions (question replies, session/plugin
// references, skill invocations), Codex's own context, and DSH's multi-agent
// relay/settlement messages (the transport for Codex multi_agent_v1
// input/results). Other DSH host injections (repeat reminders, runtime
// context, etc.) are dropped.
const ALLOWED_MESSAGE_SOURCES = new Set([
  undefined,
  'user',
  'user-question-reply',
  'session-reference',
  'plugin-reference',
  'skill-invocation',
  'codex-context',
  'codex-skills',
  'agent-message',
  'subagent-settled',
  'compact-checkpoint',
  'codex-mode',
  'codex-review',
  'codex-hook',
  'codex-goal-budget',
  'codex-goal-objective',
  'codex-user-goal',
  'codex-hook-prompt',
  'codex-model-switch',
  'codex-token-budget',
  'codex-token-budget-reminder',
  'codex-token-budget-fallback',
  'goal',
  'tool-goal',
])

const GOAL_CONTINUATION_PATH = fileURLToPath(
  new URL('../assets/gpt-5.5/goals/continuation.md', import.meta.url),
)
let goalContinuationTemplate

function goalContinuationBody(tokensUsed, tokenBudget, updatePlanEnabled = false) {
  if (goalContinuationTemplate === undefined) {
    goalContinuationTemplate = readFileSync(GOAL_CONTINUATION_PATH, 'utf8')
  }
  const used = String(tokensUsed)
  const budget = tokenBudget === undefined ? 'none' : String(tokenBudget)
  const remaining = tokenBudget === undefined ? 'unbounded' : String(Math.max(0, tokenBudget - tokensUsed))
  if (updatePlanEnabled === true) {
    return goalContinuationTemplate
      .replaceAll('{{ tokens_used }}', () => used)
      .replaceAll('{{ token_budget }}', () => budget)
      .replaceAll('{{ remaining_tokens }}', () => remaining)
  }
  // Port of Codex's without_update_plan_instructions for the goal
  // continuation template: update_plan is disabled in the gpt-5.5 profile.
  const lines = goalContinuationTemplate
    .replaceAll('{{ tokens_used }}', () => used)
    .replaceAll('{{ token_budget }}', () => budget)
    .replaceAll('{{ remaining_tokens }}', () => remaining)
    .split(/(?<=\n)/)
  const out = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index].trimEnd()
    if (line === 'Progress visibility:' && lines[index + 1]?.startsWith('If update_plan is available')) {
      index += 2
      if (lines[index] !== undefined && lines[index].trim() === '') index += 1
      continue
    }
    out.push(lines[index])
    index += 1
  }
  return out.join('')
}

function appendInterruptedReviewMessage(payload) {
  try {
    const session = payload.agent?.session
    if (typeof session?.append !== 'function') return
    const selection = payload.modelSelection ?? payload.agent?.model?.current?.()
    const provider = selection?.provider
    const model = selection?.model
    if (typeof provider !== 'string' || provider.length === 0
      || typeof model !== 'string' || model.length === 0) return
    const turn = Number.isSafeInteger(payload.turn) && payload.turn >= 0 ? payload.turn : 1
    const step = Number.isSafeInteger(payload.step) && payload.step >= 0 ? payload.step : 1
    session.append('assistant/message', {
      turn,
      step,
      message: {
        id: randomUUID(),
        role: 'assistant',
        source: { kind: 'model', provider, model },
        content: [{ type: 'text', text: REVIEW_INTERRUPTED_TEXT }],
      },
      stream: [],
    }, { surfaceOp: 'append' })
  } catch {
    // Best-effort user-visible fallback; never fail the no-request path.
  }
}

function goalContinuationText(tokensUsed, tokenBudget, updatePlanEnabled = false) {
  return `<codex_internal_context source="goal">\n${goalContinuationBody(tokensUsed, tokenBudget, updatePlanEnabled)}\n</codex_internal_context>`
}

const GOAL_BUDGET_LIMIT_PATH = fileURLToPath(
  new URL('../assets/gpt-5.5/goals/budget_limit.md', import.meta.url),
)
let goalBudgetLimitTemplate
const GOAL_OBJECTIVE_UPDATED_PATH = fileURLToPath(
  new URL('../assets/gpt-5.5/goals/objective_updated.md', import.meta.url),
)
let goalObjectiveUpdatedTemplate

function goalBudgetLimitText(objective, timeUsedSeconds, tokensUsed, tokenBudget) {
  if (goalBudgetLimitTemplate === undefined) {
    goalBudgetLimitTemplate = readFileSync(GOAL_BUDGET_LIMIT_PATH, 'utf8')
  }
  const escaped = String(objective)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
  const body = goalBudgetLimitTemplate
    .replaceAll('{{ objective }}', () => escaped)
    .replaceAll('{{ time_used_seconds }}', () => String(timeUsedSeconds))
    .replaceAll('{{ tokens_used }}', () => String(tokensUsed))
    .replaceAll('{{ token_budget }}', () => String(tokenBudget))
  return `<codex_internal_context source="goal">\n${body}\n</codex_internal_context>`
}

function goalBudgetNoticePresent(agent, goalId) {
  const events = sessionEventsFor(agent)
  for (const event of events) {
    if (event?.type !== 'user/message') continue
    const source = event.data?.source
    if (source?.kind !== 'codex-goal-budget') continue
    if (source.goalId === undefined || source.goalId === goalId) return true
  }
  return false
}

function goalObjectiveUpdatedText(objective, tokensUsed, tokenBudget) {
  if (goalObjectiveUpdatedTemplate === undefined) {
    goalObjectiveUpdatedTemplate = readFileSync(GOAL_OBJECTIVE_UPDATED_PATH, 'utf8')
  }
  const escaped = String(objective)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
  const budget = tokenBudget === undefined ? 'none' : String(tokenBudget)
  const remaining = tokenBudget === undefined ? 'unknown' : String(Math.max(0, tokenBudget - tokensUsed))
  const body = goalObjectiveUpdatedTemplate
    .replaceAll('{{ objective }}', () => escaped)
    .replaceAll('{{ tokens_used }}', () => String(tokensUsed))
    .replaceAll('{{ token_budget }}', () => budget)
    .replaceAll('{{ remaining_tokens }}', () => remaining)
  return `<codex_internal_context source="goal">\n${body}\n</codex_internal_context>`
}


const SKILL_CATALOG_DESCRIPTION_MAX = 1024

function readCodexSkillEntries(source) {
  if (!Array.isArray(source?.entries)) return undefined
  const entries = []
  for (const entry of source.entries) {
    if (entry === null || typeof entry !== 'object') return undefined
    if (typeof entry.name !== 'string' || entry.name.length === 0) return undefined
    if (typeof entry.description !== 'string') return undefined
    if (entry.filePath !== undefined && typeof entry.filePath !== 'string') return undefined
    if (entry.source !== undefined && typeof entry.source !== 'string') return undefined
    if (entry.unmirrored !== undefined && typeof entry.unmirrored !== 'boolean') return undefined
    entries.push({
      name: entry.name,
      description: entry.description,
      ...(entry.filePath === undefined ? {} : { filePath: entry.filePath }),
      ...(entry.source === undefined ? {} : { source: entry.source }),
      ...(entry.unmirrored === true ? { unmirrored: true } : {}),
    })
  }
  return entries
}

function codexSkillCatalogDigest(entries, incomplete = false, extraDigest = undefined, format = undefined) {
  const canonical = entries
    .map((entry) => JSON.stringify([entry.name, entry.description, entry.filePath ?? null, entry.source ?? null, entry.unmirrored === true]))
    .join('\n')
  const hash = createHash('sha256')
    .update(incomplete ? 'incomplete\n' : '')
  if (typeof format === 'string' && format.length > 0) hash.update(`format:${format}\n`)
  if (typeof extraDigest === 'string' && extraDigest.length > 0) hash.update(`extra:${extraDigest}\n`)
  return hash.update(canonical).digest('hex')
}

function normalizeSkillDescription(value) {
  const normalized = String(value ?? '').replace(/\s+/g, ' ').trim()
  return normalized.length <= SKILL_CATALOG_DESCRIPTION_MAX
    ? normalized
    : `${normalized.slice(0, SKILL_CATALOG_DESCRIPTION_MAX - 3)}...`
}

function skillAnchorCandidates(anchor = process.argv[1]) {
  const anchors = []
  const add = (value) => {
    if (typeof value !== 'string' || value.length === 0) return
    if (!anchors.includes(value)) anchors.push(value)
  }
  add(anchor)
  try {
    if (typeof anchor === 'string' && existsSync(anchor)) add(realpathSync(anchor))
  } catch {
    // Keep the raw anchor path.
  }
  const installDir = process.env.DSH_INSTALL_DIR
  if (typeof installDir === 'string' && installDir.length > 0) {
    add(join(installDir, 'lib', 'bin.js'))
    add(join(installDir, 'package.json'))
    add(join(installDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))
  }
  return anchors
}

// A running Host may have been upgraded in place after its skill providers
// captured package roots under the old installation path. Remap such stale
// `.../node_modules/<package>/...` skill paths to the current host package so
// Codex sessions do not receive dead file paths.
export function remapStaleHostSkillPath(filePath, { anchor = process.argv[1], anchors = undefined } = {}) {
  if (typeof filePath !== 'string' || filePath.length === 0) return undefined
  const match = /^(.*?)[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)[\\/](.+)$/.exec(filePath)
  if (match === null) return undefined
  const packageName = match[2].replaceAll('\\', '/')
  const rest = match[3].replaceAll('\\', '/')
  const candidates = anchors ?? skillAnchorCandidates(anchor)
  for (const candidate of candidates) {
    try {
      const resolved = createRequire(candidate).resolve(`${packageName}/package.json`)
      const mapped = join(dirname(resolved), rest)
      if (existsSync(mapped)) return mapped
    } catch {
      // Try the next host anchor.
    }
  }
  return undefined
}

function existingSkillFile(candidate) {
  if (typeof candidate !== 'string' || candidate.length === 0) return undefined
  if (existsSync(candidate)) return candidate
  return remapStaleHostSkillPath(candidate)
}

function codexSkillFilePath(skill, lookup) {
  if (lookup.host !== undefined) return undefined
  const direct = existingSkillFile(skill.path)
  if (direct !== undefined) return direct
  const base = skill.resourceBase
  if (base?.kind === 'directory' && base.host === undefined && typeof base.path === 'string' && base.path.length > 0) {
    const candidate = existingSkillFile(join(base.path, 'SKILL.md'))
    if (candidate !== undefined) return candidate
  }
  return undefined
}

function makeCodexSkillCatalogMessage(entries, incomplete, update, options = {}) {
  const {
    instructionsText = undefined,
    mcpInstructionsDigest = undefined,
    instructionsDigest = undefined,
    format = undefined,
  } = options
  const lines = entries.length > 0
    ? entries.map((entry) => entry.filePath !== undefined
      ? `- ${entry.name}: (file: ${entry.filePath})`
      : `- ${entry.name}: (package: ${entry.name})`).join('\n')
    : '- (no skills installed)'
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    source: {
      kind: 'codex-skills',
      form: 'catalog',
      entries,
      ...(incomplete ? { incomplete: true } : {}),
      ...(update ? { update: true } : {}),
      ...(typeof format === 'string' && format.length > 0 ? { format } : {}),
      ...(typeof instructionsDigest === 'string' && instructionsDigest.length > 0 ? { instructionsDigest } : {}),
      ...(typeof mcpInstructionsDigest === 'string' && mcpInstructionsDigest.length > 0
        ? { mcpInstructionsDigest }
        : {}),
    },
    content: [{
      type: 'text',
      text: typeof instructionsText === 'string' && instructionsText.length > 0
        ? instructionsText
        : `<codex_skills_catalog>\n${lines}\n</codex_skills_catalog>`,
    }],
  })
}

function escapePromptClosingTag(value, tag) {
  return String(value).replace(new RegExp(`</${tag}\\s*>`, 'gi'), `&lt;/${tag}&gt;`)
}

function sanitizeMcpServerName(server) {
  return String(server).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/</g, '&lt;').replace(/>/g, '&gt;').trim()
}

function stockMcpInstructionsBlock(options = {}, payload = {}) {
  const preset = getPresetTransportConfig() ?? {}
  const raw = options.rawConfig ?? {}
  const mcpTools = raw.mcpTools ?? preset.mcpTools
  if (mcpTools === 'off' || mcpTools === false) return undefined
  let snapshot
  try {
    snapshot = snapshotMcpServerInstructions(mcpStateKeysForAgent(payload?.agent))
  } catch {
    return undefined
  }
  if (snapshot === null || typeof snapshot !== 'object') return undefined
  const entries = Object.entries(snapshot)
    .filter(([server, text]) => typeof server === 'string' && server.length > 0
      && !server.endsWith(':tools')
      && typeof text === 'string' && text.trim().length > 0)
    .sort(([left], [right]) => left.localeCompare(right))
  if (entries.length === 0) return undefined
  const text = `<mcp_server_instructions>\n${entries.map(([server, instructions]) => `### MCP server: ${sanitizeMcpServerName(server)}\n\n${escapePromptClosingTag(instructions.trim(), 'mcp_server_instructions')}`).join('\n\n')}\n</mcp_server_instructions>`
  const digest = createHash('sha256').update(text).digest('hex')
  return { text, digest }
}

const STOCK_SKILLS_CLEARED_TEXT = 'No skills are available in this session.'

function stockRoleSkillsFor(payload) {
  try {
    const session = payload?.agent?.session
    const header = session?.header
    const isSubagent = header?.origin === 'subagent'
      || (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0)
    if (!isSubagent) return undefined
    const settings = spawnedAgentSettings(session?.id)
      ?? spawnedAgentSettings(payload?.agent?.id)
    return settings?.skills
  } catch {
    return undefined
  }
}

function codexSkillsInstructionsForStockProvider(ctx, payload, options, entries, { includeSkills = true } = {}) {
  let suppressedSkills = false
  try {
    const preset = getPresetTransportConfig() ?? {}
    const raw = options.rawConfig ?? {}
    const codexHome = defaultCodexHome(options)
    let cwd = options.cwd
    if (typeof cwd !== 'string' || cwd.length === 0) {
      try {
        const workingDirectory = workingDirectoryServiceFor(ctx)
        const session = payload?.agent?.session
        const hostCwd = workingDirectory?.host?.(session)?.cwd
        const currentCwd = hostCwd ?? workingDirectory?.get?.(session)
        if (typeof currentCwd === 'string' && currentCwd.length > 0) cwd = currentCwd
      } catch {
        // Fall back to the durable session header below.
      }
    }
    if (typeof cwd !== 'string' || cwd.length === 0) {
      cwd = payload?.agent?.session?.header?.cwd
        ?? raw.cwd
    }
    const roleSkills = stockRoleSkillsFor(payload)
    suppressedSkills = roleSkills?.includeInstructions === false
    let base = ''
    if (!suppressedSkills) {
      // includeDshSkills:false excludes DSH-provided entries, but CODEX_HOME
      // host skills remain part of the official Codex skills surface (matching
      // the bridge route's behavior).
      const includeUsage = true
      const skillEntries = includeSkills ? entries : []
      const requirementsLayers = options.requirementsLayers
        ?? raw.requirementsLayers
        ?? preset.requirementsLayers
      const requirementsPath = options.requirementsPath
        ?? raw.requirementsPath
        ?? preset.requirementsPath
      const instructions = buildSkillsInstructions(codexHome, includeUsage, skillEntries, {
        cwd,
        pathlessHostSkills: options.pathlessHostSkills === true
          || raw.pathlessHostSkills === true
          || raw.features?.pathless_host_skills === true
          || preset.pathlessHostSkills === true,
        trustProject: options.hookOptions?.trustProject === true
          || raw.hooksTrustProject === true
          || preset.hooksTrustProject === true,
        ...(requirementsLayers !== undefined ? { requirementsLayers } : {}),
        ...(requirementsPath !== undefined ? { requirementsPath } : {}),
        ...(Array.isArray(roleSkills?.disabledNames) && roleSkills.disabledNames.length > 0
          ? { disabledSkillNames: roleSkills.disabledNames }
          : {}),
        ...(Array.isArray(roleSkills?.disabledPaths) && roleSkills.disabledPaths.length > 0
          ? { disabledSkillPaths: roleSkills.disabledPaths }
          : {}),
        ...(roleSkills?.bundledEnabled === false ? { disableBundledSkills: true } : {}),
        skillReadTool: 'skills__read',
        skillListTool: 'skills__list',
      })
      if (typeof instructions === 'string' && instructions.trim().length > 0) {
        // includeDshSkills:false excludes DSH entries; emit host-only skills
        // instructions only when a CODEX_HOME/project host skill was found.
        if (includeSkills || !instructions.includes('- (no skills installed)')) base = instructions
      }
    }
    const mcp = stockMcpInstructionsBlock(options, payload)
    const combined = [base, mcp?.text].filter((part) => typeof part === 'string' && part.length > 0).join('\n\n')
    const text = combined.length > 0 ? combined : undefined
    return {
      text,
      mcpDigest: mcp?.digest,
      instructionsDigest: text === undefined ? undefined : createHash('sha256').update(text).digest('hex'),
      ...(suppressedSkills ? { suppressedSkills: true } : {}),
    }
  } catch {
    return {
      text: undefined,
      mcpDigest: undefined,
      instructionsDigest: undefined,
      ...(suppressedSkills ? { suppressedSkills: true } : {}),
    }
  }
}

function codexSkillCatalogHistory(agent) {
  try {
    const session = agent?.session
    const events = session?.snapshotEvents?.() ?? []
    const rawVisible = session?.surface?.nodes
    const isCatalogEvent = (event) => event?.type === 'user/message'
      && event.data?.source?.kind === 'codex-skills'
      && readCodexSkillEntries(event.data.source) !== undefined
    let ordered = []
    let published = false
    let surfaceVerified = false
    let legacyNoMarkers = false
    if (Array.isArray(rawVisible)) {
      surfaceVerified = true
      let eventBySeq
      if (typeof session?.eventAt !== 'function') {
        eventBySeq = new Map()
        for (const event of events) {
          if (isCatalogEvent(event) && event.seq !== undefined) eventBySeq.set(event.seq, event)
        }
      }
      for (const seq of rawVisible) {
        const event = typeof session?.eventAt === 'function'
          ? session.eventAt(seq)
          : eventBySeq?.get(seq)
        if (isCatalogEvent(event)) ordered.push(event)
      }
    } else if (rawVisible !== undefined && rawVisible !== null) {
      let visibleNodes
      if (typeof rawVisible.has === 'function') {
        visibleNodes = rawVisible
      } else {
        try {
          visibleNodes = new Set(rawVisible)
        } catch {
          visibleNodes = undefined
        }
      }
      if (visibleNodes !== undefined) {
        surfaceVerified = true
        ordered = events.filter((event) => isCatalogEvent(event)
          && (event.seq === undefined || visibleNodes.has(event.seq)))
      }
    }
    if (!surfaceVerified) {
      // No array/Set-like surface.nodes: replay surfaceOp markers from the log
      // (like the host surface fold) so shadowed catalogs are not mistaken for
      // visible ones. Legacy logs without surface metadata only contribute the
      // newest catalog as an anchor; older entries are never retired unverified.
      const hasSurfaceMarkers = events.some((event) => event?.surfaceOp !== undefined
        || (Array.isArray(event?.sourceEventSeqs) && event.sourceEventSeqs.length > 0))
      if (hasSurfaceMarkers) {
        const visibleSeqs = []
        for (const event of events) {
          const op = event?.surfaceOp
          if (op === 'append') {
            if (typeof event.seq === 'number') visibleSeqs.push(event.seq)
          } else if (op !== undefined && op !== null && typeof op === 'object' && op.op === 'replace') {
            if (typeof event.seq !== 'number') continue
            const start = visibleSeqs.indexOf(op.startSeq)
            const end = visibleSeqs.indexOf(op.endSeq)
            if (start === -1 || end === -1 || start > end) continue
            const shadowed = visibleSeqs.slice(start, end + 1)
            const sources = new Set(Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : [])
            if (!shadowed.every((seq) => sources.has(seq))) continue
            visibleSeqs.splice(start, end - start + 1, event.seq)
          }
        }
        const visibleSet = new Set(visibleSeqs)
        ordered = events.filter((event) => isCatalogEvent(event)
          && typeof event.seq === 'number' && visibleSet.has(event.seq))
      } else {
        legacyNoMarkers = true
        const catalogs = events.filter((event) => isCatalogEvent(event))
        ordered = catalogs.length > 0 ? [catalogs[catalogs.length - 1]] : []
      }
    }
    if (ordered.length > 0) {
      published = true
    } else {
      for (let index = events.length - 1; index >= 0; index -= 1) {
        if (isCatalogEvent(events[index])) {
          published = true
          break
        }
      }
    }
    if (ordered.length === 0) return { published }
    const latest = ordered[ordered.length - 1]
    const entries = readCodexSkillEntries(latest.data.source)
    const digest = codexSkillCatalogDigest(
      entries,
      latest.data.source.incomplete === true,
      latest.data.source.instructionsDigest ?? latest.data.source.mcpInstructionsDigest,
      latest.data.source.format,
    )
    const visibleSeqs = ordered
      .map((event) => event.seq)
      .filter((seq) => typeof seq === 'number')
    return {
      published,
      visibleDigest: digest,
      visibleSeq: latest.seq,
      visibleSeqs: legacyNoMarkers ? visibleSeqs.slice(-1) : visibleSeqs,
    }
  } catch {
    return {}
  }
}

function existingCodexSkillCatalog(messages) {
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.source?.kind !== 'codex-skills') continue
    const entries = readCodexSkillEntries(message.source)
    if (entries !== undefined) {
      return { message, entries, incomplete: message.source.incomplete === true }
    }
  }
  return undefined
}

const RETIRED_CODEX_SKILL_CATALOG_KIND = 'codex-skills-retired'

function makeRetiredCodexSkillCatalogMessage() {
  return deepFreeze({
    id: randomUUID(),
    role: 'developer',
    source: { kind: RETIRED_CODEX_SKILL_CATALOG_KIND, form: 'retired' },
    content: [],
  })
}

function verifiedSurfaceNodes(session) {
  const nodes = session?.surface?.nodes
  return Array.isArray(nodes) ? [...nodes] : undefined
}

function catalogSurfaceOpApplied(session, seq, nodesBefore, appended) {
  const nodes = verifiedSurfaceNodes(session)
  // Hosts without an array surface cannot be re-checked; keep the historical
  // pass-through behavior once append returns without throwing.
  if (nodes === undefined) return true
  if (nodes.includes(seq)) return false
  const appendedSeq = appended?.seq
  if (typeof appendedSeq === 'number') return nodes.includes(appendedSeq)
  return nodes.some((candidate) => !nodesBefore.includes(candidate))
}

function replaceCodexSkillCatalogAt(agent, seq, message) {
  const session = agent?.session
  if (typeof seq !== 'number' || typeof session?.append !== 'function') return false
  const nodesBefore = verifiedSurfaceNodes(session)
  try {
    const appended = session.append('user/message', message, {
      surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
      sourceEventSeqs: [seq],
    })
    return catalogSurfaceOpApplied(session, seq, nodesBefore ?? [], appended)
  } catch {
    return false
  }
}

function retireCodexSkillCatalogAt(agent, seq) {
  const session = agent?.session
  if (typeof seq !== 'number' || typeof session?.append !== 'function') return false
  const nodesBefore = verifiedSurfaceNodes(session)
  try {
    const appended = session.append('developer/message', { message: makeRetiredCodexSkillCatalogMessage() }, {
      surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
      sourceEventSeqs: [seq],
    })
    return catalogSurfaceOpApplied(session, seq, nodesBefore ?? [], appended)
  } catch {
    return false
  }
}

function retireCodexSkillCatalogSeqs(agent, seqs) {
  for (const seq of Array.isArray(seqs) ? seqs : []) {
    retireCodexSkillCatalogAt(agent, seq)
  }
}

function skillsCatalogProviderFor(payload, options = {}) {
  try {
    const provider = resolveAgentProvider(payload?.agent, payload?.modelSelection)
    if (typeof provider === 'string' && provider.length > 0) return provider
  } catch {
    // Fall through to the observable session/request header routes.
  }
  const session = payload?.agent?.session
  try {
    const provider = session?.requestHeader?.()?.config?.provider
    if (typeof provider === 'string' && provider.length > 0) return provider
  } catch {
    // Best effort only.
  }
  const header = session?.header
  try {
    if (typeof header?.provider === 'string' && header.provider.length > 0) return header.provider
    if (typeof header?.config?.provider === 'string' && header.config.provider.length > 0) return header.config.provider
  } catch {
    // Best effort only.
  }
  const configured = options?.rawConfig?.provider ?? options?.provider
  return typeof configured === 'string' && configured.length > 0 ? configured : undefined
}

function isCodexPresetSession(agent) {
  const session = agent?.session
  try {
    const events = session?.snapshotEvents?.() ?? []
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type === 'agent-preset/selected' && typeof event.data?.agentPreset === 'string') {
        return event.data.agentPreset === 'codex'
      }
    }
  } catch {
    // Preset information is best effort on minimal harnesses.
  }
  const header = session?.header
  if (typeof header?.agentPreset === 'string' && header.agentPreset.length > 0) {
    return header.agentPreset === 'codex'
  }
  return false
}

function isBridgeSkillsProvider(provider, ctx) {
  // When no provider is observable (minimal harnesses or custom hosts), keep
  // the legacy DSH-skill catalog behavior. Native/stock providers are
  // observable and must not receive the internal user-role catalog message.
  if (typeof provider !== 'string' || provider.length === 0) return true
  if (provider === 'codex-replica' || provider === 'codex-replica-subscription') return true
  if (provider.startsWith('codex-replica-') || provider.startsWith('codex-replica.')) return true
  try {
    if (isRegisteredBridgeProvider(provider)) return true
  } catch {
    // Fall through to preset binding hints.
  }
  try {
    const providers = ctx?.get?.('llm')?.listProviders?.()
    if (Array.isArray(providers)) {
      const info = providers.find((candidate) => candidate?.id === provider)
      if (typeof info?.name === 'string' && /^Codex Replica\b/.test(info.name)) return true
    }
  } catch {
    // Provider metadata is unavailable in minimal compositions.
  }
  const preset = getPresetTransportConfig() ?? {}
  if (Array.isArray(preset.bridgeProviders) && preset.bridgeProviders.includes(provider)) return true
  if (Array.isArray(preset.bindings)
    && preset.bindings.some((binding) => String(binding?.provider ?? '') === provider)) {
    return true
  }
  return false
}

function getContextService(ctx, name) {
  try {
    const service = ctx?.get?.(name)
    if (service !== undefined) return service
  } catch {
    // Fall through to direct property access.
  }
  try {
    return ctx?.[name]
  } catch {
    return undefined
  }
}

function workingDirectoryServiceFor(ctx) {
  return getContextService(ctx, 'workingDirectory')
}

async function currentCodexSkillsSnapshot(ctx, agent, options = {}) {
  const skillsService = getContextService(ctx, 'skills')
  if (skillsService === undefined || typeof skillsService.snapshot !== 'function') return undefined
  const signal = options.signal
  signal?.throwIfAborted?.()
  let lookup
  try {
    const workingDirectory = workingDirectoryServiceFor(ctx)
    const host = typeof workingDirectory?.host === 'function' ? workingDirectory.host(agent.session) : undefined
    const baseLookup = host === undefined
      ? { cwd: await workingDirectory.ensure(agent, signal), signal, scope: agent }
      : { cwd: host.cwd, host: host.id, signal, scope: agent }
    lookup = withSkillHostLookup(ctx, agent?.session, baseLookup)
  } catch {
    return undefined
  }
  let snapshot
  try {
    snapshot = await skillsService.snapshot(lookup)
  } catch {
    return undefined
  }
  if (snapshot === null || typeof snapshot !== 'object' || !Array.isArray(snapshot.skills)) return undefined
  const incomplete = snapshot.complete === false
  const basicEntries = snapshot.skills
    .filter((skill) => skill?.invocation?.modelInvocable !== false)
    .filter((skill) => skillUsableOnLookupHost(ctx, agent?.session, lookup, skill))
    .map((skill) => {
      const filePath = codexSkillFilePath(skill, lookup)
      return {
        name: skill.name,
        description: normalizeSkillDescription(skill.description),
        ...(filePath === undefined ? {} : { filePath }),
        ...(typeof skill.source === 'string' && skill.source.length > 0 ? { source: skill.source } : {}),
        rawSkill: skill,
      }
    })
    .filter((entry) => typeof entry.name === 'string' && entry.name.length > 0)
  const withContent = await Promise.all(basicEntries.map(async (entry) => {
    if (entry.filePath !== undefined) return entry
    let content = typeof entry.rawSkill?.content === 'string' ? entry.rawSkill.content : undefined
    if (content === undefined && typeof skillsService.get === 'function') {
      try {
        const definition = await skillsService.get(entry.name, lookup)
        if (typeof definition?.content === 'string') content = definition.content
      } catch {
        // Fall through to the pathless skills-tool fallback.
      }
    }
    return content === undefined ? entry : { ...entry, content }
  }))
  const mirrored = mirrorDshSkills(defaultCodexHome(options), withContent)
  const entries = mirrored
    .map((entry) => ({
      name: entry.name,
      description: entry.description,
      ...(typeof entry.filePath === 'string' && entry.filePath.length > 0 ? { filePath: entry.filePath } : {}),
      ...(typeof entry.source === 'string' && entry.source.length > 0 ? { source: entry.source } : {}),
      ...(entry.unmirrored === true && (typeof entry.filePath !== 'string' || entry.filePath.length === 0)
        ? { unmirrored: true }
        : {}),
    }))
    .filter((entry) => typeof entry.name === 'string' && entry.name.length > 0)
    .sort((left, right) => left.name.localeCompare(right.name))
  return {
    entries,
    incomplete,
    digest: codexSkillCatalogDigest(entries, incomplete),
  }
}

async function injectCodexSkills(ctx, payload, messages, options = {}) {
  const provider = skillsCatalogProviderFor(payload, options)
  const codexPreset = isCodexPresetSession(payload.agent)
  const bridgeProvider = isBridgeSkillsProvider(provider, ctx)
  if (!bridgeProvider && !codexPreset) {
    // Non-Codex presets keep DSH's own skills mechanism; the internal
    // codex-skills catalog is only for Codex preset sessions (whatever model
    // provider they select) and bridge providers.
    return messages.filter((message) => message?.source?.kind !== 'codex-skills')
  }
  const stockProvider = !bridgeProvider && codexPreset
  const preset = getPresetTransportConfig() ?? {}
  const includeSkills = options.includeDshSkills !== false
    && !(options.includeDshSkills === undefined && preset.includeDshSkills === false)
  if (!includeSkills && !stockProvider) return messages
  let entries = []
  let incomplete = false
  if (includeSkills) {
    const snapshot = await currentCodexSkillsSnapshot(ctx, payload.agent, { ...options, signal: payload.signal })
    if (snapshot === undefined) {
      if (!stockProvider) return messages
    } else {
      entries = snapshot.entries
      incomplete = snapshot.incomplete
    }
  }
  const existing = existingCodexSkillCatalog(messages)
  const stockInstructions = stockProvider
    ? codexSkillsInstructionsForStockProvider(ctx, payload, options, entries, { includeSkills })
    : undefined
  if (stockProvider && stockInstructions?.suppressedSkills === true) entries = []
  const hasStockText = typeof stockInstructions?.text === 'string' && stockInstructions.text.length > 0
  const format = stockProvider ? 'instructions' : undefined
  const stockCleared = stockProvider && !hasStockText && entries.length === 0 && !incomplete
  const clearedDigest = stockCleared
    ? createHash('sha256').update(STOCK_SKILLS_CLEARED_TEXT).digest('hex')
    : undefined
  const effectiveDigest = codexSkillCatalogDigest(
    entries,
    incomplete,
    stockInstructions?.instructionsDigest ?? clearedDigest,
    format,
  )
  const history = codexSkillCatalogHistory(payload.agent)
  const visibleSeqs = Array.isArray(history.visibleSeqs) ? history.visibleSeqs : []
  const visibleSeq = typeof history.visibleSeq === 'number' ? history.visibleSeq : undefined
  const canWriteSession = typeof payload?.agent?.session?.append === 'function'
  const olderVisibleSeqs = visibleSeq === undefined
    ? []
    : visibleSeqs.filter((seq) => seq !== visibleSeq)
  const retireOlderVisible = () => retireCodexSkillCatalogSeqs(payload.agent, olderVisibleSeqs)
  const removeExisting = () => messages.filter((message) => message.id !== existing.message.id)
  if (history.visibleDigest === effectiveDigest) {
    retireOlderVisible()
    return existing === undefined ? messages : removeExisting()
  }
  if (existing !== undefined
    && codexSkillCatalogDigest(
      existing.entries,
      existing.incomplete,
      existing.message?.source?.instructionsDigest ?? existing.message?.source?.mcpInstructionsDigest,
      existing.message?.source?.format,
    ) === effectiveDigest) {
    retireOlderVisible()
    if (visibleSeq !== undefined && canWriteSession) {
      // The session already has a visible (stale) catalog. Reconcile it in the
      // session instead of returning `existing`, which the host would append
      // next to the stale visible catalog.
      if (replaceCodexSkillCatalogAt(payload.agent, visibleSeq, existing.message)) return removeExisting()
      if (retireCodexSkillCatalogAt(payload.agent, visibleSeq)) return messages
      return removeExisting()
    }
    return messages
  }
  if (!history.published && entries.length === 0 && !incomplete && !hasStockText) {
    return existing === undefined ? messages : removeExisting()
  }
  const catalog = makeCodexSkillCatalogMessage(entries, incomplete, history.published === true, {
    instructionsText: stockCleared ? STOCK_SKILLS_CLEARED_TEXT : stockInstructions?.text,
    mcpInstructionsDigest: stockCleared ? undefined : stockInstructions?.mcpDigest,
    instructionsDigest: stockCleared ? clearedDigest : stockInstructions?.instructionsDigest,
    format,
  })
  if (existing === undefined) {
    if (visibleSeq !== undefined && canWriteSession) {
      // Shadow older duplicates first and replace the newest visible catalog
      // last so both the event log and the surface keep the fresh catalog as
      // the newest one. Both bridge and stock providers replace in place so
      // repeated skill changes cannot accumulate stale catalogs.
      retireOlderVisible()
      if (replaceCodexSkillCatalogAt(payload.agent, visibleSeq, catalog)) return messages
      // Replacement was rejected or did not take effect. Retire the old
      // visible catalog before falling back to a normal append; never append
      // a second visible catalog beside it.
      if (retireCodexSkillCatalogAt(payload.agent, visibleSeq)) return [...messages, catalog]
      return messages
    }
    return [...messages, catalog]
  }
  retireOlderVisible()
  if (visibleSeq !== undefined && canWriteSession) {
    // `existing` is not yet on the session surface. Reconcile the visible
    // session catalog rather than returning another catalog message that the
    // host would append alongside it.
    if (replaceCodexSkillCatalogAt(payload.agent, visibleSeq, catalog)) return removeExisting()
    if (retireCodexSkillCatalogAt(payload.agent, visibleSeq)) {
      return messages.map((message) => (message.id === existing.message.id ? catalog : message))
    }
    return removeExisting()
  }
  return stockCleared
    ? removeExisting()
    : messages.map((message) => (message.id === existing.message.id ? catalog : message))
}

function eventMessageSourceKind(event) {
  return event?.data?.source?.kind ?? event?.data?.message?.source?.kind
}

/**
 * Whether the visible surface already contains a codex-context message after
 * its newest compaction checkpoint.
 */
export function sessionHasPostCompactionContext(agent) {
  const session = agent?.session
  if (session === undefined) return false
  try {
    const nodes = session.surface?.nodes
    if (Array.isArray(nodes) && typeof session.eventAt === 'function') {
      let checkpointIndex = -1
      for (let index = nodes.length - 1; index >= 0; index -= 1) {
        const event = session.eventAt(nodes[index])
        if (event?.type === 'user/message' && eventMessageSourceKind(event) === 'compact-checkpoint') {
          checkpointIndex = index
          break
        }
      }
      if (checkpointIndex !== -1) {
        for (let index = checkpointIndex + 1; index < nodes.length; index += 1) {
          const event = session.eventAt(nodes[index])
          if (event?.type === 'user/message' && eventMessageSourceKind(event) === 'codex-context') return true
        }
        return false
      }
    }
  } catch {
    // Fall through to the durable event log.
  }
  try {
    const events = session.snapshotEvents?.() ?? []
    let lastCheckpoint = -1
    let lastContext = -1
    for (let index = 0; index < events.length; index += 1) {
      const event = events[index]
      if (event?.type !== 'user/message') continue
      const kind = eventMessageSourceKind(event)
      if (kind === 'compact-checkpoint') lastCheckpoint = index
      if (kind === 'codex-context') lastContext = index
    }
    return lastCheckpoint !== -1 && lastContext > lastCheckpoint
  } catch {
    return false
  }
}

/**
 * Build the canonical Codex initial context (AGENTS.md + environment) and its
 * baseline fingerprint/snapshot for post-compaction persistence.
 */
export async function buildPostCompactionInitialContext(agent, ctx, options = {}) {
  let cwd = typeof options.cwd === 'string' && options.cwd.length > 0 ? options.cwd : undefined
  if (cwd === undefined) {
    const workingDirectory = workingDirectoryServiceFor(ctx)
    try {
      if (typeof workingDirectory?.ensure === 'function') {
        const ensured = await workingDirectory.ensure(agent, options.signal)
        if (typeof ensured === 'string' && ensured.length > 0) cwd = ensured
      }
    } catch {
      cwd = undefined
    }
  }
  if (cwd === undefined) {
    const headerCwd = agent?.session?.header?.cwd
    cwd = typeof headerCwd === 'string' && headerCwd.length > 0 ? headerCwd : process.cwd()
  }
  const policy = options.policy ?? resolvePolicy(ctx, agent?.session, cwd)
  const environmentTimezone = typeof options.environmentTimezone === 'string' && options.environmentTimezone.length > 0
    ? options.environmentTimezone
    : await resolveEnvironmentTimezoneForReset(agent, ctx, options)
  const catalogOptions = catalogOptionsForStep(agent, options.modelSelection, options)
  const subagents = subagentEnvironmentLinesFor(agent, catalogOptions)
  const noEnvironment = agentLacksEnvironment(agent)
  const agentsOptions = contextAgentsOptions(options)
  return {
    cwd,
    policy,
    environmentTimezone,
    catalogOptions,
    subagents,
    noEnvironment,
    agentsOptions,
    message: makeCodexContextMessage(cwd, policy, environmentTimezone, subagents, noEnvironment, agentsOptions),
    fingerprint: contextFingerprint(cwd, policy, environmentTimezone, noEnvironment, agentsOptions),
    snapshot: contextSnapshot(cwd, policy, environmentTimezone, subagents, noEnvironment, agentsOptions),
  }
}

/**
 * Build a fresh codex-skills catalog message for a compaction/reset surface.
 * Returns undefined when the provider is not a bridge, the skills service is
 * unavailable, the same catalog is already visible (unless ignoreVisible), or
 * no catalog has ever been published and no skills exist.
 */
export async function buildCompactedCodexSkillsCatalog(agent, ctx, options = {}, settings = {}) {
  const provider = skillsCatalogProviderFor({ agent }, options)
  const bridgeProvider = isBridgeSkillsProvider(provider, ctx)
  const codexPreset = isCodexPresetSession(agent)
  if (!bridgeProvider && !codexPreset) return undefined
  const stockProvider = !bridgeProvider && codexPreset
  const preset = getPresetTransportConfig() ?? {}
  const includeSkills = options.includeDshSkills !== false
    && !(options.includeDshSkills === undefined && preset.includeDshSkills === false)
  if (!includeSkills && !stockProvider) return undefined
  let entries = []
  let incomplete = false
  if (includeSkills) {
    const snapshot = await currentCodexSkillsSnapshot(ctx, agent, options)
    if (snapshot === undefined) {
      if (!stockProvider) return undefined
    } else {
      entries = snapshot.entries
      incomplete = snapshot.incomplete
    }
  }
  const stockInstructions = stockProvider
    ? codexSkillsInstructionsForStockProvider(ctx, { agent }, options, entries, { includeSkills })
    : undefined
  if (stockProvider && stockInstructions?.suppressedSkills === true) entries = []
  const hasStockText = typeof stockInstructions?.text === 'string' && stockInstructions.text.length > 0
  if (stockProvider && !hasStockText && entries.length === 0 && !incomplete) return undefined
  const format = stockProvider ? 'instructions' : undefined
  const effectiveDigest = codexSkillCatalogDigest(entries, incomplete, stockInstructions?.instructionsDigest, format)
  const history = codexSkillCatalogHistory(agent)
  if (settings.ignoreVisible !== true && history.visibleDigest === effectiveDigest) return undefined
  if (!history.published && entries.length === 0 && !incomplete && !hasStockText) return undefined
  return makeCodexSkillCatalogMessage(entries, incomplete, history.published === true, {
    instructionsText: stockInstructions?.text,
    mcpInstructionsDigest: stockInstructions?.mcpDigest,
    instructionsDigest: stockInstructions?.instructionsDigest,
    format,
  })
}

/**
 * Synchronize the pre-step world-state baseline after a compaction or
 * token-budget reset persists a fresh codex-context snapshot.
 */
export function syncContextBaseline(
  sessionId,
  cwd,
  policy,
  environmentTimezone,
  noEnvironment = false,
  agentsOptions = {},
  subagents = undefined,
) {
  const fingerprint = contextFingerprint(cwd, policy, environmentTimezone, noEnvironment, agentsOptions)
  const snapshot = contextSnapshot(cwd, policy, environmentTimezone, subagents, noEnvironment, agentsOptions)
  const entries = contextBaselineStates.get(String(sessionId ?? ''))
  if (entries !== undefined) {
    for (const [state, agentKey] of entries) {
      state.fingerprints?.set(agentKey, fingerprint)
      state.snapshots?.set(agentKey, snapshot)
      state.startInjected?.add(agentKey)
    }
  } else {
    // A reset/compaction can run before this process has seen a pre-step for
    // the session (for example a manual reset immediately after resume).
    for (const state of registeredContextStates) {
      state.fingerprints?.set(String(sessionId ?? ''), fingerprint)
      state.snapshots?.set(String(sessionId ?? ''), snapshot)
      state.startInjected?.add(String(sessionId ?? ''))
    }
  }
  return { fingerprint, snapshot }
}

/**
 * Persist the atomic post-compaction window prefix: initial codex-context,
 * visible codex-skills catalog, synchronized baseline, and SessionStart
 * compact hook context. Ordering in the surface is context -> skills -> hook;
 * the transport emits context/carryover/summary before later messages.
 */
export async function persistPostCompactionContext(agent, ctx, options = {}) {
  const session = agent?.session
  if (session === undefined) return undefined
  const bundle = options.bundle ?? await buildPostCompactionInitialContext(agent, ctx, options)
  let contextMessage
  if (options.includeContext !== false && !sessionHasPostCompactionContext(agent)) {
    if (typeof session.append === 'function') {
      session.append('user/message', bundle.message, { surfaceOp: 'append' })
      contextMessage = bundle.message
    }
  }
  let skillsMessage
  if (options.includeSkills !== false) {
    skillsMessage = await buildCompactedCodexSkillsCatalog(agent, ctx, options)
    if (skillsMessage !== undefined && typeof session.append === 'function') {
      session.append('user/message', skillsMessage, { surfaceOp: 'append' })
    }
  }
  syncContextBaseline(
    String(session.id ?? agent.id ?? ''),
    bundle.cwd,
    bundle.policy,
    bundle.environmentTimezone,
    bundle.noEnvironment,
    bundle.agentsOptions,
    bundle.subagents,
  )
  if (options.postCompactionStep === true) markPostCompactionStep(agent)
  const hookMessage = await runCompactSessionStartHook(agent, ctx, options.hookOptions ?? options)
  return { bundle, contextMessage, skillsMessage, hookMessage }
}

function currentModelForAgent(agent, modelSelection) {
  if (typeof modelSelection?.model === 'string' && modelSelection.model.length > 0) return modelSelection.model
  try {
    const headerModel = agent?.session?.requestHeader?.()?.config?.model
    if (typeof headerModel === 'string' && headerModel.length > 0) return headerModel
  } catch {
    // Fall through to the agent model selection.
  }
  try {
    const selected = agent?.model?.current?.()?.model
    if (typeof selected === 'string' && selected.length > 0) return selected
  } catch {
    // No model selection available.
  }
  return undefined
}

function contextCatalogOptions(options = {}) {
  const preset = getPresetTransportConfig() ?? {}
  const raw = options.rawConfig ?? {}
  const out = {}
  const codexHome = options.codexHome ?? raw.codexHome ?? preset.codexHome
  if (typeof codexHome === 'string' && codexHome.length > 0) out.codexHome = codexHome
  const explicitCatalogJson = raw.modelCatalogJson ?? options.modelCatalogJson
  const catalogPath = raw.catalogPath ?? options.catalogPath ?? preset.catalogPath
  const modelCatalogJson = explicitCatalogJson
    ?? (catalogPath === undefined ? preset.modelCatalogJson : undefined)
  if (modelCatalogJson !== undefined) out.modelCatalogJson = modelCatalogJson
  if (catalogPath !== undefined) out.catalogPath = catalogPath
  const codexProfile = raw.codexProfile ?? options.codexProfile ?? preset.codexProfile
  if (typeof codexProfile === 'string' && codexProfile.length > 0) out.codexProfile = codexProfile
  const env = raw.env ?? options.env ?? preset.env
  if (env !== undefined) out.env = env
  return out
}

function contextAgentsCodexHome(options = {}) {
  const preset = getPresetTransportConfig() ?? {}
  const raw = options.rawConfig ?? {}
  const codexHome = options.codexHome ?? raw.codexHome ?? preset.codexHome
  return typeof codexHome === 'string' && codexHome.length > 0 ? codexHome : undefined
}

function contextAgentsOptions(options = {}) {
  const codexHome = contextAgentsCodexHome(options)
  return codexHome === undefined ? {} : { codexHome }
}

function freshCatalogOptions(options = {}) {
  const snapshot = snapshotModelCatalog(options)
  return { ...options, modelCatalogJson: snapshot }
}

// Pre-step model-facing profile resolution follows the selected provider route
// and the transport's catalog precedence. The fresh snapshot keeps the switch
// block and the adapter request on the same catalog even when a file is
// rewritten with the same size and mtime. Binding home/env values stay local
// to catalog resolution; agents/workspace config uses the preset options.
function catalogOptionsForStep(agent, modelSelection, options = {}) {
  let provider
  try {
    provider = resolveAgentProvider(agent, modelSelection)
  } catch {
    provider = undefined
  }
  const binding = provider === undefined ? undefined : getBridgeCatalogOptions(provider)
  if (binding !== undefined) {
    return freshCatalogOptions(effectiveCatalogOptions(binding))
  }
  return freshCatalogOptions(contextCatalogOptions(options))
}

function formatPersistentDeadline(ms) {
  const date = new Date(ms)
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} `
    + `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} UTC`
}

function persistentTurnKeyFor(agent, payload) {
  if (payload?.turn !== undefined && payload?.turn !== null) return String(payload.turn)
  try {
    const events = agent?.session?.snapshotEvents?.() ?? []
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type === 'turn/start' && event?.data?.turn !== undefined) return String(event.data.turn)
    }
  } catch {
    // Best effort only.
  }
  return '1'
}

function persistentTurnStartMsFor(agent, payload) {
  const explicit = payload?.turnStartedAt ?? payload?.turnStartTime
  if (Number.isFinite(explicit)) return Number(explicit)
  try {
    const events = agent?.session?.snapshotEvents?.() ?? []
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type !== 'turn/start') continue
      if (payload?.turn !== undefined
        && event?.data?.turn !== undefined
        && Number(event.data.turn) !== Number(payload.turn)) continue
      if (Number.isFinite(Number(event.time))) return Number(event.time)
    }
  } catch {
    // Fall back to the current clock when events carry no timing.
  }
  return Date.now()
}

function persistentTurnAnchorMsFor(agent, payload, intervalSeconds, nowMs) {
  let anchor = persistentTurnStartMsFor(agent, payload)
  if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) return anchor
  const intervalMs = intervalSeconds * 1000
  try {
    const events = agent?.session?.snapshotEvents?.() ?? []
    for (const event of events) {
      if (event?.type !== 'step/start') continue
      if (payload?.turn !== undefined
        && event?.data?.turn !== undefined
        && Number(event.data.turn) !== Number(payload.turn)) continue
      const time = Number(event.time)
      if (Number.isFinite(time) && time - anchor >= intervalMs) anchor = time
    }
  } catch {
    // Keep the turn-start anchor when session history is unavailable.
  }
  if (Number.isFinite(nowMs) && nowMs - anchor >= intervalMs) anchor = nowMs
  return anchor
}

function persistentStateForStep(agent, payload, model, effort, catalogOptions) {
  if (effort !== 'persistent' || typeof model !== 'string' || model.length === 0) {
    return { active: false }
  }
  let instructionsText = ''
  try {
    instructionsText = renderPersistentModeInstructions(model, { ...catalogOptions })
  } catch {
    instructionsText = ''
  }
  const modeText = typeof instructionsText === 'string' && instructionsText.length > 0
    ? `<persistent_mode>\n${instructionsText}\n</persistent_mode>`
    : undefined
  let budget
  try {
      const budgetProfile = persistentTurnBudgetForModel(model, { ...catalogOptions })
      if (budgetProfile !== null) {
        const nowMs = Number.isFinite(Number(payload?.now)) ? Number(payload.now) : Date.now()
        const anchorMs = persistentTurnAnchorMsFor(
          agent,
          payload,
          budgetProfile.refreshIntervalSeconds,
          nowMs,
        )
        const deadlineMs = anchorMs + budgetProfile.budgetSeconds * 1000
      const deadline = formatPersistentDeadline(deadlineMs)
      const rendered = renderPersistentTurnBudget(model, deadline, { ...catalogOptions })
      if (rendered !== null) {
        budget = {
          turnKey: persistentTurnKeyFor(agent, payload),
          instructions: rendered.instructions,
          deadlineMessage: rendered.deadlineMessage,
          text: `<developer_instructions>${rendered.instructions}</developer_instructions>\n\n${rendered.deadlineMessage}`,
        }
      }
    }
  } catch {
    budget = undefined
  }
  return {
    active: true,
    instructionsText: typeof instructionsText === 'string' ? instructionsText : undefined,
    modeText,
    ...(budget === undefined ? {} : { budget }),
  }
}

function persistentUpdateBlocks(previous, current, { forceFull = false } = {}) {
  const blocks = []
  if (forceFull && current.active) {
    if (current.modeText !== undefined) blocks.push(current.modeText)
    if (current.budget !== undefined) blocks.push(current.budget.text)
    return blocks
  }
  if (current.modeText !== undefined) {
    if (previous?.modeText === undefined) {
      blocks.push(current.modeText)
    } else if (previous.modeText !== current.modeText) {
      blocks.push(
        `<persistent_mode>\n${PERSISTENT_MODE_REPLACEMENT_NOTICE}\n\n${current.instructionsText}\n</persistent_mode>`,
      )
    }
  } else if (previous?.modeText !== undefined) {
    blocks.push(`<persistent_mode>\n${PERSISTENT_MODE_REMOVAL_NOTICE}\n</persistent_mode>`)
  }
  if (current.budget !== undefined) {
    if (previous?.budget === undefined) {
      blocks.push(current.budget.text)
    } else if (previous.budget.turnKey === current.budget.turnKey
      && previous.budget.instructions === current.budget.instructions) {
      if (previous.budget.deadlineMessage !== current.budget.deadlineMessage) {
        blocks.push(
          `<developer_instructions>${current.budget.deadlineMessage} This replaces the previous task deadline.</developer_instructions>`,
        )
      }
    } else {
      blocks.push(current.budget.text)
    }
  } else if (previous?.budget !== undefined) {
    blocks.push(PERSISTENT_BUDGET_REMOVAL_NOTICE)
  }
  return blocks
}

function makeTokenBudgetContextMessage(agent, config, windowNumber, options = {}) {
  const sessionId = sessionIdFor(agent)
  const ids = contextWindowIdsFor(sessionId, windowNumber)
  const toolOutput = config?.contextWindowAsToolOutput === true
  const blocks = renderContextWindowBlocks({
    agentPath: options.agentPath ?? '/root',
    ...ids,
    contextWindowAsToolOutput: toolOutput,
  })
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: blocks.map((text) => ({ type: 'text', text })),
    source: {
      kind: 'codex-token-budget',
      form: toolOutput ? 'tool-output' : 'developer',
      windowNumber,
    },
  })
}

function makeTokenBudgetNoticeMessage(kind, text) {
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind, form: 'notice' },
  })
}

function tokenBudgetHooksEnabled(hookOptions) {
  return hookOptions?.enabled !== false
}

function hookStopReason(outcome) {
  if (outcome === undefined) return undefined
  if (outcome.stop || outcome.decision === 'deny') {
    return outcome.reason ?? 'compaction hook stopped compaction'
  }
  return undefined
}

/**
 * Codex token-budget compaction: install a fresh context window without a
 * model summarization request, while preserving the compaction lifecycle and
 * PreCompact/PostCompact hooks.
 * @param {any} agent
 * @param {any} ctx
 * @param {{ trigger?: 'auto'|'manual', sourceCommandId?: string, signal?: AbortSignal, tokenBudget?: any, hookOptions?: any, model?: string, agentPath?: string, flush?: boolean }} [options]
 */
export async function performTokenBudgetReset(agent, ctx, options = {}) {
  const session = agent?.session
  if (session === undefined) return undefined
  const model = options.model ?? currentModelForAgent(agent, options.modelSelection)
  const explicitStepModel = typeof options.modelSelection?.model === 'string' && options.modelSelection.model.length > 0
    ? options.modelSelection.model
    : undefined
  const catalogOptions = options.catalogOptions
    ?? catalogOptionsForStep(agent, options.modelSelection, options)
  const tokenBudget = options.tokenBudget
    ?? resolveTokenBudgetForModel(model, {
      config: options.rawConfig ?? getTokenBudgetRuntimeRawConfig(),
      catalogOptions,
    })
    ?? getTokenBudgetRuntimeConfig()
  if (tokenBudget === undefined) return undefined
  const trigger = options.trigger === 'manual' ? 'manual' : 'auto'
  const sessionId = sessionIdFor(agent)
  const events = sessionEventsFor(agent)
  const windowNumber = completedWindowCount(events) + 1
  const policy = getTokenBudgetRuntimePolicy()
  const profile = resolveModelCompactionProfile(model, policy, catalogOptions)
  const contextEnabled = tokenBudgetContextAvailable(profile)
  let cwd
  try {
    cwd = await ctx?.workingDirectory?.ensure?.(agent, options.signal)
  } catch {
    cwd = undefined
  }
  if (typeof cwd !== 'string' || cwd.length === 0) {
    const headerCwd = agent?.session?.header?.cwd
    cwd = typeof headerCwd === 'string' && headerCwd.length > 0 ? headerCwd : process.cwd()
  }
  const resolvedPolicy = resolvePolicy(ctx, session, cwd)
  const hookOptions = options.hookOptions ?? {}
  const shadowRequirements = tokenBudgetHooksEnabled(hookOptions)
    ? shadowRequirementsSnapshot(
        {
          ...hookOptions,
          ...(options.modelSelection === undefined ? {} : { modelSelection: options.modelSelection }),
        },
        ctx,
        agent,
      )
    : undefined
  const compactionHookOptions = {
    ...hookOptions,
    ...(shadowRequirements === undefined ? {} : { shadowRequirements }),
    ...(explicitStepModel === undefined ? {} : { stepModel: explicitStepModel }),
    ctx,
    cwd,
  }
  if (tokenBudgetHooksEnabled(hookOptions)) {
    const pre = await runCompactionHook(agent, 'PreCompact', trigger, {
      ...compactionHookOptions,
      signal: options.signal,
    })
    const preStop = hookStopReason(pre)
    if (preStop !== undefined) throw new Error(preStop)
  }
  const environmentTimezone = options.environmentTimezone
    ?? await resolveEnvironmentTimezoneForReset(agent, ctx, options)
  const bundle = await buildPostCompactionInitialContext(agent, ctx, {
    ...options,
    cwd,
    policy: resolvedPolicy,
    environmentTimezone,
  })
  const fresh = []
  if (contextEnabled) {
    fresh.push(makeTokenBudgetContextMessage(agent, tokenBudget, windowNumber, { agentPath: options.agentPath }))
  }
  fresh.push(bundle.message)
  const skillsMessage = await buildCompactedCodexSkillsCatalog(agent, ctx, options, { ignoreVisible: true })
  if (skillsMessage !== undefined) fresh.push(skillsMessage)
  const compactionId = randomUUID()
  markCompactionHooksHandled(compactionId)
  const lifecycle = {
    compactionId,
    ...(options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId }),
  }
  const startEvent = session.append('compaction/start', lifecycle)
  let shadowedSeqs = []
  let closed = false
  try {
    const nodes = session.surface?.nodes
    if (Array.isArray(nodes) && nodes.length > 0) {
      let firstIdx = 0
      try {
        if (session.eventAt?.(nodes[0])?.type === 'system/message') firstIdx = 1
      } catch {
        firstIdx = 0
      }
      shadowedSeqs = nodes.slice(firstIdx)
    }
    if (shadowedSeqs.length > 0 && fresh.length > 0) {
      const [first, ...rest] = fresh
      session.append('user/message', first, {
        surfaceOp: { op: 'replace', startSeq: shadowedSeqs[0], endSeq: shadowedSeqs[shadowedSeqs.length - 1] },
        sourceEventSeqs: [startEvent.seq, ...shadowedSeqs],
      })
      for (const message of rest) session.append('user/message', message, { surfaceOp: 'append' })
    } else {
      for (const message of fresh) session.append('user/message', message, { surfaceOp: 'append' })
    }
    const endEvent = session.append('compaction/end', lifecycle)
    closed = true
    queueSessionStartSource(sessionId, 'compact')
    // Codex's compaction order is PreCompact -> PostCompact ->
    // SessionStart(source=compact). Run PostCompact before persisting the
    // post-compaction context (which triggers SessionStart(compact)).
    if (tokenBudgetHooksEnabled(hookOptions)) {
      let post
      try {
        post = await runCompactionHook(agent, 'PostCompact', trigger, {
          ...compactionHookOptions,
          signal: options.signal,
        })
      } catch (error) {
        discardQueuedSessionStartSource(sessionId, 'compact')
        throw error
      }
      const postStop = hookStopReason(post)
      if (postStop !== undefined) {
        discardQueuedSessionStartSource(sessionId, 'compact')
        throw new Error(postStop)
      }
    }
    await persistPostCompactionContext(agent, ctx, {
      ...options,
      bundle,
      includeContext: false,
      includeSkills: false,
      hookOptions,
    })
    // The reset replaced the model-visible window; force the admitting
    // pre-step to re-emit persistent world state without re-injecting
    // codex-context. An auto reset inside a pre-step is consumed by that same
    // step; a direct/manual reset applies on the next pre-step.
    markPersistentRefreshStep(agent)
    if (options.flush === true) {
      try {
        const sessions = ctx?.get?.('sessions')
        if (typeof sessions?.flush === 'function') await sessions.flush(session)
      } catch {
        // Persistence checkpoint is best effort in the bundle.
      }
    }
    resetTokenBudgetWindowClaims(sessionId, windowNumber)
    return {
      compactionId,
      ...(options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId }),
      startSeq: startEvent.seq,
      summarySeq: endEvent.seq,
      endSeq: endEvent.seq,
      shadowedSeqs: [...shadowedSeqs],
      shadowedTokenCount: 0,
      ...(shadowedSeqs.length > 0
        ? { shadowedRange: { start: shadowedSeqs[0], end: shadowedSeqs[shadowedSeqs.length - 1] } }
        : {}),
      cwd,
      policy: resolvedPolicy,
      windowNumber,
    }
  } catch (error) {
    if (!closed) {
      try {
        session.append('compaction/end', { ...lifecycle, error: String(error?.message ?? error) })
      } catch {
        // Best-effort close; preserve the original failure.
      }
    }
    throw error
  }
}

/**
 * Register the Codex context pre-step listener.
 * @param {any} ctx plugin context
 * @param {{startInjected?: Set<string>}} [state]
 */
export function registerContext(ctx, state = {
  startInjected: new Set(),
  modes: new Map(),
  lastModes: new Map(),
  fingerprints: new Map(),
  snapshots: new Map(),
  goalObjectives: new Map(),
}, options = {}) {
  registeredContextStates.add(state)
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind === 'reject') return decision

    // Drop DSH-internal injections (repeat-tool-reminder, etc.) so only real
    // user messages and Codex's own durable context reach the model.
    let messages = decision.messages.filter((message) => {
      const kind = message?.source?.kind
      return ALLOWED_MESSAGE_SOURCES.has(kind) || isAllowedPluginRuntimeContext(message)
    })

    // Some DSH adapters (notably the SDK JSON-RPC server) only dispatch
    // first-party command identities and pass custom `/codex-*` lines through
    // as prompts. Recognize them here so the replica behaves the same on every
    // surface, and keep them out of the model-visible history.
    const agentKey = String(payload.agent.id)
    const baselineSessionKey = String(payload.agent?.session?.id ?? payload.agent?.id ?? '')
    registerContextBaselineState(agentKey, agentKey, state)
    if (baselineSessionKey.length > 0) {
      registerContextBaselineState(baselineSessionKey, agentKey, state)
    }
    const environmentTimezone = await configuredEnvironmentTimezoneFor(ctx, payload, options)
    const modelCatalogOptions = catalogOptionsForStep(payload.agent, payload.modelSelection, options)
    const subagents = subagentEnvironmentLinesFor(payload.agent, modelCatalogOptions)
    const noEnvironment = agentLacksEnvironment(payload.agent)
    const agentsOptions = contextAgentsOptions(options)
    const reviewModelSetting = getConfiguredReviewModel(
      resolveAgentProvider(payload.agent, payload.modelSelection),
    )
    const reviewModelEmpty = isEmptyReviewModel(reviewModelSetting)
    let reviewInterrupted = false
    try {
      const events = payload.agent?.session?.snapshotEvents?.() ?? []
      if (events.some((event) => event?.type === 'user/message' && event?.data?.source?.kind === 'compact-checkpoint')) {
        ensureCompactionCarryover(String(payload.agent?.session?.id ?? payload.agent?.id ?? ''), events)
      }
    } catch {
      // Carryover rebuild is best-effort; the transport simply omits it.
    }
    let reviewCwdPromise
    const resolveReviewCwd = () => {
      reviewCwdPromise ??= (async () => {
        try {
          const cwd = await ctx.workingDirectory?.ensure?.(payload.agent, payload.signal)
          if (typeof cwd === 'string' && cwd.length > 0) return cwd
        } catch {
          // Fall back to the durable session header below.
        }
        const headerCwd = payload.agent?.session?.header?.cwd
        return typeof headerCwd === 'string' && headerCwd.length > 0 ? headerCwd : process.cwd()
      })()
      return reviewCwdPromise
    }
    messages = (await Promise.all(messages.map(async (message) => {
      const isUser = message?.role === 'user'
        && (message?.source?.kind === 'user' || message?.source?.kind === undefined)
      if (!isUser) return [message]
      const raw = message.content
        ?.filter((part) => part?.type === 'text')
        .map((part) => part.text)
        .join('')
        .trim() ?? ''
      if (raw === '/codex-plan') {
        state.modes?.set(agentKey, 'plan')
        return []
      }
      if (raw === '/codex-default') {
        state.modes?.set(agentKey, 'default')
        return []
      }
      const review = /^\/(?:codex-review|review)(?:\s+([\s\S]*))?$/.exec(raw)
      if (review !== null) {
        const input = review[1] ?? ''
        const target = parseReviewInput(input)
        const request = reviewRequestMessageForTarget(
          target,
          target.kind === 'base' ? { cwd: await resolveReviewCwd() } : {},
        )
        if (reviewModelEmpty) {
          reviewInterrupted = true
          return []
        }
        return [deepFreeze({ ...request, id: randomUUID() })]
      }
      return [message]
    }))).flat()
    if (reviewInterrupted) {
      if (payload.step !== undefined && payload.step !== 1) {
        throw new Error('reviewModel must not be empty')
      }
      appendInterruptedReviewMessage(payload)
      return { ...decision, messages: [] }
    }

    // DSH's goal-round-driver queues a `<goal_round>` prompt for each
    // automatic continuation. Codex instead emits a user-role internal
    // context fragment (`<codex_internal_context source="goal">`) carrying the
    // continuation template with the goal's token accounting.
    messages = await Promise.all(messages.map(async (message) => {
      if (message?.role !== 'user' || message?.source?.kind !== 'goal') return message
      let current
      try {
        current = ctx.get?.('goals')?.get?.(payload.agent)
      } catch {
        current = undefined
      }
      const tokensUsed = await goalTokensUsedIncludingPersisted(payload.agent, ctx, payload.signal)
      const tokenBudget = getGoalTokenBudget(payload.agent, current?.id)
      const overBudget = current !== undefined
        && (isGoalBudgetLimited(payload.agent, current.id)
          || (tokenBudget !== undefined && tokensUsed >= tokenBudget && current.phase === 'active'))
      let text
      if (overBudget) {
        // Codex marks the goal budget_limited, injects the budget_limit
        // steering fragment, and stops automatic continuation. DSH has no
        // budget_limited phase, so the goal is paused to disarm the round
        // driver while the goal tool responses report status "budgetLimited".
        text = goalBudgetLimitText(
          current.objective,
          goalTimeUsedSeconds(payload.agent, current),
          tokensUsed,
          tokenBudget,
        )
        markGoalBudgetLimited(payload.agent, current.id)
      } else {
        text = goalContinuationText(tokensUsed, tokenBudget, options.updatePlanEnabled === true)
      }
      return deepFreeze({
        ...message,
        content: [{ type: 'text', text }],
      })
    }))

    const budgetModel = currentModelForAgent(payload.agent, payload.modelSelection)
    const tokenBudgetConfig = options.tokenBudget ?? resolveTokenBudgetForModel(budgetModel, {
      config: options.rawConfig ?? getTokenBudgetRuntimeRawConfig(),
      catalogOptions: modelCatalogOptions,
    })
    let tokenBudgetContextMessage
    let tokenBudgetStatus
    let tokenBudgetPriorResponse = false
    let tokenBudgetSessionId
    if (tokenBudgetConfig !== undefined) {
      tokenBudgetSessionId = sessionIdFor(payload.agent)
      const events = sessionEventsFor(payload.agent)
      const currentWindow = completedWindowCount(events)
      const previousWindowState = tokenBudgetSessionState(tokenBudgetSessionId)
      const hadExplicitRequest = previousWindowState.newContextRequested === true
      syncTokenBudgetWindowState(tokenBudgetSessionId, currentWindow)
      const model = budgetModel
      const policy = getTokenBudgetRuntimePolicy()
      const profile = resolveModelCompactionProfile(model, policy, modelCatalogOptions)
      const contextAvailable = tokenBudgetContextAvailable(profile)
      tokenBudgetPriorResponse = hasAssistantResponseInCurrentWindow(events)
      tokenBudgetStatus = tokenBudgetPriorResponse
        ? resolveTokenBudgetSessionStatus({
          ctx,
          agent: payload.agent,
          model,
          tokenBudgetConfig,
          policy,
          profile,
          catalogOptions: modelCatalogOptions,
        })
        : undefined
      let tokenBudgetResetDone = false
      if (hadExplicitRequest || (tokenBudgetPriorResponse && tokenBudgetStatus?.tokenLimitReached === true)) {
        if (hadExplicitRequest) takeNewContextWindowRequest(tokenBudgetSessionId)
        const reset = await performTokenBudgetReset(payload.agent, ctx, {
          trigger: 'auto',
          tokenBudget: tokenBudgetConfig,
          signal: payload.signal,
          hookOptions: options.hookOptions,
          includeDshSkills: options.includeDshSkills,
          model,
          modelSelection: payload.modelSelection,
          environmentTimezone,
          catalogOptions: modelCatalogOptions,
        })
        if (reset !== undefined) {
          tokenBudgetResetDone = true
          tokenBudgetPriorResponse = false
          tokenBudgetStatus = undefined
        }
      }
      if (contextAvailable && !tokenBudgetResetDone) {
        tokenBudgetContextMessage = makeTokenBudgetContextMessage(
          payload.agent,
          tokenBudgetConfig,
          currentWindow,
        )
      }
    }

    const hasContext = [...payload.messages, ...messages]
      .some((message) => message?.source?.kind === 'codex-context')
    const hasUserMessage = messages.some(
      (message) => message?.role === 'user'
        && ALLOWED_MESSAGE_SOURCES.has(message?.source?.kind)
        && message?.source?.kind !== 'codex-context'
        && message?.source?.kind !== 'codex-skills'
        && message?.source?.kind !== 'codex-model-switch'
        && message?.source?.kind !== 'codex-token-budget'
        && message?.source?.kind !== 'codex-token-budget-reminder'
        && message?.source?.kind !== 'codex-token-budget-fallback',
    )
    const legacyNeedsPostCompaction = !hasContext && sessionNeedsPostCompactionContext(payload.agent)
    const markedPostCompaction = consumePostCompactionStep(payload.agent)
    const postCompactionStep = markedPostCompaction || legacyNeedsPostCompaction
    const needsPostCompactionContext = !hasContext && postCompactionStep
      && (legacyNeedsPostCompaction || !sessionHasPostCompactionContext(payload.agent))
    const resolveContextCwd = async () => {
      try {
        if (typeof ctx.workingDirectory?.ensure === 'function') {
          const ensured = await ctx.workingDirectory.ensure(payload.agent, payload.signal)
          if (typeof ensured === 'string' && ensured.length > 0) return ensured
        }
      } catch {
        // Fall back to the durable session header below.
      }
      const headerCwd = payload.agent?.session?.header?.cwd
      return typeof headerCwd === 'string' && headerCwd.length > 0 ? headerCwd : process.cwd()
    }
    const restoreBaselineFromTranscript = (cwd, policy, fingerprint) => {
      // Resumed sessions already carry Codex context; restore the effective
      // snapshot from the durable transcript instead of forgetting it, so
      // subsequent world-state changes still produce a Codex diff.
      let previous
      try {
        previous = snapshotFromSessionEvents(payload.agent?.session?.snapshotEvents?.() ?? [])
      } catch {
        previous = undefined
      }
      if (previous !== undefined) {
        state.fingerprints?.set(agentKey, JSON.stringify(previous))
        state.snapshots?.set(agentKey, previous)
      } else {
        state.fingerprints?.set(agentKey, fingerprint)
        state.snapshots?.set(agentKey, contextSnapshot(cwd, policy, environmentTimezone, subagents, noEnvironment, agentsOptions))
      }
      state.startInjected.add(agentKey)
    }
    if (needsPostCompactionContext) {
      // Codex rebuilds the initial context after compaction: the shadowed
      // environment/AGENTS context is re-inserted before the checkpoint.
      const cwd = await resolveContextCwd()
      const policy = resolvePolicy(ctx, payload.agent?.session, cwd)
      messages = [
        ...(tokenBudgetContextMessage === undefined ? [] : [tokenBudgetContextMessage]),
        makeCodexContextMessage(cwd, policy, environmentTimezone, subagents, noEnvironment, agentsOptions),
        ...messages,
      ]
      state.fingerprints?.set(agentKey, contextFingerprint(cwd, policy, environmentTimezone, noEnvironment, agentsOptions))
      state.snapshots?.set(agentKey, contextSnapshot(cwd, policy, environmentTimezone, subagents, noEnvironment, agentsOptions))
      state.startInjected.add(agentKey)
    } else if (!hasContext && !state.startInjected.has(agentKey) && hasUserMessage) {
      const cwd = await resolveContextCwd()
      const policy = resolvePolicy(ctx, payload.agent?.session, cwd)
      const fingerprint = contextFingerprint(cwd, policy, environmentTimezone, noEnvironment, agentsOptions)
      if (sessionHasCodexContext(payload.agent)) {
        restoreBaselineFromTranscript(cwd, policy, fingerprint)
      } else {
        messages = [
          ...(tokenBudgetContextMessage === undefined ? [] : [tokenBudgetContextMessage]),
          makeCodexContextMessage(cwd, policy, environmentTimezone, subagents, noEnvironment, agentsOptions),
          ...messages,
        ]
        state.fingerprints?.set(agentKey, fingerprint)
        state.snapshots?.set(agentKey, contextSnapshot(cwd, policy, environmentTimezone, subagents, noEnvironment, agentsOptions))
        state.startInjected.add(agentKey)
      }
    } else if (state.fingerprints?.get(agentKey) === undefined
      && !state.startInjected.has(agentKey)
      && (hasContext || sessionHasCodexContext(payload.agent))) {
      const cwd = await resolveContextCwd()
      const policy = resolvePolicy(ctx, payload.agent?.session, cwd)
      const fingerprint = contextFingerprint(cwd, policy, environmentTimezone, noEnvironment, agentsOptions)
      restoreBaselineFromTranscript(cwd, policy, fingerprint)
    }
    if (!needsPostCompactionContext) {
      // Codex re-captures world state every step (including tool-only steps):
      // emit AGENTS.md replacement/removal notices and environment diffs
      // whenever the current snapshot differs from the last emitted baseline.
      const previousFingerprint = state.fingerprints?.get(agentKey)
      const previous = state.snapshots?.get(agentKey)
      if (previousFingerprint !== undefined) {
        const cwd = await resolveContextCwd()
        const policy = resolvePolicy(ctx, payload.agent?.session, cwd)
        const fingerprint = contextFingerprint(cwd, policy, environmentTimezone, noEnvironment, agentsOptions)
        if (previousFingerprint !== fingerprint) {
          const current = contextSnapshot(cwd, policy, environmentTimezone, subagents, noEnvironment, agentsOptions)
          const updateParts = []
          const agentsUpdate = buildAgentsUpdate(previous?.agents, current.agents, cwd)
          if (agentsUpdate !== undefined) updateParts.push(agentsUpdate)
          const environmentDiff = previous?.environment === undefined
            ? buildEnvironmentContext(cwd, current.environment)
            : buildEnvironmentContextDiff(cwd, previous.environment, current.environment)
          if (environmentDiff !== undefined) updateParts.push(environmentDiff)
          if (updateParts.length > 0) messages = [makeWorldStateMessage(updateParts), ...messages]
          state.fingerprints?.set(agentKey, fingerprint)
          state.snapshots?.set(agentKey, current)
        }
      }
    }
    let previousHeader
    try {
      previousHeader = payload.agent?.session?.requestHeader?.()
    } catch {
      previousHeader = undefined
    }
    state.modelSnapshots ??= new Map()
    const stored = state.modelSnapshots.get(agentKey)
    let previousModel = previousHeader?.config?.model
    let previousEffort = previousHeader?.config?.reasoningEffort
    let currentModel = payload?.modelSelection?.model
    let currentEffort = payload?.modelSelection?.reasoningEffort
    if (typeof currentModel === 'string' && currentModel.length > 0) {
      currentEffort ??= defaultReasoningLevelFor(currentModel, modelCatalogOptions)
    } else if (stored !== undefined) {
      currentModel = stored.model
      currentEffort = stored.effort
    } else {
      currentModel = previousModel
      currentEffort = previousEffort ?? defaultReasoningLevelFor(previousModel, modelCatalogOptions)
    }
    if (typeof previousModel !== 'string' || previousModel.length === 0) {
      if (stored !== undefined) {
        previousModel = stored.model
        previousEffort = stored.effort
      }
    } else if (stored !== undefined && stored.model === previousModel && typeof stored.effort === 'string') {
      // Prefer the last emitted effort snapshot when the request header omits
      // or normalizes the effort (for example ultra -> xhigh).
      previousEffort = stored.effort
    }
    if (typeof previousModel === 'string' && previousModel.length > 0) {
      previousEffort ??= defaultReasoningLevelFor(previousModel, modelCatalogOptions)
    }
    const sessionHeader = payload.agent?.session?.header
    const isSubagent = sessionHeader?.origin === 'subagent'
      || (typeof sessionHeader?.delegationDepth === 'number' && sessionHeader.delegationDepth > 0)
    state.persistentModes ??= new Map()
    const persistentPrevious = state.persistentModes.get(agentKey)
    const persistentState = persistentStateForStep(
      payload.agent,
      payload,
      currentModel,
      currentEffort,
      modelCatalogOptions,
    )
    const persistentRefresh = consumePersistentRefreshStep(payload.agent)
    const persistentBlocks = persistentUpdateBlocks(persistentPrevious, persistentState, {
      forceFull: postCompactionStep || persistentRefresh,
    })
    if (persistentState.active || persistentPrevious !== undefined) {
      state.persistentModes.set(agentKey, persistentState)
    }
    const switchBlocks = postCompactionStep
      ? []
      : buildModelSwitchBlocks({
          previousModel,
          currentModel,
          previousEffort,
          currentEffort,
          isSubagent,
          updatePlanEnabled: options.updatePlanEnabled === true,
          ...modelCatalogOptions,
        })
    const blocks = [...persistentBlocks, ...switchBlocks]
    const switchMessage = makeModelSwitchMessage(blocks, randomUUID())
    if (switchMessage !== undefined) {
      messages = [deepFreeze(switchMessage), ...messages]
    }
    if (!postCompactionStep && typeof currentModel === 'string' && currentModel.length > 0) {
      state.modelSnapshots.set(agentKey, {
        model: currentModel,
        effort: currentEffort,
        mode: buildMultiAgentModeBlock(currentModel, currentEffort, { ...modelCatalogOptions }),
        role: multiAgentRoleBlockForModel(currentModel, { ...modelCatalogOptions, isSubagent }),
      })
    }
    // Codex collaboration mode instructions are developer context emitted on
    // mode changes (and when a session starts in a non-default mode).
    const desiredMode = resolveMode(payload.agent, state) ?? 'default'
    const lastMode = state.lastModes?.get(agentKey)
    if (lastMode === undefined && desiredMode === 'default') {
      state.lastModes?.set(agentKey, 'default')
    } else if (lastMode !== desiredMode && hasUserMessage) {
      const modeMessage = collaborationModeMessage(desiredMode, {
        updatePlanEnabled: options.updatePlanEnabled === true || state.updatePlanEnabled === true,
      })
      if (modeMessage !== undefined) {
        const message = deepFreeze({ ...modeMessage, id: randomUUID() })
        // World-state mode updates follow the existing context and precede
        // the current user message, like Codex's collaboration_mode fragment.
        const userIndex = messages.findIndex((item) =>
          item?.role === 'user' && item?.source?.kind !== 'codex-context')
        if (userIndex === -1) messages = [...messages, message]
        else messages = [...messages.slice(0, userIndex), message, ...messages.slice(userIndex)]
      }
      state.lastModes?.set(agentKey, desiredMode)
    }
    try {
      messages = await injectCodexSkills(ctx, payload, messages, options)
    } catch (error) {
      // Skill discovery is best-effort; do not fail the user turn.
    }
    // Codex accounts goal progress when a tool finishes and, if that crosses
    // the token budget, injects the budget_limit context into the active turn
    // before the next model step. Mirror that timing in the next pre-step for
    // the active turn; turn-stopping only stops continuation.
    try {
      const current = ctx.get?.('goals')?.get?.(payload.agent)
      if (current !== undefined && current.phase === 'active') {
        const tokenBudget = getGoalTokenBudget(payload.agent, current.id)
        const noticeKey = `${String(payload.agent?.session?.id ?? payload.agent?.id ?? '')}:${String(current.id ?? '')}`
        const noticeSent = state.goalBudgetNotices?.has(noticeKey) === true
          || goalBudgetNoticePresent(payload.agent, current.id)
        if (tokenBudget !== undefined && !noticeSent) {
          const tokensUsed = await goalTokensUsedIncludingPersisted(payload.agent, ctx, payload.signal)
          if (tokensUsed >= tokenBudget) {
            markGoalBudgetLimited(payload.agent, current.id)
            if (state.goalBudgetNotices === undefined) state.goalBudgetNotices = new Set()
            state.goalBudgetNotices.add(noticeKey)
            const text = goalBudgetLimitText(
              current.objective,
              goalTimeUsedSeconds(payload.agent, current),
              tokensUsed,
              tokenBudget,
            )
            messages = [...messages, deepFreeze({
              role: 'user',
              source: {
                kind: 'codex-goal-budget',
                form: 'notice',
                ...(typeof current.id === 'string' && current.id.length > 0 ? { goalId: current.id } : {}),
              },
              content: [{ type: 'text', text }],
              id: randomUUID(),
            })]
          }
        }
      }
    } catch {
      // Budget steering is best effort on adapters without goal services.
    }
    if (tokenBudgetConfig !== undefined
      && tokenBudgetPriorResponse
      && tokenBudgetStatus !== undefined
      && tokenBudgetStatus.baseWindowTokensRemaining !== undefined) {
      const budgetState = tokenBudgetSessionState(tokenBudgetSessionId)
      const notices = []
      const remaining = tokenBudgetStatus.baseWindowTokensRemaining
      const reminderDecision = tokenBudgetReminderDecision({
        remainingTokens: remaining,
        thresholdTokens: tokenBudgetConfig.reminderThresholdTokens,
        claimed: budgetState.reminderClaimed,
      })
      if (reminderDecision.emit) {
        budgetState.reminderClaimed = true
        notices.push(makeTokenBudgetNoticeMessage(
          'codex-token-budget-reminder',
          renderTokenBudgetReminder(tokenBudgetConfig.reminderMessageTemplate, remaining),
        ))
      }
      const fallbackDecision = tokenBudgetFallbackDecision({
        remainingTokens: remaining,
        allowFallback: tokenBudgetStatus.tokenLimitReached !== true,
        prompt: tokenBudgetConfig.autoCompactFallbackPrompt,
        claimed: budgetState.fallbackClaimed,
      })
      if (fallbackDecision.emit) {
        budgetState.fallbackClaimed = true
        notices.push(makeTokenBudgetNoticeMessage(
          'codex-token-budget-fallback',
          renderAutoCompactFallbackPrompt(tokenBudgetConfig.autoCompactFallbackPrompt),
        ))
      }
      if (notices.length > 0) messages = [...notices, ...messages]
    }
    return { ...decision, messages }
  })

  // Codex stops automatic goal continuation once the goal is budget_limited
  // (the current turn wraps up with the budget_limit steering fragment). DSH
  // has no budget_limited phase, so pause the active goal after the turn to
  // disarm the goal-round-driver; goal tool responses still report
  // `budgetLimited` until the goal is completed or cleared.
  ctx.on('agent/turn-stopping', async ({ agent }) => {
    let current
    try {
      current = ctx.get?.('goals')?.get?.(agent)
    } catch {
      current = undefined
    }
    if (current === undefined || current.phase !== 'active') return
    const tokenBudget = getGoalTokenBudget(agent, current.id)
    if (tokenBudget === undefined) return
    if (await goalTokensUsedIncludingPersisted(agent, ctx) < tokenBudget) return
    markGoalBudgetLimited(agent, current.id)
    try {
      ctx.get?.('goals')?.pause?.(agent, { id: current.id, revision: current.revision })
    } catch {
      // The goal may have changed in another path.
    }
  })

  const goalObjectiveKey = (agent, goalId) => `${String(agent?.id ?? agent?.session?.id ?? '')}:${String(goalId ?? '')}`
  const lastKnownGoalObjective = (agent, goal) => {
    const key = goalObjectiveKey(agent, goal.id)
    const stored = state.goalObjectives?.get(key)
    if (stored !== undefined) return stored
    let previous
    try {
      const events = agent?.session?.snapshotEvents?.() ?? []
      for (const event of events) {
        if (event?.type !== 'goal/change') continue
        if (event.data?.operation === 'clear') {
          const cleared = event.data?.cleared?.id ?? event.data?.ref?.id
          if (String(cleared ?? '') === String(goal.id ?? '')) previous = undefined
          continue
        }
        const eventGoal = event.data?.goal
        if (eventGoal?.id === undefined || String(eventGoal.id) !== String(goal.id ?? '')) continue
        if (typeof eventGoal.objective === 'string') previous = eventGoal.objective
      }
    } catch {
      previous = undefined
    }
    return previous ?? goal.objective
  }

  ctx.on('goal/changed', ({ agent, change }) => {
    if (agent === undefined) return
    state.goalObjectives ??= new Map()
    if (change?.operation === 'clear') {
      const clearedId = change.cleared?.id ?? change.ref?.id
      if (clearedId !== undefined) {
        state.goalObjectives.delete(goalObjectiveKey(agent, clearedId))
        clearGoalTokenBudget(agent, clearedId)
      }
      return
    }
    let goal = change.goal
    if (goal === undefined) {
      try {
        goal = ctx.get?.('goals')?.get?.(agent)
      } catch {
        goal = undefined
      }
    }
    if (goal === undefined) return
    const key = goalObjectiveKey(agent, goal.id)
    if (change?.operation !== 'edit') {
      if (goal.id !== undefined && typeof goal.objective === 'string') {
        state.goalObjectives.set(key, goal.objective)
      }
      return
    }
    const previousObjective = lastKnownGoalObjective(agent, goal)
    state.goalObjectives.set(key, goal.objective)
    if (goal.phase !== undefined && goal.phase !== 'active') return
    if (previousObjective === goal.objective) return
    const tokensUsed = goalTokensUsedCached(agent, ctx, goal.id)
    const tokenBudget = getGoalTokenBudget(agent, goal.id)
    const text = goalObjectiveUpdatedText(goal.objective, tokensUsed, tokenBudget)
    try {
      agent.steer?.(deepFreeze({
        role: 'user',
        source: { kind: 'codex-goal-objective', form: 'notice' },
        content: [{ type: 'text', text }],
        id: randomUUID(),
      }))
    } catch {
      // Steering is best effort on adapters without a steer seam.
    }
  })
}

// Codex-compatible hook transcript shadow files and turn-id UUIDs.
//
// Official Codex exposes a plain rollout JSONL at `transcript_path` and a
// per-turn UUID as `turn_id` on every hook payload. DSH persists sessions in
// its own compressed format and numbers turns numerically, so this module:
//   1. derives a stable UUID per (session, turn) and shares it with the
//      Responses transport so model-request hooks and tool/lifecycle hooks see
//      the same `turn_id`; and
//   2. materializes a private, official-shaped rollout JSONL shadow file for
//      hook consumers, rebuilt from DSH's live session events (plus the
//      just-completed assistant response at PostModelRequest time).

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  buildCompactedRecord,
  buildInitialShadowContext,
  shadowBaseInstructions,
  shadowCompHash,
  shadowFragmentHash,
  shadowMultiAgentVersion,
  shadowRetainedRevision,
  shadowSummaryMessage,
  shadowTokenBudgetContext,
} from './shadow-context.js'
import { loadGpt6Assets, profileFor } from './model-profiles.js'
import { buildModelSwitchBlocks } from './model-switch.js'
import { contextWindowIdsFor, getTokenBudgetRuntimeConfig, uuidFrom } from './token-budget-runtime.js'
import { deferredToolNamesFromSearchOutput, toolSearchOutputPayload } from './tool-search-output.js'
import { mcpKnownServersFromConfig } from './mcp-compat.js'
import { mcpStateKeysForContext, snapshotMcpServerInstructions } from './mcp-state.js'
import { CODEX_TRANSPORT_DEFAULTS } from './rlite-tools.js'
import { parseApplyPatchOperations } from './apply-patch.js'
import { presetConfigOverrides } from './preset-config.js'
import { snapshotModelCatalog } from './model-catalog.js'
import { PROTECTED_METADATA_PATHS, normalizedWorkspaceRoots } from './policy.js'
import { listSubagentPaths, lookupSubagentPath } from './subagent-paths.js'
import { protocolUuid } from './protocol-ids.js'
import {
  bindHookTurnId,
  clearHookTurnOverrides as clearHookTurnIds,
  hookTurnIdForSession,
  hookTurnUuid,
  noteHookTurnTimes,
} from './hook-turn.js'

export { bindHookTurnId, hookTurnIdForSession, hookTurnUuid, noteHookTurnTimes }

const DEFAULT_HOOK_OUTPUT_DIR = join(tmpdir(), 'hook_outputs')
const MAX_SHADOW_STATES = 500
const RESULT_DELIVERY_GUIDANCE = 'Your final answer is delivered automatically if your parent is still online. Include the result and relevant evidence in that answer; the parent does not receive your full transcript, tool output, or reasoning. If your last action is a message to your parent, the completion notice omits your final answer; include the result and relevant evidence in that message.'
const SURFACE_EVENT_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])
const COMPACT_USER_MESSAGE_MAX_TOKENS = 20_000
const APPROX_BYTES_PER_TOKEN = 4
const standaloneCompactionTurnIds = new Map()
const compactionResponseIds = new Map()
const compactionSummaryMessageIds = new Map()
const shadowStates = new Map()
const lastTurnStateBySession = new Map()

function rememberSessionTurnState(sessionId, state) {
  const id = String(sessionId ?? '')
  if (id.length === 0) return
  lastTurnStateBySession.set(id, state)
  while (lastTurnStateBySession.size > 500) {
    const oldest = lastTurnStateBySession.keys().next().value
    if (oldest === undefined) break
    lastTurnStateBySession.delete(oldest)
  }
}

function lookupSessionTurnState(sessionId) {
  const id = String(sessionId ?? '')
  if (id.length === 0) return undefined
  return lastTurnStateBySession.get(id) ?? lastTurnStateBySession.get(bareSessionId(id))
}

function bareSessionId(value) {
  const id = String(value ?? '')
  return /^codex-/.test(id) ? id.slice('codex-'.length) : id
}

function officialSessionId(value) {
  return protocolUuid(value)
}

function shadowPolicyFor(options, cwd) {
  if (options.policy !== null && typeof options.policy === 'object') return options.policy
  return { mode: 'read-only', workspaceRoot: cwd, approval: 'ask' }
}

function shadowMcpToolSearchConfig(session, options, transportConfig, definitions) {
  const instructions = {}
  try {
    const scoped = snapshotMcpServerInstructions(mcpStateKeysForContext({ agent: options.agent, session }))
    if (scoped !== null && typeof scoped === 'object' && !Array.isArray(scoped)) {
      Object.assign(instructions, scoped)
    }
  } catch {
    // Best effort: runtime MCP instructions may be unavailable in standalone shadow rebuilds.
  }
  const configured = transportConfig?.mcpServerInstructions ?? transportConfig?.instructionsByServer
  if (configured !== null && typeof configured === 'object' && !Array.isArray(configured)) {
    Object.assign(instructions, configured)
  }
  const knownMcpServers = mcpKnownServersFromConfig({
    knownMcpServers: transportConfig?.knownMcpServers ?? transportConfig?.knownServers,
    mcpServerInstructions: instructions,
  }, definitions)
  return { knownMcpServers, mcpServerInstructions: instructions }
}

function shadowApprovalPolicy(options, policy) {
  if (options.permissionMode === 'bypassPermissions') return 'never'
  return policy?.approval === 'never' ? 'never' : 'on-request'
}

function activePermissionProfileId(mode) {
  if (mode === 'danger-full-access') return ':danger-full-access'
  if (mode === 'workspace-write') return ':workspace'
  return ':read-only'
}

function shadowFilesystemEntries(policy, cwd) {
  const mode = policy?.mode ?? 'danger-full-access'
  const entries = []
  if (mode === 'danger-full-access') return entries
  entries.push({
    path: { type: 'special', value: { kind: 'root' } },
    access: 'read',
  })
  if (mode !== 'workspace-write') return entries
  const rawRoots = normalizedWorkspaceRoots(policy, cwd)
  const roots = rawRoots.length > 0 ? rawRoots : [cwd]
  for (const root of roots) {
    entries.push({
      path: { type: 'path', path: root },
      access: 'write',
    })
  }
  entries.push({
    path: { type: 'special', value: { kind: 'slash_tmp' } },
    access: 'write',
  })
  entries.push({
    path: { type: 'special', value: { kind: 'tmpdir' } },
    access: 'write',
  })
  for (const root of roots) {
    for (const name of PROTECTED_METADATA_PATHS) {
      entries.push({
        path: { type: 'path', path: join(root, name) },
        access: 'read',
        missing_path_behavior: 'skip',
      })
    }
  }
  return entries
}

function shadowPermissionProfile(policy, cwd) {
  const mode = policy?.mode ?? 'danger-full-access'
  if (mode === 'danger-full-access') return { type: 'disabled' }
  const entries = shadowFilesystemEntries(policy, cwd)
  const network = policy?.networkAccess === 'enabled' ? 'enabled' : 'restricted'
  return {
    type: 'managed',
    file_system: { type: 'restricted', entries },
    network,
  }
}

function shadowFileSystemSandboxPolicy(policy, cwd) {
  const mode = policy?.mode ?? 'danger-full-access'
  if (mode === 'danger-full-access') return { kind: 'unrestricted' }
  return { kind: 'restricted', entries: shadowFilesystemEntries(policy, cwd) }
}

function shadowSandboxPolicy(policy, cwd) {
  const mode = policy?.mode ?? 'danger-full-access'
  if (mode === 'danger-full-access') return { type: 'danger-full-access' }
  const networkAccess = policy?.networkAccess === 'enabled'
  if (mode === 'read-only') {
    return {
      type: 'read-only',
      ...(networkAccess ? { network_access: true } : {}),
    }
  }
  const roots = normalizedWorkspaceRoots(policy, cwd)
  const extraRoots = roots.filter((root) => root !== cwd)
  return {
    type: 'workspace-write',
    ...(extraRoots.length > 0 ? { writable_roots: extraRoots } : {}),
    network_access: networkAccess,
    exclude_tmpdir_env_var: false,
    exclude_slash_tmp: false,
  }
}

function safeComponent(value) {
  let cleaned = String(value ?? 'hook')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 80)
  if (cleaned.length === 0) cleaned = 'hook'
  if (cleaned.startsWith('.')) cleaned = `_${cleaned}`
  return cleaned
}

function hookOutputRoot(options = {}) {
  return typeof options.hookOutputDir === 'string' && options.hookOutputDir.length > 0
    ? options.hookOutputDir
    : DEFAULT_HOOK_OUTPUT_DIR
}

export function currentTurnNumber(session) {
  try {
    const events = session?.snapshotEvents?.() ?? []
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type !== 'turn/start') continue
      const turn = Number(event?.data?.turn)
      if (Number.isFinite(turn)) return Math.max(1, Math.trunc(turn))
    }
  } catch {
    // Best effort; fall back to turn 1.
  }
  return 1
}

export function clearHookTurnOverrides(sessionId) {
  clearHookTurnIds(sessionId)
  if (sessionId === undefined || sessionId === null) standaloneCompactionTurnIds.clear()
  else standaloneCompactionTurnIds.delete(String(sessionId))
}

/** Bind the fresh turn UUID allocated for a standalone manual compaction. */
export function bindStandaloneCompactionTurnId(sessionId, turnId) {
  const id = String(sessionId ?? '')
  if (id.length === 0 || typeof turnId !== 'string' || turnId.length === 0) return turnId
  standaloneCompactionTurnIds.set(id, turnId)
  return turnId
}

export function standaloneCompactionTurnIdFor(sessionId) {
  return standaloneCompactionTurnIds.get(String(sessionId ?? ''))
}

export function clearStandaloneCompactionTurnId(sessionId) {
  if (sessionId === undefined || sessionId === null) standaloneCompactionTurnIds.clear()
  else standaloneCompactionTurnIds.delete(String(sessionId))
}

function compactionResponseSidecarPath(sessionId, options = {}) {
  const root = hookOutputRoot(typeof options === 'string' ? { hookOutputDir: options } : options)
  return join(root, '.state', 'compaction-response-ids', `${safeComponent(sessionId)}.json`)
}

function readPersistedCompactionSidecar(sessionId, options = {}) {
  const path = compactionResponseSidecarPath(sessionId, options)
  try {
    if (!existsSync(path)) return undefined
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.responseIds) ? parsed.responseIds : undefined)
    if (list === undefined) return undefined
    const responseIds = list.map((entry) => (typeof entry === 'string' && entry.length > 0 ? entry : null))
    const summaryMessageIds = (Array.isArray(parsed?.summaryMessageIds) ? parsed.summaryMessageIds : [])
      .map((entry) => (typeof entry === 'string' && entry.length > 0 ? entry : null))
    return { responseIds, summaryMessageIds }
  } catch {
    return undefined
  }
}

function persistCompactionResponseIds(sessionId, list, options = {}) {
  const path = compactionResponseSidecarPath(sessionId, options)
  const tempPath = `${path}.tmp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const summaryMessageIds = compactionSummaryMessageIds.get(String(sessionId ?? '')) ?? []
  const paddedSummaryMessageIds = list.map((_, index) => summaryMessageIds[index] ?? null)
  const includeSummaryMessageIds = paddedSummaryMessageIds.some((entry) => typeof entry === 'string' && entry.length > 0)
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(tempPath, `${JSON.stringify({
      version: 1,
      responseIds: list,
      ...(includeSummaryMessageIds ? { summaryMessageIds: paddedSummaryMessageIds } : {}),
    })}\n`, { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(tempPath, 0o600) } catch { /* best effort */ }
    renameSync(tempPath, path)
    try { chmodSync(path, 0o600) } catch { /* best effort */ }
  } catch {
    try { rmSync(tempPath, { force: true }) } catch { /* best effort */ }
    // Persistence is best effort; in-process compaction response ids still work.
  }
}

function hydrateCompactionResponseIds(sessionId, options = {}) {
  const id = String(sessionId ?? '')
  if (id.length === 0) return []
  let list = compactionResponseIds.get(id)
  let summaryList = compactionSummaryMessageIds.get(id)
  const persisted = readPersistedCompactionSidecar(id, options)
  if (persisted !== undefined && (list === undefined || persisted.responseIds.length > list.length)) {
    list = persisted.responseIds
    compactionResponseIds.set(id, list)
    if (summaryList === undefined || persisted.summaryMessageIds.length > summaryList.length) {
      summaryList = persisted.summaryMessageIds
      compactionSummaryMessageIds.set(id, summaryList)
    }
  }
  if (list === undefined) {
    list = []
    compactionResponseIds.set(id, list)
  }
  if (summaryList === undefined) {
    summaryList = []
    compactionSummaryMessageIds.set(id, summaryList)
  }
  while (summaryList.length < list.length) summaryList.push(null)
  return list
}

function compactionResponseOptions(hookOutputDirOrOptions) {
  if (typeof hookOutputDirOrOptions === 'string') return { hookOutputDir: hookOutputDirOrOptions }
  if (hookOutputDirOrOptions !== null && typeof hookOutputDirOrOptions === 'object') return hookOutputDirOrOptions
  return {}
}

/** Record the response id and optional summary message item id of a completed compaction request. */
export function rememberCompactionResponseId(sessionId, responseId, hookOutputDirOrOptions = undefined, summaryMessageId = undefined) {
  const id = String(sessionId ?? '')
  if (id.length === 0) return
  const hookOptions = compactionResponseOptions(hookOutputDirOrOptions)
  const list = hydrateCompactionResponseIds(id, hookOptions)
  list.push(typeof responseId === 'string' && responseId.length > 0 ? responseId : null)
  const summaryList = compactionSummaryMessageIds.get(id) ?? []
  summaryList.push(typeof summaryMessageId === 'string' && summaryMessageId.length > 0 ? summaryMessageId : null)
  compactionSummaryMessageIds.set(id, summaryList)
  persistCompactionResponseIds(id, list, hookOptions)
}

export function compactionResponseIdFor(sessionId, index, hookOutputDirOrOptions = undefined) {
  const id = String(sessionId ?? '')
  if (id.length === 0) return null
  const hookOptions = compactionResponseOptions(hookOutputDirOrOptions)
  const list = hydrateCompactionResponseIds(id, hookOptions)
  return list[index] ?? null
}

export function compactionSummaryMessageIdFor(sessionId, index, hookOutputDirOrOptions = undefined) {
  const id = String(sessionId ?? '')
  if (id.length === 0) return null
  const hookOptions = compactionResponseOptions(hookOutputDirOrOptions)
  hydrateCompactionResponseIds(id, hookOptions)
  const list = compactionSummaryMessageIds.get(id) ?? []
  const value = list[index]
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function clearCompactionResponseIds(sessionId, hookOutputDirOrOptions = undefined) {
  const hookOptions = compactionResponseOptions(hookOutputDirOrOptions)
  if (sessionId === undefined || sessionId === null) {
    compactionResponseIds.clear()
    compactionSummaryMessageIds.clear()
    return
  }
  const id = String(sessionId)
  compactionResponseIds.delete(id)
  compactionSummaryMessageIds.delete(id)
  // Persisted sidecars back cold-resume; callers that own session teardown
  // (agent/disposed, cleanup) opt in by passing the hook output root.
  if (typeof hookOptions.hookOutputDir === 'string' && hookOptions.hookOutputDir.length > 0) {
    try {
      rmSync(compactionResponseSidecarPath(id, hookOptions), { force: true })
    } catch {
      // Best effort cleanup of the persisted sidecar.
    }
  }
}

function iso(timestampMs) {
  const value = Number.isFinite(Number(timestampMs)) ? Number(timestampMs) : Date.now()
  return new Date(value).toISOString()
}

function textParts(content) {
  if (typeof content === 'string') return content.length > 0 ? [content] : []
  if (!Array.isArray(content)) return []
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .filter((text) => text.length > 0)
}

function contentBlocks(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  return Array.isArray(content) ? content : []
}

function approxTokenCount(text) {
  const bytes = Buffer.byteLength(String(text ?? ''), 'utf8')
  return bytes === 0 ? 0 : Math.ceil(bytes / APPROX_BYTES_PER_TOKEN)
}

function sliceUtf8Prefix(text, maxBytes) {
  if (maxBytes <= 0) return { text: '', offset: 0 }
  let bytes = 0
  let offset = 0
  for (const character of text) {
    const size = Buffer.byteLength(character, 'utf8')
    if (bytes + size > maxBytes) break
    bytes += size
    offset += character.length
  }
  return { text: text.slice(0, offset), offset }
}

function sliceUtf8Suffix(text, maxBytes) {
  if (maxBytes <= 0) return { text: '', index: text.length }
  let bytes = 0
  let index = text.length
  while (index > 0) {
    let begin = index - 1
    const code = text.charCodeAt(begin)
    if (code >= 0xdc00 && code <= 0xdfff && begin > 0) {
      const high = text.charCodeAt(begin - 1)
      if (high >= 0xd800 && high <= 0xdbff) begin -= 1
    }
    const character = text.slice(begin, index)
    const size = Buffer.byteLength(character, 'utf8')
    if (bytes + size > maxBytes) break
    bytes += size
    index = begin
  }
  return { text: text.slice(index), index }
}

// Official local compaction's truncate_annotated_text keeps bounded head/tail
// slices, inserts a harness-attributed removed-token notice, and preserves each
// surviving part's classification and provenance.
function truncateAnnotatedParts(parts, maxTokens) {
  const combined = parts
    .filter((part) => typeof part.text === 'string')
    .map((part) => part.text)
    .join('')
  const totalTokens = approxTokenCount(combined)
  if (totalTokens <= maxTokens) {
    return {
      parts: parts.map((part) => ({ ...part })),
      truncated: false,
      totalTokens,
    }
  }
  const maxBytes = Math.max(0, Math.floor(maxTokens)) * APPROX_BYTES_PER_TOKEN
  const headBytes = Math.floor(maxBytes / 2)
  const tailBytes = maxBytes - headBytes
  const head = sliceUtf8Prefix(combined, headBytes)
  const tail = sliceUtf8Suffix(combined, tailBytes)
  const headEnd = head.offset
  let tailStart = tail.index
  if (tailStart < headEnd) tailStart = headEnd
  const removedTokens = Math.max(1, totalTokens - Math.max(0, Math.floor(maxTokens)))
  const marker = {
    text: `…${removedTokens} tokens truncated…`,
    kind: 'unknown',
    metadata: { provenance: { type: 'harness', hook: false } },
    marker: true,
  }
  const headParts = []
  const tailParts = []
  let offset = 0
  for (const part of parts) {
    if (typeof part.text !== 'string') {
      // Non-text content is preserved as-is by official annotated truncation.
      tailParts.push({ ...part })
      continue
    }
    const start = offset
    const end = offset + part.text.length
    offset = end
    if (start < headEnd) {
      const prefixEnd = Math.min(end, headEnd)
      if (prefixEnd > start) {
        headParts.push({ ...part, text: combined.slice(start, prefixEnd) })
      }
    }
    if (end > tailStart) {
      const suffixStart = Math.max(start, tailStart)
      if (suffixStart < end) {
        tailParts.push({ ...part, text: combined.slice(suffixStart, end) })
      }
    }
  }
  return {
    parts: [...headParts, marker, ...tailParts],
    truncated: true,
    totalTokens,
  }
}

function escapeHookPromptXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function hookPromptFragmentsFor(message) {
  const source = message?.source ?? {}
  const rawFragments = Array.isArray(source.fragments) && source.fragments.length > 0
    ? source.fragments
    : [{
        prompt: source.prompt ?? textParts(message?.content).join('\n'),
        hookRunId: source.hookRunId ?? '',
      }]
  const fragments = []
  for (const fragment of rawFragments) {
    const hookRunId = String(fragment?.hookRunId ?? '')
    if (hookRunId.trim().length === 0) continue
    const text = String(fragment?.prompt ?? '')
    fragments.push({
      text,
      hookRunId,
      xml: `<hook_prompt hook_run_id="${escapeHookPromptXml(hookRunId)}">${escapeHookPromptXml(text)}</hook_prompt>`,
    })
  }
  return fragments
}

function sessionModel(session, fallback) {
  try {
    const current = session?.requestContext?.()?.model
    if (typeof current === 'string' && current.length > 0) return current
  } catch {
    // best effort
  }
  try {
    const model = session?.requestHeader?.()?.config?.model
    if (typeof model === 'string' && model.length > 0) return model
  } catch {
    // best effort
  }
  return typeof fallback === 'string' && fallback.length > 0 ? fallback : 'gpt-5.5'
}

function sessionProvider(session) {
  try {
    const provider = session?.requestContext?.()?.provider
    if (typeof provider === 'string' && provider.length > 0) return provider
  } catch {
    // best effort
  }
  return 'codex-replica'
}

function sessionEffort(session) {
  try {
    const effort = session?.requestHeader?.()?.config?.reasoningEffort
    if (typeof effort === 'string' && effort.length > 0) return effort
  } catch {
    // best effort
  }
  return 'medium'
}

function rolloutPath(root, sessionId, createdAt) {
  const date = new Date(createdAt)
  const pad = (part, width = 2) => String(part).padStart(width, '0')
  const yyyy = String(date.getFullYear())
  const mm = pad(date.getMonth() + 1)
  const dd = pad(date.getDate())
  const hh = pad(date.getHours())
  const mi = pad(date.getMinutes())
  const ss = pad(date.getSeconds())
  const safeId = safeComponent(sessionId)
  return join(
    root,
    safeId,
    'sessions',
    yyyy,
    mm,
    dd,
    `rollout-${yyyy}-${mm}-${dd}T${hh}-${mi}-${ss}-${safeId}.jsonl`,
  )
}

function usageObject(usage) {
  if (usage === null || usage === undefined || typeof usage !== 'object') return undefined
  const input = Number(usage.inputTokens ?? 0) || 0
  const cached = Number(usage.cacheReadTokens ?? 0) || 0
  const cacheWrite = Number(usage.cacheWriteTokens ?? 0) || 0
  const output = Number(usage.outputTokens ?? 0) || 0
  const reasoning = Number(usage.reasoningTokens ?? 0) || 0
  const total = Number.isFinite(Number(usage.totalTokens)) ? Number(usage.totalTokens) : input + output
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    cache_write_input_tokens: cacheWrite,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: total,
  }
}

function addUsage(target, usage) {
  for (const key of [
    'input_tokens', 'cached_input_tokens', 'cache_write_input_tokens',
    'output_tokens', 'reasoning_output_tokens', 'total_tokens',
  ]) {
    target[key] = (target[key] ?? 0) + (usage[key] ?? 0)
  }
}

function extractPatchInput(argumentsText) {
  try {
    const parsed = JSON.parse(argumentsText)
    if (parsed !== null && typeof parsed === 'object' && typeof parsed.input === 'string') return parsed.input
  } catch {
    // Fall through to the raw text.
  }
  return String(argumentsText ?? '')
}

function shadowApplyPatchChanges(input, cwd) {
  let operations
  try {
    operations = parseApplyPatchOperations(input)
  } catch {
    return {}
  }
  const changes = {}
  for (const operation of Array.isArray(operations) ? operations : []) {
    if (typeof operation?.path !== 'string' || operation.path.length === 0) continue
    const absolutePath = resolve(cwd, operation.path)
    if (operation.kind === 'add') {
      changes[absolutePath] = { type: 'add', content: String(operation.content ?? '') }
    } else if (operation.kind === 'delete') {
      changes[absolutePath] = { type: 'delete', content: '' }
    } else if (operation.kind === 'update') {
      const hunks = Array.isArray(operation.hunks) ? operation.hunks : []
      const lines = []
      for (const hunk of hunks) {
        lines.push(`@@ -${hunk.lineNumber ?? 1} +${hunk.lineNumber ?? 1} @@`)
        for (const line of Array.isArray(hunk.oldLines) ? hunk.oldLines : []) lines.push(`-${line}`)
        for (const line of Array.isArray(hunk.newLines) ? hunk.newLines : []) lines.push(`+${line}`)
      }
      changes[absolutePath] = {
        type: 'update',
        unified_diff: lines.join('\n'),
        ...(typeof operation.moveTo === 'string' ? { move_path: resolve(cwd, operation.moveTo) } : {}),
      }
    }
  }
  return changes
}

function isApplyPatch(name) {
  return name === 'apply_patch' || name === 'functions.apply_patch'
}

function isToolSearch(name) {
  return name === 'tool_search' || name === 'functions.tool_search' || name === 'tool_search_call'
}

function parsedToolSearchArguments(argumentsText) {
  try {
    const parsed = JSON.parse(String(argumentsText ?? ''))
    if (parsed !== null && typeof parsed === 'object') return parsed
  } catch {
    // Fall through to an empty object; Codex tool_search arguments are JSON.
  }
  return {}
}

/**
 * DSH delivers inter-agent messages with an `Agent <name> sent a message:`
 * prefix and trailing delivery guidance. Codex rollouts record the user
 * payload itself; unwrap the DSH envelope for the shadow transcript.
 */
function unwrapAgentMessageContent(message) {
  const source = message?.source
  if (source?.kind !== 'agent-message' && source?.form !== 'relay') return message?.content
  const blocks = contentBlocks(message?.content)
  const texts = blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
  if (texts.length === 0) return message?.content
  const prefix = /^Agent (\S+) sent a message: ?/.exec(texts[0])
  if (prefix === null) return message?.content
  const rest = [texts[0].slice(prefix[0].length), ...texts.slice(1)]
    .filter((text) => text.length > 0)
  while (rest.length > 0 && rest[rest.length - 1].trim() === RESULT_DELIVERY_GUIDANCE) rest.pop()
  return rest.length > 0 ? rest.join('\n') : [{ type: 'text', text: '' }]
}

function mapAssistantBlock(block, baseId, index, info = {}) {
  const passthrough = typeof info.turnId === 'string' && info.turnId.length > 0
    ? { internal_chat_message_metadata_passthrough: { turn_id: info.turnId } }
    : {}
  if (block?.type === 'reasoning') {
    return {
      type: 'reasoning',
      id: typeof info.itemId === 'string' && info.itemId.length > 0
        ? info.itemId
        : `rs_${uuidFrom(`shadow-reasoning\0${baseId}\0${index}`)}`,
      summary: [{ type: 'summary_text', text: String(block.text ?? '') }],
      content: null,
      ...passthrough,
    }
  }
  if (block?.type === 'tool-call') {
    const callId = String(block.id ?? `${baseId}_call_${index}`)
    const name = String(block.name ?? '')
    const itemId = typeof info.itemId === 'string' && info.itemId.length > 0
      ? info.itemId
      : (isToolSearch(name)
          ? `tsc_${uuidFrom(`shadow-tool-search\0${baseId}\0${callId}`)}`
          : isApplyPatch(name)
            ? `ctc_${uuidFrom(`shadow-custom-call\0${baseId}\0${callId}`)}`
            : `fc_${uuidFrom(`shadow-function-call\0${baseId}\0${callId}`)}`)
    const namespace = typeof info.namespace === 'string' && info.namespace.length > 0
      ? { namespace: info.namespace }
      : {}
    if (isToolSearch(name)) {
      return {
        type: 'tool_search_call',
        id: itemId,
        call_id: callId,
        status: 'completed',
        execution: 'client',
        arguments: parsedToolSearchArguments(block.arguments),
        ...passthrough,
      }
    }
    if (isApplyPatch(name)) {
      return {
        type: 'custom_tool_call',
        id: itemId,
        status: 'completed',
        call_id: callId,
        name: 'apply_patch',
        ...namespace,
        input: extractPatchInput(block.arguments),
        ...passthrough,
      }
    }
    return {
      type: 'function_call',
      status: 'completed',
      id: itemId,
      name,
      ...namespace,
      arguments: String(block.arguments ?? ''),
      call_id: callId,
      ...passthrough,
    }
  }
  return undefined
}

function mapPendingResponseItem(item) {
  if (item === null || typeof item !== 'object') return undefined
  switch (item.type) {
    case 'reasoning':
      return {
        type: 'reasoning',
        ...(typeof item.id === 'string' ? { id: item.id } : {}),
        summary: Array.isArray(item.summary) ? item.summary : [],
        content: item.content ?? null,
        ...(typeof item.encrypted_content === 'string' ? { encrypted_content: item.encrypted_content } : {}),
      }
    case 'message':
      return {
        type: 'message',
        status: item.status ?? 'completed',
        ...(typeof item.id === 'string' ? { id: item.id } : {}),
        role: item.role ?? 'assistant',
        content: Array.isArray(item.content) ? item.content : [],
      }
    case 'function_call':
      return {
        type: 'function_call',
        status: item.status ?? 'completed',
        ...(typeof item.id === 'string' ? { id: item.id } : {}),
        name: item.name,
        ...(typeof item.namespace === 'string' && item.namespace.length > 0 ? { namespace: item.namespace } : {}),
        arguments: item.arguments ?? '',
        call_id: item.call_id,
      }
    case 'custom_tool_call':
      return {
        type: 'custom_tool_call',
        status: item.status ?? 'completed',
        ...(typeof item.id === 'string' ? { id: item.id } : {}),
        name: item.name,
        ...(typeof item.namespace === 'string' && item.namespace.length > 0 ? { namespace: item.namespace } : {}),
        input: item.input ?? '',
        call_id: item.call_id,
      }
    case 'tool_search_call':
      return {
        type: 'tool_search_call',
        status: item.status ?? 'completed',
        ...(typeof item.id === 'string' ? { id: item.id } : {}),
        ...(typeof item.call_id === 'string' ? { call_id: item.call_id } : {}),
        execution: item.execution ?? 'client',
        arguments: item.arguments ?? {},
      }
    default:
      return undefined
  }
}

function buildRolloutEntries(session, options = {}) {
  const sessionId = String(session?.id ?? session?.header?.id ?? options.sessionId ?? 'hook-session')
  const events = (() => {
    try {
      const value = session?.snapshotEvents?.()
      return Array.isArray(value) ? value : []
    } catch {
      return []
    }
  })()
  const now = Date.now()
  noteHookTurnTimes(sessionId, events)
  const createdAt = Number.isFinite(Number(events[0]?.time)) ? Number(events[0].time) : now
  const cwd = typeof options.cwd === 'string' && options.cwd.length > 0
    ? options.cwd
    : (typeof session?.header?.cwd === 'string' && session.header.cwd.length > 0 ? session.header.cwd : process.cwd())
  const sessionModelName = sessionModel(session, options.model)
  let initialModel
  try {
    initialModel = typeof session?.header?.model === 'string' && session.header.model.length > 0
      ? session.header.model
      : undefined
  } catch {
    initialModel = undefined
  }
  for (const event of events) {
    if (event?.type === 'request/header') {
      const candidate = event?.data?.header?.config?.model
      if (typeof candidate === 'string' && candidate.length > 0) {
        initialModel = candidate
        break
      }
    }
  }
  if (initialModel === undefined) {
    for (const event of events) {
      if (event?.type === 'model/selection') {
        const candidate = event?.data?.model
        if (typeof candidate === 'string' && candidate.length > 0) {
          initialModel = candidate
          break
        }
      }
    }
  }
  if (initialModel === undefined) initialModel = sessionModelName
  const model = initialModel
  const provider = sessionProvider(session)
  const effort = sessionEffort(session)
  const isSubagent = options.isSubagent === true
    || session?.header?.origin === 'subagent'
    || (typeof session?.header?.delegationDepth === 'number' && session.header.delegationDepth > 0)
  const policy = shadowPolicyFor(options, cwd)
  const approvalPolicy = shadowApprovalPolicy(options, policy)
  const permissionProfile = shadowPermissionProfile(policy, cwd)
  const fileSystemSandboxPolicy = shadowFileSystemSandboxPolicy(policy, cwd)
  const sandboxPolicy = shadowSandboxPolicy(policy, cwd)
  const activePermissionProfile = { id: activePermissionProfileId(policy?.mode) }
  const pathInfo = (options.agentId === undefined ? undefined : lookupSubagentPath(options.agentId))
    ?? lookupSubagentPath(sessionId)
    ?? (options.agentSessionId === undefined ? undefined : lookupSubagentPath(options.agentSessionId))
  const rawParentSession = session?.header?.parentSession ?? session?.parentSession
  let parentRawSessionId
  if (isSubagent) {
    const directAgentSessionId = options.agent?.session?.id ?? options.agent?.id
    parentRawSessionId = options.parentSessionId
      ?? rawParentSession
      ?? (typeof directAgentSessionId === 'string'
        && directAgentSessionId.length > 0
        && directAgentSessionId !== sessionId
        ? directAgentSessionId
        : undefined)
      ?? pathInfo?.rootId
    if (parentRawSessionId === undefined) {
      if (typeof directAgentSessionId === 'string' && directAgentSessionId.length > 0 && directAgentSessionId !== sessionId) {
        parentRawSessionId = directAgentSessionId
      }
    }
  }
  const rootRawSessionId = options.rootSessionId
    ?? pathInfo?.rootId
    ?? parentRawSessionId
    ?? sessionId
  const parentSessionKey = parentRawSessionId === undefined ? undefined : String(parentRawSessionId)
  const parentTurnState = parentSessionKey === undefined ? undefined : lookupSessionTurnState(parentSessionKey)
  const parentTurnId = options.parentTurnId
    ?? parentTurnState?.turnId
    ?? (isSubagent ? hookTurnIdForSession(parentSessionKey ?? rootRawSessionId, 1) : undefined)
  const parentRootTurnId = options.rootTurnId
    ?? parentTurnState?.rootTurnId
    ?? parentTurnState?.turnId
    ?? parentTurnId
  const agentNickname = typeof options.agentNickname === 'string' && options.agentNickname.length > 0
    ? options.agentNickname
    : (typeof pathInfo?.nickname === 'string' && pathInfo.nickname.length > 0 ? pathInfo.nickname : undefined)
  const shadowThreadId = officialSessionId(sessionId)
  const parentThreadId = parentRawSessionId === undefined
    ? (isSubagent ? officialSessionId(rootRawSessionId) : undefined)
    : officialSessionId(parentRawSessionId)
  const rootThreadId = officialSessionId(rootRawSessionId)
  const shadowSubagentDepth = (() => {
    if (Number.isFinite(Number(session?.header?.delegationDepth))) {
      return Math.max(1, Math.trunc(Number(session.header.delegationDepth)))
    }
    const taskPath = typeof pathInfo?.taskPath === 'string' ? pathInfo.taskPath : ''
    if (taskPath === '/root') return 1
    if (taskPath.startsWith('/root/')) {
      return Math.max(1, taskPath.split('/').filter(Boolean).length - 1)
    }
    const parentPath = typeof pathInfo?.parentPath === 'string' ? pathInfo.parentPath : ''
    if (parentPath === '/root') return 1
    if (parentPath.startsWith('/root/')) {
      return Math.max(1, parentPath.split('/').filter(Boolean).length)
    }
    return 1
  })()
  let requestTools = []
  try {
    const headerTools = session?.requestHeader?.()?.tools
    if (Array.isArray(headerTools) && headerTools.length > 0) requestTools = headerTools
    else if (Array.isArray(options.tools)) requestTools = options.tools
  } catch {
    requestTools = Array.isArray(options.tools) ? options.tools : []
  }
  const transportConfig = {
    ...CODEX_TRANSPORT_DEFAULTS,
    ...(options.transportConfig ?? presetConfigOverrides({})),
  }
  const hasExplicitRequirements = options.requirementsLayers !== undefined
    || options.requirementsPath !== undefined
  const requirementsSource = hasExplicitRequirements
    ? options
    : options.requirementsSnapshot === true && options.transportConfig === undefined
      ? undefined
      : transportConfig
  const requirementsLayers = requirementsSource?.requirementsLayers
  const requirementsPath = requirementsSource?.requirementsPath
  const catalogSnapshot = snapshotModelCatalog({
    ...(options.codexHome === undefined ? {} : { codexHome: options.codexHome }),
    ...(options.modelCatalogJson === undefined ? {} : { modelCatalogJson: options.modelCatalogJson }),
    ...(options.catalogPath === undefined ? {} : { catalogPath: options.catalogPath }),
    ...(options.codexProfile === undefined ? {} : { codexProfile: options.codexProfile }),
    ...(options.env === undefined ? {} : { env: options.env }),
  })
  const catalogOptions = {
    ...(options.codexHome === undefined ? {} : { codexHome: options.codexHome }),
    modelCatalogJson: catalogSnapshot,
    ...(options.catalogPath === undefined ? {} : { catalogPath: options.catalogPath }),
    ...(options.codexProfile === undefined ? {} : { codexProfile: options.codexProfile }),
    ...(options.env === undefined ? {} : { env: options.env }),
  }
  const turnStartEvents = events.filter((event) => event?.type === 'turn/start')
  const initialTurn = turnStartEvents.length > 0
    ? Number(turnStartEvents[0]?.data?.turn) || 1
    : 1
  const initialTurnId = hookTurnIdForSession(sessionId, initialTurn)
  const initialTurnStartTime = Number.isFinite(Number(turnStartEvents[0]?.time))
    ? Number(turnStartEvents[0].time)
    : createdAt
  const initialContext = buildInitialShadowContext({
    sessionId,
    agentId: options.agentId,
    cwd,
    model,
    policy,
    events,
    subagents: options.subagents ?? '',
    codexHome: options.codexHome,
    environmentTimezone: options.environmentTimezone,
    ...(options.environmentIds === undefined ? {} : { environmentIds: options.environmentIds }),
    isSubagent,
    isReview: options.isReview === true,
    dshSkills: options.dshSkills,
    pathlessHostSkills: options.pathlessHostSkills,
    trustProject: options.trustProject === true,
    requirementsLayers,
    requirementsPath,
    exposeSpawnAgentServiceTier: options.exposeSpawnAgentServiceTier,
    tools: requestTools,
    transportConfig,
    sessionFlagsToml: options.sessionFlagsToml ?? transportConfig.sessionFlagsToml,
    effort,
    turnId: initialTurnId,
    now,
    turnStartTime: initialTurnStartTime,
    time: createdAt / 1000,
    ...catalogOptions,
  })
  const entries = []
  const sessionRecordId = isSubagent ? rootThreadId : shadowThreadId
  const usageRootTurnId = (turnId) => (isSubagent ? (parentRootTurnId ?? turnId) : turnId)
  const subagentRosterFromEvents = (upToIndex) => {
    if (isSubagent) return undefined
    const multiAgentVersion = shadowMultiAgentVersion(model, catalogOptions)
    const children = new Map()
    const limit = Number.isInteger(upToIndex) ? Math.min(upToIndex, events.length - 1) : events.length - 1
    for (let index = 0; index <= limit; index += 1) {
      const event = events[index]
      if (event?.type !== 'subagent/catalog') continue
      const childId = String(event?.data?.childId ?? '')
      if (childId.length === 0) continue
      const info = lookupSubagentPath(childId)
      const nickname = typeof info?.nickname === 'string' && info.nickname.length > 0
        ? info.nickname
        : (typeof event?.data?.nickname === 'string' && event.data.nickname.length > 0 ? event.data.nickname : undefined)
      const name = typeof event?.data?.name === 'string' && event.data.name.length > 0
        ? event.data.name
        : (typeof info?.name === 'string' && info.name.length > 0 ? info.name : undefined)
      if (multiAgentVersion === 'v2') {
        const taskPath = info?.taskPath ?? (name === undefined ? undefined : `/root/${name.replace(/^agent-/, '')}`)
        if (typeof taskPath === 'string' && taskPath.length > 0) children.set(taskPath, { kind: 'v2', path: taskPath })
      } else {
        const reference = typeof info?.reference === 'string' && info.reference.length > 0 ? info.reference : childId
        children.set(reference, { kind: 'v1', reference, nickname, name })
      }
    }
    if (children.size === 0) return undefined
    if (multiAgentVersion === 'v2') {
      return [...children.keys()].sort().map((path) => `<agent name="${path}" />`).join('\n')
    }
    return [...children.values()]
      .sort((left, right) => left.reference < right.reference ? -1 : left.reference > right.reference ? 1 : 0)
      .map(({ reference, nickname, name }) => {
        const label = nickname ?? name
        return label === undefined ? `- ${reference}` : `- ${reference}: ${label}`
      })
      .join('\n')
  }
  let lastEmittedSubagents
  const syntheticMessageId = (seed) => `msg_${uuidFrom(seed)}`
  const collabToolName = (name) => {
    if (name === 'wait_agent') return 'wait'
    if (name === 'send_input') return 'send_input'
    if (name === 'resume_agent') return 'resume_agent'
    if (name === 'close_agent') return 'close_agent'
    if (name === 'followup_task') return 'followup_task'
    if (name === 'interrupt_agent') return 'interrupt_agent'
    if (name === 'send_message') return 'send_message'
    if (name === 'list_agents') return 'list_agents'
    return String(name ?? '')
  }
  const parseMaybeJson = (value) => {
    if (value !== null && typeof value === 'object') return value
    if (typeof value !== 'string' || value.length === 0) return undefined
    try {
      const parsed = JSON.parse(value)
      return parsed !== null && typeof parsed === 'object' ? parsed : undefined
    } catch {
      return undefined
    }
  }
  const collabReceiverAgent = (id) => {
    const info = lookupSubagentPath(id)
    const nickname = typeof info?.nickname === 'string' && info.nickname.length > 0 ? info.nickname : undefined
    return {
      thread_id: id,
      ...(nickname === undefined ? {} : { agent_nickname: nickname }),
    }
  }
  const buildCollabAgentItem = (callId, name, callInfo, output, timestampMs) => {
    const tool = collabToolName(name)
    const args = parseMaybeJson(callInfo?.arguments) ?? {}
    const result = parseMaybeJson(output)
    const senderThreadId = shadowThreadId
    const subagentByTaskPath = (taskPath) => {
      if (typeof taskPath !== 'string' || taskPath.length === 0) return undefined
      return listSubagentPaths(rootRawSessionId).find((entry) =>
        entry?.taskPath === taskPath || entry?.taskName === taskPath)
    }
    const resolveAgentId = (value) => {
      const id = String(value ?? '')
      if (id.length === 0) return ''
      return String(subagentByTaskPath(id)?.id ?? id)
    }
    if (name === 'spawn_agent') {
      let childId = String(result?.agent_id ?? result?.thread_id ?? '')
      let childPathInfo = childId.length > 0 ? lookupSubagentPath(childId) : undefined
      if (childId.length === 0 && typeof result?.task_name === 'string') {
        childPathInfo = subagentByTaskPath(result.task_name)
        if (childPathInfo !== undefined) childId = String(childPathInfo.id ?? '')
      }
      const nickname = typeof result?.nickname === 'string' && result.nickname.length > 0
        ? result.nickname
        : (childPathInfo?.nickname ?? lookupSubagentPath(childId)?.nickname)
      const receiverIds = childId.length > 0 ? [childId] : []
      const receiverAgents = childId.length > 0
        ? [{
            thread_id: childId,
            ...(typeof nickname === 'string' && nickname.length > 0 ? { agent_nickname: nickname } : {}),
          }]
        : []
      const prompt = typeof args.message === 'string'
        ? args.message
        : (typeof args.prompt === 'string' ? args.prompt : undefined)
      return {
        type: 'CollabAgentToolCall',
        id: callId,
        tool,
        status: 'completed',
        sender_thread_id: senderThreadId,
        receiver_thread_ids: receiverIds,
        receiver_agents: receiverAgents,
        ...(prompt === undefined ? {} : { prompt }),
        model: activeModel,
        reasoning_effort: effort,
        agents_states: Object.fromEntries(receiverIds.map((id) => [id, 'pending_init'])),
      }
    }
    if (name === 'wait_agent') {
      const targets = Array.isArray(args.targets)
        ? args.targets.map(resolveAgentId).filter((target) => target.length > 0)
        : []
      const rawStatuses = result?.status !== null && typeof result?.status === 'object' ? result.status : {}
      const statuses = Object.fromEntries(Object.entries(rawStatuses).map(([key, value]) => [resolveAgentId(key), value]))
      const receiverIds = targets.length > 0 ? targets : Object.keys(statuses)
      return {
        type: 'CollabAgentToolCall',
        id: callId,
        tool,
        status: 'completed',
        sender_thread_id: senderThreadId,
        receiver_thread_ids: receiverIds,
        receiver_agents: receiverIds.map(collabReceiverAgent),
        agents_states: statuses,
      }
    }
    const receiverIds = []
    if (typeof args.target === 'string' && args.target.length > 0) receiverIds.push(args.target)
    if (Array.isArray(args.targets)) {
      for (const target of args.targets) {
        if (typeof target === 'string' && target.length > 0 && !receiverIds.includes(target)) receiverIds.push(target)
      }
    }
    if (typeof args.id === 'string' && args.id.length > 0 && !receiverIds.includes(args.id)) receiverIds.push(args.id)
    const statuses = result?.status !== null && typeof result?.status === 'object' ? result.status : {}
    return {
      type: 'CollabAgentToolCall',
      id: callId,
      tool,
      status: 'completed',
      sender_thread_id: senderThreadId,
      receiver_thread_ids: receiverIds,
      receiver_agents: receiverIds.map(collabReceiverAgent),
      agents_states: statuses,
    }
  }
  const subagentNotificationText = (message) => {
    const content = Array.isArray(message?.content) ? message.content : []
    const closing = content
      .filter((part) => part?.type === 'text')
      .map((part) => String(part.text ?? ''))
    const closingIndex = closing.findIndex((text) => text === 'Its closing message:')
    const payload = closingIndex === -1 ? '' : closing.slice(closingIndex + 1).join('')
    const senderSessionId = String(message?.source?.senderSessionId ?? '')
    const stopReason = String(message?.source?.stopReason ?? 'completed')
    let status
    if (stopReason === 'completed') status = { completed: payload }
    else if (stopReason === 'aborted') status = 'interrupted'
    else if (stopReason === 'error') status = { errored: payload || 'error' }
    else status = { errored: payload || stopReason }
    return `<subagent_notification>\n${JSON.stringify({ agent_path: senderSessionId, status })}\n</subagent_notification>`
  }
  let ordinal = 0
  const push = (timestampMs, type, payload, metadata = undefined) => {
    const entry = {
      timestamp: iso(timestampMs ?? createdAt),
      ordinal: ordinal++,
      type,
      payload,
      ...(metadata === undefined ? {} : { metadata }),
    }
    entries.push(entry)
    return entry
  }
  let historySequenceCounter = 0
  let currentSampledThrough = 0
  const toolFallbackTokenLimit = (() => {
    const profile = profileFor(model, catalogOptions)
    const limit = profile?.truncationPolicy?.mode === 'tokens' && Number.isFinite(profile.truncationPolicy.limit)
      ? profile.truncationPolicy.limit
      : 10000
    return limit + 2000
  })()
  const metadataForResponseItem = (metaOptions = {}) => {
    const seq = historySequenceCounter + 1
    historySequenceCounter = seq
    const type = metaOptions.payloadType
    const fallback = metaOptions.fallbackTokenLimit
      ?? ((type === 'function_call_output' || type === 'custom_tool_call_output') ? toolFallbackTokenLimit : undefined)
    const metadata = {
      history_sequence: seq,
      sampled_through_sequence: metaOptions.sampledThrough ?? currentSampledThrough,
      ...(metaOptions.retainedSource === undefined ? {} : { retained_source: metaOptions.retainedSource }),
      client_authored: false,
      ...(fallback === undefined ? {} : { fallback_token_limit_override: fallback }),
      ...(metaOptions.userInputOrder === undefined ? {} : { user_input_order: metaOptions.userInputOrder }),
      ...(metaOptions.compactionOutput === true ? { compaction_output: true } : {}),
    }
    return { historySequence: seq, metadata }
  }
  const pushResponseItem = (timestampMs, payload, metaOptions = {}) => {
    const { historySequence, metadata } = metadataForResponseItem({
      ...metaOptions,
      payloadType: payload?.type,
    })
    const entry = push(timestampMs, 'response_item', payload, metadata)
    return { entry, historySequence, metadata }
  }
  const anchoredHookBlocks = []
  const hookContextEntries = new Set()
  const realUserEntries = new Set()
  const steerContextEntries = new Set()
  let openHookBlock = null
  let latestToolCallBatch = null
  let activeToolCallBatch = null
  let steerWindowOpen = false
  const closeHookBlock = () => {
    openHookBlock = null
  }
  const resetToolCallBatches = () => {
    latestToolCallBatch = null
    activeToolCallBatch = null
    steerWindowOpen = false
  }
  const leaveSteerWindow = () => {
    closeHookBlock()
    if (steerWindowOpen) resetToolCallBatches()
  }
  const findToolCallBatch = (callId) => {
    const batch = latestToolCallBatch
    if (batch === null || !batch.callIds.includes(callId)) return undefined
    return batch
  }
  const syntheticUserSourceKinds = new Set([
    'codex-context',
    'codex-skills',
    'codex-hook',
    'codex-hook-prompt',
    'codex-token-budget',
    'codex-token-budget-reminder',
    'codex-token-budget-fallback',
    'codex-mode',
    'codex-model-switch',
    'compact-checkpoint',
    'subagent-settled',
    'agent-message',
    'codex-content-filter',
    'codex-goal-budget',
    'codex-goal-objective',
  ])
  const steerTransparentSourceKinds = new Set([
    'codex-skills',
    'codex-context',
    'codex-token-budget',
    'codex-token-budget-reminder',
    'codex-token-budget-fallback',
    'codex-mode',
    'codex-goal-budget',
    'codex-goal-objective',
    'subagent-settled',
    'agent-message',
  ])
  let pendingSteerContextEntryStart = null
  const finalizePendingSteerContext = () => {
    if (pendingSteerContextEntryStart === null) return
    for (let entryIndex = pendingSteerContextEntryStart; entryIndex < entries.length; entryIndex += 1) {
      steerContextEntries.add(entries[entryIndex])
    }
    pendingSteerContextEntryStart = null
  }
  let systemText = ''
  for (const event of events) {
    if (event?.type !== 'system/message') continue
    const text = textParts(event?.data?.message?.content).join('\n')
    if (text.length > 0) {
      systemText = text
      break
    }
  }
  const baseInstructionsText = shadowBaseInstructions(model, catalogOptions) || systemText
  const sessionWindowId = contextWindowIdsFor(sessionId, 0).firstWindowId
  push(createdAt, 'session_meta', {
    account_scoped: true,
    session_id: isSubagent ? rootThreadId : shadowThreadId,
    id: shadowThreadId,
    ...(isSubagent ? { parent_thread_id: parentThreadId ?? rootThreadId } : {}),
    timestamp: iso(createdAt),
    cwd,
    runtime_workspace_roots: [cwd],
    originator: 'codex_exec',
    cli_version: '0.179.0',
    source: isSubagent
      ? {
          subagent: {
            thread_spawn: {
              parent_thread_id: parentThreadId ?? rootThreadId,
              depth: shadowSubagentDepth,
              agent_path: null,
              agent_nickname: agentNickname ?? null,
              agent_role: null,
            },
          },
        }
      : 'exec',
    thread_source: isSubagent ? 'subagent' : 'user',
    ...(isSubagent && agentNickname !== undefined ? { agent_nickname: agentNickname } : {}),
    model_provider: provider,
    base_instructions: {
      text: baseInstructionsText,
      provenance: { type: 'model', model },
    },
    history_mode: 'paginated',
    ...(isSubagent ? { multi_agent_version: shadowMultiAgentVersion(model, catalogOptions) } : {}),
    context_window: { window_id: sessionWindowId },
  })
  let currentTurn = initialTurn
  let activeModel = initialModel
  let turnModel = initialModel
  let lastWorldStateModel = initialModel
  // Official rollouts only surface the active profile identity once a
  // workspace-write sandbox profile is active; read-only runs keep the legacy
  // thread_settings shape without `active_permission_profile`.
  let activePermissionProfileAvailable = isSubagent && policy?.mode === 'workspace-write'
  let lastThreadSettingsSignature
  const turnTimingByTurn = new Map()
  if (!Number.isFinite(turnTimingByTurn.get(initialTurn)?.startMs)) {
    turnTimingByTurn.set(initialTurn, { startMs: initialTurnStartTime, firstTokenMs: undefined })
  }
  let turnActive = false
  let turnHasAssistant = false
  const syntheticTurnContextIds = new Set()
  const syntheticTurnStartedIds = new Set()
  const syntheticModelSwitchTurnIds = new Set()
  const callInputs = new Map()
  let currentTurnId = initialTurnId
  let sawTurnStart = false
  let initialContextEmitted = false
  let deferredAgentsContextEmitted = false
  const compactionTurnIds = options.compactionTurnIds !== undefined
    ? (Array.isArray(options.compactionTurnIds) ? options.compactionTurnIds.filter((id) => typeof id === 'string' && id.length > 0) : [])
    : (typeof options.compactionTurnId === 'string' && options.compactionTurnId.length > 0 ? [options.compactionTurnId] : [])
  const emittedCompactionTurnIds = new Set()
  let compactionStartIndex = 0
  const buildTurnContextPayload = (turnId, contextModel) => ({
    turn_id: turnId,
    root_turn_id: isSubagent ? (parentRootTurnId ?? turnId) : turnId,
    disabled_plugin_ids: [],
    cwd,
    approval_policy: approvalPolicy,
    approvals_reviewer: 'user',
    permission_profile: permissionProfile,
    ...(activePermissionProfileAvailable ? { active_permission_profile: activePermissionProfile } : {}),
    model: contextModel,
    comp_hash: shadowCompHash(contextModel, catalogOptions),
    multi_agent_version: shadowMultiAgentVersion(contextModel, catalogOptions),
    realtime_active: false,
    effort,
    summary: 'none',
    sandbox_policy: sandboxPolicy,
    file_system_sandbox_policy: fileSystemSandboxPolicy,
  })
  const pushCompactionTurnContext = (compactionTurnId, timestampMs) => {
    if (compactionTurnId === undefined || emittedCompactionTurnIds.has(compactionTurnId)) return
    emittedCompactionTurnIds.add(compactionTurnId)
    push(timestampMs, 'turn_context', buildTurnContextPayload(compactionTurnId, turnModel))
  }
  const pushInitialContext = (timestampMs) => {
    if (initialContextEmitted) return
    initialContextEmitted = true
    for (const item of initialContext.initialResponseItems ?? []) {
      pushResponseItem(timestampMs, item, { sampledThrough: 0 })
    }
    if (initialContext.agentsUserMessage === undefined) {
      pushResponseItem(timestampMs, initialContext.envContextUserMessage, { sampledThrough: 0 })
      push(timestampMs, 'world_state', initialContext.worldState)
    } else {
      // Official Codex groups AGENTS.md instructions with the environment
      // context into a later user message and emits their world_state snapshot
      // as a patch; the initial full snapshot excludes both sections.
      push(timestampMs, 'world_state', initialContext.worldStateWithoutInput)
    }
    if (activeModel !== lastWorldStateModel) {
      pushModelWorldStatePatch(timestampMs, activeModel)
      lastWorldStateModel = activeModel
    }
  }
  const pushDeferredAgentsContext = (timestampMs) => {
    if (initialContext.agentsUserMessage === undefined || deferredAgentsContextEmitted) return
    deferredAgentsContextEmitted = true
    pushResponseItem(timestampMs, initialContext.agentsUserMessage, { sampledThrough: 0 })
    push(timestampMs, 'world_state', initialContext.agentsWorldStatePatch)
  }
  const flushDeferredUserContext = (timestampMs) => {
    if (initialContext.agentsUserMessage !== undefined && !deferredAgentsContextEmitted) {
      pushDeferredAgentsContext(timestampMs)
    }
    if (deferredTurnContext !== null) {
      pushTurnContext(deferredTurnContext.turnId, timestampMs, turnModel, { withThreadSettings: false })
      deferredTurnContext = null
    }
  }
  const pushTaskStarted = (turnId, timestampMs, contextModel = activeModel) => {
    const rootTurnId = isSubagent ? (parentRootTurnId ?? turnId) : turnId
    const attributionParentTurnId = isSubagent ? (parentTurnId ?? rootTurnId) : null
    const modelWindow = modelContextWindow(contextModel)
    push(timestampMs, 'event_msg', {
      type: 'task_started',
      turn_attribution: {
        turn_id: turnId,
        turn_trigger: 'exec',
        parent_turn_id: attributionParentTurnId,
        initiating_agent_path: null,
        root_turn_id: rootTurnId,
      },
      turn_id: turnId,
      root_turn_id: rootTurnId,
      started_at: Math.floor((Number(timestampMs) || Date.now()) / 1000),
      ...(modelWindow === null ? {} : { model_context_window: modelWindow }),
      collaboration_mode_kind: 'default',
    })
  }
  const pushModelWorldStatePatch = (timestampMs, nextModel) => {
    const nextProfile = profileFor(nextModel, catalogOptions)
    if (nextProfile?.useResponsesLite === true) {
      let usageHint
      try {
        const roleRoot = loadGpt6Assets(nextModel, catalogOptions)?.roleRoot ?? ''
        const wrapped = roleRoot.includes('<multi_agent_role>')
          ? roleRoot
          : `<multi_agent_role>${roleRoot}</multi_agent_role>`
        usageHint = shadowFragmentHash('developer', wrapped)
      } catch {
        usageHint = undefined
      }
      push(timestampMs, 'world_state', {
        full: false,
        state: {
          collaboration_mode: { model: nextModel },
          model: {
            model: nextModel,
            instructions: shadowFragmentHash('developer', shadowBaseInstructions(nextModel, catalogOptions)),
          },
          multi_agent_mode: usageHint === undefined ? {} : { usage_hint_hash: usageHint },
          ...(usageHint === undefined ? {} : { multi_agent_usage_hint: usageHint }),
        },
      })
      return
    }
    push(timestampMs, 'world_state', {
      full: false,
      state: {
        collaboration_mode: { model: nextModel },
        model: nextModel,
      },
    })
  }
  const threadSettingsFor = (contextModel) => ({
    model: contextModel,
    model_provider_id: provider,
    approval_policy: approvalPolicy,
    approvals_reviewer: 'user',
    requested_approvals_reviewer: 'user',
    permission_profile: permissionProfile,
    ...(activePermissionProfileAvailable ? { active_permission_profile: activePermissionProfile } : {}),
    cwd,
    runtime_workspace_roots: [cwd],
    reasoning_effort: effort,
    ...(isSubagent ? { reasoning_summary: 'none' } : {}),
    collaboration_mode: {
      mode: 'default',
      settings: {
        model: contextModel,
        reasoning_effort: effort,
        developer_instructions: null,
      },
    },
    disabled_plugin_ids: [],
    guardian_retention: { assistant_record_bytes: 3600, user_record_bytes: 3600 },
  })
  const pushThreadSettingsApplied = (contextModel, timestampMs, settingsOptions = {}) => {
    const threadSettings = threadSettingsFor(contextModel)
    const signature = JSON.stringify(threadSettings)
    if (settingsOptions.force === false && signature === lastThreadSettingsSignature) return false
    lastThreadSettingsSignature = signature
    push(timestampMs, 'event_msg', {
      type: 'thread_settings_applied',
      thread_id: shadowThreadId,
      thread_settings: threadSettings,
    })
    return true
  }
  const pushTurnContext = (turnId, timestampMs, contextModel = turnModel, options = {}) => {
    push(timestampMs, 'turn_context', buildTurnContextPayload(turnId, contextModel))
    if (options.withThreadSettings !== false) pushThreadSettingsApplied(contextModel, timestampMs, { force: true })
  }
  const pushItemCompleted = (turnId, item, startedMs, completedMs = startedMs) => {
    push(completedMs, 'event_msg', {
      type: 'item_completed',
      thread_id: shadowThreadId,
      turn_id: turnId,
      item,
      started_at_ms: Math.round(Number(startedMs) || 0),
      completed_at_ms: Math.round(Number(completedMs) || 0),
    })
  }
  const modelSwitchFollowedByCompaction = (startIndex) => {
    if (options.preCompact === true) return true
    for (let index = startIndex + 1; index < events.length; index += 1) {
      const candidate = events[index]
      if (candidate?.type === 'compaction/start') return true
      if (candidate?.type === 'user/message') {
        const sourceKind = candidate?.data?.source?.kind
        if (sourceKind === undefined || sourceKind === 'user') return false
      }
    }
    return false
  }
  const pushModelSwitchDeveloperBlocks = (blocks, turnId, timestampMs, modelName) => {
    if (!Array.isArray(blocks) || blocks.length === 0) return false
    let emitted = false
    for (const [blockIndex, block] of blocks.entries()) {
      const kind = block.startsWith('<model_instructions>')
        ? 'model.instructions'
        : block.startsWith('<multi_agent_role>')
          ? 'multi_agent.role_instructions'
          : block.startsWith('<multi_agent_mode>')
            ? 'multi_agent.mode_instructions'
            : 'model_switch.instructions'
      const provenance = kind === 'multi_agent.role_instructions' || kind === 'multi_agent.mode_instructions'
        ? [{ type: 'tool', namespace: 'collaboration' }]
        : [{ type: 'harness', hook: false }]
      pushResponseItem(timestampMs, {
        type: 'message',
        id: `msg_${uuidFrom(`shadow-model-switch\0${sessionId}\0${turnId}\0${blockIndex}\0${modelName}`)}`,
        role: 'developer',
        content: [{ type: 'input_text', text: block }],
        internal_chat_message_metadata_passthrough: responseItemMetadata(
          [kind],
          provenance,
          { turnId, time: timestampMs / 1000 },
        ),
      })
      emitted = true
    }
    return emitted
  }
  const pushTurnStarted = (turn, turnId, timestampMs, initial = false) => {
    pushTaskStarted(turnId, timestampMs, initial ? model : turnModel)
    if (initial) pushInitialContext(timestampMs)
    pushTurnContext(turnId, timestampMs)
    if (initial && !isSubagent && policy?.mode === 'workspace-write') activePermissionProfileAvailable = true
  }
  let skippedInitialEnvMessage = false
  let activeCompaction = null
  let deferredTurnContext = null
  let compactionEndCount = 0
  let compactionSummaryIndex = 0
  let lastCompactionEndSeq = -1
  let tokenBudgetContextSeen = false
  let tokenBudgetMessageSeen = undefined
  const conversationMessages = []
  const surfaceNodes = []
  const pendingUserInputIds = new Set()
  const resetDetachedMessages = new Set()
  let carryoverMessages = []
  let carryoverCheckpointSeq = undefined
  let nextConversationOrder = 0
  let compactionSummaryText = undefined
  let compactionCheckpointText = undefined
  let lastTokenUsageRecord = undefined
  let pendingTokenCount = null
  const tokenCountFlushEvents = new Set([
    'assistant/message', 'user/message', 'turn/start', 'turn/end',
    'step/end', 'system/message', 'developer/message', 'model/selection',
    'compaction/start', 'compaction/summary', 'compaction/end',
  ])
  const queueTokenCount = (payload) => {
    pendingTokenCount = payload
  }
  const tokenCountPayload = (lastUsage, includesReasoning = false, modelName = model) => ({
    type: 'token_count',
    info: {
      total_token_usage: { ...threadUsage },
      last_token_usage: lastUsage ?? zeroUsage(),
      last_usage_includes_reasoning: includesReasoning,
      ...(modelContextWindow(modelName) === null ? {} : { model_context_window: modelContextWindow(modelName) }),
    },
    rate_limits: officialRateLimits(),
  })
  const flushTokenCount = (timestampMs) => {
    if (pendingTokenCount === null) return
    const payload = pendingTokenCount
    pendingTokenCount = null
    push(timestampMs, 'event_msg', payload)
  }
  let lastAssistantText = null
  let lastEventTime = createdAt
  const callKinds = new Map()
  const emittedCallsByTurn = new Map()
  const emittedToolResultsByTurn = new Map()
  const emittedCallsForTurn = (turn) => {
    let calls = emittedCallsByTurn.get(turn)
    if (calls === undefined) {
      calls = new Set()
      emittedCallsByTurn.set(turn, calls)
    }
    return calls
  }
  const emittedResultsForTurn = (turn) => {
    let results = emittedToolResultsByTurn.get(turn)
    if (results === undefined) {
      results = new Set()
      emittedToolResultsByTurn.set(turn, results)
    }
    return results
  }
  const completedToolResultIds = new Set()
  for (const event of events) {
    if (event?.type !== 'tool/result') continue
    const callId = String(event?.data?.message?.toolCallId ?? '')
    if (callId.length > 0) completedToolResultIds.add(callId)
  }
  const persistedToolResultIds = new Set(completedToolResultIds)
  const pendingResults = Array.isArray(options.pendingToolResults) && options.pendingToolResults.length > 0
    ? options.pendingToolResults.filter((entry) => entry !== null && typeof entry === 'object')
    : (options.pendingToolResult !== null && typeof options.pendingToolResult === 'object'
      ? [options.pendingToolResult]
      : [])
  for (const pending of pendingResults) {
    if (typeof pending?.callId === 'string' && pending.callId.length > 0) {
      completedToolResultIds.add(pending.callId)
    }
  }
  const pendingCallIds = new Set(pendingResults
    .map((entry) => String(entry?.callId ?? ''))
    .filter((id) => id.length > 0))
  const uncommittedPendingCallIds = new Set([...pendingCallIds].filter((id) => !persistedToolResultIds.has(id)))
  let pendingBatchStartIndex = -1
  let pendingBatchCallIds = new Set()
  if (pendingCallIds.size > 0) {
    for (let index = 0; index < events.length; index += 1) {
      const candidate = events[index]
      if (candidate?.type !== 'assistant/message') continue
      const blocks = contentBlocks(candidate?.data?.message?.content)
      const callIds = blocks
        .filter((block) => block?.type === 'tool-call')
        .map((block) => String(block.id ?? ''))
        .filter((id) => id.length > 0)
      if (callIds.some((id) => pendingCallIds.has(id))) {
        pendingBatchStartIndex = index
        pendingBatchCallIds = new Set(callIds.filter((id) => uncommittedPendingCallIds.has(id)))
      }
    }
    if (pendingBatchStartIndex < 0) pendingBatchCallIds = new Set(uncommittedPendingCallIds)
  }
  const deferredToolOutputs = []
  const flushDeferredToolOutputs = (timestampMs, include = undefined) => {
    if (deferredToolOutputs.length === 0) return
    const queued = deferredToolOutputs.splice(0, deferredToolOutputs.length)
    for (const output of queued) {
      if (include !== undefined && !include(output)) continue
      const pushed = pushResponseItem(output.timestampMs ?? timestampMs, output.payload)
      if (output.batch !== undefined && output.batch !== null) {
        output.batch.outputs.push({ callId: output.callId, entry: pushed.entry })
      }
    }
  }
  const turnUsage = new Map()
  const responseUsageIndex = new Map()
  const threadUsage = {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
  }
  const toolResponseItemInfo = new Map()
  const replayStateForMessage = (message) => {
    const response = message?.source?.replayState?.response
    const toolItems = Array.isArray(response?.toolItems)
      ? response.toolItems.filter((item) => item !== null && typeof item === 'object')
      : []
    const messageItems = Array.isArray(response?.messageItems)
      ? response.messageItems.filter((item) => item !== null && typeof item === 'object' && typeof item.id === 'string' && item.id.length > 0)
      : []
    const reasoningItems = Array.isArray(response?.reasoningItems)
      ? response.reasoningItems.filter((item) => item !== null && typeof item === 'object')
      : []
    return { toolItems, messageItems, reasoningItems }
  }

  const emitToolCall = (block, timestampMs, baseId, index, blockInfo = {}) => {
    const callIdForInfo = String(block?.id ?? '')
    const knownInfo = callIdForInfo.length > 0 ? toolResponseItemInfo.get(callIdForInfo) : undefined
    const mapped = mapAssistantBlock(block, baseId, index, {
      turnId: blockInfo.turnId ?? currentTurnId,
      itemId: blockInfo.itemId ?? knownInfo?.id,
      namespace: blockInfo.namespace ?? knownInfo?.namespace,
    })
    if (mapped === undefined) return undefined
    const callId = mapped.call_id
    if (callIdForInfo.length > 0 && mapped.type !== 'tool_search_call') {
      toolResponseItemInfo.set(callIdForInfo, {
        id: mapped.id,
        namespace: mapped.namespace,
        name: mapped.name,
      })
    }
    if (block?.type === 'tool-call') {
      const kind = isApplyPatch(block.name)
        ? 'apply_patch'
        : isToolSearch(block.name) ? 'tool_search' : String(block.name ?? '')
      callKinds.set(String(block.id ?? ''), kind)
      const callKey = String(mapped.call_id ?? block.id ?? '')
      if (callKey.length > 0) {
        callInputs.set(callKey, {
          name: String(mapped.name ?? block.name ?? ''),
          arguments: String(block.arguments ?? ''),
          timestampMs,
        })
      }
      if (isToolSearch(block.name)) callKinds.set(String(mapped.call_id ?? ''), 'tool_search')
    }
    const userOrder = mapped.type === 'function_call' ? nextConversationOrder++ : undefined
    pushResponseItem(timestampMs, mapped, {
      ...(userOrder === undefined ? {} : { userInputOrder: userOrder }),
    })
    return mapped
  }

  const buildCommandExecutionItem = (callId, callInfo, output, timestampMs) => {
    let parsedArgs = {}
    try {
      parsedArgs = JSON.parse(callInfo?.arguments || '{}') ?? {}
    } catch {
      parsedArgs = {}
    }
    const exitMatch = /Process exited with code (-?\d+)/.exec(output)
    const wallMatch = /Wall time: ([0-9.]+) seconds/.exec(output)
    const outputMatch = /\nOutput:\n([\s\S]*)$/.exec(output)
    const exitCode = exitMatch === null ? undefined : Number(exitMatch[1])
    const wallSeconds = wallMatch === null ? 0 : Number(wallMatch[1])
    const durationSeconds = Number.isFinite(wallSeconds) ? Math.max(0, wallSeconds) : 0
    const durationSecs = Math.floor(durationSeconds)
    const durationNanos = Math.round((durationSeconds - durationSecs) * 1e9)
    const commandText = typeof parsedArgs.cmd === 'string' ? parsedArgs.cmd : ''
    const shell = typeof parsedArgs.shell === 'string' && parsedArgs.shell.length > 0
      ? parsedArgs.shell
      : '/bin/bash'
    const shellFlag = parsedArgs.login === false ? '-c' : '-lc'
    const workdir = typeof parsedArgs.workdir === 'string' && parsedArgs.workdir.length > 0
      ? resolve(cwd, parsedArgs.workdir)
      : cwd
    return {
      type: 'CommandExecution',
      id: callId,
      process_id: String(process.pid),
      command: [shell, shellFlag, commandText],
      cwd: pathToFileURL(workdir).href,
      parsed_cmd: [{ type: 'unknown', cmd: commandText }],
      source: 'unified_exec_startup',
      status: exitCode === undefined || exitCode === 0 ? 'completed' : 'failed',
      aggregated_output: outputMatch === null ? output : outputMatch[1],
      ...(exitCode === undefined ? {} : { exit_code: exitCode }),
      duration: { secs: durationSecs, nanos: durationNanos },
    }
  }

  const buildFileChangeItem = (callId, callInfo, output, timestampMs) => {
    const patchInput = extractPatchInput(callInfo?.arguments ?? '')
    const changes = shadowApplyPatchChanges(patchInput, cwd)
    const stdoutMatch = /\nOutput:\n([\s\S]*)$/.exec(output)
    const stdout = stdoutMatch === null ? output : stdoutMatch[1]
    const exitCodeMatch = /Exit code: (-?\d+)/.exec(output)
    const status = exitCodeMatch === null
      ? (/Success\./.test(stdout) ? 'completed' : 'failed')
      : (Number(exitCodeMatch[1]) === 0 ? 'completed' : 'failed')
    return {
      type: 'FileChange',
      id: callId,
      changes,
      status,
      stdout,
      stderr: '',
    }
  }

  const zeroUsage = () => ({
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
  })

  const withMetadata = (message, metadata) => ({
    ...message,
    internal_chat_message_metadata_passthrough: metadata,
  })

  const responseItemMetadata = (kinds, provenances, options = {}) => ({
    ...(typeof options.turnId === 'string' && options.turnId.length > 0 ? { turn_id: options.turnId } : {}),
    ...(Number.isFinite(options.time) ? { create_time: options.time } : {}),
    content_item_kinds: kinds,
    ...(Array.isArray(provenances) && provenances.length > 0
      ? { content_item_metadata: provenances.map((provenance) => ({ provenance })) }
      : {}),
  })

  const officialRateLimits = () => ({
    limit_id: 'codex',
    limit_name: null,
    primary: null,
    secondary: null,
    credits: null,
    individual_limit: null,
    spend_control_reached: null,
    plan_type: null,
    rate_limit_reached_type: null,
  })

  const modelContextWindow = (modelName = model) => {
    const currentProfile = profileFor(modelName, catalogOptions)
    if (typeof currentProfile?.contextWindow === 'number' && currentProfile.contextWindow > 0) {
      return Math.round(currentProfile.contextWindow * 0.95)
    }
    return null
  }

  const officialMessageId = (id) => {
    const value = String(id ?? '')
    return value.startsWith('msg_') ? value : `msg_${value}`
  }
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  const assistantFallbackId = (id) => officialMessageId(id)
  const retainedSourceFor = (messageId, role, turnId, complete) => ({
    id: {
      message_id: officialMessageId(messageId),
      turn_id: turnId,
      role,
    },
    revision: shadowRetainedRevision(`${sessionId}:${role}:${officialMessageId(messageId)}`),
    complete,
  })
  const textByteLength = (text) => Buffer.byteLength(String(text ?? ''), 'utf8')
  const retainedCompleteFor = (text) => textByteLength(text) <= 3600
  const fallbackToolOutputId = (prefix, callId, eventIndex) =>
    `${prefix}_${uuidFrom(`shadow-tool-output\0${sessionId}\0${callId}\0${eventIndex}`)}`

  const initialDeveloperReplacement = (turnId) => withMetadata({
    type: 'message',
    id: initialContext.developerMessage.id,
    role: 'developer',
    content: initialContext.developerMessage.content,
  }, {
    turn_id: turnId,
    content_item_kinds: ['host_skills.instructions', 'permissions.instructions', 'tools.deferred_namespaces'],
    content_item_metadata: [
      { provenance: { type: 'skills' } },
      { provenance: { type: 'harness', hook: false } },
      { provenance: { type: 'tool', namespace: 'tool_search' } },
    ],
  })

  const initialEnvironmentReplacement = (turnId, contextMessage = undefined) => {
    const hasAgents = initialContext.agentsUserMessage !== undefined
    const base = contextMessage ?? (hasAgents ? initialContext.agentsUserMessage : initialContext.envContextUserMessage)
    const contentParts = Array.isArray(base.content) ? base.content.filter((part) => typeof part?.text === 'string') : []
    const agentsPart = hasAgents || contentParts.some((part) => part.text.startsWith('# AGENTS.md instructions'))
    const kinds = []
    const metadata = []
    if (agentsPart && contentParts.some((part) => part.text.startsWith('# AGENTS.md instructions'))) {
      kinds.push('agents_md.instructions')
      metadata.push({ provenance: { type: 'agents_md' } })
    }
    if (contentParts.some((part) => part.text.startsWith('<environment_context>'))) {
      kinds.push('environments.environment_context')
      metadata.push({ provenance: { type: 'harness', hook: false } })
    }
    if (kinds.length === 0) {
      kinds.push('environments.environment_context')
      metadata.push({ provenance: { type: 'harness', hook: false } })
    }
    return withMetadata({
      type: 'message',
      id: officialMessageId(base.id),
      role: 'user',
      content: contentParts.map((part) => ({ type: 'input_text', text: part.text })),
    }, {
      turn_id: turnId,
      content_item_kinds: kinds,
      content_item_metadata: metadata,
    })
  }

  const initialTokenBudgetReplacement = (turnId, windowNumber) => {
    const source = activeCompaction?.tokenBudgetMessage ?? tokenBudgetMessageSeen
      ?? shadowTokenBudgetContext({
        sessionId,
        windowNumber,
        agentPath: options.agentPath ?? '/root',
        contextWindowAsToolOutput: options.contextWindowAsToolOutput === true,
      })
    if (source.type === 'function_call_output') {
      return {
        type: 'function_call_output',
        id: String(source.id),
        name: 'thread_hint',
        namespace: 'agent',
        output: String(source.output ?? ''),
        internal_chat_message_metadata_passthrough: { turn_id: turnId },
      }
    }
    const runtimeConfig = getTokenBudgetRuntimeConfig()
    const contextWindowAsToolOutput = options.contextWindowAsToolOutput === true
      || runtimeConfig?.contextWindowAsToolOutput === true
    const content = (Array.isArray(source.content) ? source.content : [])
      .filter((part) => typeof part?.text === 'string')
      .map((part) => ({ type: 'input_text', text: part.text }))
    if (contextWindowAsToolOutput) {
      return {
        type: 'function_call_output',
        id: `fco_${uuidFrom(`shadow-token-budget\0${sessionId}\0${windowNumber}`)}`,
        name: 'thread_hint',
        namespace: 'agent',
        output: content.map((part) => part.text).join('\n'),
        internal_chat_message_metadata_passthrough: { turn_id: turnId },
      }
    }
    return withMetadata({
      type: 'message',
      id: officialMessageId(source.id),
      role: 'developer',
      content,
    }, {
      turn_id: turnId,
      content_item_kinds: content.map(() => 'token_budget.context_window'),
      content_item_metadata: content.map(() => ({ provenance: { type: 'harness', hook: false } })),
    })
  }

  const sequenceForEvent = (event, index) => {
    const value = Number(event?.seq)
    return Number.isFinite(value) ? value : index
  }

  const liveConversationMessages = () => {
    const bySeq = new Map()
    for (const message of conversationMessages) {
      if (Number.isFinite(Number(message.seq))) bySeq.set(Number(message.seq), message)
    }
    const live = []
    for (const seq of surfaceNodes) {
      const message = bySeq.get(Number(seq))
      if (message !== undefined) live.push(message)
    }
    return live
  }

  const eligibleMessagesForCompaction = (options = {}) => {
    const includeDetached = options.includeDetached === true
    const preCheckpoint = Array.isArray(activeCompaction?.preCheckpointMessages)
      ? activeCompaction.preCheckpointMessages
      : liveConversationMessages()
    const liveAfter = new Set(liveConversationMessages())
    const shadowed = new Set(
      Array.isArray(activeCompaction?.shadowedSeqs)
        ? activeCompaction.shadowedSeqs.map((seq) => Number(seq))
        : [],
    )
    const preCheckpointSet = new Set(preCheckpoint)
    const seen = new Set()
    const eligible = []
    for (const message of [...carryoverMessages, ...preCheckpoint]) {
      if (seen.has(message)) continue
      if (!includeDetached
        && preCheckpointSet.has(message)
        && !shadowed.has(Number(message.seq))
        && !liveAfter.has(message)) {
        continue
      }
      seen.add(message)
      eligible.push(message)
    }
    return eligible
  }

  const replacementPartsFor = (message) => {
    if (message.kind === 'hook-prompt') {
      const sourceParts = Array.isArray(message.content) && message.content.length > 0
        ? message.content
        : [{ type: 'input_text', text: message.text ?? '' }]
      const parts = []
      for (const block of sourceParts) {
        if (block?.type === 'input_image') {
          parts.push({
            image: { ...block },
            kind: 'unknown',
            metadata: { provenance: { type: 'harness', hook: true } },
          })
        } else if (typeof block?.text === 'string') {
          parts.push({
            text: block.text,
            kind: 'unknown',
            metadata: { provenance: { type: 'harness', hook: true } },
          })
        }
      }
      return {
        hookPrompt: true,
        parts,
        allText: parts.every((part) => typeof part.text === 'string'),
      }
    }
    const sourceParts = Array.isArray(message.content) && message.content.length > 0
      ? message.content
      : [{ type: 'input_text', text: message.text ?? '' }]
    const contentKinds = Array.isArray(message.contentKinds) ? message.contentKinds : []
    const contentProvenances = Array.isArray(message.contentProvenances)
      ? message.contentProvenances
      : []
    const parts = []
    for (let index = 0; index < sourceParts.length; index += 1) {
      const block = sourceParts[index]
      const kind = typeof contentKinds[index] === 'string' && contentKinds[index].length > 0
        ? contentKinds[index]
        : undefined
      const provenance = contentProvenances[index] !== undefined
        ? contentProvenances[index]
        : { type: 'user' }
      const metadata = { provenance }
      if (block?.type === 'input_image' || block?.type === 'image' || block?.type === 'input_audio') {
        parts.push({
          media: { ...block },
          kind: kind ?? (block.type === 'input_audio' ? 'user.audio' : 'user.image'),
          metadata,
          nonText: true,
        })
      } else if (typeof block?.text === 'string') {
        parts.push({
          text: block.text,
          kind: kind ?? 'user.text',
          metadata,
        })
      } else if (block?.type === 'input_text' || block?.type === 'text') {
        parts.push({
          text: '',
          kind: kind ?? 'user.text',
          metadata,
        })
      }
    }
    return {
      hookPrompt: false,
      parts,
      allText: parts.every((part) => typeof part.text === 'string'),
    }
  }

  const contentItemForPart = (part) => {
    if (part.image !== undefined) return { ...part.image }
    if (part.media !== undefined) return { ...part.media }
    return { type: 'input_text', text: String(part.text ?? '') }
  }

  const preservedReplacementFor = (prepared) => {
    if (prepared.hookPrompt) {
      return {
        content: prepared.parts.map(contentItemForPart),
        metadataFields: {
          content_item_metadata: prepared.parts.map((part) => ({ ...part.metadata })),
        },
        truncated: false,
      }
    }
    return {
      content: prepared.parts.map(contentItemForPart),
      metadataFields: {
        content_item_kinds: prepared.parts.map((part) => part.kind ?? 'user.text'),
        content_item_metadata: prepared.parts.map((part) => ({ ...part.metadata })),
      },
      truncated: false,
    }
  }

  const truncatedReplacementFor = (truncated) => ({
    content: truncated.parts.map(contentItemForPart),
    metadataFields: {
      content_item_kinds: truncated.parts.map((part) => part.kind ?? 'unknown'),
      content_item_metadata: truncated.parts.map((part) => ({ ...(part.metadata ?? {}) })),
    },
    truncated: truncated.truncated === true,
  })

  const selectReplacementUsers = (userMessages) => {
    let remaining = COMPACT_USER_MESSAGE_MAX_TOKENS
    const selected = new Map()
    for (let index = userMessages.length - 1; index >= 0; index -= 1) {
      if (remaining <= 0) break
      const message = userMessages[index]
      const prepared = replacementPartsFor(message)
      const combined = prepared.parts
        .filter((part) => typeof part.text === 'string')
        .map((part) => part.text)
        .join('')
      const tokens = approxTokenCount(combined)
      if (prepared.hookPrompt) {
        if (tokens <= remaining) {
          selected.set(message, preservedReplacementFor(prepared))
          remaining -= tokens
        } else {
          selected.set(message, truncatedReplacementFor(truncateAnnotatedParts(prepared.parts, remaining)))
          remaining = 0
        }
        continue
      }
      if (tokens <= remaining && prepared.allText) {
        selected.set(message, preservedReplacementFor(prepared))
        remaining -= tokens
        continue
      }
      const textParts = prepared.parts.filter((part) => typeof part.text === 'string')
      if (textParts.length === 0) continue
      selected.set(message, truncatedReplacementFor(truncateAnnotatedParts(textParts, remaining)))
      remaining = Math.max(0, remaining - tokens)
    }
    return selected
  }

  const retainedContextFor = (messages, options = {}) => {
    const userMessages = []
    const assistantMessages = []
    const entriesById = new Map()
    const entryByMessage = new Map()
    let fallbackOrder = 0
    let maxOrder = -1
    for (const message of messages) {
      if (message.role === 'assistant' && (message.text ?? '').length === 0) {
        // Official Codex reserves a retained order for every assistant message
        // stream start, including tool-call-only messages that are not retained
        // as assistant text entries.
        if (!Number.isFinite(message.order)) fallbackOrder += 1
        continue
      }
      const byteLength = Buffer.byteLength(message.text ?? '', 'utf8')
      const withinBytes = byteLength <= 3600
      // Official retained HookPrompt records have no content_item_kinds, so
      // they are never marked complete even when their XML fits the record cap.
      const complete = message.kind === 'hook-prompt' ? false : withinBytes
      const text = withinBytes ? message.text : ''
      const messageId = officialMessageId(message.id)
      const revision = shadowRetainedRevision(`${sessionId}:${message.role}:${messageId}`)
      const order = Number.isFinite(message.order) ? message.order : fallbackOrder++
      maxOrder = Math.max(maxOrder, order)
      const entry = {
        revision,
        order,
        turn_id: message.turnId,
        message_id: messageId,
        text,
        complete,
      }
      if (message.role === 'user') userMessages.push(entry)
      else assistantMessages.push(entry)
      entriesById.set(`${message.role}\0${messageId}`, entry)
      entryByMessage.set(message, entry)
    }
    const nextOrder = Math.max(
      Number.isFinite(options.nextOrder) ? options.nextOrder : nextConversationOrder,
      maxOrder + 1,
      fallbackOrder,
    )
    return {
      retainedContext: {
        verified_answers: [],
        incomplete: false,
        user_messages: userMessages,
        user_messages_incomplete: false,
        assistant_messages: assistantMessages,
        message_retention: {
          thread_id: shadowThreadId,
          assistant_record_bytes: 3600,
          user_record_bytes: 3600,
        },
        assistant_messages_incomplete: false,
        next_order: nextOrder,
      },
      entriesById,
      entryByMessage,
    }
  }

  const buildCompactionTokenUsageRecord = (usage, turnId, responseId, modelName) => {
    const currentHookTurnId = hookTurnIdForSession(sessionId, currentTurn)
    const turnKey = turnId === currentHookTurnId ? currentTurn : `compaction:${turnId}`
    const turnTotal = turnUsage.get(turnKey) ?? zeroUsage()
    addUsage(turnTotal, usage)
    addUsage(threadUsage, usage)
    turnUsage.set(turnKey, turnTotal)
    return {
      thread_id: shadowThreadId,
      turn_id: turnId,
      session_id: sessionRecordId,
      root_turn_id: usageRootTurnId(turnId),
      response_id: responseId,
      model: modelName,
      usage,
      turn_token_usage: { ...turnTotal },
      thread_token_usage: { ...threadUsage },
    }
  }

  const buildResumeMetadata = (compactionTurnId) => {
    const currentHookTurnId = hookTurnIdForSession(sessionId, currentTurn)
    const manualStandalone = compactionTurnId !== currentHookTurnId
    const attributionTurnId = manualStandalone ? currentHookTurnId : compactionTurnId
    return {
      dynamic_tools: {
        thread_id: shadowThreadId,
        tools: [],
      },
      multi_agent_version: shadowMultiAgentVersion(model, catalogOptions),
      last_started_turn_id: compactionTurnId,
      turn_attribution: {
        turn_id: attributionTurnId,
        turn_trigger: 'exec',
        parent_turn_id: isSubagent ? (parentTurnId ?? null) : null,
        initiating_agent_path: null,
        root_turn_id: isSubagent ? (parentRootTurnId ?? attributionTurnId) : attributionTurnId,
      },
      previous_turn_settings: {
        model,
        comp_hash: shadowCompHash(model, catalogOptions),
        realtime_active: false,
      },
    }
  }

  const buildCompactionReplacement = ({ windowNumber, timestampMs }) => {
    const compactionTurnId = activeCompaction.turnId
    const isSummary = activeCompaction.summary !== undefined
    const seenTokenBudget = tokenBudgetContextSeen || activeCompaction.tokenBudgetMessage !== undefined
    const replacementIsRlite = profileFor(activeModel, catalogOptions)?.useResponsesLite === true
    let replacementWorldState = initialContext.worldState
    const replacement = []
    const metadataEntries = []
    const addNewReplacementItem = (item) => {
      const historySequence = historySequenceCounter + 1
      historySequenceCounter = historySequence
      replacement.push(item)
      metadataEntries.push({
        history_sequence: historySequence,
        sampled_through_sequence: currentSampledThrough,
        client_authored: false,
      })
      return item
    }
    if (replacementIsRlite) {
      const sessionV2 = shadowMultiAgentVersion(model, catalogOptions) === 'v2'
      const replacementContext = buildInitialShadowContext({
        sessionId,
        agentId: options.agentId,
        cwd,
        model: activeModel,
        policy,
        events,
        codexHome: options.codexHome,
        environmentTimezone: options.environmentTimezone,
        ...(options.environmentIds === undefined ? {} : { environmentIds: options.environmentIds }),
        isSubagent,
        isReview: options.isReview === true,
        dshSkills: options.dshSkills,
        pathlessHostSkills: options.pathlessHostSkills,
        trustProject: options.trustProject === true,
        requirementsLayers,
        requirementsPath,
        exposeSpawnAgentServiceTier: options.exposeSpawnAgentServiceTier,
        tools: requestTools,
        transportConfig,
        sessionFlagsToml: options.sessionFlagsToml ?? transportConfig.sessionFlagsToml,
        effort,
        turnId: compactionTurnId,
        now: timestampMs,
        turnStartTime: (() => {
          for (let index = events.length - 1; index >= 0; index -= 1) {
            const event = events[index]
            if (event?.type !== 'turn/start') continue
            if (Number.isFinite(Number(event.time))) return Number(event.time)
          }
          return undefined
        })(),
        legacyRliteSurface: !sessionV2,
        toolsMapOverride: initialContext.toolsMap,
        ...catalogOptions,
      })
      for (const item of replacementContext.initialResponseItems ?? []) addNewReplacementItem(item)
      if (seenTokenBudget) {
        addNewReplacementItem(initialTokenBudgetReplacement(compactionTurnId, isSummary ? windowNumber - 1 : windowNumber))
      }
      addNewReplacementItem(initialEnvironmentReplacement(compactionTurnId, replacementContext.envContextUserMessage))
      replacementWorldState = replacementContext.worldState
    } else {
      addNewReplacementItem(initialDeveloperReplacement(compactionTurnId))
      if (seenTokenBudget) {
        addNewReplacementItem(initialTokenBudgetReplacement(compactionTurnId, isSummary ? windowNumber - 1 : windowNumber))
      }
      const envMessage = isSummary
        ? initialEnvironmentReplacement(compactionTurnId)
        : initialEnvironmentReplacement(compactionTurnId, activeCompaction.freshContextMessage)
      addNewReplacementItem(envMessage)
    }
    const eligibleMessages = eligibleMessagesForCompaction({ includeDetached: !isSummary })
    const { retainedContext, entriesById, entryByMessage } = retainedContextFor(
      eligibleMessages,
      {},
    )
    if (pendingUserInputIds.size > 0) {
      retainedContext.next_order += pendingUserInputIds.size
    }
    if (isSummary) {
      const eligibleUserMessages = eligibleMessages.filter((message) =>
        message.role === 'user' && !resetDetachedMessages.has(message))
      const selectedUsers = selectReplacementUsers(eligibleUserMessages)
      for (const source of eligibleUserMessages) {
        const selected = selectedUsers.get(source)
        const entry = entryByMessage.get(source)
        if (selected === undefined || entry === undefined) continue
        const item = withMetadata({
          type: 'message',
          id: entry.message_id,
          role: 'user',
          content: selected.content.map((part) => ({ ...part })),
        }, {
          turn_id: entry.turn_id,
          ...(source?.timestampMs === undefined ? {} : { create_time: source.timestampMs / 1000 }),
          ...selected.metadataFields,
        })
        replacement.push(item)
        const retainedHistorySequence = Number.isInteger(source?.historySequence)
          ? source.historySequence
          : (source?.seq ?? replacement.length - 1)
        metadataEntries.push({
          history_sequence: retainedHistorySequence,
          sampled_through_sequence: Number.isInteger(source?.sampledThrough) ? source.sampledThrough : 0,
          retained_source: {
            id: {
              message_id: entry.message_id,
              turn_id: entry.turn_id,
              role: 'user',
            },
            revision: entry.revision,
            complete: entry.complete && !selected.truncated,
          },
          client_authored: false,
          user_input_order: entry.order,
        })
      }
      const summaryMessage = shadowSummaryMessage(activeCompaction.summary)
      addNewReplacementItem(withMetadata({
        type: 'message',
        id: syntheticMessageId(`shadow-summary\0${sessionId}\0${compactionTurnId}\0${windowNumber}`),
        role: 'user',
        content: [{ type: 'input_text', text: summaryMessage }],
      }, {
        turn_id: compactionTurnId,
        content_item_kinds: ['compaction.summary'],
        content_item_metadata: [{ provenance: { type: 'harness', hook: false } }],
      }))
    }
    return {
      replacementHistory: replacement,
      replacementHistoryMetadata: metadataEntries,
      retainedContext,
      entriesById,
      eligibleMessages,
      worldState: replacementWorldState,
    }
  }

  if (turnStartEvents.length === 0) {
    pushTurnStarted(currentTurn, currentTurnId, createdAt, true)
  }
  for (let eventIndex = 0; eventIndex < events.length; eventIndex += 1) {
    const event = events[eventIndex]
    const timestampMs = Number.isFinite(Number(event?.time)) ? Number(event.time) : lastEventTime
    lastEventTime = timestampMs
    const currentSeq = sequenceForEvent(event, eventIndex)
    if (event?.type === 'agent/inbox/spliced') {
      const inserted = Array.isArray(event?.data?.inserted) ? event.data.inserted : []
      for (const item of inserted) {
        if (item?.role !== 'user') continue
        const kind = item?.source?.kind
        if (kind !== undefined && kind !== 'user') continue
        if (typeof item?.id !== 'string' || item.id.length === 0) continue
        pendingUserInputIds.add(item.id)
      }
    } else if (event?.type === 'user/message'
      && typeof event?.data?.id === 'string'
      && event.data.id.length > 0) {
      pendingUserInputIds.delete(event.data.id)
    }
    const toolResultCallId = event?.type === 'tool/result'
      ? String(event?.data?.message?.toolCallId ?? '')
      : ''
    const holdDeferredOutputsForBatch = activeToolCallBatch !== null && (
      (event?.type === 'tool/result' && activeToolCallBatch.callIds.includes(toolResultCallId))
      || event?.type === 'tool/call'
      || event?.type === 'hook/invoked'
      || event?.type === 'hook/result'
    )
    if (!holdDeferredOutputsForBatch) flushDeferredToolOutputs(timestampMs)
    finalizePendingSteerContext()
    if (event?.type !== undefined && SURFACE_EVENT_TYPES.has(event.type)) {
      const surfaceOp = event.surfaceOp
      if (surfaceOp === 'append' || surfaceOp === undefined) {
        surfaceNodes.push(currentSeq)
      } else if (surfaceOp !== null && typeof surfaceOp === 'object') {
        const startSeq = Number(surfaceOp.startSeq)
        const endSeq = Number(surfaceOp.endSeq)
        const startIndex = surfaceNodes.indexOf(startSeq)
        const endIndex = surfaceNodes.indexOf(endSeq)
        if (startIndex >= 0 && endIndex >= startIndex) {
          const replacedNodes = surfaceNodes.slice(startIndex, endIndex + 1)
          if (activeCompaction !== null
            && activeCompaction.summary === undefined
            && carryoverCheckpointSeq !== undefined
            && replacedNodes.includes(carryoverCheckpointSeq)) {
            activeCompaction.replacedCarryoverCheckpoint = true
          }
          surfaceNodes.splice(startIndex, endIndex - startIndex + 1, currentSeq)
        } else {
          surfaceNodes.push(currentSeq)
        }
      }
    }
    // Official Codex persists token_usage_record when the sampling response
    // completes, but emits token_count only after pending tool calls resolve
    // (or the turn ends). Keep tool/call and tool/result rows between the two.
    if (tokenCountFlushEvents.has(event?.type)) {
      flushTokenCount(timestampMs)
    }
    if (event?.type === 'model/selection') {
      leaveSteerWindow()
      const nextModel = event?.data?.model
      if (typeof nextModel === 'string' && nextModel.length > 0 && nextModel !== activeModel) {
        const previousModel = activeModel
        activeModel = nextModel
        if (initialContextEmitted && activeModel !== lastWorldStateModel) {
          if (!turnActive) {
            const nextTurnId = hookTurnIdForSession(sessionId, currentTurn + 1)
            if (!entries.some((entry) => entry.type === 'turn_context' && entry.payload?.turn_id === nextTurnId)) {
              const compactionFollows = modelSwitchFollowedByCompaction(eventIndex)
              pushThreadSettingsApplied(activeModel, timestampMs)
              pushTaskStarted(nextTurnId, timestampMs, activeModel)
              syntheticTurnStartedIds.add(nextTurnId)
              if (!compactionFollows) {
                const blocks = buildModelSwitchBlocks({
                  previousModel,
                  currentModel: activeModel,
                  previousEffort: effort,
                  currentEffort: effort,
                  isSubagent,
                  updatePlanEnabled: transportConfig.updatePlanEnabled === true,
                  ...catalogOptions,
                })
                if (pushModelSwitchDeveloperBlocks(blocks, nextTurnId, timestampMs, activeModel)) {
                  syntheticModelSwitchTurnIds.add(nextTurnId)
                }
                pushModelWorldStatePatch(timestampMs, activeModel)
                pushTurnContext(nextTurnId, timestampMs, activeModel, { withThreadSettings: false })
                syntheticTurnContextIds.add(nextTurnId)
              }
              lastWorldStateModel = activeModel
            }
          } else {
            pushModelWorldStatePatch(timestampMs, activeModel)
            lastWorldStateModel = activeModel
          }
        }
      }
      continue
    }
    if (event?.type === 'system/message' || event?.type === 'developer/message') {
      leaveSteerWindow()
      if (event.type === 'developer/message') {
        const text = textParts(event?.data?.message?.content).join('\n')
        if (text.length > 0) {
          pushResponseItem(timestampMs, {
            type: 'message',
            id: String(event?.data?.message?.id ?? `dev_${event.seq ?? eventIndex}`),
            role: 'developer',
            content: textParts(event?.data?.message?.content).map((part) => ({ type: 'input_text', text: part })),
          })
        }
      }
      continue
    }
    if (event?.type === 'turn/start') {
      closeHookBlock()
      resetToolCallBatches()
      const turn = Number(event?.data?.turn) || currentTurn + 1
      currentTurn = turn
      currentTurnId = hookTurnIdForSession(sessionId, turn)
      turnModel = activeModel
      turnTimingByTurn.set(turn, { startMs: timestampMs, firstTokenMs: undefined })
      turnActive = true
      turnHasAssistant = false
      sawTurnStart = true
      if (!initialContextEmitted) {
        pushTurnStarted(turn, currentTurnId, timestampMs, true)
      } else if (syntheticTurnStartedIds.has(currentTurnId)) {
        syntheticTurnStartedIds.delete(currentTurnId)
        syntheticTurnContextIds.delete(currentTurnId)
      } else if (syntheticTurnContextIds.has(currentTurnId)) {
        syntheticTurnContextIds.delete(currentTurnId)
        pushTaskStarted(currentTurnId, timestampMs, activeModel)
      } else {
        pushThreadSettingsApplied(activeModel, timestampMs, { force: false })
        pushTaskStarted(currentTurnId, timestampMs, activeModel)
        deferredTurnContext = { turnId: currentTurnId, timestampMs }
      }
      continue
    }
    if (event?.type === 'user/message') {
      const message = event?.data ?? {}
      const sourceKind = message?.source?.kind
      const isCodexHookSource = sourceKind === 'codex-hook'
      const isSteerTransparentSource = steerWindowOpen
        && latestToolCallBatch !== null
        && !isCodexHookSource
        && steerTransparentSourceKinds.has(sourceKind)
        && (latestToolCallBatch.turn === undefined
          || latestToolCallBatch.turn === currentTurn)
      if (!isCodexHookSource) {
        closeHookBlock()
        if (steerWindowOpen && !isSteerTransparentSource) resetToolCallBatches()
        if (isSteerTransparentSource) pendingSteerContextEntryStart = entries.length
      }
      if (sourceKind === 'codex-model-switch') {
        if (syntheticModelSwitchTurnIds.has(currentTurnId)) {
          syntheticModelSwitchTurnIds.delete(currentTurnId)
          continue
        }
        const blocks = textParts(message.content)
        if (blocks.length > 0) pushModelSwitchDeveloperBlocks(blocks, currentTurnId, timestampMs, activeModel)
        continue
      }
      if (sourceKind === 'codex-skills') continue
      if (sourceKind === 'compact-checkpoint') {
        const text = textParts(message.content).join('\n')
        if (text.length > 0) compactionCheckpointText = text
        if (activeCompaction !== null) activeCompaction.checkpointSeq = currentSeq
        closeHookBlock()
        resetToolCallBatches()
        continue
      }
      if (sourceKind === 'codex-token-budget') {
        const initialSynthetic = initialContext.initialTokenBudgetItem
        if (initialSynthetic !== undefined
          && activeCompaction === null
          && message.source?.form === 'tool-output'
          && textParts(message.content).join('\n') === initialSynthetic.output) {
          tokenBudgetContextSeen = true
          tokenBudgetMessageSeen = initialSynthetic
          continue
        }
        tokenBudgetContextSeen = true
        const runtimeConfig = getTokenBudgetRuntimeConfig()
        const contextWindowAsToolOutput = options.contextWindowAsToolOutput === true
          || message.source?.form === 'tool-output'
          || runtimeConfig?.contextWindowAsToolOutput === true
        const rawId = String(message.id ?? `tok_${event.seq ?? eventIndex}`)
        const tokenBudgetItem = contextWindowAsToolOutput
          ? {
              type: 'function_call_output',
              id: rawId.startsWith('fco_') ? rawId : `fco_${rawId}`,
              name: 'thread_hint',
              namespace: 'agent',
              output: textParts(message.content).join('\n'),
              internal_chat_message_metadata_passthrough: {
                turn_id: currentTurnId,
                create_time: timestampMs / 1000,
              },
            }
          : {
              type: 'message',
              id: rawId,
              role: 'developer',
              content: textParts(message.content).map((text) => ({ type: 'input_text', text })),
              internal_chat_message_metadata_passthrough: responseItemMetadata(
                textParts(message.content).map(() => 'token_budget.context_window'),
                textParts(message.content).map(() => ({ type: 'harness', hook: false })),
                { turnId: currentTurnId, time: timestampMs / 1000 },
              ),
            }
        tokenBudgetMessageSeen = tokenBudgetItem
        if (activeCompaction !== null) {
          activeCompaction.tokenBudgetMessage = tokenBudgetItem
          continue
        }
        const envIndex = contextWindowAsToolOutput
          ? entries.findIndex((entry) =>
            entry.type === 'response_item'
            && entry.payload?.role === 'user'
            && entry.payload?.content?.[0]?.text?.startsWith('<environment_context>'))
          : -1
        if (envIndex >= 0) {
          const tokenBudgetMetadata = metadataForResponseItem({
            payloadType: tokenBudgetItem.type,
          }).metadata
          entries.splice(envIndex, 0, {
            timestamp: iso(timestampMs),
            ordinal: 0,
            type: 'response_item',
            payload: tokenBudgetItem,
            metadata: tokenBudgetMetadata,
          })
        } else {
          pushResponseItem(timestampMs, tokenBudgetItem)
        }
        continue
      }
      if (sourceKind === 'codex-token-budget-reminder' || sourceKind === 'codex-token-budget-fallback') {
        const text = textParts(message.content).join('\n')
        if (text.length > 0) {
          const kind = sourceKind === 'codex-token-budget-reminder'
            ? 'token_budget.reminder'
            : 'compaction.auto_fallback_prompt'
          const priorCompleteIndex = entries.findLastIndex((entry) =>
            entry.type === 'event_msg' && entry.payload?.type === 'task_complete')
          const priorTurnId = priorCompleteIndex >= 0 ? entries[priorCompleteIndex].payload?.turn_id : undefined
          const noticeTurnId = typeof priorTurnId === 'string' && priorTurnId.length > 0
            ? priorTurnId
            : currentTurnId
          const noticeItem = {
            type: 'message',
            id: officialMessageId(message.id ?? `notice_${event.seq ?? eventIndex}`),
            role: 'developer',
            content: [{ type: 'input_text', text }],
            internal_chat_message_metadata_passthrough: responseItemMetadata(
              [kind],
              [{ type: 'harness', hook: false }],
              { turnId: noticeTurnId, time: timestampMs / 1000 },
            ),
          }
          if (priorCompleteIndex >= 0 && noticeTurnId !== currentTurnId) {
            const noticeMetadata = metadataForResponseItem({
              payloadType: noticeItem.type,
              sampledThrough: currentSampledThrough,
            }).metadata
            entries.splice(priorCompleteIndex, 0, {
              timestamp: iso(timestampMs),
              ordinal: 0,
              type: 'response_item',
              payload: noticeItem,
              metadata: noticeMetadata,
            })
          } else {
            pushResponseItem(timestampMs, noticeItem)
          }
        }
        continue
      }
      if (sourceKind === 'codex-context' && activeCompaction === null) {
        const rawText = textParts(message.content).join('\n')
        if (rawText.startsWith('<environment_context>') || rawText.startsWith('# AGENTS.md instructions')) {
          if (!skippedInitialEnvMessage) {
            skippedInitialEnvMessage = true
            if (initialContext.agentsUserMessage !== undefined) {
              pushDeferredAgentsContext(timestampMs)
            }
          }
          continue
        }
      }
      if (sourceKind === 'codex-context' && activeCompaction !== null) {
        activeCompaction.freshContextMessage = {
          type: 'message',
          id: String(message.id ?? `ctx_${event.seq ?? eventIndex}`),
          role: 'user',
          content: textParts(message.content).map((text) => ({ type: 'input_text', text })),
        }
        continue
      }
      if (sourceKind === 'codex-hook') {
        const texts = textParts(message.content)
        if (texts.length > 0) {
          const entriesBeforeContext = entries.length
          flushDeferredUserContext(timestampMs)
          if (entries.length > entriesBeforeContext) closeHookBlock()
          const sourceId = String(message.id ?? `hook_${event.seq ?? eventIndex}`)
          const anchoredCallId = message.source?.placement === 'before-tool-output'
            && typeof message.source?.toolUseId === 'string'
            && message.source.toolUseId.length > 0
            ? message.source.toolUseId
            : undefined
          const targetBatch = anchoredCallId === undefined
            ? undefined
            : findToolCallBatch(anchoredCallId)
          const groupEntries = []
          for (const [index, text] of texts.entries()) {
            const itemId = texts.length === 1
              ? officialMessageId(sourceId)
              : officialMessageId(`${sourceId}_${index}`)
            const pushed = pushResponseItem(timestampMs, {
              type: 'message',
              id: itemId,
              role: 'developer',
              content: [{ type: 'input_text', text }],
              internal_chat_message_metadata_passthrough: responseItemMetadata(
                ['hooks.additional_context'],
                [{ type: 'harness', hook: true }],
                { turnId: currentTurnId, time: timestampMs / 1000 },
              ),
            })
            const entry = pushed.entry
            groupEntries.push(entry)
            if (anchoredCallId !== undefined) hookContextEntries.add(entry)
          }
          if (anchoredCallId !== undefined && targetBatch !== undefined && groupEntries.length > 0) {
            const blockItems = groupEntries.map((entry) => ({ entry, callId: anchoredCallId }))
            if (openHookBlock !== null && openHookBlock.targetBatch === targetBatch) {
              openHookBlock.items.push(...blockItems)
            } else {
              const block = { targetBatch, items: [...blockItems] }
              anchoredHookBlocks.push(block)
              openHookBlock = block
            }
          } else {
            closeHookBlock()
          }
        } else {
          closeHookBlock()
        }
        continue
      }
      if (sourceKind === 'codex-hook-prompt') {
        const fragments = hookPromptFragmentsFor(message)
        if (fragments.length > 0) {
          flushDeferredUserContext(timestampMs)
          const itemId = officialMessageId(String(message.id ?? `hook_prompt_${event.seq ?? eventIndex}`))
          const content = fragments.map((fragment) => ({ type: 'input_text', text: fragment.xml }))
          const hookOrder = nextConversationOrder++
          const hookPromptText = fragments.map((fragment) => fragment.xml).join('\n')
          const hookRetainedSource = retainedSourceFor(itemId, 'user', currentTurnId, false)
          const promptEntryPushed = pushResponseItem(timestampMs, {
            type: 'message',
            id: itemId,
            role: 'user',
            content,
            internal_chat_message_metadata_passthrough: {
              turn_id: currentTurnId,
              create_time: timestampMs / 1000,
              content_item_metadata: fragments.map(() => ({
                provenance: { type: 'harness', hook: true },
              })),
            },
          }, {
            retainedSource: hookRetainedSource,
            userInputOrder: hookOrder,
          })
          const promptEntry = promptEntryPushed.entry
          pushItemCompleted(currentTurnId, {
            type: 'HookPrompt',
            id: itemId,
            fragments: fragments.map((fragment) => ({
              text: fragment.text,
              hookRunId: fragment.hookRunId,
            })),
          }, timestampMs, timestampMs)
          conversationMessages.push({
            seq: currentSeq,
            role: 'user',
            kind: 'hook-prompt',
            order: hookOrder,
            text: hookPromptText,
            content,
            fragments: fragments.map((fragment) => ({
              text: fragment.text,
              hookRunId: fragment.hookRunId,
            })),
            id: itemId,
            turn: currentTurn,
            turnId: currentTurnId,
            timestampMs,
            historySequence: promptEntryPushed.historySequence,
            sampledThrough: promptEntryPushed.metadata.sampled_through_sequence,
            retainedSource: hookRetainedSource,
          })
        }
        continue
      }
      if (initialContext.agentsUserMessage !== undefined && !deferredAgentsContextEmitted) {
        pushDeferredAgentsContext(timestampMs)
      }
      const normalizedContent = unwrapAgentMessageContent(message)
      const texts = textParts(normalizedContent)
      const userContent = []
      const userKinds = []
      const userProvenances = []
      for (const block of contentBlocks(normalizedContent)) {
        if (block?.type === 'text' && typeof block.text === 'string') {
          userContent.push({ type: 'input_text', text: block.text })
          userKinds.push('user.text')
          userProvenances.push({ type: 'user' })
        } else if (block?.type === 'image') {
          userContent.push({ type: 'input_image', image_url: '' })
          userKinds.push('user.image')
          userProvenances.push({ type: 'user' })
        }
      }
      if (userContent.length === 0) continue
      const isSubagentSettled = sourceKind === 'subagent-settled'
      if (isSubagentSettled) {
        const notificationText = subagentNotificationText(message)
        userContent.splice(0, userContent.length, { type: 'input_text', text: notificationText })
        userKinds.splice(0, userKinds.length, 'multi_agent.subagent_notification')
        userProvenances.splice(0, userProvenances.length, { type: 'tool', namespace: 'multi_agent_v1' })
      }
      if (!syntheticUserSourceKinds.has(sourceKind)) {
        if (latestToolCallBatch !== null && latestToolCallBatch.turn === currentTurn) {
          steerWindowOpen = true
        } else {
          resetToolCallBatches()
        }
      }
      if (deferredTurnContext !== null) {
        pushTurnContext(deferredTurnContext.turnId, timestampMs, turnModel, { withThreadSettings: false })
        deferredTurnContext = null
      }
      const userMessageId = String(message.id ?? `user_${event.seq ?? eventIndex}`)
      const isRealUser = !isSubagentSettled
        && (!syntheticUserSourceKinds.has(sourceKind) || (isSubagent && sourceKind === 'agent-message'))
      const userOrder = isRealUser ? nextConversationOrder++ : undefined
      const effectiveUserTexts = isSubagentSettled ? [userContent[0].text] : texts
      const userText = effectiveUserTexts.join('\n')
      const userRetainedSource = isRealUser
        ? retainedSourceFor(userMessageId, 'user', currentTurnId, retainedCompleteFor(userText))
        : undefined
      const userMetadataOptions = {
        ...(userRetainedSource === undefined ? {} : { retainedSource: userRetainedSource }),
        ...(userOrder === undefined ? {} : { userInputOrder: userOrder }),
      }
      const userPushed = pushResponseItem(timestampMs, {
        type: 'message',
        id: uuidPattern.test(userMessageId) || userMessageId.startsWith('msg_')
          ? officialMessageId(userMessageId)
          : userMessageId,
        role: 'user',
        content: userContent,
        internal_chat_message_metadata_passthrough: responseItemMetadata(
          userKinds,
          userProvenances,
          { turnId: currentTurnId, time: timestampMs / 1000 },
        ),
      }, userMetadataOptions)
      const userPayloadId = userPushed.entry.payload.id
      const userEntry = userPushed.entry
      if (isRealUser) {
        realUserEntries.add(userEntry)
      }
      if (!isSubagentSettled && texts.length > 0) {
        pushItemCompleted(currentTurnId, {
          type: 'UserMessage',
          id: uuidFrom(`shadow-user-item\0${sessionId}\0${userMessageId}`),
          content: texts.map((text) => ({ type: 'text', text, text_elements: [] })),
        }, timestampMs, timestampMs)
      }
      if (!isSubagentSettled) {
        conversationMessages.push({
          seq: currentSeq,
          role: 'user',
          ...(userOrder === undefined ? {} : { order: userOrder }),
          text: userText,
          content: userContent,
          contentKinds: userKinds,
          contentProvenances: userProvenances,
          id: userRetainedSource === undefined ? userPayloadId : officialMessageId(userMessageId),
          turn: currentTurn,
          turnId: currentTurnId,
          timestampMs,
          historySequence: userPushed.historySequence,
          sampledThrough: userPushed.metadata.sampled_through_sequence,
          retainedSource: userRetainedSource,
        })
      }
      continue
    }
    if (event?.type === 'assistant/message') {
      closeHookBlock()
      resetToolCallBatches()
      turnHasAssistant = true
      const message = event?.data?.message ?? {}
      const blocks = contentBlocks(message.content)
      const baseId = String(message.id ?? `assistant_${event.seq ?? eventIndex}`)
      const texts = blocks.filter((block) => block?.type === 'text').map((block) => String(block.text ?? ''))
      const assistantTurnId = hookTurnIdForSession(sessionId, Number(event?.data?.turn) || currentTurn)
      const assistantTurn = Number(event?.data?.turn) || currentTurn
      const currentSubagents = subagentRosterFromEvents(eventIndex)
      if (currentSubagents !== undefined && currentSubagents !== lastEmittedSubagents) {
        push(timestampMs, 'world_state', {
          full: false,
          state: { environments: { subagents: currentSubagents } },
        })
        lastEmittedSubagents = currentSubagents
      }
      const assistantTiming = turnTimingByTurn.get(assistantTurn)
      if (assistantTiming !== undefined && assistantTiming.firstTokenMs === undefined) {
        const stream = Array.isArray(event?.data?.stream) ? event.data.stream : []
        const firstChunk = stream.find((chunk) => Number.isFinite(Number(chunk?.time)))
        assistantTiming.firstTokenMs = firstChunk === undefined ? timestampMs : Number(firstChunk.time)
      }
      currentSampledThrough = historySequenceCounter
      const replay = replayStateForMessage(message)
      const usedMessageItems = new Set()
      const usedReasoningItems = new Set()
      let assistantItemId
      let assistantOrder
      let assistantRetainedSource
      let assistantHistorySequence
      let assistantSampledThrough
      let assistantToolBatch = null
      let emittedText = false
      for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
        const block = blocks[blockIndex]
        if (block?.type === 'text') {
          if (emittedText) continue
          emittedText = true
          if (texts.length > 0) {
            const text = texts.join('\n')
            let replayMessageId
            const messageIndex = replay.messageItems.findIndex((item, index) =>
              !usedMessageItems.has(index) && item.text === text)
            if (messageIndex !== -1) {
              usedMessageItems.add(messageIndex)
              replayMessageId = replay.messageItems[messageIndex].id
            }
            const itemId = typeof replayMessageId === 'string' && replayMessageId.length > 0
              ? officialMessageId(replayMessageId)
              : assistantFallbackId(baseId)
            assistantItemId = itemId
            assistantOrder = nextConversationOrder++
            assistantRetainedSource = retainedSourceFor(
              itemId,
              'assistant',
              assistantTurnId,
              retainedCompleteFor(text),
            )
            pushItemCompleted(assistantTurnId, {
              type: 'AgentMessage',
              id: itemId,
              content: texts.map((text) => ({ type: 'Text', text })),
            }, timestampMs, timestampMs)
            const assistantPushed = pushResponseItem(timestampMs, {
              type: 'message',
              status: 'completed',
              id: itemId,
              role: 'assistant',
              content: texts.map((text) => ({ type: 'output_text', text, annotations: [] })),
              internal_chat_message_metadata_passthrough: responseItemMetadata(
                ['unknown'],
                null,
                { turnId: assistantTurnId },
              ),
            }, {
              retainedSource: assistantRetainedSource,
              userInputOrder: assistantOrder,
            })
            assistantHistorySequence = assistantPushed.historySequence
            assistantSampledThrough = assistantPushed.metadata.sampled_through_sequence
            lastAssistantText = texts.join('')
          }
          continue
        }
        if (block?.type === 'reasoning') {
          let replayReasoningId
          const reasoningSummary = String(block.text ?? '')
          const reasoningIndex = replay.reasoningItems.findIndex((item, index) =>
            !usedReasoningItems.has(index) && item.type === 'reasoning'
            && Array.isArray(item.summary)
            && item.summary.some((part) => String(part?.text ?? '') === reasoningSummary))
          if (reasoningIndex !== -1) {
            usedReasoningItems.add(reasoningIndex)
            replayReasoningId = replay.reasoningItems[reasoningIndex].id
          }
          const mapped = mapAssistantBlock(block, baseId, blockIndex, {
            turnId: assistantTurnId,
            itemId: replayReasoningId,
          })
          const summaryText = (Array.isArray(mapped.summary) ? mapped.summary : [])
            .map((part) => String(part?.text ?? ''))
            .filter((text) => text.length > 0)
          pushItemCompleted(assistantTurnId, {
            type: 'Reasoning',
            id: mapped.id,
            summary_text: summaryText,
            raw_content: [],
          }, timestampMs, timestampMs)
          pushResponseItem(timestampMs, mapped)
          continue
        }
        if (block?.type === 'tool-call') {
          const callId = String(block.id ?? '')
          const replayTool = replay.toolItems.find((item) =>
            item !== null && typeof item === 'object' && String(item.call_id ?? '') === callId)
          const mapped = emitToolCall(block, timestampMs, baseId, blockIndex, {
            turnId: assistantTurnId,
            itemId: replayTool?.id,
            namespace: replayTool?.namespace,
          })
          if (mapped !== undefined) {
            const callId = String(mapped.call_id ?? '')
            if (callId.length > 0) {
              if (assistantToolBatch === null) {
                assistantToolBatch = {
                  callIds: [],
                  outputs: [],
                  pendingToolCallEvents: new Map(),
                  turn: assistantTurn,
                }
              }
              assistantToolBatch.callIds.push(callId)
              const pendingCount = assistantToolBatch.pendingToolCallEvents.get(callId) ?? 0
              assistantToolBatch.pendingToolCallEvents.set(callId, pendingCount + 1)
              emittedCallsForTurn(assistantTurn).add(callId)
            }
          }
        }
      }
      if (assistantToolBatch !== null) {
        latestToolCallBatch = assistantToolBatch
        activeToolCallBatch = assistantToolBatch
      } else {
        latestToolCallBatch = null
        activeToolCallBatch = null
      }
      conversationMessages.push({
        seq: currentSeq,
        role: 'assistant',
        ...(assistantOrder === undefined ? {} : { order: assistantOrder }),
        text: texts.join('\n'),
        id: assistantItemId ?? baseId,
        turn: Number(event?.data?.turn) || currentTurn,
        turnId: hookTurnIdForSession(sessionId, Number(event?.data?.turn) || currentTurn),
        timestampMs,
        ...(assistantHistorySequence === undefined ? {} : { historySequence: assistantHistorySequence }),
        ...(assistantSampledThrough === undefined ? {} : { sampledThrough: assistantSampledThrough }),
        ...(assistantRetainedSource === undefined ? {} : { retainedSource: assistantRetainedSource }),
      })
      const usage = usageObject(event?.data?.usage)
      const pendingToolCallIds = blocks
        .filter((block) => block?.type === 'tool-call')
        .map((block) => String(block.id ?? ''))
        .filter((id) => id.length > 0)
      const hasPendingToolCall = pendingToolCallIds.some((id) => !completedToolResultIds.has(id))
      const hasReasoningBlock = blocks.some((block) => block?.type === 'reasoning')
      const hasCustomToolCall = blocks.some((block) =>
        block?.type === 'tool-call' && isApplyPatch(block.name))
      const preToolDeferUsage = options.preTool === true
        && hasPendingToolCall
        && (hasReasoningBlock || hasCustomToolCall)
      if (usage !== undefined && !preToolDeferUsage) {
        const turn = Number(event?.data?.turn) || currentTurn
        const turnId = hookTurnIdForSession(sessionId, turn)
        const responseIds = options.responseIdsByTurn?.get(turn)
        const usageIndex = responseUsageIndex.get(turn) ?? 0
        responseUsageIndex.set(turn, usageIndex + 1)
        const responseId = options.responseId
          ?? (Array.isArray(responseIds)
            ? (responseIds[usageIndex] ?? responseIds.at(-1))
            : undefined)
          ?? null
        const turnTotal = turnUsage.get(turn) ?? {
          input_tokens: 0,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
          total_tokens: 0,
        }
        addUsage(turnTotal, usage)
        addUsage(threadUsage, usage)
        turnUsage.set(turn, turnTotal)
        lastTokenUsageRecord = {
          thread_id: shadowThreadId,
          turn_id: turnId,
          session_id: sessionRecordId,
          root_turn_id: usageRootTurnId(turnId),
          response_id: responseId,
          model,
          usage,
          turn_token_usage: { ...turnTotal },
          thread_token_usage: { ...threadUsage },
        }
        push(timestampMs, 'token_usage_record', lastTokenUsageRecord)
        queueTokenCount(tokenCountPayload(usage))
      }
      continue
    }
    if (event?.type === 'tool/call') {
      const callId = String(event?.data?.callId ?? '')
      if (callId.length === 0) continue
      if (activeToolCallBatch !== null) {
        const pendingCount = activeToolCallBatch.pendingToolCallEvents.get(callId) ?? 0
        if (pendingCount > 0) {
          if (pendingCount === 1) activeToolCallBatch.pendingToolCallEvents.delete(callId)
          else activeToolCallBatch.pendingToolCallEvents.set(callId, pendingCount - 1)
          continue
        }
        if (activeToolCallBatch.callIds.includes(callId)) continue
      }
      leaveSteerWindow()
      const name = String(event?.data?.name ?? '')
      const argumentsText = String(event?.data?.arguments ?? '')
      const pseudoBlock = {
        type: 'tool-call',
        id: callId,
        name,
        arguments: argumentsText,
      }
      const knownInfo = toolResponseItemInfo.get(callId)
      const mapped = emitToolCall(pseudoBlock, timestampMs, `tool_${event.seq ?? eventIndex}`, 0, {
        turnId: currentTurnId,
        itemId: knownInfo?.id,
        namespace: knownInfo?.namespace,
      })
      if (mapped !== undefined) {
        const mappedCallId = String(mapped.call_id ?? '')
        if (mappedCallId.length > 0) emittedCallsForTurn(currentTurn).add(mappedCallId)
      }
      continue
    }
    if (event?.type === 'tool/result') {
      leaveSteerWindow()
      const message = event?.data?.message ?? {}
      const callId = String(message.toolCallId ?? '')
      const output = textParts(message.content).join('\n')
      const kind = callKinds.get(callId)
      const resultTurn = Number(event?.data?.turn) || currentTurn
      const resultTurnId = hookTurnIdForSession(sessionId, resultTurn)
      if (callId.length > 0) emittedResultsForTurn(resultTurn).add(callId)
      if (kind === 'tool_search') {
        const matchedNames = deferredToolNamesFromSearchOutput(output)
        const headerTools = session?.requestHeader?.()?.tools ?? []
        const toolDefs = new Map()
        for (const definition of Array.isArray(headerTools) ? headerTools : []) {
          if (typeof definition?.name === 'string' && definition.name.length > 0) {
            toolDefs.set(definition.name, definition)
          }
        }
        const toolSearchConfig = shadowMcpToolSearchConfig(session, options, transportConfig, [...toolDefs.values()])
        const tools = toolSearchOutputPayload(matchedNames, toolDefs, toolSearchConfig)
        pushResponseItem(timestampMs, {
          type: 'tool_search_output',
          id: `tso_${uuidFrom(`${sessionId}:${callId}:${event.seq ?? eventIndex}`)}`,
          call_id: callId,
          status: 'completed',
          execution: 'client',
          tools,
          internal_chat_message_metadata_passthrough: {
            turn_id: resultTurnId,
            create_time: timestampMs / 1000,
          },
        })
        continue
      }
      const callInfo = callInputs.get(callId)
      const collabToolNames = new Set(['spawn_agent', 'wait_agent', 'send_input', 'close_agent', 'resume_agent', 'followup_task', 'interrupt_agent'])
      if (callInfo?.name === 'exec_command') {
        pushItemCompleted(resultTurnId, {
          ...buildCommandExecutionItem(callId, callInfo, output, timestampMs),
        }, callInfo.timestampMs ?? timestampMs, timestampMs)
      }
      if (kind === 'apply_patch') {
        pushItemCompleted(resultTurnId, {
          ...buildFileChangeItem(callId, callInfo, output, timestampMs),
        }, callInfo?.timestampMs ?? timestampMs, timestampMs)
      }
      if (collabToolNames.has(String(callInfo?.name ?? '')) && callId.length > 0) {
        pushItemCompleted(resultTurnId, buildCollabAgentItem(
          callId,
          String(callInfo?.name ?? ''),
          callInfo,
          output,
          timestampMs,
        ), callInfo?.timestampMs ?? timestampMs, timestampMs)
      }
      const outputPayload = {
        type: kind === 'apply_patch' ? 'custom_tool_call_output' : 'function_call_output',
        id: fallbackToolOutputId(kind === 'apply_patch' ? 'ctco' : 'fco', callId, event.seq ?? eventIndex),
        call_id: callId,
        output,
        internal_chat_message_metadata_passthrough: {
          turn_id: resultTurnId,
          create_time: timestampMs / 1000,
        },
      }
      const suppressedByPendingBatch = pendingCallIds.size > 0
        && eventIndex > pendingBatchStartIndex
        && pendingBatchCallIds.has(callId)
      if (!suppressedByPendingBatch) {
        const targetBatch = activeToolCallBatch !== null && activeToolCallBatch.callIds.includes(callId)
          ? activeToolCallBatch
          : findToolCallBatch(callId)
        if (targetBatch !== undefined && callId.length > 0) {
          deferredToolOutputs.push({
            callId,
            timestampMs,
            payload: outputPayload,
            batch: targetBatch,
          })
        } else {
          pushResponseItem(timestampMs, outputPayload)
        }
      }
      continue
    }
    if (event?.type === 'turn/end') {
      closeHookBlock()
      resetToolCallBatches()
      turnActive = false
      turnHasAssistant = false
      const turn = Number(event?.data?.turn) || currentTurn
      const turnId = hookTurnIdForSession(sessionId, turn)
      const reason = event?.data?.reason
      const last = event?.data?.lastAgentMessage ?? lastAssistantText
      const timing = turnTimingByTurn.get(turn)
      const startedAt = Math.floor((timing?.startMs ?? timestampMs) / 1000)
      const completedAt = Math.floor(timestampMs / 1000)
      const durationMs = Math.max(0, Math.round(timestampMs - (timing?.startMs ?? timestampMs)))
      const timeToFirstTokenMs = Number.isFinite(timing?.firstTokenMs)
        ? Math.max(0, Math.round(timing.firstTokenMs - (timing?.startMs ?? timing.firstTokenMs)))
        : undefined
      push(timestampMs, 'event_msg', {
        type: 'task_complete',
        root_turn_id: isSubagent ? (parentRootTurnId ?? turnId) : turnId,
        turn_id: turnId,
        last_agent_message: last ?? null,
        started_at: startedAt,
        completed_at: completedAt,
        duration_ms: durationMs,
        ...(timeToFirstTokenMs === undefined ? {} : { time_to_first_token_ms: timeToFirstTokenMs }),
        ...(reason?.kind === 'aborted' ? { abort_reason: reason?.reason?.kind ?? 'user' } : {}),
      })
      continue
    }
    if (event?.type === 'compaction/summary') {
      closeHookBlock()
      const summary = textParts(event?.data?.summary).join('')
      if (activeCompaction === null) {
        activeCompaction = {
          startSeq: event.seq ?? 0,
          turnId: compactionTurnIds[compactionStartIndex] ?? compactionTurnIds.at(-1) ?? currentTurnId,
          startTime: timestampMs,
          summary: undefined,
          shadowedSeqs: [],
          tokenBudgetMessage: undefined,
          freshContextMessage: undefined,
          responseId: null,
          tokenUsageRecord: undefined,
          preCheckpointMessages: undefined,
          summaryAssistantEntry: undefined,
          checkpointSeq: undefined,
          replacedCarryoverCheckpoint: false,
        }
      }
      compactionSummaryText = summary.length > 0 ? summary : undefined
      activeCompaction.summary = summary
      activeCompaction.shadowedSeqs = Array.isArray(event?.data?.shadowedSeqs) ? [...event.data.shadowedSeqs] : []
      activeCompaction.preCheckpointMessages = liveConversationMessages()
      const summaryIndex = compactionSummaryIndex
      compactionSummaryIndex += 1
      const responseId = compactionResponseIdFor(sessionId, summaryIndex, options)
      const summaryMessageId = compactionSummaryMessageIdFor(sessionId, summaryIndex, options)
      activeCompaction.responseId = responseId
      const summaryModel = activeModel
      activeCompaction.summaryModel = summaryModel
      const completedAssistantText = conversationMessages.some((message) =>
        message.role === 'assistant'
        && message.turn === currentTurn
        && (message.text ?? '').length > 0)
      const postTurnCompaction = !compactionTurnIds.includes(activeCompaction.turnId)
        && completedAssistantText
      if (summary.length > 0 && !postTurnCompaction) {
        pushResponseItem(timestampMs, {
          type: 'message',
          status: 'completed',
          id: summaryMessageId ?? syntheticMessageId(`shadow-compaction-summary\0${sessionId}\0${summaryIndex}`),
          role: 'assistant',
          content: [{ type: 'output_text', text: summary, annotations: [] }],
          internal_chat_message_metadata_passthrough: responseItemMetadata(
            ['unknown'],
            null,
            { turnId: activeCompaction.turnId },
          ),
        }, { compactionOutput: true })
        activeCompaction.summaryAssistantEntry = entries[entries.length - 1]
      }
      const usage = usageObject(event?.data?.usage)
      if (event?.data?.llmStreamCall === true || responseId !== null) {
        const usageTurn = Number(event?.data?.turn) || currentTurn
        responseUsageIndex.set(usageTurn, (responseUsageIndex.get(usageTurn) ?? 0) + 1)
      }
      if (usage !== undefined) {
        const record = buildCompactionTokenUsageRecord(usage, activeCompaction.turnId, responseId, summaryModel)
        lastTokenUsageRecord = record
        activeCompaction.tokenUsageRecord = record
        push(timestampMs, 'token_usage_record', record)
        queueTokenCount(tokenCountPayload(usage, false, summaryModel))
      } else if (lastTokenUsageRecord !== undefined) {
        activeCompaction.tokenUsageRecord = lastTokenUsageRecord
      }
      continue
    }
    if (event?.type === 'compaction/start') {
      const compactionTurnId = compactionTurnIds[compactionStartIndex] ?? compactionTurnIds.at(-1) ?? currentTurnId
      compactionStartIndex += 1
      const syntheticCompactionTurn = event?.data?.turn === null
      if (syntheticCompactionTurn) pushTaskStarted(compactionTurnId, timestampMs, activeModel)
      if (compactionTurnIds.length > 0) pushCompactionTurnContext(compactionTurnId, timestampMs)
      if (event?.data?.turn !== undefined && lastTokenUsageRecord !== undefined) {
        push(timestampMs, 'event_msg', tokenCountPayload(lastTokenUsageRecord.usage))
      }
      activeCompaction = {
        startSeq: event.seq ?? 0,
        turnId: compactionTurnId,
        synthetic: syntheticCompactionTurn,
        startTime: timestampMs,
        summary: undefined,
        shadowedSeqs: [],
        tokenBudgetMessage: undefined,
        freshContextMessage: undefined,
        responseId: null,
        tokenUsageRecord: undefined,
        preCheckpointMessages: liveConversationMessages(),
        summaryAssistantEntry: undefined,
        checkpointSeq: undefined,
        replacedCarryoverCheckpoint: false,
      }
      compactionSummaryText = undefined
      compactionCheckpointText = undefined
      continue
    }
    if (event?.type === 'compaction/end') {
      if (event?.data?.error === undefined && activeCompaction !== null) {
        const windowNumber = compactionEndCount + 1
        compactionEndCount = windowNumber
        const windowIds = contextWindowIdsFor(sessionId, windowNumber)
        const isSummary = activeCompaction.summary !== undefined
        const compactionTurnId = activeCompaction.turnId
        const reorderTurnContext = compactionTurnIds.includes(compactionTurnId)
          || deferredTurnContext?.turnId === compactionTurnId
        if (reorderTurnContext) {
          let turnStartIndex = -1
          for (let index = entries.length - 1; index >= 0; index -= 1) {
            const entry = entries[index]
            if (entry?.type === 'event_msg'
              && entry.payload?.type === 'task_started'
              && entry.payload?.turn_id === compactionTurnId) {
              turnStartIndex = index
              break
            }
          }
          for (let index = entries.length - 1; index >= 0; index -= 1) {
            const entry = entries[index]
            const matchesTurn = entry?.type === 'turn_context' && entry.payload?.turn_id === compactionTurnId
            const matchesSettings = entry?.type === 'event_msg'
              && entry.payload?.type === 'thread_settings_applied'
              && entry.payload?.thread_id === shadowThreadId
            if (matchesTurn || (matchesSettings && (turnStartIndex < 0 || index > turnStartIndex))) {
              entries.splice(index, 1)
            }
          }
          if (deferredTurnContext?.turnId === compactionTurnId) deferredTurnContext = null
        }
        const replacement = buildCompactionReplacement({ windowNumber, timestampMs })
        const latestTokenUsageRecord = isSummary
          ? (activeCompaction.tokenUsageRecord ?? lastTokenUsageRecord ?? null)
          : (lastTokenUsageRecord ?? null)
        push(timestampMs, 'compacted', buildCompactedRecord({
          message: isSummary ? shadowSummaryMessage(activeCompaction.summary) : '',
          replacementHistory: replacement.replacementHistory,
          replacementHistoryMetadata: replacement.replacementHistoryMetadata,
          retainedContext: replacement.retainedContext,
          windowNumber,
          windowIds,
          compactionResponseId: isSummary ? activeCompaction.responseId : null,
          latestTokenUsageRecord,
          resumeMetadata: buildResumeMetadata(compactionTurnId),
        }))
        push(timestampMs, 'world_state', replacement.worldState ?? initialContext.worldState)
        pushTurnContext(compactionTurnId, timestampMs)
        const estimatedCompactedTokens = Math.max(0, Math.ceil(
          (Array.isArray(replacement.replacementHistory) ? replacement.replacementHistory : [])
            .reduce((total, item) => total + JSON.stringify(item ?? null).length, 0) / 4,
        ))
        push(timestampMs, 'event_msg', tokenCountPayload({
          input_tokens: 0,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
          total_tokens: estimatedCompactedTokens,
        }, true))
        pushItemCompleted(compactionTurnId, {
          type: 'ContextCompaction',
          id: uuidFrom(`shadow-context-compaction\0${sessionId}\0${windowNumber}\0${compactionTurnId}`),
        }, activeCompaction.startTime ?? timestampMs, timestampMs)
        if (event?.data?.turn === null) {
          push(timestampMs, 'event_msg', {
            type: 'task_complete',
            root_turn_id: compactionTurnId,
            turn_id: compactionTurnId,
            last_agent_message: null,
          })
        }
        const stateEligibleMessages = replacement.eligibleMessages ?? []
        if (isSummary) {
          const explicitShadowed = Array.isArray(activeCompaction.shadowedSeqs)
            ? activeCompaction.shadowedSeqs.map(Number)
            : []
          let removedSeqs = explicitShadowed
          if (removedSeqs.length === 0) {
            const startSeqNumber = Number(activeCompaction.startSeq)
            removedSeqs = stateEligibleMessages
              .filter((message) =>
                Number(message.seq) > lastCompactionEndSeq && Number(message.seq) < startSeqNumber)
              .map((message) => Number(message.seq))
          }
          for (const seq of removedSeqs) {
            const index = surfaceNodes.indexOf(seq)
            if (index >= 0) surfaceNodes.splice(index, 1)
          }
          const liveSet = new Set(surfaceNodes)
          carryoverMessages = stateEligibleMessages
            .filter((message) => !liveSet.has(Number(message.seq)))
          carryoverCheckpointSeq = activeCompaction.checkpointSeq
        } else {
          carryoverMessages = stateEligibleMessages
          for (const message of stateEligibleMessages) resetDetachedMessages.add(message)
          carryoverCheckpointSeq = undefined
          for (const message of conversationMessages) {
            const index = surfaceNodes.indexOf(Number(message.seq))
            if (index >= 0) surfaceNodes.splice(index, 1)
          }
        }
      }
      if (event?.data?.error === undefined) lastCompactionEndSeq = event.seq ?? lastCompactionEndSeq
      if (event?.data?.error !== undefined && activeCompaction?.summaryAssistantEntry !== undefined) {
        const summaryIndex = entries.indexOf(activeCompaction.summaryAssistantEntry)
        if (summaryIndex >= 0) entries.splice(summaryIndex, 1)
      }
      if (event?.data?.error !== undefined
        && activeCompaction?.summary === undefined
        && activeCompaction?.replacedCarryoverCheckpoint === true) {
        carryoverMessages = []
        carryoverCheckpointSeq = undefined
      }
      if (event?.data?.error !== undefined && activeCompaction?.synthetic === true
        && typeof activeCompaction.turnId === 'string' && activeCompaction.turnId.length > 0) {
        push(timestampMs, 'event_msg', {
          type: 'task_complete',
          root_turn_id: activeCompaction.turnId,
          turn_id: activeCompaction.turnId,
          last_agent_message: null,
        })
      }
      if (event?.data?.error === undefined) {
        closeHookBlock()
        resetToolCallBatches()
      }
      activeCompaction = null
      compactionSummaryText = undefined
      compactionCheckpointText = undefined
      continue
    }
  }
  finalizePendingSteerContext()
  if (pendingCallIds.size === 0) flushDeferredToolOutputs(now)
  const collabPendingNames = new Set(['spawn_agent', 'wait_agent', 'send_input', 'close_agent', 'resume_agent', 'followup_task', 'interrupt_agent'])
  for (const pendingToolResult of pendingResults) {
    const callId = String(pendingToolResult.callId ?? '')
    const name = String(pendingToolResult.name ?? '')
    const currentTurnResults = emittedResultsForTurn(currentTurn)
    const hasPendingCurrentCall = callId.length > 0
      && emittedCallsForTurn(currentTurn).has(callId)
      && !currentTurnResults.has(callId)
    const isBrandNewCall = callId.length > 0
      && !persistedToolResultIds.has(callId)
      && !currentTurnResults.has(callId)
    if (hasPendingCurrentCall || isBrandNewCall) {
      const output = String(pendingToolResult.output ?? '')
      const callInfo = callInputs.get(callId) ?? {
        name,
        arguments: JSON.stringify(pendingToolResult.arguments ?? {}),
        timestampMs: now,
      }
      if (name === 'exec_command' || name === 'apply_patch') {
        const item = name === 'exec_command'
          ? buildCommandExecutionItem(callId, callInfo, output, now)
          : buildFileChangeItem(callId, callInfo, output, now)
        pushItemCompleted(currentTurnId, item, callInfo?.timestampMs ?? now, now)
        emittedResultsForTurn(currentTurn).add(callId)
      } else if (collabPendingNames.has(name) && callId.length > 0) {
        pushItemCompleted(currentTurnId, buildCollabAgentItem(
          callId,
          name,
          callInfo,
          output,
          now,
        ), callInfo?.timestampMs ?? now, now)
        emittedResultsForTurn(currentTurn).add(callId)
      }
    }
  }
  if (pendingCallIds.size > 0) {
    flushDeferredToolOutputs(now, (output) => !uncommittedPendingCallIds.has(String(output.callId ?? '')))
  }
  for (const compactionTurnId of compactionTurnIds) {
    // PreCompact snapshots happen before DSH appends compaction/start.
    pushCompactionTurnContext(compactionTurnId, now)
  }
  const pendingItems = Array.isArray(options.pendingResponseItems) ? options.pendingResponseItems : []
  const pendingSampledThrough = historySequenceCounter
  for (const item of pendingItems) {
    const mapped = mapPendingResponseItem(item)
    if (mapped === undefined) continue
    let userInputOrder
    let retainedSource
    let assistantOrder
    if (mapped.type === 'function_call') {
      userInputOrder = nextConversationOrder++
    }
    if (mapped.type === 'function_call' || mapped.type === 'custom_tool_call' || mapped.type === 'tool_search_call') {
      const callId = String(mapped.call_id ?? '')
      if (callId.length > 0) {
        if (mapped.type !== 'tool_search_call' && emittedCallsForTurn(currentTurn).has(callId)) continue
        if (mapped.type !== 'tool_search_call') {
          emittedCallsForTurn(currentTurn).add(callId)
          callKinds.set(callId, mapped.name === 'apply_patch' ? 'apply_patch' : String(mapped.name ?? ''))
        }
      }
      if (mapped.internal_chat_message_metadata_passthrough === undefined) {
        mapped.internal_chat_message_metadata_passthrough = { turn_id: currentTurnId }
      }
      if (mapped.id === undefined || typeof mapped.id !== 'string' || mapped.id.length === 0) {
        const prefix = mapped.type === 'function_call'
          ? 'fc'
          : mapped.type === 'custom_tool_call' ? 'ctc' : 'tsc'
        mapped.id = `${prefix}_${uuidFrom(`shadow-pending-call\0${sessionId}\0${callId}\0${mapped.name ?? ''}`)}`
      }
      if (mapped.type === 'function_call' || mapped.type === 'custom_tool_call') {
        const ordered = mapped.type === 'function_call'
          ? {
              type: 'function_call',
              status: mapped.status ?? 'completed',
              id: mapped.id,
              name: mapped.name,
              ...(mapped.namespace === undefined ? {} : { namespace: mapped.namespace }),
              arguments: mapped.arguments ?? '',
              call_id: mapped.call_id,
              ...(mapped.internal_chat_message_metadata_passthrough === undefined
                ? {}
                : { internal_chat_message_metadata_passthrough: mapped.internal_chat_message_metadata_passthrough }),
            }
          : {
              type: 'custom_tool_call',
              id: mapped.id,
              status: mapped.status ?? 'completed',
              call_id: mapped.call_id,
              name: mapped.name,
              ...(mapped.namespace === undefined ? {} : { namespace: mapped.namespace }),
              input: mapped.input ?? '',
              ...(mapped.internal_chat_message_metadata_passthrough === undefined
                ? {}
                : { internal_chat_message_metadata_passthrough: mapped.internal_chat_message_metadata_passthrough }),
            }
        Object.keys(mapped).forEach((key) => delete mapped[key])
        Object.assign(mapped, ordered)
      }
    }
    if (mapped.type === 'function_call' || mapped.type === 'custom_tool_call') {
      // handled above
    }
    if (mapped.type === 'message' && mapped.internal_chat_message_metadata_passthrough === undefined) {
      const assistant = mapped.role === 'assistant'
      if (assistant) {
        const idSource = typeof mapped.id === 'string' && mapped.id.length > 0
          ? mapped.id
          : `assistant_${item?.id ?? item?.call_id ?? pendingItems.indexOf(item)}`
        mapped.id = assistantFallbackId(idSource)
        assistantOrder = nextConversationOrder++
        const pendingTexts = (Array.isArray(mapped.content) ? mapped.content : [])
          .filter((part) => part?.type === 'output_text' || part?.type === 'text')
          .map((part) => String(part.text ?? ''))
          .filter((text) => text.length > 0)
        retainedSource = retainedSourceFor(
          mapped.id,
          'assistant',
          currentTurnId,
          retainedCompleteFor(pendingTexts.join('\n')),
        )
      }
      mapped.internal_chat_message_metadata_passthrough = responseItemMetadata(
        assistant ? ['unknown'] : ['user.text'],
        assistant ? null : [{ type: 'user' }],
        {
          turnId: currentTurnId,
          ...(assistant ? {} : { time: now / 1000 }),
        },
      )
      if (assistant) {
        const pendingTexts = (Array.isArray(mapped.content) ? mapped.content : [])
          .filter((part) => part?.type === 'output_text' || part?.type === 'text')
          .map((part) => String(part.text ?? ''))
          .filter((text) => text.length > 0)
        if (pendingTexts.length > 0) {
          pushItemCompleted(currentTurnId, {
            type: 'AgentMessage',
            id: mapped.id,
            content: pendingTexts.map((text) => ({ type: 'Text', text })),
          }, now, now)
        }
      }
    } else if (mapped.type === 'reasoning') {
      const summaryText = (Array.isArray(mapped.summary) ? mapped.summary : [])
        .map((part) => String(part?.text ?? ''))
        .filter((text) => text.length > 0)
      pushItemCompleted(currentTurnId, {
        type: 'Reasoning',
        id: String(mapped.id ?? ''),
        summary_text: summaryText,
        raw_content: [],
      }, now, now)
    }
    pushResponseItem(now, mapped, {
      sampledThrough: pendingSampledThrough,
      ...(userInputOrder === undefined ? {} : { userInputOrder }),
      ...(assistantOrder === undefined ? {} : { userInputOrder: assistantOrder }),
      ...(retainedSource === undefined ? {} : { retainedSource }),
    })
  }
  // Project each contiguous before-tool-output hook block as a unit before
  // the first primary tool output of the latest assistant tool-call batch it
  // binds to. A block moves only when every anchor is unique and has exactly
  // one primary output, and only when projection does not cross a non-hook
  // message. Invalid, ambiguous, or already-projected blocks stay in place.
  const isBarrierEntry = (entry) => entry?.type === 'response_item'
    && entry.payload?.type === 'message'
    && !hookContextEntries.has(entry)
    && !realUserEntries.has(entry)
    && !steerContextEntries.has(entry)
  const movableHookBlocks = []
  for (const block of anchoredHookBlocks) {
    const batch = block.targetBatch
    if (batch === undefined || block.items.length === 0) continue
    let firstBlockIndex = Number.POSITIVE_INFINITY
    let valid = true
    for (const { entry, callId } of block.items) {
      const callMatches = batch.callIds.filter((batchCallId) => batchCallId === callId).length
      if (callMatches !== 1) {
        valid = false
        break
      }
      const outputMatches = batch.outputs.filter((output) => output.callId === callId)
      if (outputMatches.length !== 1 || entries.indexOf(outputMatches[0].entry) < 0) {
        valid = false
        break
      }
      const entryIndex = entries.indexOf(entry)
      if (entryIndex === -1) {
        valid = false
        break
      }
      if (entryIndex < firstBlockIndex) firstBlockIndex = entryIndex
    }
    if (!valid) continue
    let anchorIndex = Number.POSITIVE_INFINITY
    for (const output of batch.outputs) {
      const outputIndex = entries.indexOf(output.entry)
      if (outputIndex !== -1 && outputIndex < anchorIndex) anchorIndex = outputIndex
    }
    if (anchorIndex === Number.POSITIVE_INFINITY) continue
    if (firstBlockIndex < anchorIndex) continue
    let blocked = false
    for (let scanIndex = anchorIndex + 1; scanIndex < firstBlockIndex; scanIndex += 1) {
      if (isBarrierEntry(entries[scanIndex])) {
        blocked = true
        break
      }
    }
    if (blocked) continue
    movableHookBlocks.push({ block, batch })
  }
  for (const { block, batch } of movableHookBlocks) {
    const movable = block.items.map((item) => item.entry)
    for (const entry of movable) {
      const entryIndex = entries.indexOf(entry)
      if (entryIndex !== -1) entries.splice(entryIndex, 1)
    }
    let anchorIndex = Number.POSITIVE_INFINITY
    for (const output of batch.outputs) {
      const outputIndex = entries.indexOf(output.entry)
      if (outputIndex !== -1 && outputIndex < anchorIndex) anchorIndex = outputIndex
    }
    if (anchorIndex === Number.POSITIVE_INFINITY) {
      entries.push(...movable)
      continue
    }
    entries.splice(anchorIndex, 0, ...movable)
  }
  const sessionRootTurnId = isSubagent ? (parentRootTurnId ?? currentTurnId) : currentTurnId
  const sessionTurnState = {
    turnId: currentTurnId,
    rootTurnId: sessionRootTurnId,
    parentTurnId: isSubagent ? parentTurnId : undefined,
  }
  rememberSessionTurnState(sessionId, sessionTurnState)
  const bare = bareSessionId(sessionId)
  if (bare !== sessionId) rememberSessionTurnState(bare, sessionTurnState)
  // Re-number ordinals after inserting synthetic environment context.
  for (let index = 0; index < entries.length; index += 1) entries[index].ordinal = index
  return entries
}

/**
 * Materialize/update a private official-shaped rollout JSONL shadow file for
 * a DSH session and return its absolute path.
 */
export function ensureShadowTranscript(session, options = {}) {
  const sessionId = String(session?.id ?? session?.header?.id ?? options.sessionId ?? 'hook-session')
  const root = hookOutputRoot(options)
  const key = `${root}|${sessionId}`
  let state = shadowStates.get(key)
  if (state === undefined) {
    let createdAt = Date.now()
    try {
      const events = session?.snapshotEvents?.() ?? []
      if (Number.isFinite(Number(events[0]?.time))) createdAt = Number(events[0].time)
    } catch {
      // use now
    }
    state = { path: rolloutPath(root, sessionId, createdAt), createdAt, responseIdsByTurn: new Map() }
    shadowStates.set(key, state)
    while (shadowStates.size > MAX_SHADOW_STATES) {
      const oldest = shadowStates.keys().next().value
      if (oldest === undefined) break
      const evicted = shadowStates.get(oldest)
      shadowStates.delete(oldest)
      if (evicted !== undefined && typeof evicted.path === 'string' && evicted.path.length > 0) {
        try {
          rmSync(evicted.path, { force: true })
        } catch {
          // Best effort removal of the evicted rollout file.
        }
      }
    }
  }
  if (typeof options.compactionTurnId === 'string' && options.compactionTurnId.length > 0) {
    if (state.compactionTurnIds === undefined) state.compactionTurnIds = []
    if (state.compactionTurnIds.at(-1) !== options.compactionTurnId) {
      state.compactionTurnIds.push(options.compactionTurnId)
    }
  }
  if (typeof options.responseId === 'string' && options.responseId.length > 0) {
    const turn = currentTurnNumber(session)
    let list = state.responseIdsByTurn.get(turn)
    if (list === undefined) {
      list = []
      state.responseIdsByTurn.set(turn, list)
    }
    if (list.at(-1) !== options.responseId) list.push(options.responseId)
  }
  const entries = buildRolloutEntries(session, {
    ...options,
    ...(state.compactionTurnIds === undefined ? {} : { compactionTurnIds: state.compactionTurnIds }),
    responseIdsByTurn: state.responseIdsByTurn,
  })
  const content = `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`
  try {
    mkdirSync(dirname(state.path), { recursive: true, mode: 0o700 })
    writeFileSync(state.path, content, { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(state.path, 0o600) } catch { /* best effort */ }
  } catch {
    // The hook still gets a path; if creation failed, remove the stale entry.
    if (!existsSync(state.path)) {
      shadowStates.delete(key)
      return state.path
    }
  }
  return state.path
}

export function forgetShadowTranscript(sessionId, options = {}) {
  const id = String(sessionId ?? '')
  if (options && Object.keys(options).length > 0) {
    const key = `${hookOutputRoot(options)}|${id}`
    shadowStates.delete(key)
    return
  }
  for (const key of [...shadowStates.keys()]) {
    if (key.endsWith(`|${id}`)) shadowStates.delete(key)
  }
}

/**
 * Remove the on-disk rollout file for an existing shadow state entry without
 * materializing a new transcript. Used by agent disposal cleanup so files
 * created outside the runtime bookkeeping are still reclaimed.
 */
export function removeShadowTranscriptFile(sessionId, options = {}) {
  const id = String(sessionId ?? '')
  if (id.length === 0) return []
  const roots = typeof options?.hookOutputDir === 'string' && options.hookOutputDir.length > 0
    ? [hookOutputRoot(options)]
    : [...new Set([...shadowStates.keys()].map((key) => key.slice(0, key.lastIndexOf('|'))))]
  const removed = []
  for (const root of roots) {
    const key = `${root}|${id}`
    const state = shadowStates.get(key)
    if (state === undefined) continue
    try {
      rmSync(state.path, { force: true })
      removed.push(state.path)
    } catch {
      // Best effort removal; forget the state either way.
    }
    shadowStates.delete(key)
  }
  return removed
}

export function disposeShadowTranscripts() {
  for (const state of shadowStates.values()) {
    try { rmSync(state.path, { force: true }) } catch { /* best effort */ }
  }
  shadowStates.clear()
  clearHookTurnIds()
  standaloneCompactionTurnIds.clear()
  compactionResponseIds.clear()
  compactionSummaryMessageIds.clear()
}

export function shadowTranscriptPathFor(session, options = {}) {
  const sessionId = String(session?.id ?? session?.header?.id ?? options.sessionId ?? 'hook-session')
  const root = hookOutputRoot(options)
  const key = `${root}|${sessionId}`
  const state = shadowStates.get(key)
  if (state !== undefined) return state.path
  let createdAt = Date.now()
  try {
    const events = session?.snapshotEvents?.() ?? []
    if (Number.isFinite(Number(events[0]?.time))) createdAt = Number(events[0].time)
  } catch {
    // use now
  }
  return rolloutPath(root, sessionId, createdAt)
}

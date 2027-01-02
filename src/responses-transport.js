// Codex-shaped OpenAI Responses transport for the Codex replica.
//
// WorkBuddy's `/v1/responses` endpoint accepts Codex's Responses fields
// (developer input items, function/custom tools, tool_choice,
// parallel_tool_calls, reasoning, include, ...), so this route serializes
// DSH's canonical request into that shape and parses the SSE stream back into
// DSH StreamChunks. It stays dependency-free (global fetch + Node builtins).

import { appendFileSync, chmodSync, closeSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname } from 'node:path'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { filterAuxiliaryMessages, filterCodexMessages, reorderTools } from './provider.js'
import { extractPluginGuidanceBlock } from './plugin-guidance.js'
import { permissionTextFor, resolvePolicy } from './policy.js'
import { buildSkillsInstructions, dshSkillsFromMessages } from './skills-instructions.js'
export { buildSkillsInstructions, dshSkillsFromMessages }
import {
  CODEX_NAMESPACES,
  canonicalizeJsonSchema,
  canonicalizeToolSpec,
  toolSearchOutputPayload,
} from './tool-search-output.js'
import {
  CODEX_TRANSPORT_DEFAULTS,
  RLITE_ONLY_TOOLS,
  RLITE_TOOL_NAMESPACES,
  REVIEW_BLOCKED_TOOLS,
  SUBAGENT_BLOCKED_TOOLS,
  buildRliteAdditionalTools,
  mcpToolMode,
  mcpToolsDeferred,
  rliteDeferredToolNamespaces,
} from './rlite-tools.js'
export { CODEX_TRANSPORT_DEFAULTS }
export { canonicalizeJsonSchema, canonicalizeToolSpec }
import { reviewRubricText } from './modes.js'
import { adjustReviewEffort, isReviewTurnMessages, resolveReviewModel } from './review.js'
import { applyStructuredExecDescription, codeModeAllToolsSchemaEnabled } from './all-tools.js'
import { estimateCompressedAudioTokens } from './audio-duration.js'
import {
  IMAGE_LOW_DETAIL_PLACEHOLDER,
  prepareImageDataUrl,
  resolveImageResizeLimits,
} from './image-history.js'
import {
  CODEX_NESTED_BLOCKED_TOOLS,
  CODEX_NESTED_TOOL_NAME_MAP,
  augmentCodeModeExecDescription,
  rememberModelToolArgumentError,
  resolveCodeModeToolMeta,
  resolveDescriptionPrefixes,
  namespaceForCodeModeName,
} from './code-mode-meta.js'
import { getCompactionCarryover, getCompactionEffort, getCompactionTriggerMetadata, getCompactionTurnModel } from './compaction-state.js'
import { MODEL_SWITCH_SOURCE_KIND } from './model-switch.js'
import { findSubagentPathByName, isExplicitlyResumed, lookupSubagentPath } from './subagent-paths.js'
import { parseV2Deliveries } from './multiagent-v2-messages.js'
import { effectiveCatalogOptions, presetConfigOverrides } from './preset-config.js'
import { bindingModelAllowed, modelNotAllowedError } from './bridge-config.js'
import { resolveSourceProfile, sourceRequestHeaderEntries } from './source-profile.js'
import { renderContextWindowGuidance } from './token-budget.js'
import { deterministicUuidV4, newUuidV7, protocolUuid } from './protocol-ids.js'
import {
  completedWindowCount,
  getTokenBudgetRuntimePolicy,
  resolveTokenBudgetForModel,
  uuidFrom,
} from './token-budget-runtime.js'
import { resolveModelCompactionProfile } from './compaction-policy.js'
import { customInstructionsTemplate, customModelCatalog, snapshotModelCatalog } from './model-catalog.js'
import * as hooksModule from './hooks.js'
import { resolveTranscriptPath, runModelRequestHook } from './hooks.js'
import {
  currentTurnNumber as currentHookTurnNumber,
  hookTurnIdForSession,
  noteHookTurnTimes,
  rememberCompactionResponseId,
  standaloneCompactionTurnIdFor,
} from './hook-rollout.js'
import { recallImageRecord } from './image-originals.js'
import { recallCodeModeGoalObjective, recallCodeModeNotificationRecordsForHistory } from './code-mode-notify.js'
import { lookupChildFork, rememberRequestInput, rememberResponseToolItems } from './fork-history.js'
import {
  codexInstructionsForModel,
  loadGpt6Assets,
  normalizeReasoningEffortForModel,
  profileFor,
  requiresResponsesLite,
  resolveReasoningEffortForModel,
  resolveReviewModelProfile,
  syntheticInstructionsText,
} from './model-profiles.js'
import { DEFERRED_TOOL_NAMES } from './tool-search.js'
import {
  buildMcpToolLookup,
  formatMcpToolSpecs,
  isMcpToolName,
  isMcpResourceToolName,
  mcpNamespaceDescription,
  mcpNamespaceSummary,
  mcpResourceToolDefinition,
  namespaceForFlatTool,
  normalizeMcpSchema,
  parseMcpToolName,
  resolveMcpFlatToolName,
  resolveMcpToolCallName,
} from './mcp-tools.js'
import {
  isMcpLoaderDefinition,
  isMcpSurfaceName,
  isMcpToolDefinition,
  loaderActivatedMcpTools,
  mcpKnownServersFromConfig,
  mcpToolCollisionInfo,
  namespaceForToolDefinition,
  parseMcpToolDefinitionName,
  toolSearchActivatedToolNames,
} from './mcp-compat.js'
import {
  isSubscriptionTokenRevokedBody,
  noteSubscriptionTokenRevoked,
  proxyFetch,
  proxyFetchWithCandidates,
  resolveSubscriptionAuth,
  resolveSubscriptionProxy,
  subscriptionEndpoint,
  subscriptionHeaders,
} from './subscription-auth.js'
import {
  proxyAttemptOrder,
  rememberSessionSubscriptionAccount,
  resolveSubscriptionProxyPlan,
  sessionLooksLikeSubagent,
  isSubagentHeader,
} from './subscription-proxy.js'
import { serviceTierForSession, spawnedAgentSettings } from './multi-agent-runtime.js'
import * as multiAgentConfigModule from './multi-agent-config.js'
import { buildCodexResponseHeaders, codexUserAgent, CODEX_ACCEPT_ENCODING, CODEX_TURN_STATE_HEADER } from './codex-headers.js'
import { attributionUserAgentFor, mergeUserAgentAttribution } from './host-attribution.js'
import { redactSecrets } from './redaction.js'
import * as execSessionsModule from './exec-sessions.js'
// Namespace import keeps a long-lived host's older cached exec-sessions module
// loadable (HMR can re-import this file before exec-sessions is evicted).
const commandSessionsSnapshot = typeof execSessionsModule.commandSessionsSnapshot === 'function'
  ? execSessionsModule.commandSessionsSnapshot
  : () => []
// Same HMR-safe pattern for multi-agent-config: an already-running Host may
// still hold the previous namespace while a re-imported transport needs newer
// exports. Missing role-text shaping degrades to the default role text.
const loadMultiAgentConfig = multiAgentConfigModule.loadMultiAgentConfig
const applyRoleTextConfig = typeof multiAgentConfigModule.applyRoleTextConfig === 'function'
  ? multiAgentConfigModule.applyRoleTextConfig
  : (text) => text

const APPLY_PATCH_GRAMMAR_PATH = fileURLToPath(
  new URL('../assets/gpt-5.5/apply_patch.lark', import.meta.url),
)
const INSTRUCTIONS_PATH = fileURLToPath(
  new URL('../assets/gpt-5.5/instructions.md', import.meta.url),
)
const APPLY_PATCH_GRAMMAR = readFileSync(APPLY_PATCH_GRAMMAR_PATH, 'utf8')
let pinnedInstructions

const UPDATE_PLAN_CHECKLIST_LINE =
  '- If you create a checklist or task list, you update item statuses incrementally as each item is completed rather than marking every item done only at the end.'

const TURN_ABORTED_DEVELOPER_TEXT = '<turn_aborted>\nThe previous turn was interrupted on purpose. Any running unified exec processes may still be running in the background. If any tools/commands were aborted, they may have partially executed.\n</turn_aborted>'

function normalizeBasePrompt(base, updatePlanEnabled = false) {
  if (pinnedInstructions === undefined) {
    try {
      pinnedInstructions = readFileSync(INSTRUCTIONS_PATH, 'utf8')
    } catch {
      pinnedInstructions = null
    }
  }
  if (pinnedInstructions === null) return base
  let pinned = pinnedInstructions
  if (updatePlanEnabled === true && !pinned.includes(UPDATE_PLAN_CHECKLIST_LINE)) {
    const anchor = '- Once you have enough context, and if the work is substantial, you offer a longer plan. This is the only user update that may run past two sentences and include formatting.\n'
    if (pinned.includes(anchor)) pinned = pinned.replace(anchor, `${anchor}${UPDATE_PLAN_CHECKLIST_LINE}\n`)
  }
  if (typeof base !== 'string') return pinned
  const trimmedBase = base.trimEnd()
  if (trimmedBase === pinned.trimEnd() || trimmedBase === pinnedInstructions.trimEnd()) return pinned
  return base
}

function normalizeSyntheticBasePrompt(base, updatePlanEnabled = false) {
  const canonical = syntheticInstructionsText(updatePlanEnabled === true)
  if (typeof base !== 'string' || base.trimEnd().length === 0) return canonical
  if (canonical.length > 0 && base.trimEnd() === canonical.trimEnd()) return canonical
  return base
}

function catalogOptionsFor(config) {
  return effectiveCatalogOptions(config ?? {})
}

// Official Codex sends text.verbosity only when the model profile supports
// verbosity and has a resolved verbosity (state override or model default).
// An absent/null default therefore omits the whole `text` field.
function profileTextFieldFor(modelProfile, optOut = false) {
  if (optOut || modelProfile?.supportVerbosity !== true) return {}
  const verbosity = modelProfile.defaultVerbosity
  return typeof verbosity === 'string' && verbosity.length > 0
    ? { text: { verbosity } }
    : {}
}
const APPLY_PATCH_FREEFORM_DESCRIPTION =
  'The `apply_patch` tool can be used to edit files. This is a FREEFORM tool, so do not wrap the patch in JSON.'
const COMPACT_PROMPT_PATH = fileURLToPath(
  new URL('../assets/gpt-5.5/compact/prompt.md', import.meta.url),
)
const COMPACT_SUMMARY_PREFIX_PATH = fileURLToPath(
  new URL('../assets/gpt-5.5/compact/summary_prefix.md', import.meta.url),
)
const CODEX_COMPACT_PROMPT = readFileSync(COMPACT_PROMPT_PATH, 'utf8')
const CODEX_SUMMARY_PREFIX = readFileSync(COMPACT_SUMMARY_PREFIX_PATH, 'utf8')
const DSH_COMPACT_INSTRUCTION = 'You are performing a CONTEXT CHECKPOINT COMPACTION.'
// Codex's gpt-5.5 model truncation_policy is tokens:10000; live history
// truncates function output payloads with a 20% serialization allowance.
const HISTORY_TOOL_OUTPUT_TOKENS = 12_000

const AUDIO_PROCESSING_PLACEHOLDER = 'audio content omitted because it could not be processed'
const AUDIO_UNSUPPORTED_FORMAT_PLACEHOLDER = 'audio content omitted because its format is not supported; use wav, mp3, m4a, webm, or ogg'
const AUDIO_TOO_LARGE_PLACEHOLDER = 'audio content omitted because it exceeded the supported size limit; use a smaller audio file'
const MAX_PROMPT_AUDIO_INPUT_BYTES = 50 * 1024 * 1024
const MAX_PROMPT_AUDIO_BASE64_BYTES = Math.ceil(MAX_PROMPT_AUDIO_INPUT_BYTES / 3) * 4
const RESPONSES_AUDIO_SAMPLE_RATE = 24_000
const AUDIO_TOKENS_PER_SECOND = 10
const AUDIO_SAMPLES_PER_TOKEN = RESPONSES_AUDIO_SAMPLE_RATE / AUDIO_TOKENS_PER_SECOND
const CANONICAL_AUDIO_MIMES = new Map([
  ['audio/wav', 'audio/wav'],
  ['audio/x-wav', 'audio/wav'],
  ['audio/wave', 'audio/wav'],
  ['audio/vnd.wave', 'audio/wav'],
  ['audio/mpeg', 'audio/mpeg'],
  ['audio/mp3', 'audio/mpeg'],
  ['audio/mp4', 'audio/mp4'],
  ['audio/m4a', 'audio/mp4'],
  ['audio/x-m4a', 'audio/mp4'],
  ['audio/webm', 'audio/webm'],
  ['audio/ogg', 'audio/ogg'],
])

function decodeCanonicalBase64(payload) {
  if (typeof payload !== 'string' || payload.length === 0 || payload.length % 4 !== 0) return undefined
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(payload)) return undefined
  const bytes = Buffer.from(payload, 'base64')
  return bytes.toString('base64') === payload ? bytes : undefined
}

export const prepareToolImageForHistory = prepareImageDataUrl

function decodeCanonicalAudioDataUrl(audioUrl, limits = {}) {
  const maxBytes = limits.maxBytes ?? MAX_PROMPT_AUDIO_INPUT_BYTES
  const maxBase64Bytes = limits.maxBase64Bytes ?? (limits.maxBytes === undefined
    ? MAX_PROMPT_AUDIO_BASE64_BYTES
    : Math.ceil(limits.maxBytes / 3) * 4)
  if (typeof audioUrl !== 'string' || !/^data:/i.test(audioUrl)) return { kind: 'invalid' }
  const comma = audioUrl.indexOf(',')
  if (comma < 0) return { kind: 'invalid' }
  const metadata = audioUrl.slice('data:'.length, comma)
  const parts = metadata.split(';')
  const mime = parts.shift()
  if (typeof mime !== 'string' || mime.length === 0) return { kind: 'invalid' }
  const canonical = CANONICAL_AUDIO_MIMES.get(mime.toLowerCase())
  if (canonical === undefined) return { kind: 'unsupported' }
  if (!parts.some((part) => part.toLowerCase() === 'base64')) return { kind: 'invalid' }
  const payload = audioUrl.slice(comma + 1)
  if (payload.length === 0) return { kind: 'invalid' }
  if (payload.length > maxBase64Bytes) return { kind: 'tooLarge' }
  const bytes = decodeCanonicalBase64(payload)
  if (bytes === undefined || bytes.length === 0) return { kind: 'invalid' }
  if (bytes.length > maxBytes) return { kind: 'tooLarge' }
  return { kind: 'ok', mime: canonical, bytes, payload }
}

export function prepareToolAudioForHistory(audioUrl, limits = {}) {
  const decoded = decodeCanonicalAudioDataUrl(audioUrl, limits)
  if (decoded.kind === 'ok') {
    return { type: 'audio', audioUrl: `data:${decoded.mime};base64,${decoded.payload}` }
  }
  if (decoded.kind === 'unsupported') return { type: 'text', text: AUDIO_UNSUPPORTED_FORMAT_PLACEHOLDER }
  if (decoded.kind === 'tooLarge') return { type: 'text', text: AUDIO_TOO_LARGE_PLACEHOLDER }
  return { type: 'text', text: AUDIO_PROCESSING_PLACEHOLDER }
}

function normalizedAudioSamples(frames, sampleRate) {
  if (typeof frames !== 'bigint' || typeof sampleRate !== 'bigint' || sampleRate === 0n) return undefined
  const numerator = frames * BigInt(RESPONSES_AUDIO_SAMPLE_RATE)
  const quotient = numerator / sampleRate
  const samples = numerator % sampleRate === 0n ? quotient : quotient + 1n
  return samples > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(samples)
}

function audioTokensForSamples(samples) {
  return Math.ceil(samples / AUDIO_SAMPLES_PER_TOKEN)
}

function wavPcmSamples24k(bytes, streamed) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) return undefined
  if (bytes.subarray(0, 4).toString('ascii') !== 'RIFF'
    || bytes.subarray(8, 12).toString('ascii') !== 'WAVE') {
    return undefined
  }
  let offset = 12
  let format
  while (offset + 8 <= bytes.length) {
    const chunkId = bytes.subarray(offset, offset + 4).toString('ascii')
    const size = bytes.readUInt32LE(offset + 4)
    const remaining = bytes.subarray(offset + 8)
    if (!streamed && size > remaining.length) return undefined
    const chunk = remaining.subarray(0, Math.min(size, remaining.length))
    if (chunkId === 'fmt ') {
      if (chunk.length < 16) return undefined
      let encoding = chunk.readUInt16LE(0)
      if (encoding === 0xfffe) {
        if (chunk.length < 40) return undefined
        const guid = chunk.subarray(26, 40)
        const expected = Buffer.from([0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71])
        if (Buffer.compare(Buffer.from(guid), expected) !== 0) return undefined
        encoding = chunk.readUInt16LE(24)
      }
      if (encoding !== 1 && encoding !== 3) return undefined
      const sampleRate = chunk.readUInt32LE(4)
      const blockAlign = chunk.readUInt16LE(12)
      if (sampleRate === 0 || blockAlign === 0) return undefined
      if (streamed) {
        const channels = chunk.readUInt16LE(2)
        const byteRate = chunk.readUInt32LE(8)
        const bits = chunk.readUInt16LE(14)
        if (encoding === 3 && bits !== 32 && bits !== 64) return undefined
        if (channels * Math.ceil(bits / 8) !== blockAlign) return undefined
        if (sampleRate * blockAlign !== byteRate) return undefined
      }
      format = { sampleRate, blockAlign }
    } else if (chunkId === 'data') {
      if (format === undefined) return undefined
      const stride = format.blockAlign
      if (streamed) {
        const riffSize = bytes.readUInt32LE(4)
        if (size !== 0xffffffff) return undefined
        if (riffSize !== 0xffffffff && riffSize !== bytes.length - 8) return undefined
        if (chunk.length === 0 || chunk.length % stride !== 0) return undefined
      }
      const frames = BigInt(Math.floor(chunk.length / stride))
      return normalizedAudioSamples(frames, BigInt(format.sampleRate))
    }
    const advance = size + (size % 2)
    if (advance > remaining.length) return undefined
    offset += 8 + advance
  }
  return undefined
}

function shortPcm16RiffSamples(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length <= 44) return undefined
  if (bytes.subarray(0, 4).toString('ascii') !== 'RIFF'
    || bytes.subarray(8, 16).toString('ascii') !== 'WAVEfmt '
    || bytes.subarray(36, 40).toString('ascii') !== 'data') {
    return undefined
  }
  const channels = bytes.readUInt16LE(22)
  const rate = bytes.readUInt32LE(24)
  const stride = bytes.readUInt16LE(32)
  const dataLen = bytes.readUInt32LE(40)
  const size = bytes.length - 8
  if (bytes.readUInt32LE(4) !== size - 4
    || bytes.readUInt32LE(16) !== 16
    || bytes.readUInt16LE(20) !== 1
    || bytes.readUInt16LE(34) !== 16
    || channels === 0
    || channels * 2 !== stride
    || rate === 0
    || rate * stride !== bytes.readUInt32LE(28)
    || dataLen !== size - 36
    || dataLen % stride !== 0) {
    return undefined
  }
  const frames = BigInt(dataLen / stride)
  return normalizedAudioSamples(frames, BigInt(rate))
}

export function estimateToolAudioTokensForHistory(audioUrl) {
  if (typeof audioUrl === 'string') {
    const decoded = decodeCanonicalAudioDataUrl(audioUrl)
    if (decoded.kind === 'ok') {
      let samples
      if (decoded.mime === 'audio/wav') {
        samples = wavPcmSamples24k(decoded.bytes, false)
        if (samples === undefined) samples = wavPcmSamples24k(decoded.bytes, true)
        if (samples === undefined) samples = shortPcm16RiffSamples(decoded.bytes)
      } else {
        const compressed = estimateCompressedAudioTokens(decoded.mime, decoded.bytes)
        if (compressed !== undefined) return compressed
      }
      if (samples !== undefined) return audioTokensForSamples(samples)
    }
  }
  return Math.ceil(Buffer.byteLength(String(audioUrl ?? ''), 'utf8') / 4)
}

// Codex serializes turn metadata through its ASCII-only JSON formatter
// (`to_ascii_json_string`), escaping every non-ASCII UTF-16 code unit as
// lowercase `\uXXXX`. JSON.stringify already produces the same escape style
// for ASCII control characters; only non-ASCII characters need rewriting.
export function toAsciiJsonString(value) {
  return JSON.stringify(value).replace(/[\u0080-\uffff]/g, (char) =>
    `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

// Official core-utility registration order: request_user_input is added
// before apply_patch and view_image. Synthetic review models expose it
// directly (no tool_search deferral), so its namespace must appear before
// view_image in the classic tool list.
const SYNTHETIC_TOOL_ORDER = Object.freeze([
  'exec_command',
  'write_stdin',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
  'update_plan',
  'request_user_input',
  'apply_patch',
  'view_image',
  'list_agent_models',
  'close_agent',
  'resume_agent',
  'send_input',
  'spawn_agent',
  'wait_agent',
  'create_goal',
  'get_goal',
  'update_goal',
  'tool_search',
  'web_search',
])

function wrapMultiAgentTag(text, tag) {
  const value = String(text ?? '')
  if (value.includes(`<${tag}>`) || value.includes(`</${tag}>`)) return value
  return `<${tag}>${value}</${tag}>`
}

// Optional for hot reload: an older cached hooks.js may not export this yet.
const planModelRequestHooks = typeof hooksModule.planModelRequestHooks === 'function'
  ? hooksModule.planModelRequestHooks
  : (ctx, options = {}) => ({ active: true, config: undefined, hasPre: true, hasPost: true, session: options.session })

function mcpToolsAllowed(tools, config = {}) {
  if (mcpToolMode(config) === 'off') return []
  const list = Array.isArray(tools) ? tools : []
  const knownServers = mcpKnownServersFromConfig(config, list)
  return list.filter((tool) => tool !== null && typeof tool === 'object'
    && typeof tool.name === 'string'
    && tool.name.startsWith('mcp__')
    && !isMcpLoaderDefinition(tool, knownServers))
}

function mcpNamespaceEntries(tools, config = {}) {
  const list = Array.isArray(tools) ? tools : []
  const knownServers = mcpKnownServersFromConfig(config, list)
  const collision = mcpToolCollisionInfo(list, knownServers)
  const namespaces = new Map()
  for (const tool of mcpToolsAllowed(tools, config)) {
    if (collision.excluded.has(tool.name)) continue
    const parsed = collision.parsedByRaw.get(tool.name) ?? parseMcpToolDefinitionName(tool, knownServers)
    if (parsed !== undefined && !namespaces.has(parsed.namespace)) namespaces.set(parsed.namespace, parsed.server)
  }
  const instructions = config.mcpServerInstructions ?? {}
  return [...namespaces.entries()].sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
    .map(([namespace, server]) => ({
      namespace,
      description: mcpNamespaceSummary(namespace, instructions[server]),
    }))
}

function mergeNamespaceEntries(baseEntries, tools, config = {}, includeMcp = true) {
  const entries = new Map(baseEntries)
  if (includeMcp && !(config.mcpTools === 'off' || config.mcpTools === false)) {
    for (const entry of mcpNamespaceEntries(tools, config)) {
      if (!entries.has(entry.namespace)) entries.set(entry.namespace, entry.description)
    }
  }
  return [...entries.entries()]
    .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
    .map(([namespace, description]) => (description.trim().length > 0
      ? `- ${namespace}: ${description}`
      : `- ${namespace}`))
}

function buildAllowedToolDefs(options, isReview, isSubagent, config = {}) {
  const defs = new Map()
  const mcpOff = mcpToolMode(config) === 'off'
  for (const tool of options.tools ?? []) {
    const name = tool?.name
    if (typeof name !== 'string' || defs.has(name)) continue
    if (RLITE_ONLY_TOOLS.has(name)) continue
    if (mcpOff && isMcpSurfaceName(name)) continue
    if (isReview && REVIEW_BLOCKED_TOOLS.has(name)) continue
    if (isSubagent && SUBAGENT_BLOCKED_TOOLS.has(name)) continue
    defs.set(name, tool)
  }
  return defs
}

function gitOutput(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return undefined
  }
}

function validGitHost(host) {
  if (host.length === 0) return true
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    if (end === -1) return false
    const inner = host.slice(1, end)
    if (inner.length === 0 || !/^[0-9A-Fa-f:.%]+$/.test(inner)) return false
    const suffix = host.slice(end + 1)
    return suffix.length === 0 || /^:\d+$/.test(suffix)
  }
  if (host.includes('[') || host.includes(']')) return false
  if (/[\s\x00-\x1f\x7f]/.test(host)) return false
  return true
}

/**
 * Port of Codex's `SanitizedGitUrl::try_from` (rust-v0.179.0): strip all
 * credentials, keep the conventional SSH `git@` transport identity, preserve
 * remote-helper prefixes (rejecting whitespace command payloads), and handle
 * both URL and SCP-style remotes. Returns undefined for malformed remotes so
 * callers can drop them like Codex's remote collector.
 */
export function sanitizeGitUrl(url) {
  if (typeof url !== 'string') return undefined
  const original = url
  let address = url
  let peeled = false
  while (true) {
    const separator = address.indexOf('::')
    if (separator <= 0) break
    const transport = address.slice(0, separator)
    if (!/^[A-Za-z0-9+.-]+$/.test(transport)) break
    const nested = address.slice(separator + 2)
    if (!peeled && /\s/.test(nested)) return undefined
    peeled = true
    address = nested
  }
  const helperPrefix = original.slice(0, original.length - address.length)
  const value = address
  if (value.length === 0) return undefined

  if (value.includes('://')) {
    const split = value.indexOf('://')
    const scheme = value.slice(0, split)
    if (!/^[A-Za-z][A-Za-z0-9+.-]*$/.test(scheme)) return undefined
    const lowerScheme = scheme.toLowerCase()
    const rest = value.slice(split + 3)
    let authorityEnd
    if (lowerScheme === 'http' || lowerScheme === 'https') {
      const match = /[/?#]/.exec(rest)
      authorityEnd = match === null ? rest.length : match.index
    } else {
      const slash = rest.indexOf('/')
      authorityEnd = slash === -1 ? rest.length : slash
    }
    const authority = rest.slice(0, authorityEnd)
    const path = rest.slice(authorityEnd)
    const at = authority.lastIndexOf('@')
    const host = at === -1 ? authority : authority.slice(at + 1)
    if (!validGitHost(host)) return undefined
    if (host.length === 0 && (at !== -1 || lowerScheme === 'http' || lowerScheme === 'https'
      || lowerScheme === 'ssh' || lowerScheme === 'git')) return undefined
    if (at === -1) return original
    const userinfo = authority.slice(0, at)
    const colon = userinfo.indexOf(':')
    const username = colon === -1 ? userinfo : userinfo.slice(0, colon)
    const hasPassword = colon !== -1
    const preserveSshGitUser = lowerScheme === 'ssh' && username === 'git'
    if (preserveSshGitUser && !hasPassword) return original
    const user = preserveSshGitUser ? 'git@' : ''
    return `${helperPrefix}${scheme}://${user}${host}${path}`
  }

  if (peeled && value.startsWith('::')) return undefined
  const ipv6 = /^([^@]+)@\[([^\]]*)\]:([\s\S]+)$/.exec(value)
  if (ipv6 !== null) {
    const [, user, host, path] = ipv6
    if (host.length === 0 || !/^[0-9A-Fa-f:.%]+$/.test(host)) return undefined
    if (user === 'git') return original
    return `${helperPrefix}[${host}]:${path}`
  }
  if (value.includes('@')) {
    if (/^[^@]+@\[/.test(value)) return undefined
    const scp = /^([^@]+)@([^@/:]+):([\s\S]+)$/.exec(value)
    if (scp === null) return undefined
    const [, user, host, path] = scp
    if (user.length === 0 || host.length === 0 || path.length === 0) return undefined
    if (user === 'git') return original
    return `${helperPrefix}${host}:${path}`
  }
  return original
}

function compareSchemaMapKey(left, right) {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
}

const MAX_TURN_METADATA_BYTES = 8096

function workspaceWithRemotes(workspace, remotes) {
  const entries = []
  if (remotes !== undefined) entries.push(['associated_remote_urls', remotes])
  for (const key of ['latest_git_commit_hash', 'has_changes']) {
    if (Object.hasOwn(workspace, key)) entries.push([key, workspace[key]])
  }
  for (const key of Object.keys(workspace)) {
    if (key !== 'associated_remote_urls' && key !== 'latest_git_commit_hash' && key !== 'has_changes') {
      entries.push([key, workspace[key]])
    }
  }
  return Object.fromEntries(entries)
}

/**
 * Codex bounds `client_metadata["x-codex-turn-metadata"]` to 8096 bytes by
 * fitting complete associated remote URLs (never truncating a URL) in the
 * official stable order: origin first, then shortest entry, then path and
 * remote name. Non-remote metadata is always reserved first.
 */
function boundedTurnMetadataJson(metadata) {
  const full = toAsciiJsonString(metadata)
  if (Buffer.byteLength(full, 'utf8') <= MAX_TURN_METADATA_BYTES) return full
  const workspaces = metadata?.workspaces
  if (workspaces === null || typeof workspaces !== 'object' || Array.isArray(workspaces)) return full
  const paths = Object.keys(workspaces)
  if (paths.length === 0) return full

  const baseWorkspaces = {}
  const candidates = []
  let hasRemoteCandidates = false
  for (const path of paths) {
    const workspace = workspaces[path]
    if (workspace === null || typeof workspace !== 'object' || Array.isArray(workspace)) {
      baseWorkspaces[path] = workspace
      continue
    }
    const remotes = workspace.associated_remote_urls
    if (remotes === undefined || remotes === null || typeof remotes !== 'object' || Array.isArray(remotes)) {
      baseWorkspaces[path] = workspace
      continue
    }
    const names = Object.keys(remotes)
    if (names.length === 0) {
      baseWorkspaces[path] = workspaceWithRemotes(workspace, {})
      continue
    }
    hasRemoteCandidates = true
    const withoutRemotes = workspaceWithRemotes(workspace, undefined)
    const withEmpty = workspaceWithRemotes(workspace, {})
    const firstMapOverhead = Buffer.byteLength(toAsciiJsonString(withEmpty), 'utf8')
      - Buffer.byteLength(toAsciiJsonString(withoutRemotes), 'utf8')
    baseWorkspaces[path] = withoutRemotes
    for (const name of names) {
      const value = remotes[name]
      if (typeof value !== 'string') continue
      const entryLen = Buffer.byteLength(toAsciiJsonString([name, value]), 'utf8') - 2
      candidates.push({ path, name, value, entryLen, firstMapOverhead })
    }
  }
  const projectedMetadata = { ...metadata, workspaces: baseWorkspaces }
  let projectedLen = Buffer.byteLength(toAsciiJsonString(projectedMetadata), 'utf8')
  if (projectedLen > MAX_TURN_METADATA_BYTES || !hasRemoteCandidates || candidates.length === 0) return full

  candidates.sort((left, right) => {
    const leftOrigin = left.name === 'origin' ? 0 : 1
    const rightOrigin = right.name === 'origin' ? 0 : 1
    return leftOrigin - rightOrigin
      || left.entryLen - right.entryLen
      || compareSchemaMapKey(left.path, right.path)
      || compareSchemaMapKey(left.name, right.name)
  })
  const retained = new Map()
  for (const candidate of candidates) {
    const existing = retained.get(candidate.path)
    const overhead = existing !== undefined ? 1 : candidate.firstMapOverhead
    if (candidate.entryLen + overhead <= MAX_TURN_METADATA_BYTES - projectedLen) {
      projectedLen += candidate.entryLen + overhead
      if (existing === undefined) retained.set(candidate.path, new Map([[candidate.name, candidate.value]]))
      else existing.set(candidate.name, candidate.value)
    }
  }
  const finalWorkspaces = {}
  for (const path of paths) {
    const selected = retained.get(path)
    if (selected === undefined) {
      finalWorkspaces[path] = baseWorkspaces[path]
      continue
    }
    const remotes = {}
    for (const [name, value] of [...selected.entries()].sort((left, right) => compareSchemaMapKey(left[0], right[0]))) {
      remotes[name] = value
    }
    finalWorkspaces[path] = workspaceWithRemotes(workspaces[path], remotes)
  }
  return toAsciiJsonString({ ...metadata, workspaces: finalWorkspaces })
}

/**
 * Codex turn metadata includes the git workspace snapshot:
 * root, sanitized fetch remotes, HEAD commit, and (for turn requests)
 * whether the worktree has changes.
 */
const workspaceMetadataCache = new Map()
const WORKSPACE_METADATA_TTL_MS = 1000

export function collectWorkspaceMetadata(cwd, includeChanges = true) {
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  const cacheKey = `${cwd}:${includeChanges ? 'turn' : 'compaction'}`
  const cached = workspaceMetadataCache.get(cacheKey)
  if (cached !== undefined && cached.expiresAt > Date.now()) return cached.metadata
  const metadata = collectWorkspaceMetadataUncached(cwd, includeChanges)
  if (workspaceMetadataCache.size >= 64) {
    const oldest = workspaceMetadataCache.keys().next().value
    if (oldest !== undefined) workspaceMetadataCache.delete(oldest)
  }
  workspaceMetadataCache.set(cacheKey, { metadata, expiresAt: Date.now() + WORKSPACE_METADATA_TTL_MS })
  return metadata
}

export function resolveWorkspaceCwd(ctx, session, fallback) {
  if (typeof fallback === 'string' && fallback.length > 0) return fallback
  if (session === undefined) return undefined
  try {
    const workingDirectory = ctx?.get?.('workingDirectory')
    if (workingDirectory !== undefined) {
      const host = workingDirectory.host?.(session)
      if (typeof host?.cwd === 'string' && host.cwd.length > 0) return host.cwd
      const dir = workingDirectory.get?.(session)
      if (typeof dir === 'string' && dir.length > 0) return dir
    }
  } catch {
    // Fall back to the durable session header below.
  }
  const headerCwd = session?.header?.cwd
  return typeof headerCwd === 'string' && headerCwd.length > 0 ? headerCwd : undefined
}

function collectWorkspaceMetadataUncached(cwd, includeChanges) {
  const root = gitOutput(['rev-parse', '--show-toplevel'], cwd)
  if (root === undefined || root.length === 0) return undefined
  const workspace = {}
  const remotesRaw = gitOutput(['config', '--get-regexp', '^remote\\..*\\.url$'], root)
  if (remotesRaw !== undefined && remotesRaw.length > 0) {
    const remotes = {}
    for (const line of remotesRaw.split('\n')) {
      const space = line.indexOf(' ')
      if (space === -1) continue
      const key = line.slice(0, space)
      const name = key.slice('remote.'.length, -'.url'.length)
      if (name.length === 0) continue
      const sanitized = sanitizeGitUrl(line.slice(space + 1))
      if (sanitized !== undefined) remotes[name] = sanitized
    }
    if (Object.keys(remotes).length > 0) {
      const sortedRemotes = {}
      for (const name of Object.keys(remotes).sort(compareSchemaMapKey)) sortedRemotes[name] = remotes[name]
      workspace.associated_remote_urls = sortedRemotes
    }
  }
  const head = gitOutput(['rev-parse', 'HEAD'], root)
  if (head !== undefined && head.length > 0) workspace.latest_git_commit_hash = head
  if (includeChanges) {
    const status = gitOutput(['status', '--porcelain'], root)
    workspace.has_changes = status !== undefined && status.length > 0
  }
  if (Object.keys(workspace).length === 0) return undefined
  return { [root]: workspace }
}

function stableId(prefix, value) {
  return `${prefix}_${uuidFrom(`${prefix}:${value}`)}`
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Resolve the Codex installation id the way upstream does: keep a UUID in
 * $CODEX_HOME/installation_id, reusing valid contents (lower-cased) and
 * repairing an invalid or empty file. Existing explicit config/env overrides
 * remain available for deployments/tests.
 */
function resolveInstallationId(config) {
  if (typeof config?.installationId === 'string' && config.installationId.length > 0) return config.installationId
  if (typeof process.env.CODEX_INSTALLATION_ID === 'string' && process.env.CODEX_INSTALLATION_ID.length > 0) {
    return process.env.CODEX_INSTALLATION_ID
  }
  const codexHome = config?.codexHome || process.env.CODEX_HOME || join(homedir(), '.codex')
  const file = join(codexHome, 'installation_id')
  try {
    mkdirSync(codexHome, { recursive: true })
    if (existsSync(file)) {
      let contents = ''
      try { contents = readFileSync(file, 'utf8') } catch { /* regenerate below */ }
      const trimmed = contents.trim()
      if (UUID_PATTERN.test(trimmed)) {
        try { chmodSync(file, 0o644) } catch { /* best effort */ }
        return trimmed.toLowerCase()
      }
    }
    const created = randomUUID()
    writeFileSync(file, created, { mode: 0o644 })
    try { chmodSync(file, 0o644) } catch { /* best effort */ }
    return created
  } catch {
    return deterministicUuidV4(`installation-id:${codexHome}`)
  }
}

function networkAccessEnabled(policy) {
  if (policy?.networkAccess === 'enabled') return true
  if (policy?.networkAccess === 'disabled') return false
  if (typeof policy?.mode === 'string') return policy.mode === 'danger-full-access'
  return true
}

const MAX_SESSION_STATES = 500

function createSessionState(sessionId) {
  const initialTurn = newUuidV7()
  const now = Date.now()
  return {
    windowNumber: 0,
    turnId: initialTurn,
    rootTurnId: initialTurn,
    contextWindowId: uuidFrom(`${sessionId}:0`),
    lastUserKey: undefined,
    historyInitialization: 'new',
    turnStartedAt: now,
    turnTrigger: 'exec',
  }
}

function ensureSessionState(config, sessionId) {
  if (sessionId === undefined || sessionId === null) return createSessionState('')
  const key = String(sessionId)
  const sessions = config?.__state?.sessions
  let sessionState = sessions?.get(key)
  if (sessionState === undefined) {
    sessionState = createSessionState(key)
    if (sessions !== undefined) {
      if (sessions.size >= MAX_SESSION_STATES) {
        const oldest = sessions.keys().next().value
        if (oldest !== undefined) sessions.delete(oldest)
      }
      sessions.set(key, sessionState)
    }
    return sessionState
  }
  if (sessionState.turnStartedAt === undefined) sessionState.turnStartedAt = Date.now()
  if (sessionState.historyInitialization === undefined) sessionState.historyInitialization = 'new'
  if (sessionState.turnTrigger === undefined) sessionState.turnTrigger = 'exec'
  if (sessionState.windowNumber === undefined) sessionState.windowNumber = 0
  return sessionState
}

function turnStateOwner(config, subscriptionAuth, apiKey) {
  if (config.auth === 'subscription') {
    return `subscription:${subscriptionAuth?.accountId ?? ''}`
  }
  const keyFingerprint = typeof apiKey === 'string' && apiKey.length > 0
    ? createHash('sha256').update(apiKey).digest('hex')
    : ''
  return `api-key:${config.baseURL ?? ''}:${keyFingerprint}`
}

function prepareTurnState(config, sessionId, body, owner, auxiliary) {
  if (auxiliary || sessionId === undefined || sessionId === null) return undefined
  const sessionState = ensureSessionState(config, String(sessionId))
  const turnId = body?.client_metadata?.turn_id ?? sessionState.turnId
  if (typeof turnId !== 'string' || turnId.length === 0) return undefined
  if (sessionState.turnState !== undefined
    && (sessionState.turnState.turnId !== turnId || sessionState.turnState.owner !== owner)) {
    delete sessionState.turnState
  }
  return { sessionState, turnId, owner }
}

function captureTurnState(turnStateContext, response) {
  if (turnStateContext === undefined) return
  if (turnStateContext.sessionState.turnState !== undefined) return
  const raw = response?.headers?.get?.(CODEX_TURN_STATE_HEADER)
  if (typeof raw !== 'string' || raw.length === 0) return
  turnStateContext.sessionState.turnState = {
    turnId: turnStateContext.turnId,
    owner: turnStateContext.owner,
    token: raw,
  }
}

function syncSessionWindowFromEvents(ctx, sessionId, config) {
  if (sessionId === undefined || sessionId === null) return
  try {
    const session = ctx?.get?.('sessions')?.get?.(String(sessionId))
    const events = session?.snapshotEvents?.() ?? []
    if (events.length === 0) return
    const completed = completedWindowCount(events)
    const state = ensureSessionState(config, String(sessionId))
    state.windowNumber = completed
    state.contextWindowId = uuidFrom(`${String(sessionId)}:${completed}`)
  } catch {
    // Window derivation from durable events is best effort.
  }
}

function deriveSessionModelWindow(ctx, sessionId) {
  if (sessionId === undefined || sessionId === null) return undefined
  try {
    const session = ctx?.get?.('sessions')?.get?.(String(sessionId))
    const events = session?.snapshotEvents?.() ?? []
    let lastCompactionSeq = -1
    for (const event of events) {
      if (event?.type === 'compaction/end' && event?.data?.error === undefined) {
        lastCompactionSeq = typeof event.seq === 'number' ? event.seq : lastCompactionSeq
      }
    }
    const headers = events.filter((event) =>
      event?.type === 'request/header'
      && typeof event?.data?.header?.config?.model === 'string'
      && event.data.header.config.model.length > 0)
    const baseHeader = headers.find((event) => (typeof event.seq === 'number' ? event.seq : 0) > lastCompactionSeq)
      ?? headers[0]
    if (baseHeader === undefined) return undefined
    const config = baseHeader.data.header.config
    return {
      baseModel: config.model,
      ...(typeof config.reasoningEffort === 'string' ? { baseEffort: config.reasoningEffort } : {}),
    }
  } catch {
    return undefined
  }
}

function offloadedImagePlaceholder(ref) {
  const id = String(ref?.attachmentId ?? '')
  const identity = ref?.name === undefined
    ? id
    : `${JSON.stringify(ref.name)} (${id})`
  return `[image omitted to fit request image limits; ${identity}. No local normalized image path is available; ask the user to attach it again if needed.]`
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && (block.type === 'text' || block.type === 'input_text' || block.type === 'output_text'))
    .map((block) => block.text ?? '')
    .join('\n')
}

// Codex's multi_agent_v1 completion watcher injects a user-role
// `<subagent_notification>` fragment carrying `{agent_path, status}` where
// status is the child's AgentStatus JSON (e.g. {"completed":"CHILD-OK"}).
// MultiAgentV2 instead renders an assistant-role FINAL_ANSWER message with
// canonical `/root/...` task and sender paths.
function subagentNotificationText(message, options = {}) {
  if (message.source?.kind !== 'subagent-settled') return undefined
  const content = message.content ?? []
  const closing = content
    .filter((part) => part?.type === 'text')
    .map((part) => part.text)
  const closingIndex = closing.findIndex((text) => text === 'Its closing message:')
  const payload = closingIndex === -1 ? '' : closing.slice(closingIndex + 1).join('')
  const senderSessionId = String(message.source.senderSessionId ?? '')
  const stopReason = String(message.source.stopReason ?? 'completed')
  if (options.v2 === true) {
    const parentInfo = lookupSubagentPath(options.sessionId)
    const parentPath = parentInfo?.taskPath ?? '/root'
    let childPath = lookupSubagentPath(senderSessionId)?.taskPath
    if (childPath === undefined) {
      const summary = closing[0] ?? ''
      const match = /^Background subagent (\S+) /.exec(summary)
      if (match !== null) childPath = findSubagentPathByName(match[1])?.taskPath
    }
    childPath = childPath ?? senderSessionId
    let finalPayload
    if (stopReason === 'completed') finalPayload = payload
    else if (stopReason === 'aborted') finalPayload = payload || 'Agent shut down.'
    else if (stopReason === 'max-tokens' || stopReason === 'refusal') finalPayload = `Agent errored: ${payload || stopReason}`
    else finalPayload = `Agent errored: ${payload || stopReason || 'error'}`
    return `Message Type: FINAL_ANSWER\nTask name: ${parentPath}\nSender: ${childPath}\nPayload:\n${finalPayload}`
  }
  let status
  if (stopReason === 'completed') status = { completed: payload }
  else if (stopReason === 'aborted') status = 'interrupted'
  else if (stopReason === 'error') status = { errored: payload || 'error' }
  else status = { errored: payload || stopReason }
  const body = JSON.stringify({ agent_path: senderSessionId, status })
  return `<subagent_notification>\n${body}\n</subagent_notification>`
}

function resolveV2SenderPath(senderSessionId, senderName) {
  const direct = lookupSubagentPath(senderSessionId)
  if (direct?.taskPath !== undefined) return direct.taskPath
  if (typeof senderName === 'string' && senderName.length > 0) {
    const byName = findSubagentPathByName(senderName)
    if (byName?.taskPath !== undefined) return byName.taskPath
  }
  return senderSessionId
}

function v2AgentMessageItem({ kind, format = 'encrypted', payload, author, recipient, seed }) {
  const header = `Message Type: ${kind}\nTask name: ${recipient}\nSender: ${author}\nPayload:\n`
  const id = stableId('amsg', seed ?? `${kind}:${payload}`)
  if (format === 'plaintext') {
    return {
      type: 'agent_message',
      id,
      author,
      recipient,
      content: [{ type: 'input_text', text: `${header}${payload}` }],
    }
  }
  return {
    type: 'agent_message',
    id,
    author,
    recipient,
    content: [
      { type: 'input_text', text: header },
      { type: 'encrypted_content', encrypted_content: payload },
    ],
  }
}

function floorUtf8Boundary(buffer, index) {
  let cursor = Math.min(index, buffer.length)
  while (cursor > 0 && cursor < buffer.length && (buffer[cursor] & 0xc0) === 0x80) cursor -= 1
  return cursor
}

function ceilUtf8Boundary(buffer, index) {
  let cursor = Math.min(index, buffer.length)
  while (cursor < buffer.length && (buffer[cursor] & 0xc0) === 0x80) cursor += 1
  return cursor
}

/**
 * Codex's `truncate_text` for Tokens(n): retain the head and tail of the byte
 * budget and insert `…N tokens truncated…` outside the retained budget.
 */
function truncateTextWithTokenBudget(text, maxTokens) {
  if (maxTokens <= 0) return ''
  const buffer = Buffer.from(text, 'utf8')
  const maxBytes = maxTokens * 4
  if (buffer.length <= maxBytes) return text
  const left = Math.floor(maxBytes / 2)
  const right = maxBytes - left
  const prefix = buffer.subarray(0, floorUtf8Boundary(buffer, left)).toString('utf8')
  const suffix = buffer.subarray(ceilUtf8Boundary(buffer, buffer.length - right)).toString('utf8')
  const removed = Math.ceil((buffer.length - maxBytes) / 4)
  return `${prefix}…${removed} tokens truncated…${suffix}`
}

function truncateHistoryOutput(text) {
  return truncateTextWithTokenBudget(text, HISTORY_TOOL_OUTPUT_TOKENS)
}

/**
 * One pass of Codex's `truncate_measured_output_iter` for Tokens(n) content
 * items: text consumes approx bytes/4 tokens, audio consumes its duration or
 * encoded-size estimate, and images/encrypted items are free.
 */
function truncateContentItemsOnce(items) {
  let remaining = HISTORY_TOOL_OUTPUT_TOKENS
  let omittedText = 0
  let omittedAudio = 0
  const out = []
  for (const item of items) {
    if (item?.type === 'input_text') {
      const text = typeof item.text === 'string' ? item.text : ''
      if (text.length === 0) continue
      if (remaining === 0) {
        omittedText += 1
        continue
      }
      const cost = Math.ceil(Buffer.byteLength(text, 'utf8') / 4)
      if (cost <= remaining) {
        remaining -= cost
        out.push(item)
        continue
      }
      const snippet = truncateTextWithTokenBudget(text, remaining)
      if (snippet.length === 0) omittedText += 1
      else out.push({ type: 'input_text', text: snippet })
      remaining = 0
      continue
    }
    if (item?.type === 'input_audio') {
      const cost = estimateToolAudioTokensForHistory(item.audio_url)
      if (cost <= remaining) {
        remaining -= cost
        out.push(item)
      } else {
        omittedAudio += 1
      }
      continue
    }
    out.push(item)
  }
  if (omittedText > 0) out.push({ type: 'input_text', text: `[omitted ${omittedText} text items ...]` })
  if (omittedAudio > 0) out.push({ type: 'input_text', text: `[omitted ${omittedAudio} audio items ...]` })
  return out
}

// Inline MCP tool outputs are budgeted once when the tool result is produced
// (`McpToolOutput::response_payload`) and again when history records the
// response item. Both passes use the same 12,000-token policy.
function truncateMcpContentItems(items) {
  return truncateContentItemsOnce(truncateContentItemsOnce(items))
}

function resolveToolImageDetailForHistory(block, rlite, modelProfile) {
  const resizeLimits = resolveImageResizeLimits(rlite, modelProfile)
  if (rlite !== undefined) return { detail: undefined, resizeLimits }
  const unified = modelProfile?.supportsImageDetailOriginal !== false
  if (unified) return { detail: 'original', resizeLimits }
  let detail = block?.detail ?? 'high'
  if (detail === 'original') detail = 'high'
  if (detail === 'low') return { placeholder: IMAGE_LOW_DETAIL_PLACEHOLDER, resizeLimits }
  return { detail, resizeLimits }
}

const RESULT_DELIVERY_GUIDANCE =
  'Your final answer is delivered automatically if your parent is still online. Include the result and relevant evidence in that answer; the parent does not receive your full transcript, tool output, or reasoning. If your last action is a message to your parent, the completion notice omits your final answer; include the result and relevant evidence in that message.'

function agentMessagePayload(message) {
  const parts = (message.content ?? [])
    .filter((part) => part?.type === 'text')
    .map((part) => part.text)
  const first = parts[0] ?? ''
  const prefix = /^Agent (\S+) sent a message: ?/.exec(first)
  if (prefix === null) return undefined
  const rest = [first.slice(prefix[0].length), ...parts.slice(1)]
  while (rest.length > 0 && rest[rest.length - 1].trim() === RESULT_DELIVERY_GUIDANCE) {
    rest.pop()
  }
  return {
    sender: prefix[1],
    senderSessionId: String(message.source?.senderSessionId ?? prefix[1]),
    payload: rest.join(''),
  }
}

function imageDataUrl(mediaType, data) {
  const base64 = Buffer.from(data).toString('base64')
  return `data:${mediaType || 'image/png'};base64,${base64}`
}

function decodeAudioSentinel(text) {
  if (typeof text !== 'string' || !text.startsWith('[[codex-input-audio:') || !text.endsWith(']]')) return undefined
  try {
    const encoded = text.slice('[[codex-input-audio:'.length, -2)
    const parsed = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'))
    if (typeof parsed?.audio_url === 'string' && parsed.audio_url.length > 0) return { audio_url: parsed.audio_url }
  } catch {
    // Not a valid sentinel; keep it as ordinary text.
  }
  return undefined
}

function userImageLabel(attachment, imageNumber, resolveImagePath, resolveImageLabel) {
  // Codex labels each user image with the path string supplied on the CLI.
  // DSH only retains the sanitized display name (basename) and a host cache
  // path for the normalized object. The bundle sidecar recovers the raw name
  // passed into admission (which may be a relative or absolute path); prefer
  // it, then the display name, then the host path.
  const label = resolveImageLabel?.(attachment)
  if (typeof label === 'string' && label.length > 0) return label
  const name = typeof attachment?.name === 'string' && attachment.name.length > 0 ? attachment.name : undefined
  return name || resolveImagePath?.(attachment) || `image-${imageNumber}`
}

function inputImageItem(imageUrl, detail) {
  return detail === undefined
    ? { type: 'input_image', image_url: imageUrl }
    : { type: 'input_image', image_url: imageUrl, detail }
}

function convertUserContent(content, resolveImage, resolveImagePath = undefined, imageDetail, resolveImageLabel = undefined) {
  if (typeof content === 'string') {
    return [{ type: 'input_text', text: content }]
  }
  const out = []
  let imageNumber = 0
  for (const block of content ?? []) {
    if (block.type === 'text' && typeof block.text === 'string') {
      const audio = decodeAudioSentinel(block.text)
      if (audio !== undefined) out.push({ type: 'input_audio', audio_url: audio.audio_url })
      else out.push({ type: 'input_text', text: block.text })
    } else if (block.type === 'image') {
      if (block.offloaded === true) {
        out.push({ type: 'input_text', text: offloadedImagePlaceholder(block.attachment) })
        continue
      }
      imageNumber += 1
      const resolved = resolveImage?.(block.attachment)
      if (resolved !== undefined) {
        const label = userImageLabel(block.attachment, imageNumber, resolveImagePath, resolveImageLabel)
        out.push({ type: 'input_text', text: `<image name=[Image #${imageNumber}] path="${label}">` })
        out.push(inputImageItem(resolved, imageDetail))
        out.push({ type: 'input_text', text: '</image>' })
      } else if (resolveImage !== undefined && block.attachment?.attachmentId !== undefined) {
        // Codex keeps an unreadable/unprocessable image in the message as a
        // labelled placeholder and still counts it in [Image #N] numbering.
        const label = userImageLabel(block.attachment, imageNumber, resolveImagePath, resolveImageLabel)
        out.push({ type: 'input_text', text: `<image name=[Image #${imageNumber}] path="${label}">` })
        out.push({ type: 'input_text', text: 'image content omitted because it could not be processed' })
        out.push({ type: 'input_text', text: '</image>' })
      } else {
        // No attachment service (unit tests / offline projection): keep a
        // deterministic textual placeholder rather than dropping the block.
        out.push({ type: 'input_text', text: '[image attachment]' })
      }
    }
  }
  return out
}

function codexCompactionText(message, purpose) {
  let text = textOfContent(message.content)
  if (purpose === 'compaction' && text.includes(DSH_COMPACT_INSTRUCTION)) {
    return CODEX_COMPACT_PROMPT
  }
  if (message.source?.kind === 'compact-checkpoint') {
    const openTag = '<compacted-summary>'
    const closeTag = '</compacted-summary>'
    // <recent-messages> is surrounding context (either before or after the tags),
    // and quoted text can itself mention <compacted-summary>; strip it first.
    const summarySource = text.replace(/(?:^|\n)<recent-messages>[\s\S]*?<\/recent-messages>/g, '')
    // DSH 0.4 CHECKPOINT_PREAMBLE mentions "<compacted-summary>" in prose; only
    // a tag at the start of a line (or string) is the structural delimiter.
    const lineOpen = /(?:^|\n)<compacted-summary>/.exec(summarySource)
    const openIndex = lineOpen !== null
      ? lineOpen.index + (lineOpen[0].startsWith('\n') ? 1 : 0)
      : summarySource.lastIndexOf(openTag)
    const start = openIndex === -1 ? -1 : openIndex + openTag.length
    const end = start === -1 ? -1 : summarySource.indexOf(closeTag, start)
    if (start !== -1 && end !== -1 && end > start) {
      const summary = summarySource.slice(start, end).trim()
      return `${CODEX_SUMMARY_PREFIX}\n${summary}`
    }
  }
  return text
}

function splitBaseAndPermissions(systemText) {
  const marker = '\n\nFilesystem sandboxing defines which files can be read or written.'
  const index = systemText.indexOf(marker)
  if (index === -1) return [systemText]
  const base = systemText.slice(0, index)
  const permissions = systemText.slice(index + 2)
  return [base, permissions].filter((part) => part.trim().length > 0)
}

function convertToolSchema(tool, config, modelProfile) {
  if (tool.name === 'web_search' && config.hostedWebSearch === true) {
    const webSearch = {
      type: 'web_search',
      external_web_access: networkAccessEnabled(config.__policy),
    }
    if ((modelProfile?.webSearchToolType ?? 'text') === 'text_and_image') {
      webSearch.search_content_types = ['text', 'image']
    }
    return webSearch
  }
  if (tool.name === 'tool_search' && config.toolSearch === true) {
    return {
      type: 'tool_search',
      execution: 'client',
      description: tool.description,
      parameters: canonicalizeJsonSchema(tool.parameters),
    }
  }
  if (tool.name === 'apply_patch' && config.freeformApplyPatch === true) {
    return {
      type: 'custom',
      name: 'apply_patch',
      description: APPLY_PATCH_FREEFORM_DESCRIPTION,
      format: {
        type: 'grammar',
        syntax: 'lark',
        definition: APPLY_PATCH_GRAMMAR,
      },
    }
  }
  const parameters = isMcpToolDefinition(tool, [])
    ? normalizeMcpSchema(tool.parameters ?? {})
    : { ...(tool.parameters ?? {}) }
  if (Array.isArray(parameters.required) && parameters.required.length === 0) {
    delete parameters.required
  }
  if (parameters.properties && Object.keys(parameters.properties).length === 0) {
    parameters.properties = {}
  }
  return {
    type: 'function',
    name: tool.name,
    description: tool.description,
    strict: false,
    parameters: canonicalizeJsonSchema(parameters),
  }
}

/**
 * Build a Codex-shaped Responses request body from DSH GenerateOptions.
 * Exported for unit tests.
 */
const AUXILIARY_REQUEST_PURPOSES = new Set(['session-title', 'auto-review', 'timeline-report', 'translation'])

export function isAuxiliaryRequestPurpose(purpose) {
  return AUXILIARY_REQUEST_PURPOSES.has(purpose)
}

/**
 * Resolve the API-key Responses endpoint without doubling a configured
 * `/responses` suffix. An explicit binding endpoint always wins.
 */
export function apiKeyResponsesEndpoint(config = {}) {
  const endpoint = typeof config.endpoint === 'string' ? config.endpoint.trim() : ''
  if (endpoint.length > 0) return endpoint.replace(/\/+$/, '')
  const base = typeof config.baseURL === 'string' ? config.baseURL.trim().replace(/\/+$/, '') : ''
  if (base.length === 0) return ''
  try {
    const url = new URL(base)
    const path = url.pathname.replace(/\/+$/, '')
    if (!path.endsWith('/responses')) url.pathname = `${path}/responses`
    return url.href
  } catch {
    if (base.endsWith('/responses')) return base
    return `${base}/responses`
  }
}

const FORK_INCREMENTAL_TOOLS_UPDATE = 'This is an incremental tools update. Previously declared tools remain available for direct calls unless explicitly marked unavailable. If a tool is redefined here, its latest definition replaces the earlier one.'
const FORK_HOST_SKILLS_UPDATE = '<skills_instructions>\n## Host skills update\nHost skills are not listed automatically. Explicit skill mentions can still be resolved when available.\n</skills_instructions>'
const FORK_SKILLS_UPDATE = '<skills_instructions>\n## Skills update\nSelected-environment skills are not listed automatically. Explicit skill mentions can still be resolved when available.\n</skills_instructions>'

function incrementalAdditionalTools(parentInput, childTools) {
  if (!Array.isArray(childTools) || childTools.length === 0) return []
  const parentToolsItem = parentInput.find((item) => item?.type === 'additional_tools')
  if (parentToolsItem === undefined) return []
  const parentByNamespace = new Map()
  for (const namespace of parentToolsItem.tools ?? []) {
    if (typeof namespace?.name !== 'string') continue
    parentByNamespace.set(namespace.name, namespace)
  }
  const changedNamespaces = []
  for (const namespace of childTools) {
    const parentNamespace = parentByNamespace.get(namespace.name)
    const parentTools = new Map()
    for (const tool of parentNamespace?.tools ?? []) {
      if (typeof tool?.name === 'string') parentTools.set(tool.name, tool)
    }
    const changedTools = []
    for (const tool of namespace.tools ?? []) {
      const previous = parentTools.get(tool?.name)
      if (previous === undefined || JSON.stringify(previous) !== JSON.stringify(tool)) changedTools.push(tool)
    }
    if (changedTools.length === 0) continue
    changedNamespaces.push({ ...namespace, tools: changedTools })
  }
  return changedNamespaces
}

// DSH auxiliary LLM calls (session-title, auto-review, timeline-report, translation) are not
// Codex agent turns: keep their own system/user messages and do not inject the
// Codex base prompt, permissions/skills/tools developer context, environment
// context, turn state, or tools.
function buildAuxiliaryResponsesRequest(options, config) {
  const catalogOptions = catalogOptionsFor(config)
  const modelProfile = profileFor(options.model, catalogOptions)
  const optOut = config.officialModelProfiles === false
  const rawEffort = options.reasoningEffort ?? (optOut ? undefined : modelProfile?.defaultReasoningLevel)
  const effort = optOut ? rawEffort : normalizeReasoningEffortForModel(options.model, rawEffort, catalogOptions)
  const wireEffort = optOut ? effort : resolveReasoningEffortForModel(options.model, effort, catalogOptions)
  const input = []
  const leading = []
  let index = 0
  const messages = filterAuxiliaryMessages(options.messages ?? [], options.purpose)
  while (index < messages.length && messages[index].role === 'system') {
    leading.push(textOfContent(messages[index].content))
    index++
  }
  if (options.system) leading.unshift(options.system)
  const systemText = leading.filter(Boolean).join('\n\n')
  if (systemText.length > 0) {
    input.push({
      type: 'message',
      id: stableId('msg', systemText),
      role: 'developer',
      content: [{ type: 'input_text', text: systemText }],
    })
  }
  for (; index < messages.length; index++) {
    const message = messages[index]
    if (message.role === 'system' || message.role === 'developer') {
      const text = textOfContent(message.content)
      if (text.length > 0) {
        input.push({
          type: 'message',
          id: stableId('msg', text),
          role: 'developer',
          content: [{ type: 'input_text', text }],
        })
      }
    } else if (message.role === 'user') {
      const content = convertUserContent(message.content, undefined, undefined, 'original')
      if (content.length > 0) {
        input.push({
          type: 'message',
          id: stableId('msg', `${message.id ?? ''}:${textOfContent(message.content)}`),
          role: 'user',
          content,
        })
      }
    } else if (message.role === 'assistant') {
      const text = textOfContent(message.content)
      if (text.length > 0) {
        input.push({
          type: 'message',
          status: 'completed',
          id: stableId('msg', text),
          role: 'assistant',
          content: [{ type: 'output_text', text, annotations: [] }],
        })
      }
    }
  }
  return {
    model: options.model,
    input,
    stream: true,
    store: false,
    include: ['reasoning.encrypted_content'],
    reasoning: wireEffort == null ? {} : { effort: wireEffort },
    ...profileTextFieldFor(modelProfile, optOut),
    ...(options.sessionId === undefined ? {} : { prompt_cache_key: String(protocolUuid(String(options.sessionId))) }),
    ...(options.maxTokens === undefined ? {} : { max_output_tokens: options.maxTokens }),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
  }
}

function buildReasoningField(modelProfile, effort, context) {
  const reasoning = {}
  if (effort !== undefined) reasoning.effort = effort
  if (modelProfile?.defaultReasoningSummary !== undefined
    && modelProfile.defaultReasoningSummary !== 'none'
    && modelProfile?.supportsReasoningSummaryParameter !== false) {
    reasoning.summary = modelProfile.defaultReasoningSummary
  }
  if (context !== undefined) reasoning.context = context
  return reasoning
}

export function buildResponsesRequest(options, config = {}, resolveImage = undefined, resolveImagePath = undefined, resolveImageLabel = undefined) {
  if (isAuxiliaryRequestPurpose(options.purpose)) return buildAuxiliaryResponsesRequest(options, config)
  const isReview = isReviewTurnMessages(options.messages)
  const multiAgentConfig = loadMultiAgentConfig({
    codexHome: config.codexHome,
    profile: config.codexProfile,
    env: config.env ?? process.env,
    sessionFlagsToml: config.sessionFlagsToml,
  })
  const reviewModel = isReview ? resolveReviewModel(config) : undefined
  const effectiveModel = reviewModel ?? options.model
  const catalogOptions = catalogOptionsFor(config)
  const reviewProfile = reviewModel === undefined ? undefined : resolveReviewModelProfile(reviewModel, catalogOptions)
  const modelProfile = config.__modelProfile !== undefined && reviewModel === undefined
    ? config.__modelProfile
    : (reviewProfile?.profile ?? profileFor(effectiveModel, catalogOptions))
  const optOut = config.officialModelProfiles === false
  const tokenBudgetConfig = resolveTokenBudgetForModel(effectiveModel, { config, catalogOptions })
  const tokenBudgetProfile = tokenBudgetConfig === undefined
    ? undefined
    : resolveModelCompactionProfile(effectiveModel, getTokenBudgetRuntimePolicy(), catalogOptions)
  const tokenBudgetContextEnabled = tokenBudgetConfig !== undefined
    && tokenBudgetProfile?.contextWindow !== undefined
  const useResponsesLite = config.responsesLite === true
    || (!optOut && config.responsesLite !== false && modelProfile?.useResponsesLite === true)
  const rlite = useResponsesLite ? loadGpt6Assets(effectiveModel, catalogOptions) : undefined
  const windowBaseModel = typeof config.__windowBaseModel === 'string' && config.__windowBaseModel.length > 0
    ? config.__windowBaseModel
    : effectiveModel
  const baseRlite = useResponsesLite
    ? (windowBaseModel === effectiveModel ? rlite : loadGpt6Assets(windowBaseModel, catalogOptions))
    : undefined
  const windowBaseInstructions = windowBaseModel !== effectiveModel
    ? codexInstructionsForModel(windowBaseModel, {
      updatePlanEnabled: config.updatePlanEnabled === true,
      ...catalogOptions,
    })
    : undefined
  const stateSession = options.sessionId === undefined
    ? undefined
    : ensureSessionState(config, String(options.sessionId))
  // Codex pins a session's multi-agent version from its first model; a
  // classic (V1) session that switches to a Responses Lite model keeps the V1
  // deferred multi_agent_v1 surface instead of the RLite collaboration tools.
  const pinnedMultiAgentVersion = stateSession?.pinnedMultiAgentVersion
    ?? (profileFor(effectiveModel, catalogOptions)?.multiAgentVersion === 'v2' ? 'v2' : 'v1')
  const legacyRliteSurface = rlite !== undefined && !isReview
    && pinnedMultiAgentVersion === 'v1' && modelProfile?.multiAgentVersion === 'v2'
  // Official normalize_image_detail: Responses Lite omits detail; classic
  // models without supports_image_detail_original downgrade original to high.
  const imageDetail = rlite !== undefined
    ? undefined
    : (modelProfile?.supportsImageDetailOriginal === false ? 'high' : 'original')
  const supportsAudio = Array.isArray(modelProfile?.inputModalities)
    && modelProfile.inputModalities.includes('audio')
  const dshSkills = config.includeDshSkills === false ? [] : dshSkillsFromMessages(options.messages)
  const pathlessSkills = dshSkills.some((skill) => skill.filePath === undefined && skill.unmirrored === true)
  const pathlessHostSkills = config.pathlessHostSkills === true
  const hostSkillsRead = config.hostSkillsRead === true || pathlessHostSkills
  const skillsToolsVisible = (pathlessSkills || hostSkillsRead) && config.skillsInstructions !== false
  const input = []
  const mcpToolDefinitionsForRequest = Array.isArray(options.tools) ? options.tools : []
  const mcpKnownServers = mcpKnownServersFromConfig(config, mcpToolDefinitionsForRequest)
  const mcpToolDefinitionsByName = new Map()
  for (const tool of mcpToolDefinitionsForRequest) {
    if (tool !== null && typeof tool === 'object' && typeof tool.name === 'string') mcpToolDefinitionsByName.set(tool.name, tool)
  }
  const leadingSystem = []
  let sawRealUserItem = false
  let pendingAbortedTurnMarker = false
  const pendingRliteWorldState = []
  // DSH subagent sessions carry origin "subagent" (or a delegation depth);
  // presence of parentSession alone is not a classification signal (side/rewind
  // and historical user forks may also carry it).
  const sessionHeader = config.__sessionHeader
  const sessionOrigin = sessionHeader?.origin
  const isSubagent = !isReview
    && (sessionOrigin === 'subagent'
      || (typeof sessionHeader?.delegationDepth === 'number' && sessionHeader.delegationDepth > 0))
  const spawnedSettings = spawnedAgentSettings(options.sessionId)
  const childNoEnvironment = isSubagent
    && Array.isArray(spawnedSettings?.environmentIds)
    && !spawnedSettings.environmentIds.includes('local')
  const noEnvironmentPermissionPolicy = () => {
    const parentApproval = typeof config.__permissionText === 'string'
      && config.__permissionText.includes('# Escalation Requests')
      ? 'ask'
      : (config.__policy?.approval ?? 'never')
    return {
      ...(config.__policy ?? {}),
      approval: parentApproval,
      workspaceRoot: undefined,
      additionalWritableRoots: [],
    }
  }
  if (isSubagent && spawnedSettings?.features !== undefined) {
    const disabledTools = new Set()
    if (spawnedSettings.features.shell_tool === false) {
      disabledTools.add('exec_command')
      disabledTools.add('write_stdin')
    }
    if (spawnedSettings.features.request_permissions_tool === false) {
      disabledTools.add('request_permissions')
    }
    if (disabledTools.size > 0 && Array.isArray(options.tools)) {
      options = {
        ...options,
        tools: options.tools.filter((tool) => !disabledTools.has(tool?.name)),
        disabledNestedTools: [...disabledTools],
      }
    }
  }
  const isCompaction = options.purpose === 'compaction'
  const forkCandidate = isSubagent && rlite !== undefined && modelProfile?.multiAgentVersion === 'v2'
    ? lookupChildFork(options.sessionId)
    : undefined
  // A compacted child surface already carries its own summary and fresh
  // context; replaying the inherited fork prefix would swallow that history
  // and resurrect the pre-compaction parent transcript.
  const hasCompactionCheckpoint = Array.isArray(options.messages)
    && options.messages.some((message) => message?.source?.kind === 'compact-checkpoint')
  // Only replay inherited parent history when the child's durable header names
  // the same parent session the fork metadata was captured from. This keeps a
  // stale or unrelated persisted snapshot from crossing session boundaries or
  // provider switches.
  const forkSnapshot = forkCandidate !== undefined
    && !hasCompactionCheckpoint
    && forkCandidate.parentSessionId !== undefined
    && sessionHeader?.parentSession !== undefined
    && String(sessionHeader.parentSession) === String(forkCandidate.parentSessionId)
    ? forkCandidate
    : undefined
  // Full-history forks inherit the parent's complete request prefix
  // (initial developer context, role/mode blocks, environment, user prompt)
  // verbatim and then append the interrupted spawn call and child overrides.
  const forkParentHistory = forkSnapshot !== undefined
    && Array.isArray(forkSnapshot.parentInput)
    && forkSnapshot.parentInput.length > 0
  // The child task delivery is rendered by appendForkHistory (which also
  // replays the parent prefix and spawn call). Parent surface messages before
  // it are inherited duplicates and must not be rendered individually. The
  // parent seed may already contain relay agent-messages from earlier parent
  // activity, so narrow the candidates by sender, inherited cut, snapshot
  // text, and parent-history position before choosing the initial task.
  const firstChildTaskMessage = (() => {
    if (forkSnapshot === undefined || !Array.isArray(options.messages)) return undefined
    const candidates = options.messages.filter((message) =>
      message?.role === 'user' && message?.source?.kind === 'agent-message')
    if (candidates.length === 0) return undefined
    if (candidates.length === 1) return candidates[0]
    const parentId = sessionHeader?.parentSession === undefined ? undefined : String(sessionHeader.parentSession)
    const initialText = String(forkSnapshot.message ?? '').trim()
    const payloadOf = (message) => agentMessagePayload(message)?.payload ?? textOfContent(message.content)
    // 1) Sender affiliation is the hardest boundary: the initial task always
    // comes from the parent session (or carries no sender field), while
    // inherited relays can come from other sessions.
    let pool = candidates
    if (parentId !== undefined) {
      const senderPool = candidates.filter((message) =>
        message?.source?.senderSessionId == null
        || String(message.source.senderSessionId) === parentId)
      if (senderPool.length > 0) pool = senderPool
    }
    if (pool.length === 1) return pool[0]
    const events = Array.isArray(config.__sessionTurnEvents) ? config.__sessionTurnEvents : undefined
    const candidateIds = new Set(candidates
      .map((message) => (typeof message?.id === 'string' && message.id.length > 0 ? message.id : undefined))
      .filter((id) => id !== undefined))
    // 2) Seeded forks expose an explicit inherited cut. Use the first
    // candidate whose user/message event lands after that cut.
    if (events !== undefined) {
      let markerIndex = -1
      for (let eventIndex = events.length - 1; eventIndex >= 0; eventIndex -= 1) {
        if (events[eventIndex]?.data?.inherited === true) {
          markerIndex = eventIndex
          break
        }
      }
      const explicitCut = Number.isInteger(config.__forkInheritedEventCount)
        ? config.__forkInheritedEventCount
        : (Number.isInteger(config.__sessionInheritedEventCount) ? config.__sessionInheritedEventCount : undefined)
      if (markerIndex !== -1 || (explicitCut !== undefined && explicitCut >= 0)) {
        const ownEvents = markerIndex !== -1
          ? events.slice(markerIndex + 1)
          : events.filter((event, eventIndex) =>
            (Number.isInteger(event?.seq) ? event.seq : eventIndex) >= explicitCut)
        const cutIds = new Set()
        for (const event of ownEvents) {
          if (event?.type !== 'user/message') continue
          const eventId = event?.data?.id ?? event?.data?.message?.id
          if (typeof eventId === 'string' && eventId.length > 0) cutIds.add(eventId)
        }
        const cutCandidate = candidates.find((message) =>
          typeof message?.id === 'string' && cutIds.has(message.id))
        if (cutCandidate !== undefined) return cutCandidate
      }
    }
    // 3) Match the spawn snapshot text inside the sender-filtered pool.
    let textMatches = pool
    if (initialText.length > 0) {
      const matches = pool.filter((message) => {
        const payload = payloadOf(message)
        return (typeof payload === 'string' && payload.includes(initialText))
          || textOfContent(message.content).includes(initialText)
      })
      if (matches.length > 0) textMatches = matches
    }
    // 4) Without a seeded marker, drop candidates whose turn already saw
    // parent assistant/tool output or a real parent user prompt before them;
    // those are inherited history from an earlier parent turn.
    if (events !== undefined) {
      const inheritedIds = new Set()
      let sawParentContext = false
      for (const event of events) {
        const type = event?.type
        if (type === 'turn/start' || type === 'turn/end') {
          sawParentContext = false
          continue
        }
        if (type === 'assistant/message' || type === 'tool/result') {
          sawParentContext = true
          continue
        }
        if (type !== 'user/message') continue
        const eventId = event?.data?.id ?? event?.data?.message?.id
        if (typeof eventId === 'string' && candidateIds.has(eventId)) {
          if (sawParentContext) inheritedIds.add(eventId)
          continue
        }
        const sourceKind = event?.data?.source?.kind ?? event?.data?.message?.source?.kind
        if (sourceKind === 'user' || sourceKind === undefined) sawParentContext = true
      }
      const nonInherited = textMatches.filter((message) =>
        !(typeof message?.id === 'string' && inheritedIds.has(message.id)))
      if (nonInherited.length > 0) textMatches = nonInherited
    }
    // Prefer an exact snapshot payload over a parent relay that merely
    // contains the same task text.
    if (initialText.length > 0 && textMatches.length > 1) {
      const exactMatches = textMatches.filter((message) => payloadOf(message) === initialText)
      if (exactMatches.length > 0) textMatches = exactMatches
    }
    // 5) The initial child task must follow the parent's real user prompt.
    const realUserIndices = []
    options.messages.forEach((message, messageIndex) => {
      if (message?.role === 'user' && message?.source?.kind === 'user') realUserIndices.push(messageIndex)
    })
    if (realUserIndices.length > 0) {
      const firstRealUserIndex = realUserIndices[0]
      const lastRealUserIndex = realUserIndices[realUserIndices.length - 1]
      const afterLast = textMatches.filter((message) => options.messages.indexOf(message) > lastRealUserIndex)
      if (afterLast.length > 0) {
        textMatches = afterLast
      } else {
        const afterFirst = textMatches.filter((message) => options.messages.indexOf(message) > firstRealUserIndex)
        if (afterFirst.length > 0) textMatches = afterFirst
      }
    }
    // Candidates separated from later ones by assistant/tool turns belong to
    // completed earlier turns (e.g. inherited parent relays that repeated the
    // same text); keep only candidates after the last completed-turn separator.
    const positions = textMatches.map((message) => options.messages.indexOf(message)).sort((a, b) => a - b)
    let cutAfterPos = -1
    for (let positionIndex = 0; positionIndex + 1 < positions.length; positionIndex += 1) {
      const between = options.messages.slice(positions[positionIndex] + 1, positions[positionIndex + 1])
      if (between.some((item) => item?.role === 'assistant' || item?.role === 'tool')) {
        cutAfterPos = positions[positionIndex]
      }
    }
    if (cutAfterPos !== -1) {
      textMatches = textMatches.filter((message) => options.messages.indexOf(message) > cutAfterPos)
    }
    return textMatches[0] ?? pool[0] ?? candidates[0]
  })()
  // Codex omits reasoning.effort when neither the turn nor the catalog sets it.
  const defaultEffort = optOut ? undefined : (modelProfile?.defaultReasoningLevel ?? undefined)
  const requestedEffort = config.__reasoningEffortDefaulted === true ? undefined : options.reasoningEffort
  const compactionEffort = isCompaction && typeof config.__compactionEffort === 'string'
    && config.__compactionEffort.length > 0
    ? config.__compactionEffort
    : undefined
  const supportedLevels = Array.isArray(modelProfile?.supportedReasoningLevels)
    ? modelProfile.supportedReasoningLevels
    : []
  const effortSupported = (candidate) => {
    if (typeof candidate !== 'string' || candidate.length === 0) return false
    if (optOut) return true
    if (modelProfile?.synthetic === true) return true
    return supportedLevels.includes(candidate)
  }
  const compactionCandidate = isCompaction && effortSupported(compactionEffort)
    ? compactionEffort
    : undefined
  const optionCandidate = isCompaction
    ? (effortSupported(options.reasoningEffort) ? options.reasoningEffort : undefined)
    : options.reasoningEffort
  const adjustedEffort = reviewModel === undefined
    ? (compactionCandidate ?? optionCandidate)
    : adjustReviewEffort({
      parentModel: options.model,
      reviewModel,
      effort: requestedEffort,
      defaulted: config.__reasoningEffortDefaulted === true,
      catalogOptions,
    })
  let rawEffort = adjustedEffort ?? defaultEffort
  if (isCompaction && !effortSupported(rawEffort)) rawEffort = undefined
  const effort = optOut ? rawEffort : normalizeReasoningEffortForModel(effectiveModel, rawEffort, catalogOptions)
  const wireEffort = optOut ? effort : resolveReasoningEffortForModel(effectiveModel, effort, catalogOptions)
  const windowBaseEffort = typeof config.__windowBaseEffort === 'string' && config.__windowBaseEffort.length > 0
    ? config.__windowBaseEffort
    : effort
  let primaryBasePrompt
  let index = 0
  while (index < (options.messages?.length ?? 0) && options.messages[index].role === 'system') {
    leadingSystem.push(textOfContent(options.messages[index].content))
    index++
  }
  if (options.system) leadingSystem.unshift(options.system)
  const systemText = leadingSystem.filter(Boolean).join('\n\n')
  if (systemText.length > 0 && !forkParentHistory) {
    const parts = splitBaseAndPermissions(systemText)
    if (parts.length > 0) {
      const customInstructions = isReview ? undefined : customInstructionsTemplate(effectiveModel, catalogOptions)
      let base
      if (isReview) base = reviewRubricText()
      else if (typeof windowBaseInstructions === 'string' && windowBaseInstructions.length > 0) base = windowBaseInstructions
      else if (customInstructions !== undefined) base = customInstructions
      else if (modelProfile?.synthetic === true) base = normalizeSyntheticBasePrompt(parts[0], config.updatePlanEnabled === true)
      else if (baseRlite !== undefined) base = baseRlite.instructions
      else base = normalizeBasePrompt(parts[0], config.updatePlanEnabled === true)
      if (!isReview) {
        const guidanceBlock = extractPluginGuidanceBlock(parts[0] ?? systemText)
        if (guidanceBlock !== undefined && !base.includes(guidanceBlock)) {
          base = `${base}\n\n${guidanceBlock}`
        }
      }
      primaryBasePrompt = base
      input.push({
        type: 'message',
        id: stableId('msg', base),
        role: 'developer',
        content: [{ type: 'input_text', text: base }],
      })
    }
    let permissions = parts.length > 1
      ? parts.slice(1).join('\n\n')
      : typeof config.__permissionText === 'string' && config.__permissionText.trim().length > 0
        ? config.__permissionText
        : undefined
    if (isReview && config.__policy !== undefined) {
      // Codex's review sub-agent forces approval_policy=never, which replaces
      // the escalation instructions with the "Approval policy is currently
      // never..." template.
      permissions = permissionTextFor({ ...config.__policy, approval: 'never' })
    }
    if (childNoEnvironment) {
      permissions = permissionTextFor(noEnvironmentPermissionPolicy())
    }
    if (permissions !== undefined) {
      const content = []
      const roleDeveloperInstructions = spawnedSettings?.developerInstructions
        ?? (isSubagent ? multiAgentConfig.v2.subagentDeveloperInstructions : undefined)
      if (typeof roleDeveloperInstructions === 'string' && roleDeveloperInstructions.length > 0) {
        content.push({ type: 'input_text', text: roleDeveloperInstructions })
      }
      const skillsSuppressed = isSubagent && spawnedSettings?.skills?.includeInstructions === false
      const skills = skillsSuppressed ? '' : typeof config.skillsInstructions === 'string'
        ? config.skillsInstructions
        : config.skillsInstructions === true
          ? buildSkillsInstructions(
            config.codexHome || process.env.CODEX_HOME || join(homedir(), '.codex'),
            modelProfile?.includeSkillsUsageInstructions !== false,
            dshSkills,
            {
              cwd: config.__cwd || config.cwd,
              pathlessHostSkills: config.pathlessHostSkills === true,
              trustProject: config.hooksTrustProject === true,
              requirementsLayers: config.requirementsLayers,
              requirementsPath: config.requirementsPath,
              disabledSkillNames: isSubagent ? spawnedSettings?.skills?.disabledNames : undefined,
              disabledSkillPaths: isSubagent ? spawnedSettings?.skills?.disabledPaths : undefined,
              disableBundledSkills: isSubagent && spawnedSettings?.skills?.bundledEnabled === false ? true : undefined,
              ...(config.namespaces === true ? {} : { skillReadTool: 'skills__read', skillListTool: 'skills__list' }),
            },
          )
          : ''
      if (tokenBudgetContextEnabled && !isReview
        && typeof tokenBudgetConfig.guidanceMessage === 'string'
        && tokenBudgetConfig.guidanceMessage.length > 0) {
        content.push({
          type: 'input_text',
          text: renderContextWindowGuidance(tokenBudgetConfig.guidanceMessage),
        })
      }
      if (skills.trim().length > 0) {
        content.push({ type: 'input_text', text: skills })
      }
      content.push({
        type: 'input_text',
        text: `<permissions instructions>\n${permissions}\n</permissions instructions>`,
      })
      input.push({
        type: 'message',
        id: stableId('msg', permissions),
        role: 'developer',
        content,
      })
    }
    // Codex appends the deferred-tool-namespace context to the same
    // developer message as the permissions instructions; enabled by default
    // (toolsContext:false opts out for backends without deferred namespaces).
    if (config.toolsContext === true && modelProfile?.synthetic !== true) {
      const last = input[input.length - 1]
      if (last?.role === 'developer' && Array.isArray(last.content)) {
        let toolsText
        if (rlite !== undefined) {
          // RLite exposes goals/message_user as deferred namespaces when the
          // corresponding tools are actually present; collaboration tools are
          // sent in additional_tools instead of multi_agent_v1. MCP tools are
          // deferred Code Mode nested tools and are listed here as namespaces.
          const available = new Set((options.tools ?? [])
            .map((tool) => tool?.name)
            .filter((name) => typeof name === 'string'))
          const base = new Map()
          if (!isReview && ['get_goal', 'create_goal', 'update_goal'].some((name) => available.has(name))) {
            base.set('goals', 'Tools in the goals namespace.')
          }
          if (['request_user_input', 'request_user_input_async'].some((name) => available.has(name))) {
            base.set('message_user', 'Ask the user questions.')
          }
          for (const [name, description] of Object.entries(rliteDeferredToolNamespaces({
            modelProfile, config, multiAgentConfig, isReview, isSubagent, legacyRliteSurface,
          }))) {
            base.set(name, description)
          }
          const lines = mergeNamespaceEntries(base, options.tools, config)
          if (lines.length > 0) {
            toolsText = `<tools>\nDeferred tool namespaces:\n${lines.join('\n')}\n</tools>`
          }
        } else if (isReview) {
          // Codex's review sub-agent disables collab/multi-agent tools and
          // omits the goals namespace, leaving message_user plus MCP tools.
          // Synthetic fallback metadata has no tool_search and exposes
          // message_user directly, so it has no deferred namespace block.
          if (modelProfile?.synthetic !== true) {
            const base = new Map([['message_user', 'Ask the user questions.']])
            const lines = mergeNamespaceEntries(base, options.tools, config, mcpToolsDeferred(config))
            toolsText = `<tools>\nDeferred tool namespaces:\n${lines.join('\n')}\n</tools>`
          }
        } else if (isSubagent) {
          const base = new Map([
            ['goals', 'Tools in the goals namespace.'],
            ['message_user', 'Ask the user questions.'],
          ])
          const lines = mergeNamespaceEntries(base, options.tools, config, mcpToolsDeferred(config))
          toolsText = `<tools>\nDeferred tool namespaces:\n${lines.join('\n')}\n</tools>`
        } else {
          const base = new Map([
            ['goals', 'Tools in the goals namespace.'],
            ['message_user', 'Ask the user questions.'],
            ['multi_agent_v1', 'Tools for spawning and managing sub-agents.'],
          ])
          const lines = mergeNamespaceEntries(base, options.tools, config, mcpToolsDeferred(config))
          toolsText = `<tools>\nDeferred tool namespaces:\n${lines.join('\n')}\n</tools>`
        }
        if (toolsText !== undefined) {
          last.content.push({ type: 'input_text', text: toolsText })
        }
      }
    }
    if (baseRlite !== undefined && rlite !== undefined && modelProfile?.multiAgentVersion === 'v2' && !isReview && !legacyRliteSurface) {
      const defaultRole = forkSnapshot !== undefined ? baseRlite.roleRoot : (isSubagent ? baseRlite.roleSubagent : baseRlite.roleRoot)
      const configuredRole = isSubagent
        ? multiAgentConfig.v2.subagentUsageHintText
        : multiAgentConfig.v2.rootAgentUsageHintText
      const roleBase = configuredRole ?? applyRoleTextConfig(defaultRole, multiAgentConfig)
      const role = wrapMultiAgentTag(roleBase, 'multi_agent_role')
      const catalogModeHint = modelProfile?.multiAgentMode?.hintText
      const modeHint = multiAgentConfig.v2.multiAgentModeHintText
        ?? (typeof catalogModeHint === 'string' ? catalogModeHint : undefined)
      const modeText = modeHint !== undefined
        ? modeHint
        : (windowBaseEffort === 'ultra' ? baseRlite.modeProactive : baseRlite.modeExplicit)
      if (roleBase.length > 0) {
        pendingRliteWorldState.push({
          type: 'message',
          id: stableId('msg', role),
          role: 'developer',
          content: [{ type: 'input_text', text: role }],
        })
      }
      if (modeText.length > 0) {
        const mode = wrapMultiAgentTag(modeText, 'multi_agent_mode')
        pendingRliteWorldState.push({
          type: 'message',
          id: stableId('msg', mode),
          role: 'developer',
          content: [{ type: 'input_text', text: mode }],
        })
      }
    }
  }

  const customTools = new Set()
  if (config.freeformApplyPatch === true) customTools.add('apply_patch')
  if (rlite !== undefined) customTools.add('exec')
  const compactionSessionId = String(options.sessionId ?? config.__sessionHeader?.id ?? '')
  let pendingCompaction
  const pendingCompactionTail = []
  let pendingCompactionAwaitingContext = false
  const appendCompactionCarryover = () => {
    const carryover = getCompactionCarryover(compactionSessionId)
    if (carryover === undefined) return
    for (const entry of carryover) {
      input.push({
        type: 'message',
        id: stableId('msg', `compaction-carryover:${entry.text}`),
        role: 'user',
        content: [{ type: 'input_text', text: entry.text }],
      })
      sawRealUserItem = true
    }
  }
  const flushPendingCompaction = () => {
    if (pendingCompaction === undefined) return
    appendCompactionCarryover()
    input.push(pendingCompaction)
    pendingCompaction = undefined
  }
  /** @type {Map<string, string>} call id -> tool name */
  const callNames = new Map()
  const hookContextItems = new Set()
  const realUserItems = new Set()
  const realUserItemTurns = new Map()
  const batchContextItems = new Set()
  const anchoredHookBlocks = []
  let openHookBlock = null
  /**
   * Latest assistant tool-call batch. Hooks and outputs may only bind to this
   * batch; once a newer batch, assistant message, compaction, or new-turn
   * boundary supersedes it, older batches stay untouched in source order.
   * @type {{ callIds: string[], outputs: Array<{ callId: string, entry: object }> } | null}
   */
  let latestToolCallBatch = null
  let steerWindowOpen = false
  const closeHookBlock = () => {
    openHookBlock = null
  }
  const resetToolCallBatches = () => {
    latestToolCallBatch = null
    steerWindowOpen = false
  }
  const findToolCallBatch = (callId) => {
    const batch = latestToolCallBatch
    if (batch === null || !batch.callIds.includes(callId)) return undefined
    return batch
  }
  const syntheticUserSourceKinds = new Set([
    'codex-context',
    'codex-skills',
    'runtime-context',
    'codex-hook',
    'codex-hook-prompt',
    'codex-token-budget',
    'codex-token-budget-reminder',
    'codex-token-budget-fallback',
    'codex-mode',
    MODEL_SWITCH_SOURCE_KIND,
    'compact-checkpoint',
    'subagent-settled',
    'agent-message',
    'codex-content-filter',
    'codex-goal-budget',
    'codex-goal-objective',
    'codex-user-goal',
  ])
  const isRealUserMessage = (message) => message?.role === 'user'
    && !syntheticUserSourceKinds.has(message?.source?.kind)
  const steerTransparentSourceKinds = new Set([
    'codex-skills',
    'codex-context',
    'runtime-context',
    'codex-token-budget',
    'codex-token-budget-reminder',
    'codex-token-budget-fallback',
    'codex-mode',
    MODEL_SWITCH_SOURCE_KIND,
    'codex-goal-budget',
    'codex-goal-objective',
    'codex-user-goal',
    'subagent-settled',
    'agent-message',
  ])
  const batchContextSourceKinds = new Set([
    'codex-context',
    'codex-skills',
    'codex-token-budget',
    'codex-token-budget-reminder',
    'codex-token-budget-fallback',
    'codex-mode',
    MODEL_SWITCH_SOURCE_KIND,
    'codex-goal-budget',
    'codex-goal-objective',
    'codex-user-goal',
  ])
  const turnByMessageId = new Map()
  if (Array.isArray(config.__sessionTurnEvents)) {
    let activeTurn
    for (const event of config.__sessionTurnEvents) {
      const type = event?.type
      if (type === 'turn/start') {
        const turn = Number(event?.data?.turn)
        if (Number.isFinite(turn)) activeTurn = turn
      } else if (type === 'turn/end') {
        activeTurn = undefined
      } else if (type === 'user/message') {
        const id = event?.data?.id
        if (activeTurn !== undefined && typeof id === 'string' && id.length > 0) {
          turnByMessageId.set(id, activeTurn)
        }
      } else if (type === 'assistant/message' || type === 'developer/message' || type === 'tool/result') {
        const id = event?.data?.message?.id
        const eventTurn = Number(event?.data?.turn)
        const resolvedTurn = Number.isFinite(eventTurn) ? eventTurn : activeTurn
        if (resolvedTurn !== undefined && typeof id === 'string' && id.length > 0) {
          turnByMessageId.set(id, resolvedTurn)
        }
      }
    }
  }
  const turnForMessage = (message) => {
    const id = typeof message?.id === 'string' && message.id.length > 0 ? message.id : undefined
    if (id === undefined) return undefined
    return turnByMessageId.get(id)
  }
  let currentWireTurn
  let pendingSteerContextStart = null
  const steerContextItems = new Set()
  const finalizePendingSteerContext = () => {
    if (pendingSteerContextStart === null) return
    for (let itemIndex = pendingSteerContextStart; itemIndex < input.length; itemIndex += 1) {
      steerContextItems.add(input[itemIndex])
    }
    pendingSteerContextStart = null
  }
  const isCompactionBoundaryMessage = (message) => message?.source?.kind === 'compact-checkpoint'
    || (message?.role === 'user' && isRealUserMessage(message))
  const hasCodexContextBeforeBoundary = (messages, fromIndex) => {
    for (let candidateIndex = fromIndex; candidateIndex < messages.length; candidateIndex += 1) {
      const candidate = messages[candidateIndex]
      if (candidate?.role === 'user' && candidate?.source?.kind === 'codex-context') return true
      if (isCompactionBoundaryMessage(candidate)) return false
    }
    return false
  }
  const escapeHookPrompt = (value) => String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll("'", '&#39;')

  let forkRendered = false
  const appendForkHistory = (payload) => {
    if (forkSnapshot === undefined || rlite === undefined) return
    const parentInput = Array.isArray(forkSnapshot.parentInput) ? forkSnapshot.parentInput : []
    const preserveForkPrefix = multiAgentConfig.v2.preserveForkPrefix !== false
    const envIndex = parentInput.findIndex((item) => item?.role === 'user'
      && Array.isArray(item.content)
      && item.content.some((part) => typeof part?.text === 'string' && part.text.startsWith('<environment_context>')))
    const parentStart = forkParentHistory ? 0 : envIndex
    if (parentStart !== -1) {
      let parentItems = parentInput.slice(parentStart)
      if (forkParentHistory && !preserveForkPrefix) {
        parentItems = parentItems.filter((item) => !(item?.role === 'developer'
          && Array.isArray(item.content)
          && item.content.some((part) => typeof part?.text === 'string'
            && (part.text.startsWith('<multi_agent_role>') || part.text.startsWith('<multi_agent_mode>')))))
      }
      for (const item of JSON.parse(JSON.stringify(parentItems))) input.push(item)
    }
    let spawnItem
    if (forkSnapshot.toolItem !== undefined && forkSnapshot.toolItem !== null) {
      const raw = forkSnapshot.toolItem
      spawnItem = {
        type: 'function_call',
        status: 'completed',
        id: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : stableId('fc', `fork:${forkSnapshot.callId ?? ''}`),
        name: typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : 'spawn_agent',
        namespace: typeof raw.namespace === 'string' && raw.namespace.length > 0 ? raw.namespace : 'collaboration',
        arguments: typeof raw.arguments === 'string' ? raw.arguments : JSON.stringify(raw.arguments ?? {}),
        call_id: typeof raw.call_id === 'string' ? raw.call_id : (forkSnapshot.callId ?? ''),
      }
    } else {
      spawnItem = {
        type: 'function_call',
        status: 'completed',
        id: stableId('fc', `fork:${forkSnapshot.callId ?? ''}`),
        name: 'spawn_agent',
        namespace: 'collaboration',
        arguments: JSON.stringify({ task_name: forkSnapshot.taskName, message: forkSnapshot.message }),
        call_id: forkSnapshot.callId ?? '',
      }
    }
    if (preserveForkPrefix) {
      input.push(spawnItem)
      input.push({
        type: 'function_call_output',
        id: stableId('fco', `fork:${spawnItem.call_id}:aborted`),
        call_id: spawnItem.call_id,
        output: 'aborted',
      })
      const preface = 'You are now a newly spawned child agent. The preceding conversation is inherited parent context. Follow your own role, identity, and task below; earlier identities, tasks, and action-specific approvals belong to your ancestors. Inherited tool calls are historical records; live tool sessions and process handles are not inherited. Report your result to your parent.'
      input.push({
        type: 'message',
        id: stableId('msg', preface),
        role: 'developer',
        content: [{ type: 'input_text', text: preface }],
      })
    }
    const forkRoleDeveloperInstructions = spawnedSettings?.developerInstructions
      ?? (isSubagent ? multiAgentConfig.v2.subagentDeveloperInstructions : undefined)
    if (typeof forkRoleDeveloperInstructions === 'string' && forkRoleDeveloperInstructions.length > 0) {
      input.push({
        type: 'message',
        id: stableId('msg', forkRoleDeveloperInstructions),
        role: 'developer',
        content: [{ type: 'input_text', text: forkRoleDeveloperInstructions }],
      })
    }
    const childRoleBase = multiAgentConfig.v2.subagentUsageHintText
      ?? applyRoleTextConfig(rlite.roleSubagent, multiAgentConfig)
    const childRole = wrapMultiAgentTag(childRoleBase, 'multi_agent_role')
    if (childRoleBase.length > 0) {
      input.push({
        type: 'message',
        id: stableId('msg', childRole),
        role: 'developer',
        content: [{ type: 'input_text', text: childRole }],
      })
    }
    if (forkParentHistory) {
      const childAdditionalTools = buildRliteAdditionalTools({
        rlite,
        options,
        config,
        isReview,
        isSubagent,
        forkSnapshot,
        modelProfile,
        legacyRliteSurface,
        skillsToolsVisible,
      })
      const incrementalTools = incrementalAdditionalTools(parentInput, childAdditionalTools)
      if (incrementalTools.length > 0) {
        input.push({
          type: 'message',
          id: stableId('msg', FORK_INCREMENTAL_TOOLS_UPDATE),
          role: 'developer',
          content: [{ type: 'input_text', text: FORK_INCREMENTAL_TOOLS_UPDATE }],
        })
        input.push({
          type: 'additional_tools',
          id: stableId('at', JSON.stringify(incrementalTools)),
          role: 'developer',
          tools: incrementalTools,
        })
      }
    }
    const parentToolNames = new Set()
    for (const item of parentInput) {
      if (item?.type !== 'additional_tools') continue
      for (const namespace of item.tools ?? []) {
        for (const tool of namespace.tools ?? []) {
          if (typeof namespace.name === 'string' && typeof tool?.name === 'string') {
            parentToolNames.add(`${namespace.name}.${tool.name}`)
          }
        }
      }
    }
    const removedTools = ['functions.request_user_input_async', 'functions.send_message_to_user_async']
      .filter((name) => parentToolNames.size === 0 || parentToolNames.has(name))
    if (removedTools.length > 0) {
      const removedText = `The following tools are no longer available. Do not call them:\n${removedTools.map((name) => `- ${name}`).join('\n')}`
      input.push({
        type: 'message',
        id: stableId('msg', removedText),
        role: 'developer',
        content: [{ type: 'input_text', text: removedText }],
      })
    }
    if (childNoEnvironment) {
      const permissions = permissionTextFor(noEnvironmentPermissionPolicy())
      const permissionBlock = `<permissions instructions>\n${permissions}\n</permissions instructions>`
      input.push({
        type: 'message',
        id: stableId('msg', permissionBlock),
        role: 'developer',
        content: [{ type: 'input_text', text: permissionBlock }],
      })
      let timezone
      let currentDate
      for (const item of parentInput) {
        if (!Array.isArray(item?.content)) continue
        for (const part of item.content) {
          if (typeof part?.text !== 'string' || !part.text.includes('<environment_context>')) continue
          const timezoneMatch = /<timezone>([^<]*)<\/timezone>/.exec(part.text)
          const dateMatch = /<current_date>([^<]*)<\/current_date>/.exec(part.text)
          if (timezoneMatch !== null && timezone === undefined) timezone = timezoneMatch[1]
          if (dateMatch !== null && currentDate === undefined) currentDate = dateMatch[1]
        }
      }
      if (timezone === undefined) {
        try {
          timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Etc/UTC'
        } catch {
          timezone = 'Etc/UTC'
        }
      }
      if (currentDate === undefined) currentDate = new Date().toISOString().slice(0, 10)
      const environmentBlock = [
        '<environment_context>',
        '  <environments>',
        '    <environment id="local" status="unavailable" />',
        '  </environments>',
        `  <current_date>${currentDate}</current_date>`,
        `  <timezone>${timezone}</timezone>`,
        '</environment_context>',
      ].join('\n')
      input.push({
        type: 'message',
        id: stableId('msg', environmentBlock),
        role: 'user',
        content: [{ type: 'input_text', text: environmentBlock }],
      })
    }
    const forkSkillsParts = []
    if (forkParentHistory && isSubagent && spawnedSettings?.skills !== undefined) {
      const roleSkills = spawnedSettings.skills
      if (roleSkills.includeInstructions === false) {
        forkSkillsParts.push(FORK_HOST_SKILLS_UPDATE, FORK_SKILLS_UPDATE)
      } else if (roleSkills.bundledEnabled === false
        || (Array.isArray(roleSkills.disabledNames) && roleSkills.disabledNames.length > 0)
        || (Array.isArray(roleSkills.disabledPaths) && roleSkills.disabledPaths.length > 0)) {
        const roleSkillsText = buildSkillsInstructions(
          config.codexHome || process.env.CODEX_HOME || join(homedir(), '.codex'),
          modelProfile?.includeSkillsUsageInstructions !== false,
          dshSkills,
          {
            cwd: config.__cwd || config.cwd,
            pathlessHostSkills: config.pathlessHostSkills === true,
            trustProject: config.hooksTrustProject === true,
            requirementsLayers: config.requirementsLayers,
            requirementsPath: config.requirementsPath,
            disabledSkillNames: roleSkills.disabledNames,
            disabledSkillPaths: roleSkills.disabledPaths,
            disableBundledSkills: roleSkills.bundledEnabled === false ? true : undefined,
            ...(config.namespaces === true ? {} : { skillReadTool: 'skills__read', skillListTool: 'skills__list' }),
          },
        )
        if (roleSkillsText.trim().length > 0) forkSkillsParts.push(roleSkillsText)
      }
    }
    const catalogModeHint = modelProfile?.multiAgentMode?.hintText
    const modeHint = multiAgentConfig.v2.multiAgentModeHintText
      ?? (typeof catalogModeHint === 'string' ? catalogModeHint : undefined)
    const modeText = modeHint !== undefined
      ? modeHint
      : (effort === 'ultra' ? rlite.modeProactive : rlite.modeExplicit)
    const modeContent = modeText.length > 0
      ? [...forkSkillsParts, wrapMultiAgentTag(modeText, 'multi_agent_mode')]
      : forkSkillsParts
    if (modeContent.length > 0) {
      input.push({
        type: 'message',
        id: stableId('msg', modeContent.join('\u0000')),
        role: 'developer',
        content: modeContent.map((text) => ({ type: 'input_text', text })),
      })
    }
    const author = forkSnapshot.authorPath ?? '/root'
    const recipient = forkSnapshot.taskPath
      ?? lookupSubagentPath(options.sessionId)?.taskPath
      ?? '/root/worker'
    const taskText = typeof payload === 'string' && payload.length > 0
      ? payload
      : String(forkSnapshot.message ?? '')
    const deliveries = parseV2Deliveries(taskText)
    if (deliveries !== undefined) {
      for (const [deliveryIndex, delivery] of deliveries.entries()) {
        input.push(v2AgentMessageItem({
          kind: delivery.kind,
          format: delivery.plaintext ? 'plaintext' : 'encrypted',
          payload: delivery.payload,
          author,
          recipient,
          seed: `${delivery.kind}:${delivery.payload}:${deliveryIndex}`,
        }))
      }
    } else {
      input.push(v2AgentMessageItem({
        kind: 'NEW_TASK',
        format: forkSnapshot.messageFormat === 'plaintext' ? 'plaintext' : 'encrypted',
        payload: taskText,
        author,
        recipient,
        seed: `${spawnItem.call_id}:${taskText}`,
      }))
    }
  }

  if (forkSnapshot !== undefined && firstChildTaskMessage === undefined) {
    // Defensive fallback for an abnormal fork surface without a first child
    // task message: replay the parent prefix once up front and then render
    // every message normally instead of swallowing user input.
    appendForkHistory(String(forkSnapshot.message ?? ''))
    forkRendered = true
    sawRealUserItem = true
  }
  const flushRliteWorldState = () => {
    while (pendingRliteWorldState.length > 0) input.push(pendingRliteWorldState.shift())
  }
  const modelSwitchTexts = []
  for (const message of options.messages ?? []) {
    if (message?.source?.kind !== MODEL_SWITCH_SOURCE_KIND) continue
    const texts = Array.isArray(message.content)
      ? message.content
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
      : [textOfContent(message.content)]
    for (const text of texts) if (typeof text === 'string' && text.length > 0) modelSwitchTexts.push(text)
  }
  const messageQueue = Array.isArray(options.messages) ? [...options.messages] : []
  for (; index < messageQueue.length; index++) {
    const message = messageQueue[index]
    finalizePendingSteerContext()
    const messageTurn = turnForMessage(message)
    if (messageTurn !== undefined) currentWireTurn = messageTurn
    const isCompactCheckpoint = message.source?.kind === 'compact-checkpoint'
    const isRealUser = isRealUserMessage(message)
    const isCodexHookMessage = message.role === 'user' && message.source?.kind === 'codex-hook'
    const isAnchoredHookMessage = isCodexHookMessage
      && message.source?.placement === 'before-tool-output'
      && typeof message.source?.toolUseId === 'string'
      && message.source.toolUseId.length > 0
    const isSyntheticUserMessage = message.role === 'user'
      && syntheticUserSourceKinds.has(message.source?.kind)
    const isBatchContextMessage = message.role === 'user'
      && batchContextSourceKinds.has(message.source?.kind)
    const isSteerTransparentMessage = steerWindowOpen
      && latestToolCallBatch !== null
      && isSyntheticUserMessage
      && steerTransparentSourceKinds.has(message.source?.kind)
      && !(messageTurn !== undefined
        && latestToolCallBatch.turn !== undefined
        && messageTurn !== latestToolCallBatch.turn)
    const inputLengthBeforeMessage = input.length
    if (!isAnchoredHookMessage && !isBatchContextMessage) closeHookBlock()
    if (isCompactCheckpoint) {
      closeHookBlock()
      resetToolCallBatches()
    } else if (isRealUser) {
      closeHookBlock()
      const batchTurn = latestToolCallBatch?.turn
      if (latestToolCallBatch !== null && batchTurn !== undefined && messageTurn !== undefined) {
        if (messageTurn === batchTurn) {
          steerWindowOpen = true
        } else {
          resetToolCallBatches()
        }
      } else {
        steerWindowOpen = latestToolCallBatch !== null
      }
    } else if (isSteerTransparentMessage) {
      if (!isBatchContextMessage) closeHookBlock()
      pendingSteerContextStart = input.length
    } else if (!isCodexHookMessage && !isBatchContextMessage && steerWindowOpen) {
      closeHookBlock()
      resetToolCallBatches()
    }
    if (pendingRliteWorldState.length > 0 && message?.source?.kind !== 'codex-token-budget') {
      flushRliteWorldState()
    }
    if (pendingCompaction !== undefined
      && !(message.role === 'user' && message.source?.kind === 'codex-context')) {
      if (pendingCompactionAwaitingContext) {
        if (isCompactionBoundaryMessage(message)) {
          // The forward scan promised no boundary before codex-context; keep
          // source order as a safe fallback if alignment ever changes.
          pendingCompactionAwaitingContext = false
          const tail = pendingCompactionTail.splice(0)
          if (tail.length > 0) {
            messageQueue.splice(index, 0, ...tail)
            flushPendingCompaction()
            index -= 1
            continue
          }
          flushPendingCompaction()
        } else {
          pendingCompactionTail.push(message)
          continue
        }
      } else {
        flushPendingCompaction()
      }
    }
    if (pendingAbortedTurnMarker && message.role !== 'tool') {
      input.push({
        type: 'message',
        id: stableId('msg', TURN_ABORTED_DEVELOPER_TEXT),
        role: 'developer',
        content: [{ type: 'input_text', text: TURN_ABORTED_DEVELOPER_TEXT }],
      })
      pendingAbortedTurnMarker = false
    }
    if (forkSnapshot !== undefined && !forkRendered && firstChildTaskMessage !== undefined) {
      if (message === firstChildTaskMessage) {
        const parsed = agentMessagePayload(message)
        const payload = parsed?.payload ?? textOfContent(message.content)
        appendForkHistory(payload)
        forkRendered = true
        sawRealUserItem = true
        continue
      }
      if (message.role !== 'system') continue
    }
    if (message.role === 'system') {
      const isTextBlock = (block) => block?.type === 'text' && typeof block.text === 'string'
      const contentBlocks = Array.isArray(message.content) ? message.content : []
      const blockTexts = contentBlocks.map((block) => (isTextBlock(block) ? block.text : undefined))
      const source = message.source
      const isSystemPromptSource = source?.kind === 'system-prompt'
      const hasNoticeText = (text) => /^(?:From this point onward,|The (?:following replaces the earlier instructions from|earlier instructions from ))/.test(text.trim())
      const sectionEntries = isSystemPromptSource && Array.isArray(source.sections)
        ? source.sections.filter((entry) => entry !== null && typeof entry === 'object')
        : undefined
      const replacementMessage = isSystemPromptSource && (
        source.complete === true
        || source.reset === true
        || blockTexts.some((text) => typeof text === 'string' && /^From this point onward,/.test(text.trim()))
      )
      let keptIndexes
      if (replacementMessage) {
        // Whole-prompt replacements (including DSH complete persona resets)
        // are historical: the current base prompt is built from the leading
        // system/current profile, so replaying the old full prompt (or its
        // notice) only duplicates/stales the developer instructions.
        keptIndexes = []
      } else if (isSystemPromptSource && sectionEntries !== undefined) {
        const laterSystemPrompts = []
        for (let later = index + 1; later < messageQueue.length; later++) {
          const candidate = messageQueue[later]
          if (candidate?.role !== 'system' || candidate?.source?.kind !== 'system-prompt') continue
          laterSystemPrompts.push(candidate)
        }
        const laterResetsAll = laterSystemPrompts.some((candidate) => {
          if (candidate.source?.complete === true || candidate.source?.reset === true) return true
          const texts = Array.isArray(candidate.content)
            ? candidate.content.filter(isTextBlock).map((block) => block.text)
            : [textOfContent(candidate.content)]
          return texts.some((text) => typeof text === 'string' && /^From this point onward,/.test(text.trim()))
        })
        const sectionSuperseded = (name) => laterResetsAll || laterSystemPrompts.some((candidate) => (
          Array.isArray(candidate.source?.sections)
          && candidate.source.sections.some((entry) => entry?.name === name)
        ))
        const leadingPromptText = leadingSystem.filter(Boolean).join('\n\n')
        const isCurrentPromptDuplicate = (text) => {
          const trimmed = text.trim()
          if (trimmed.length === 0) return true
          if (leadingPromptText.includes(trimmed)) return true
          if (typeof primaryBasePrompt === 'string' && primaryBasePrompt.length > 0 && primaryBasePrompt.includes(trimmed)) return true
          return false
        }
        keptIndexes = []
        for (const entry of sectionEntries) {
          if (entry.state === 'retired') {
            continue
          }
          const bodyIndex = Number.isInteger(entry.contentIndex) ? entry.contentIndex : undefined
          if (bodyIndex === undefined || typeof blockTexts[bodyIndex] !== 'string') continue
          const sectionName = typeof entry.name === 'string' ? entry.name : ''
          const body = blockTexts[bodyIndex]
          if (sectionName.length > 0 && sectionSuperseded(sectionName)) continue
          if (isCurrentPromptDuplicate(body)) continue
          keptIndexes.push(bodyIndex)
        }
        keptIndexes = keptIndexes
          .filter((blockIndex, position, list) => list.indexOf(blockIndex) === position)
          .sort((left, right) => left - right)
      } else if (isSystemPromptSource && blockTexts.some((text) => typeof text === 'string' && hasNoticeText(text))) {
        // Legacy host-shaped/notice messages without sections metadata carry a
        // supersession or retirement notice plus stale body blocks; drop the
        // whole update instead of only filtering the notice line.
        keptIndexes = []
      } else {
        keptIndexes = contentBlocks
          .map((block, blockIndex) => (isTextBlock(block) ? blockIndex : undefined))
          .filter((blockIndex) => blockIndex !== undefined)
      }
      let texts = keptIndexes
        .map((blockIndex) => blockTexts[blockIndex])
        .filter((text) => typeof text === 'string' && text.trim().length > 0)
      texts = texts.filter((text) => {
        const trimmed = text.trim()
        // Historical system/message updates carry a notice plus a full copy of
        // the system prompt. Always drop the notice and any stale duplicate of
        // the current base prompt so it is not replayed as a second developer
        // message on every turn.
        if (/^(?:From this point onward,|The (?:following replaces the earlier instructions from|earlier instructions from ))/.test(trimmed)) {
          return false
        }
        if (typeof primaryBasePrompt === 'string' && primaryBasePrompt.length > 0
          && (trimmed === primaryBasePrompt.trim() || (trimmed.length > 512 && primaryBasePrompt.includes(trimmed)))) {
          return false
        }
        if (modelSwitchTexts.length > 0) {
          return !modelSwitchTexts.some((switchText) => switchText.includes(trimmed))
        }
        return true
      })
      if (texts.length > 0) {
        input.push({
          type: 'message',
          id: stableId('msg', texts.join('\n')),
          role: 'developer',
          content: texts.map((text) => ({ type: 'input_text', text })),
        })
      }
      continue
    }
    if (message.role === 'user') {
      if (message.source?.kind === 'codex-skills') continue
      if (message.source?.kind === 'codex-content-filter') {
        const text = textOfContent(message.content)
        if (text.length > 0) {
          input.push({
            type: 'message',
            id: typeof message.id === 'string' && message.id.length > 0 ? message.id : stableId('msg', text),
            role: 'developer',
            content: [{ type: 'input_text', text }],
          })
        }
        continue
      }
      if (message.source?.kind === 'codex-hook-prompt') {
        const sourceFragments = Array.isArray(message.source.fragments) && message.source.fragments.length > 0
          ? message.source.fragments
          : [{ prompt: message.source.prompt ?? textOfContent(message.content), hookRunId: message.source.hookRunId ?? '' }]
        const fragments = sourceFragments.map((fragment) => ({
          prompt: String(fragment?.prompt ?? ''),
          hookRunId: String(fragment?.hookRunId ?? ''),
        }))
        const idSeed = fragments.length === 1
          ? `hook_prompt:${fragments[0].hookRunId}:${fragments[0].prompt}`
          : `hook_prompt:${fragments.map((fragment) => `${fragment.hookRunId}:${fragment.prompt}`).join('|')}`
        const promptItem = {
          type: 'message',
          id: stableId('msg', idSeed),
          role: 'user',
          content: fragments.map((fragment) => ({
            type: 'input_text',
            text: `<hook_prompt hook_run_id="${fragment.hookRunId}">${escapeHookPrompt(fragment.prompt)}</hook_prompt>`,
          })),
        }
        input.push(promptItem)
        continue
      }
      if (message.source?.kind === 'codex-token-budget') {
        const texts = Array.isArray(message.content)
          ? message.content
            .filter((block) => block?.type === 'text' && typeof block.text === 'string')
            .map((block) => block.text)
          : [textOfContent(message.content)]
        const blocks = texts.length > 0 ? texts : [textOfContent(message.content)]
        if (message.source?.form === 'tool-output') {
          input.push({
            type: 'function_call_output',
            id: stableId('fco', `token_budget:${blocks.join('')}`),
            name: 'thread_hint',
            namespace: 'agent',
            output: blocks.join(''),
          })
        } else {
          const item = {
            type: 'message',
            id: stableId('msg', blocks.join('\n')),
            role: 'developer',
            content: blocks.map((text) => ({ type: 'input_text', text })),
          }
          input.push(item)
          batchContextItems.add(item)
        }
        continue
      }
      if (message.source?.kind === 'codex-token-budget-reminder'
        || message.source?.kind === 'codex-token-budget-fallback') {
        const text = textOfContent(message.content)
        if (text.length > 0) {
          const item = {
            type: 'message',
            id: stableId('msg', text),
            role: 'developer',
            content: [{ type: 'input_text', text }],
          }
          input.push(item)
          batchContextItems.add(item)
        }
        continue
      }
      if (message.source?.kind === 'codex-mode'
        && !sawRealUserItem
        && input.length > 1
        && input[1]?.role === 'developer'
        && Array.isArray(input[1].content)) {
        const modePart = {
          type: 'input_text',
          text: textOfContent(message.content),
        }
        const toolsIndex = input[1].content.findIndex((part) =>
          typeof part?.text === 'string' && part.text.startsWith('<tools>'))
        if (toolsIndex === -1) input[1].content.push(modePart)
        else input[1].content.splice(toolsIndex, 0, modePart)
        continue
      }
      if (message.source?.kind === 'codex-mode') {
        const item = {
          type: 'message',
          id: stableId('msg', textOfContent(message.content)),
          role: 'developer',
          content: [{ type: 'input_text', text: textOfContent(message.content) }],
        }
        input.push(item)
        batchContextItems.add(item)
        continue
      }
      if (message.source?.kind === MODEL_SWITCH_SOURCE_KIND) {
        const texts = Array.isArray(message.content)
          ? message.content
            .filter((block) => block?.type === 'text' && typeof block.text === 'string')
            .map((block) => block.text)
          : []
        const blocks = texts.length > 0 ? texts : [textOfContent(message.content)]
        for (const text of blocks) {
          if (text.length === 0) continue
          const item = {
            type: 'message',
            id: stableId('msg', text),
            role: 'developer',
            content: [{ type: 'input_text', text }],
          }
          input.push(item)
          batchContextItems.add(item)
        }
        continue
      }
      if (message.source?.kind === 'codex-hook') {
        if (inputLengthBeforeMessage !== input.length) closeHookBlock()
        const texts = Array.isArray(message.content)
          ? message.content
            .filter((block) => block?.type === 'text' && typeof block.text === 'string')
            .map((block) => block.text)
          : []
        const contextTexts = texts.length > 0 ? texts : [textOfContent(message.content)]
        const anchored = message.source.placement === 'before-tool-output'
          && typeof message.source.toolUseId === 'string'
          && message.source.toolUseId.length > 0
        const targetBatch = anchored ? findToolCallBatch(message.source.toolUseId) : undefined
        const messageHookItems = []
        for (const text of contextTexts) {
          if (text.length === 0) continue
          const item = {
            type: 'message',
            id: stableId('msg', text),
            role: 'developer',
            content: [{ type: 'input_text', text }],
          }
          input.push(item)
          if (anchored) {
            hookContextItems.add(item)
            messageHookItems.push({
              item,
              anchorCallId: message.source.toolUseId,
            })
          }
        }
        if (anchored && targetBatch !== undefined && messageHookItems.length > 0) {
          if (openHookBlock !== null && openHookBlock.targetBatch === targetBatch) {
            openHookBlock.items.push(...messageHookItems)
          } else {
            const block = { targetBatch, items: [...messageHookItems] }
            anchoredHookBlocks.push(block)
            openHookBlock = block
          }
        } else {
          closeHookBlock()
        }
        continue
      }
      if (message.source?.kind === 'subagent-settled') {
        const v2 = modelProfile?.multiAgentVersion === 'v2'
        // Codex MultiAgentV2 has no completion notification for an interrupted
        // turn: the interrupted agent remains resident with status `interrupted`
        // and sends no FINAL_ANSWER to its parent.
        if (v2 && message.source.stopReason === 'aborted') continue
        if (!v2 && typeof message.source.senderSessionId === 'string' && message.source.explicitResume !== true) {
          // Codex's V1 completion watcher injects one <subagent_notification>
          // when the child first reaches a final status; later turns started by
          // send_input update wait_agent/close_agent results without a second
          // notification. DSH emits a settlement message per residency epoch;
          // keep the first notice in every later replay, drop later epochs.
          const sessionState = ensureSessionState(config, options.sessionId)
          sessionState.v1FirstSettlement ??= new Map()
          const sender = message.source.senderSessionId
          const key = message.id ?? textOfContent(message.content)
          if (sessionState.v1FirstSettlement.has(sender)) {
            if (sessionState.v1FirstSettlement.get(sender) !== key) continue
          } else {
            sessionState.v1FirstSettlement.set(sender, key)
          }
        }
        const text = subagentNotificationText(message, { v2, sessionId: options.sessionId })
        if (text !== undefined) {
          if (v2) {
            const senderSessionId = String(message.source.senderSessionId ?? '')
            const parentPath = lookupSubagentPath(options.sessionId)?.taskPath ?? '/root'
            let childPath = lookupSubagentPath(senderSessionId)?.taskPath
            if (childPath === undefined) {
              const summary = (message.content ?? []).filter((part) => part?.type === 'text').map((part) => part.text)[0] ?? ''
              const match = /^Background subagent (\S+) /.exec(summary)
              if (match !== null) childPath = findSubagentPathByName(match[1])?.taskPath
            }
            childPath = childPath ?? senderSessionId
            input.push({
              type: 'agent_message',
              id: stableId('amsg', text),
              author: childPath,
              recipient: parentPath,
              content: [{ type: 'input_text', text }],
            })
          } else {
            input.push({
              type: 'message',
              id: stableId('msg', text),
              role: 'user',
              content: [{ type: 'input_text', text }],
            })
          }
          continue
        }
      }
      if (message.source?.kind === 'agent-message') {
        const parsed = agentMessagePayload(message)
        if (parsed !== undefined) {
          const v2 = modelProfile?.multiAgentVersion === 'v2'
          if (v2) {
            const recipient = lookupSubagentPath(options.sessionId)?.taskPath ?? '/root'
            const sender = resolveV2SenderPath(parsed.senderSessionId, parsed.sender)
            const envelope = parseV2Deliveries(parsed.payload)
            if (envelope !== undefined) {
              for (const [deliveryIndex, delivery] of envelope.entries()) {
                input.push(v2AgentMessageItem({
                  kind: delivery.kind,
                  format: delivery.plaintext ? 'plaintext' : 'encrypted',
                  payload: delivery.payload,
                  author: sender,
                  recipient,
                  seed: `${delivery.kind}:${delivery.payload}:${deliveryIndex}`,
                }))
              }
              sawRealUserItem = true
              continue
            }
            const explicitKind = message.source?.v2MessageType
            const kind = explicitKind === 'NEW_TASK' || explicitKind === 'MESSAGE'
              ? explicitKind
              : (sawRealUserItem ? 'MESSAGE' : 'NEW_TASK')
            const explicitFormat = message.source?.v2MessageFormat
            const format = explicitFormat === 'plaintext' || explicitFormat === 'encrypted'
              ? explicitFormat
              : (message.source?.form === 'relay' ? 'encrypted' : 'plaintext')
            input.push(v2AgentMessageItem({
              kind,
              format,
              payload: parsed.payload,
              author: sender,
              recipient,
              seed: kind === 'MESSAGE' ? undefined : `${kind}:${recipient}:${sender}:${parsed.payload}`,
            }))
            sawRealUserItem = true
            continue
          }
          if (isSubagent || !sawRealUserItem) {
            // V1 child deliveries (initial task and send_input follow-ups) are
            // plain user messages; DSH wraps them in an agent-message envelope
            // with result-delivery guidance.
            sawRealUserItem = true
            input.push({
              type: 'message',
              id: stableId('msg', parsed.payload),
              role: 'user',
              content: [{ type: 'input_text', text: parsed.payload }],
            })
            continue
          }
          // Parent-side V1 relay remains a Message Type: MESSAGE assistant item.
          const text = `Message Type: MESSAGE\nTask name: ${parsed.senderSessionId}\nSender: ${parsed.senderSessionId}\nPayload:\n${parsed.payload}`
          input.push({
            type: 'message',
            status: 'completed',
            id: stableId('msg', text),
            role: 'assistant',
            content: [{ type: 'output_text', text, annotations: [] }],
          })
          continue
        }
      }
      const originalText = textOfContent(message.content)
      const rewritten = codexCompactionText(message, options.purpose)
      const content = rewritten === originalText
        ? convertUserContent(message.content, resolveImage, resolveImagePath, imageDetail, resolveImageLabel)
        : [{ type: 'input_text', text: rewritten }]
      if (content.length > 0) {
        const compactionPrompt = isCompaction && originalText.includes(DSH_COMPACT_INSTRUCTION)
        const item = {
          type: 'message',
          ...(compactionPrompt ? {} : { id: stableId('msg', `${message.id ?? ''}:${originalText}`) }),
          role: 'user',
          content,
        }
        if (message.source?.kind === 'compact-checkpoint') {
          pendingCompaction = item
          pendingCompactionTail.length = 0
          pendingCompactionAwaitingContext = hasCodexContextBeforeBoundary(messageQueue, index + 1)
          continue
        }
        input.push(item)
        if (isRealUser) {
          realUserItems.add(item)
          realUserItemTurns.set(item, messageTurn)
        }
        if (isBatchContextMessage) batchContextItems.add(item)
        if (message.source?.kind !== 'codex-context') sawRealUserItem = true
      }
      if (message.role === 'user' && message.source?.kind === 'codex-context') {
        if (pendingCompaction !== undefined) flushPendingCompaction()
        pendingCompactionAwaitingContext = false
        if (pendingCompactionTail.length > 0) {
          const tail = pendingCompactionTail.splice(0)
          messageQueue.splice(index + 1, 0, ...tail)
        }
      }
      continue
    }
    if (message.role === 'developer') {
      const text = textOfContent(message.content)
      if (text.length > 0) {
        const messageId = message.source?.kind === 'codex-content-filter'
          && typeof message.id === 'string' && message.id.length > 0
          ? message.id
          : stableId('msg', text)
        const item = {
          type: 'message',
          id: messageId,
          role: 'developer',
          content: [{ type: 'input_text', text }],
        }
        input.push(item)
        if (batchContextSourceKinds.has(message.source?.kind)) batchContextItems.add(item)
      }
      continue
    }
    if (message.role === 'assistant') {
      closeHookBlock()
      resetToolCallBatches()
      const batchCallIds = (Array.isArray(message.content) ? message.content : [])
        .filter((block) => block?.type === 'tool-call')
        .map((block) => String(block.id ?? ''))
        .filter((callId) => callId.length > 0)
      if (batchCallIds.length > 0) {
        latestToolCallBatch = {
          callIds: batchCallIds,
          outputs: [],
          turn: messageTurn ?? currentWireTurn,
        }
      }
      const replayReasoning = message.source?.replayState?.response?.reasoningItems
      if (Array.isArray(replayReasoning)) {
        for (const item of replayReasoning) {
          if (item?.type !== 'reasoning') continue
          const replayItem = { type: 'reasoning' }
          if (item.id !== undefined) replayItem.id = item.id
          replayItem.summary = Array.isArray(item.summary) ? item.summary : []
          replayItem.content = Array.isArray(item.content) ? item.content : null
          if (typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0) {
            replayItem.encrypted_content = item.encrypted_content
          }
          input.push(replayItem)
        }
      }
      const replayToolItems = new Map()
      const replayTools = message.source?.replayState?.response?.toolItems
      if (Array.isArray(replayTools)) {
        for (const item of replayTools) {
          if (item !== null && typeof item === 'object' && typeof item.call_id === 'string' && item.call_id.length > 0) {
            replayToolItems.set(item.call_id, item)
          }
        }
      }
      const replayImageGenerationItems = Array.isArray(message.source?.replayState?.response?.imageGenerationItems)
        ? message.source.replayState.response.imageGenerationItems.filter((item) => item !== null && typeof item === 'object' && item.type === 'image_generation_call' && typeof item.result === 'string')
        : []
      const replayOutputOrder = Array.isArray(message.source?.replayState?.response?.outputOrder)
        ? message.source.replayState.response.outputOrder.filter((entry) => entry !== null && typeof entry === 'object')
        : undefined
      const replayOrderById = new Map()
      const replayOrderByCallId = new Map()
      const replayAnonymousImageOrder = []
      if (replayOutputOrder !== undefined) {
        replayOutputOrder.forEach((entry, index) => {
          const entryId = typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : undefined
          const entryCallId = typeof entry.call_id === 'string' && entry.call_id.length > 0 ? entry.call_id : undefined
          if (entryId !== undefined) replayOrderById.set(entryId, index)
          if (entryCallId !== undefined) replayOrderByCallId.set(entryCallId, index)
          if (entryId === undefined && entryCallId === undefined && entry.type === 'image_generation_call') {
            replayAnonymousImageOrder.push(index)
          }
        })
      }
      let replayAnonymousImageCursor = 0
      const replayImageEntries = replayImageGenerationItems.map((item, index) => {
        const itemId = typeof item.id === 'string' && item.id.length > 0 ? item.id : undefined
        let order = itemId === undefined ? undefined : replayOrderById.get(itemId)
        if (order === undefined && itemId === undefined && replayOutputOrder !== undefined) {
          order = replayAnonymousImageOrder[replayAnonymousImageCursor]
          replayAnonymousImageCursor += 1
        }
        if (order === undefined) {
          order = replayOutputOrder === undefined
            ? -1
            : Number.MAX_SAFE_INTEGER - replayImageGenerationItems.length + index
        }
        return { order, item: canonicalImageGenerationCallItem(item) }
      })
      const replayBlockItems = []
      const replayWebSearchItems = Array.isArray(message.source?.replayState?.response?.webSearchItems)
        ? message.source.replayState.response.webSearchItems.filter((entry) => entry !== null && typeof entry === 'object' && entry.item?.type === 'web_search_call')
        : []
      const usedWebSearchItems = new Set()
      const replayMessageItems = Array.isArray(message.source?.replayState?.response?.messageItems)
        ? message.source.replayState.response.messageItems.filter((item) => item !== null && typeof item === 'object' && typeof item.id === 'string' && item.id.length > 0)
        : []
      const usedMessageItems = new Set()
      for (const block of message.content ?? []) {
        if (block.type === 'text' && typeof block.text === 'string') {
          const webSearchIndex = replayWebSearchItems.findIndex((entry, index) => !usedWebSearchItems.has(index) && entry.text === block.text)
          if (webSearchIndex !== -1) {
            usedWebSearchItems.add(webSearchIndex)
            const webSearchItem = replayWebSearchItems[webSearchIndex].item
            replayBlockItems.push({
              order: replayOrderById.get(webSearchItem?.id ?? replayWebSearchItems[webSearchIndex].id) ?? Number.MAX_SAFE_INTEGER + replayBlockItems.length,
              item: canonicalWebSearchCallItem(webSearchItem),
            })
            continue
          }
          const messageIndex = replayMessageItems.findIndex((item, index) => !usedMessageItems.has(index) && item.text === block.text)
          if (messageIndex !== -1) usedMessageItems.add(messageIndex)
          const messageItemId = messageIndex !== -1 ? replayMessageItems[messageIndex].id : stableId('msg', block.text)
          replayBlockItems.push({
            order: replayOrderById.get(messageItemId) ?? Number.MAX_SAFE_INTEGER + replayBlockItems.length,
            item: {
              type: 'message',
              status: 'completed',
              id: messageItemId,
              role: 'assistant',
              content: [{ type: 'output_text', text: block.text, annotations: [] }],
            },
          })
        } else if (block.type === 'tool-call') {
          const callId = String(block.id)
          const name = String(block.name)
          callNames.set(callId, name)
          let args = String(block.arguments ?? '{}')
          const replayTool = replayToolItems.get(callId)
          const replayToolId = typeof replayTool?.id === 'string' && replayTool.id.length > 0 ? replayTool.id : undefined
          if (customTools.has(name)) {
            let rawInput = ''
            try {
              const parsed = JSON.parse(args)
              rawInput = typeof parsed?.input === 'string' ? parsed.input : args
            } catch {
              rawInput = args
            }
            replayBlockItems.push({
              order: replayOrderByCallId.get(callId) ?? (replayToolId !== undefined ? replayOrderById.get(replayToolId) : undefined) ?? Number.MAX_SAFE_INTEGER + replayBlockItems.length,
              item: {
                type: 'custom_tool_call',
                id: replayToolId ?? stableId('ctc', `${callId}:${rawInput}`),
                status: 'completed',
                call_id: callId,
                name,
                input: rawInput,
              },
            })
          } else if (name === 'tool_search' && config.toolSearchCall === true) {
            let searchArgs = {}
            try {
              searchArgs = JSON.parse(args)
            } catch {
              searchArgs = { query: '' }
            }
            replayBlockItems.push({
              order: replayOrderByCallId.get(callId) ?? (replayToolId !== undefined ? replayOrderById.get(replayToolId) : undefined) ?? Number.MAX_SAFE_INTEGER + replayBlockItems.length,
              item: {
                type: 'tool_search_call',
                id: replayToolId ?? stableId('tsc', callId),
                call_id: callId,
                status: 'completed',
                execution: 'client',
                arguments: searchArgs,
              },
            })
          } else {
            const callDefinition = mcpToolDefinitionsByName.get(name)
            const mapped = (callDefinition !== undefined && name.startsWith('mcp__')
              ? namespaceForToolDefinition(callDefinition, mcpKnownServers)
              : undefined)
              ?? namespaceForFlatTool(name, mcpKnownServers)
              ?? (rlite !== undefined && RLITE_TOOL_NAMESPACES.get(name) !== undefined
                ? { namespace: RLITE_TOOL_NAMESPACES.get(name), name }
                : (CODEX_NAMESPACES.get(name) !== undefined
                  ? {
                    namespace: CODEX_NAMESPACES.get(name).name,
                    name: CODEX_NAMESPACES.get(name).memberName ?? name,
                  }
                  : undefined))
            const namespace = typeof replayTool?.namespace === 'string' && replayTool.namespace.length > 0
              ? replayTool.namespace
              : (replayTool === undefined ? mapped?.namespace : undefined)
            // Preserve the original replay namespace/member split: a host-true
            // `namespace: mcp__my__server, name: tool` call must not become
            // `server__tool`, and a flat name that starts with the replay
            // namespace keeps its member part only.
            const itemName = namespace !== undefined && name.startsWith(`${namespace}__`)
              ? name.slice(namespace.length + 2)
              : (mapped?.name ?? name)
            replayBlockItems.push({
              order: replayOrderByCallId.get(callId) ?? (replayToolId !== undefined ? replayOrderById.get(replayToolId) : undefined) ?? Number.MAX_SAFE_INTEGER + replayBlockItems.length,
              item: {
                type: 'function_call',
                status: 'completed',
                id: replayToolId ?? stableId('fc', callId),
                name: itemName,
                ...(namespace !== undefined ? { namespace } : {}),
                arguments: args,
                call_id: callId,
              },
            })
          }
        }
        // Reasoning blocks are not replayed because DSH history does not
        // preserve encrypted reasoning content; Codex replays reasoning items
        // only when the provider supports that round-trip.
      }
      if (replayOutputOrder === undefined) {
        for (const entry of replayImageEntries) input.push(entry.item)
        for (const entry of replayBlockItems) input.push(entry.item)
      } else {
        const ordered = [...replayImageEntries, ...replayBlockItems]
          .map((entry, index) => ({ ...entry, index }))
          .sort((left, right) => (left.order - right.order) || (left.index - right.index))
        for (const entry of ordered) input.push(entry.item)
      }
      continue
    }
    if (message.role === 'tool') {
      const callId = String(message.toolCallId)
      const name = callNames.get(callId)
      const content = Array.isArray(message.content) ? message.content : []
      const hasContentItems = content.some((block) =>
        block?.type === 'image' || block?.type === 'audio' || block?.type === 'encrypted_content')
      const rawText = textOfContent(message.content)
      let normalizedText = message.isError === true && rawText.startsWith('Error: ')
        ? rawText.slice('Error: '.length)
        : rawText
      if (modelProfile?.multiAgentVersion === 'v2'
        && (normalizedText === 'tool call aborted' || normalizedText === 'tool call aborted before dispatch')) {
        normalizedText = name === 'exec_command'
          ? 'Wall time: 0.0 seconds\naborted by user'
          : 'aborted by user after 0.0s'
        pendingAbortedTurnMarker = true
      }
      const text = truncateHistoryOutput(normalizedText)
      let output = text
      let mcpOutputHandled = false
      const historyToolDefinition = name === undefined ? undefined : mcpToolDefinitionsByName.get(name)
      const isMcpTool = name !== undefined
        && (historyToolDefinition !== undefined
          ? isMcpToolDefinition(historyToolDefinition, mcpKnownServers)
          : isMcpToolName(name))
      if (!hasContentItems && isMcpTool) {
        const textBlocks = content.filter((block) => (block?.type === 'text' || block?.type === 'input_text' || block?.type === 'output_text') && typeof block.text === 'string')
        const first = textBlocks[0]?.text
        if (textBlocks.length === 1 && typeof first === 'string' && /^Wall time: [0-9.]+ seconds\nOutput:\n/.test(first)) {
          // Tool output serialization truncates Text bodies once, then history
          // recording applies the same token budget a second time.
          output = truncateHistoryOutput(truncateHistoryOutput(first))
          mcpOutputHandled = true
        } else if (textBlocks.length > 0 && typeof first === 'string' && /^Wall time: [0-9.]+ seconds\nOutput:/.test(first)) {
          const rawItems = textBlocks.map((block) => ({ type: 'input_text', text: block.text }))
          output = truncateMcpContentItems(rawItems)
          mcpOutputHandled = true
        }
      }
      if (hasContentItems && isMcpTool) {
        const rawItems = []
        for (const block of content) {
          if (block?.type === 'image') {
            if (block.offloaded === true) {
              rawItems.push({ type: 'input_text', text: offloadedImagePlaceholder(block.attachment) })
              continue
            }
            const dataUrl = typeof block.dataUrl === 'string' && block.dataUrl.length > 0 ? block.dataUrl : undefined
            if (dataUrl !== undefined) {
              rawItems.push({ type: 'input_image', rawImageUrl: dataUrl, rawImageBlock: block })
              continue
            }
            const resolved = resolveImage?.(block.attachment)
            if (resolved !== undefined) {
              rawItems.push({ type: 'input_image', rawImageResolved: resolved, rawImageBlock: block })
            }
          } else if (block?.type === 'audio') {
            const audioUrl = typeof block.audioUrl === 'string' && block.audioUrl.length > 0
              ? block.audioUrl
              : (typeof block.url === 'string' && block.url.length > 0 ? block.url : undefined)
            if (audioUrl === undefined) continue
            if (supportsAudio) rawItems.push({ type: 'input_audio', audio_url: audioUrl })
            else rawItems.push({ type: 'input_text', text: '<audio content omitted because you do not support audio input>' })
          } else if (block?.type === 'encrypted_content') {
            if (typeof block.encrypted_content === 'string') {
              rawItems.push({ type: 'encrypted_content', encrypted_content: block.encrypted_content })
            }
          } else if (block?.type === 'text' || block?.type === 'input_text' || block?.type === 'output_text') {
            rawItems.push({ type: 'input_text', text: block.text ?? '' })
          }
        }
        const preparedItems = []
        for (const item of truncateMcpContentItems(rawItems)) {
          if (item.type === 'input_audio') {
            const prepared = prepareToolAudioForHistory(item.audio_url)
            if (prepared.type === 'audio') preparedItems.push({ type: 'input_audio', audio_url: prepared.audioUrl })
            else preparedItems.push({ type: 'input_text', text: prepared.text })
            continue
          }
          if (item.type === 'input_image') {
            const detailResult = resolveToolImageDetailForHistory(item.rawImageBlock, rlite, modelProfile)
            if (detailResult.placeholder !== undefined) {
              preparedItems.push({ type: 'input_text', text: detailResult.placeholder })
              continue
            }
            if (item.rawImageUrl !== undefined) {
              const prepared = prepareToolImageForHistory(item.rawImageUrl, { resizeLimits: detailResult.resizeLimits })
              if (prepared.type === 'image') preparedItems.push(inputImageItem(prepared.imageUrl, detailResult.detail))
              else preparedItems.push({ type: 'input_text', text: prepared.text })
            } else if (item.rawImageResolved !== undefined) {
              preparedItems.push(inputImageItem(item.rawImageResolved, detailResult.detail))
            }
            continue
          }
          preparedItems.push(item)
        }
        if (preparedItems.length > 0) output = preparedItems
      } else if (hasContentItems) {
        const items = []
        for (const block of content) {
          if (block?.type === 'image') {
            if (block.offloaded === true) {
              items.push({ type: 'input_text', text: offloadedImagePlaceholder(block.attachment) })
              continue
            }
            const resolved = typeof block.dataUrl === 'string' && block.dataUrl.length > 0
              ? block.dataUrl
              : resolveImage?.(block.attachment)
            if (resolved !== undefined) {
              const explicitDetail = block.detail === 'high' || block.detail === 'low' || block.detail === 'original'
                ? block.detail
                : undefined
              if (typeof block.dataUrl === 'string' && block.dataUrl.length > 0) {
                const prepared = prepareToolImageForHistory(resolved, { resizeLimits: resolveImageResizeLimits(rlite, modelProfile) })
                if (prepared.type === 'image') items.push(inputImageItem(prepared.imageUrl, explicitDetail ?? imageDetail))
                else items.push({ type: 'input_text', text: prepared.text })
              } else {
                items.push(inputImageItem(resolved, explicitDetail ?? imageDetail))
              }
            }
          } else if (block?.type === 'audio') {
            const audioUrl = typeof block.audioUrl === 'string' && block.audioUrl.length > 0
              ? block.audioUrl
              : (typeof block.url === 'string' && block.url.length > 0 ? block.url : undefined)
            if (audioUrl === undefined) continue
            if (supportsAudio) {
              const prepared = prepareToolAudioForHistory(audioUrl)
              if (prepared.type === 'audio') items.push({ type: 'input_audio', audio_url: prepared.audioUrl })
              else items.push({ type: 'input_text', text: prepared.text })
            }
            else items.push({ type: 'input_text', text: '<audio content omitted because you do not support audio input>' })
          } else if (block?.type === 'encrypted_content') {
            if (typeof block.encrypted_content === 'string') {
              items.push({ type: 'encrypted_content', encrypted_content: block.encrypted_content })
            }
          } else if (block?.type === 'text' || block?.type === 'input_text' || block?.type === 'output_text') {
            const value = truncateHistoryOutput(block.text ?? '')
            if (value.length > 0) items.push({ type: 'input_text', text: value })
          }
        }
        if (items.length > 0) output = items
      } else if (!mcpOutputHandled && (name === 'exec' || name === 'wait')) {
        const textBlocks = content.filter((block) => (block?.type === 'text' || block?.type === 'input_text' || block?.type === 'output_text') && typeof block.text === 'string' && block.text.length > 0)
        if (textBlocks.length > 1) {
          output = textBlocks.map((block) => ({ type: 'input_text', text: block.text }))
        }
      }
      let outputItem
      if (name === 'tool_search' && config.toolSearchOutput === true) {
        // Codex replays a tool_search call as tool_search_call +
        // tool_search_output with the matched tools payload. The compat tool
        // result text lists the matched names; expand them back to their
        // registered definitions.
        const toolSearchText = String(text)
        // Only a successful deferred-tool list may activate tools. Error text
        // (for example "tool_search requires a non-empty query") can contain
        // the word tool_search, which must not expose tool_search itself in
        // tool_search_output.tools.
        const matched = /^Available deferred tools:/i.test(toolSearchText.trimStart())
          ? toolSearchText.trimStart()
            .replace(/^Available deferred tools:\s*/i, '')
            .split(/[,\s]+/)
            .map((value) => value.trim())
            .filter((value) => value.length > 0 && value !== 'No')
          : []
        const toolDefs = buildAllowedToolDefs(options, isReview, isSubagent, config)
        const payloadKnownServers = mcpKnownServersFromConfig(config, [...toolDefs.values()])
        const payloadCollision = mcpToolCollisionInfo([...toolDefs.values()], payloadKnownServers)
        const nonMcpMatched = []
        const matchedMcpDefinitions = []
        for (const name of matched) {
          if (!name.startsWith('mcp__')) {
            nonMcpMatched.push(name)
            continue
          }
          const definition = toolDefs.get(name)
          if (definition === undefined) continue
          if (isMcpLoaderDefinition(definition, payloadKnownServers)) continue
          if (payloadCollision.excluded.has(name)) continue
          if (!isMcpToolDefinition(definition, payloadKnownServers)) continue
          matchedMcpDefinitions.push(definition)
        }
        const basePayload = toolSearchOutputPayload(nonMcpMatched, toolDefs, {
          ...config,
          mcpServerInstructions: config.mcpServerInstructions ?? {},
          knownMcpServers: payloadKnownServers,
        })
        const mcpPayload = matchedMcpDefinitions.length === 0
          ? []
          : formatMcpToolSpecs(matchedMcpDefinitions, {
            knownServers: payloadKnownServers,
            deferLoading: true,
            instructionsByServer: config.mcpServerInstructions ?? {},
          }).map(canonicalizeToolSpec)
        const tools = [...basePayload, ...mcpPayload]
        outputItem = {
          type: 'tool_search_output',
          id: stableId('tso', `${callId}:${text}`),
          call_id: callId,
          status: 'completed',
          execution: 'client',
          tools,
        }
        input.push(outputItem)
      } else if (name !== undefined && customTools.has(name)) {
        outputItem = {
          type: 'custom_tool_call_output',
          id: stableId('ctco', `${callId}:${text}`),
          call_id: callId,
          output,
        }
        input.push(outputItem)
      } else {
        outputItem = {
          type: 'function_call_output',
          id: stableId('fco', `${callId}:${text}`),
          call_id: callId,
          output,
        }
        input.push(outputItem)
      }
      if (outputItem !== undefined
        && (outputItem.type === 'function_call_output' || outputItem.type === 'custom_tool_call_output')) {
        const targetBatch = findToolCallBatch(callId)
        if (targetBatch !== undefined) {
          targetBatch.outputs.push({ callId, entry: outputItem })
        }
      }
      if (name === 'exec' || name === 'wait') {
        const notifications = recallCodeModeNotificationRecordsForHistory(options.sessionId, callId)
        for (let index = 0; index < notifications.length; index += 1) {
          const notification = notifications[index]
          input.push({
            type: 'custom_tool_call_output',
            id: stableId('ctco', `${notification.callId}:notify:${callId}:${index}:${notification.output}`),
            call_id: notification.callId,
            name: 'exec',
            output: truncateHistoryOutput(notification.output),
          })
        }
        if (name === 'exec') {
          const goalObjective = recallCodeModeGoalObjective(options.sessionId, callId)
          if (goalObjective !== undefined && config.goalObjectiveContext === true) {
            input.push({
              type: 'function_call_output',
              id: stableId('fco', `goal_objective:${goalObjective}`),
              name: 'goal_objective',
              namespace: 'agent',
              output: goalObjective,
            })
          }
        }
      }
      if (name === 'create_goal' && typeof text === 'string' && config.goalObjectiveContext === true) {
        // Codex's create_goal registers the goal objective as untrusted
        // additional context, replayed as a name=goal_objective agent output.
        // Codex sends an orphan function_call_output with name=goal_objective;
        // providers that reject orphan outputs can set goalObjectiveContext:false.
        try {
          const parsed = JSON.parse(text)
          const objective = parsed?.goal?.objective
          if (typeof objective === 'string' && objective.length > 0) {
            input.push({
              type: 'function_call_output',
              id: stableId('fco', `goal_objective:${objective}`),
              name: 'goal_objective',
              namespace: 'agent',
              output: objective,
            })
          }
        } catch {
          // Non-JSON create_goal output carries no objective.
        }
      }
    }
  }

  if (pendingAbortedTurnMarker) {
    input.push({
      type: 'message',
      id: stableId('msg', TURN_ABORTED_DEVELOPER_TEXT),
      role: 'developer',
      content: [{ type: 'input_text', text: TURN_ABORTED_DEVELOPER_TEXT }],
    })
    pendingAbortedTurnMarker = false
  }
  flushRliteWorldState()
  flushPendingCompaction()
  finalizePendingSteerContext()
  // Project each contiguous before-tool-output hook block as a unit before
  // the first primary tool output of the latest assistant tool-call batch it
  // binds to. A block moves only when every anchor is unique and has exactly
  // one primary output, and only when projection does not cross a non-hook
  // message. Invalid, ambiguous, or already-projected blocks stay in place.
  const crossableToolItemTypes = new Set([
    'function_call',
    'custom_tool_call',
    'tool_search_call',
    'function_call_output',
    'custom_tool_call_output',
    'tool_search_output',
  ])
  const isBarrierInputItem = (item) => {
    if (hookContextItems.has(item) || realUserItems.has(item) || steerContextItems.has(item)
      || batchContextItems.has(item)) return false
    if (item?.type === 'message') return true
    return !crossableToolItemTypes.has(item?.type)
  }
  const movableHookBlocks = []
  for (const block of anchoredHookBlocks) {
    const batch = block.targetBatch
    if (batch === undefined || block.items.length === 0) continue
    let firstBlockIndex = Number.POSITIVE_INFINITY
    let valid = true
    for (const { item, anchorCallId } of block.items) {
      const callMatches = batch.callIds.filter((callId) => callId === anchorCallId).length
      if (callMatches !== 1) {
        valid = false
        break
      }
      const outputMatches = batch.outputs.filter((output) => output.callId === anchorCallId)
      if (outputMatches.length !== 1 || !input.includes(outputMatches[0].entry)) {
        valid = false
        break
      }
      const itemIndex = input.indexOf(item)
      if (itemIndex === -1) {
        valid = false
        break
      }
      if (itemIndex < firstBlockIndex) firstBlockIndex = itemIndex
    }
    if (!valid) continue
    let anchorIndex = Number.POSITIVE_INFINITY
    for (const output of batch.outputs) {
      const outputIndex = input.indexOf(output.entry)
      if (outputIndex !== -1 && outputIndex < anchorIndex) anchorIndex = outputIndex
    }
    if (anchorIndex === Number.POSITIVE_INFINITY) continue
    if (firstBlockIndex < anchorIndex) continue
    let blocked = false
    for (let scanIndex = anchorIndex + 1; scanIndex < firstBlockIndex; scanIndex += 1) {
      if (isBarrierInputItem(input[scanIndex])) {
        blocked = true
        break
      }
    }
    if (blocked) continue
    movableHookBlocks.push({ block, batch })
  }
  for (const { block, batch } of movableHookBlocks) {
    const items = block.items.map((entry) => entry.item)
    for (const item of items) {
      const itemIndex = input.indexOf(item)
      if (itemIndex !== -1) input.splice(itemIndex, 1)
    }
    let anchorIndex = Number.POSITIVE_INFINITY
    for (const output of batch.outputs) {
      const outputIndex = input.indexOf(output.entry)
      if (outputIndex !== -1 && outputIndex < anchorIndex) anchorIndex = outputIndex
    }
    if (anchorIndex === Number.POSITIVE_INFINITY) {
      input.push(...items)
      continue
    }
    input.splice(anchorIndex, 0, ...items)
  }
  // Keep the post-batch steer/context tail in official order: tool outputs,
  // then steer user input, then AGENTS/environment delta context. The segment
  // ends at the next barrier (assistant message, next tool batch, compaction,
  // or ordinary message), so followups and summaries are never relocated.
  const hasTurnEvents = Array.isArray(config.__sessionTurnEvents)
  const reorderedBatches = new Set()
  for (const { batch } of movableHookBlocks) {
    if (reorderedBatches.has(batch)) continue
    reorderedBatches.add(batch)
    // Without turn events we cannot distinguish a same-batch steer from the
    // next turn's user prompt; keep the source relative order instead of
    // swapping a user message ahead of context.
    if (!hasTurnEvents) continue
    let lastOutputIndex = -1
    for (const output of batch.outputs) {
      const outputIndex = input.indexOf(output.entry)
      if (outputIndex > lastOutputIndex) lastOutputIndex = outputIndex
    }
    if (lastOutputIndex === -1) continue
    const batchOutputSet = new Set(batch.outputs.map((output) => output.entry))
    const isAllowedSteer = (item) => {
      const itemTurn = realUserItemTurns.get(item)
      return batch.turn !== undefined && itemTurn !== undefined && itemTurn === batch.turn
    }
    const segment = []
    for (let scanIndex = lastOutputIndex + 1; scanIndex < input.length; scanIndex += 1) {
      const item = input[scanIndex]
      if (item?.type === 'function_call_output' || item?.type === 'custom_tool_call_output') {
        if (batchOutputSet.has(item)) continue
        break
      }
      if (realUserItems.has(item)) {
        if (!isAllowedSteer(item)) break
        segment.push(item)
        continue
      }
      if (!batchContextItems.has(item) && !steerContextItems.has(item)) break
      segment.push(item)
    }
    if (segment.length < 2) continue
    const steerItems = segment.filter((item) => realUserItems.has(item))
    const contextItems = segment.filter((item) => !realUserItems.has(item))
    const ordered = [...steerItems, ...contextItems]
    if (ordered.some((item, itemIndex) => item !== segment[itemIndex])) {
      input.splice(lastOutputIndex + 1, segment.length, ...ordered)
    }
  }
  if (rlite !== undefined) {
    // Full-history forks inherit the parent's original additional_tools item
    // inside the parent prefix; only a changed tool declaration is emitted as
    // an incremental update later in the child request.
    if (!forkParentHistory) {
    const additionalTools = buildRliteAdditionalTools({
      rlite,
      options,
      config,
      isReview,
      isSubagent,
      forkSnapshot,
      modelProfile,
      legacyRliteSurface,
      skillsToolsVisible,
    })
    if (additionalTools.length > 0) {
      input.unshift({
        type: 'additional_tools',
        id: stableId('at', JSON.stringify(additionalTools)),
        role: 'developer',
        tools: additionalTools,
      })
    }
    }
  }

  const serviceTier = serviceTierForSession(options.sessionId)
  const requestFields = {
    model: effectiveModel,
    stream: true,
    ...(serviceTier === undefined ? {} : { service_tier: serviceTier }),
    input,
    tool_choice: 'auto',
    parallel_tool_calls: rlite === undefined,
    reasoning: buildReasoningField(optOut ? undefined : modelProfile, wireEffort, rlite === undefined ? undefined : 'all_turns'),
    store: false,
    include: ['reasoning.encrypted_content'],
    ...profileTextFieldFor(modelProfile, optOut),
  }
  if (isCompaction) {
    // Codex's local classic compaction request sends no tools and disables
    // parallel tool calls. Responses Lite compaction keeps its additional_tools
    // item and omits the top-level tools field.
    if (rlite === undefined) requestFields.tools = []
    requestFields.parallel_tool_calls = false
  } else if (rlite === undefined) {
    let ordered = reorderTools(
      Array.isArray(options.tools) ? options.tools : [],
      modelProfile?.synthetic === true ? SYNTHETIC_TOOL_ORDER : undefined,
    ).filter((tool) => tool !== null && typeof tool === 'object' && typeof tool.name === 'string' && tool.name.length > 0 && !RLITE_ONLY_TOOLS.has(tool.name))
    if (mcpToolMode(config) !== 'off') {
      ordered = ordered.map((tool) => {
        if (!isMcpResourceToolName(tool?.name)) return tool
        return { ...tool, ...mcpResourceToolDefinition(tool.name) }
      })
    }
    if (mcpToolMode(config) === 'off') {
      ordered = ordered.filter((tool) => !isMcpSurfaceName(tool?.name)
        && tool?.name !== 'list_mcp_resources'
        && tool?.name !== 'list_mcp_resource_templates'
        && tool?.name !== 'read_mcp_resource')
    }
    if (!skillsToolsVisible) {
      ordered = ordered.filter((tool) => tool.name !== 'skills__list' && tool.name !== 'skills__read')
    }
    if (isReview) {
      ordered = ordered.filter((tool) => {
        // Synthetic fallback metadata has no tool_search, so the message_user
        // namespace is exposed directly instead of deferred.
        if (modelProfile?.synthetic === true && tool.name === 'request_user_input') return true
        return !REVIEW_BLOCKED_TOOLS.has(tool.name)
      })
    }
    const officialToolProfileEnabled = config.officialModelProfiles !== false
    if (officialToolProfileEnabled && modelProfile?.applyPatchToolType === null) {
      ordered = ordered.filter((tool) => tool.name !== 'apply_patch')
    }
    if (officialToolProfileEnabled && modelProfile?.supportsSearchTool === false) {
      ordered = ordered.filter((tool) => tool.name !== 'tool_search')
    }
    if (isSubagent) {
      // Codex's agent_max_depth default is 1: a spawned child cannot spawn
      // further agents, and list_agent_models is only registered when
      // spawn_agent is allowed.
      ordered = ordered.filter((tool) => !SUBAGENT_BLOCKED_TOOLS.has(tool.name))
    }
    if (config.hostedWebSearch === true && !isReview && !ordered.some((tool) => tool.name === 'web_search')) {
      // Codex always advertises hosted web_search in the classic surface even
      // when the local web service did not register a compat web_search tool.
      // Reviews exclude web_search, while spawned children keep it.
      ordered = reorderTools([
        ...ordered,
        {
          name: 'web_search',
          description: 'Search the web for up-to-date information.',
          parameters: { type: 'object', properties: {} },
        },
      ], modelProfile?.synthetic === true ? SYNTHETIC_TOOL_ORDER : undefined)
    }
    const deferredMcp = mcpToolsDeferred(config)
    if ((config.deferTools === true || deferredMcp)
      && (config.officialModelProfiles === false || modelProfile?.supportsSearchTool !== false)) {
      const nativeDeferred = config.deferTools === true
      const loaderActivated = loaderActivatedMcpTools(options.messages, ordered, {
        knownMcpServers: mcpKnownServersFromConfig(config, ordered),
        mcpServerInstructions: config.mcpServerInstructions ?? {},
      })
      const searchActivated = toolSearchActivatedToolNames(options.messages, ordered)
      const activated = new Set(loaderActivated)
      if (config.toolSearchOutput !== true) {
        for (const name of searchActivated) activated.add(name)
      }
      ordered = ordered.filter((tool) => {
        if (DEFERRED_TOOL_NAMES.has(tool.name)) {
          if (nativeDeferred) return config.toolSearchOutput === true ? false : searchActivated.has(tool.name)
          return true
        }
        if (deferredMcp && tool.name.startsWith('mcp__') && isMcpToolDefinition(tool, mcpKnownServers)) {
          return activated.has(tool.name)
        }
        return true
      })
    }
    {
      const collision = mcpToolCollisionInfo(ordered, mcpKnownServers)
      if (collision.excluded.size > 0) {
        ordered = ordered.filter((tool) => !collision.excluded.has(tool?.name))
      }
    }
    if (config.namespaces === true) {
      const grouped = []
      const byNamespace = new Map()
      for (const tool of ordered) {
        const codexNamespace = CODEX_NAMESPACES.get(tool.name)
        const flatNamespace = codexNamespace === undefined
          ? (tool.name.startsWith('mcp__')
            ? namespaceForToolDefinition(tool, mcpKnownServers)
            : namespaceForFlatTool(tool.name, mcpKnownServers))
          : undefined
        const mcpServer = flatNamespace?.namespace.startsWith('mcp__')
          ? parseMcpToolDefinitionName(tool, mcpKnownServers)?.server
          : undefined
        const namespace = codexNamespace ?? (flatNamespace !== undefined
          ? {
            name: flatNamespace.namespace,
            description: flatNamespace.namespace.startsWith('mcp__')
              ? mcpNamespaceDescription(flatNamespace.namespace, mcpServer === undefined ? undefined : config.mcpServerInstructions?.[mcpServer])
              : `Tools in the ${flatNamespace.namespace} namespace.`,
          }
          : undefined)
        if (namespace === undefined) {
          grouped.push(convertToolSchema(tool, config, modelProfile))
          continue
        }
        let group = byNamespace.get(namespace.name)
        if (group === undefined) {
          group = {
            type: 'namespace',
            name: namespace.name,
            description: namespace.description,
            tools: [],
          }
          byNamespace.set(namespace.name, group)
          grouped.push(group)
        }
        group.tools.push({
          type: 'function',
          name: codexNamespace?.memberName ?? (flatNamespace !== undefined ? flatNamespace.name : tool.name),
          description: tool.description,
          parameters: canonicalizeJsonSchema(flatNamespace?.namespace.startsWith('mcp__')
            ? normalizeMcpSchema(tool.parameters ?? {})
            : tool.parameters),
          strict: false,
        })
      }
      if (grouped.length > 0 || (options.tools?.length ?? 0) > 0) {
        requestFields.tools = grouped.map(canonicalizeToolSpec)
      }
    } else if (ordered.length > 0 || (options.tools?.length ?? 0) > 0) {
      requestFields.tools = ordered.map((tool) => canonicalizeToolSpec(convertToolSchema(tool, config, modelProfile)))
    }
  }
  // Codex's default request does not carry max_output_tokens unless the
  // deployment configured an output cap; DSH materializes its adapter
  // default, so omit it unless explicitly requested by the transport config.
  if (config.sendMaxOutputTokens === true && options.maxTokens !== undefined) {
    requestFields.max_output_tokens = options.maxTokens
  }
  if (options.temperature !== undefined) requestFields.temperature = options.temperature
  const parentSessionId = typeof sessionHeader?.parentSession === 'string'
    ? sessionHeader.parentSession
    : undefined
  const cacheSessionId = isSubagent ? parentSessionId : options.sessionId
  if (cacheSessionId !== undefined) requestFields.prompt_cache_key = String(protocolUuid(cacheSessionId))
  if (options.sessionId !== undefined && config.commandSessions !== false) {
    const sessionId = String(options.sessionId)
    const sessionState = ensureSessionState(config, sessionId)
    // Codex appends a developer <command_sessions> world-state fragment only
    // when the retained unified exec session snapshot changes.
    const snapshot = commandSessionsSnapshot(sessionId)
    const running = snapshot.filter((entry) => entry.status === 'running')
      .map((entry) => entry.inUse ? `${entry.sessionId} (in use)` : String(entry.sessionId))
    const exited = snapshot.filter((entry) => entry.status === 'exited')
      .map((entry) => entry.inUse ? `${entry.sessionId} (in use)` : String(entry.sessionId))
    const parts = []
    if (running.length > 0) parts.push(`running ${running.join(' ')}`)
    if (exited.length > 0) parts.push(`exited; poll to collect ${exited.join(' ')}`)
    if ((snapshot.omitted ?? 0) > 0) parts.push(`${snapshot.omitted} omitted`)
    const text = parts.length > 0 ? parts.join(' | ') : 'none'
    if (sessionState.commandSessionsKey !== text) {
      const firstObservation = sessionState.commandSessionsKey === undefined
      sessionState.commandSessionsKey = text
      // The initial empty state is absent in Codex (only changes are shown).
      if (!(firstObservation && text === 'none')) {
        let anchorCallId
        for (let i = input.length - 1; i >= 0; i -= 1) {
          if (input[i]?.type === 'function_call_output') {
            anchorCallId = input[i].call_id
            break
          }
        }
        const fragment = {
          id: stableId('msg', `command_sessions:${text}`),
          text: `<command_sessions>${text}</command_sessions>`,
          ...(anchorCallId === undefined ? {} : { anchorCallId }),
        }
        sessionState.commandSessionFragments ??= []
        sessionState.commandSessionFragments.push(fragment)
      }
    }
    for (const fragment of sessionState.commandSessionFragments ?? []) {
      const item = {
        type: 'message',
        id: fragment.id,
        role: 'developer',
        content: [{ type: 'input_text', text: fragment.text }],
      }
      if (fragment.anchorCallId !== undefined) {
        const anchorIndex = input.findIndex((entry) =>
          entry?.type === 'function_call_output' && entry.call_id === fragment.anchorCallId)
        if (anchorIndex !== -1) {
          input.splice(anchorIndex + 1, 0, item)
          continue
        }
      }
      input.push(item)
    }
  }
  if (config.clientMetadata !== false && options.sessionId !== undefined) {
    const sessionId = String(options.sessionId)
    const state = config.__state
    const sessionState = ensureSessionState(config, sessionId)
    const hookTurnId = typeof config.__hookTurnId === 'string' && config.__hookTurnId.length > 0
      ? config.__hookTurnId
      : undefined
    const lastUserMessage = [...(options.messages ?? [])].reverse().find((message) =>
      message?.role === 'user'
      && message?.source?.kind !== 'codex-context'
      && message?.source?.kind !== 'compact-checkpoint'
      && message?.source?.kind !== 'codex-mode'
      && message?.source?.kind !== 'codex-hook'
      && message?.source?.kind !== 'codex-goal-budget'
      && message?.source?.kind !== 'codex-goal-objective'
      && message?.source?.kind !== 'codex-user-goal'
      && message?.source?.kind !== 'codex-hook-prompt'
      // Codex injects multi-agent traffic without starting a new user turn.
      && message?.source?.kind !== 'agent-message'
      && message?.source?.kind !== 'subagent-settled'
      && message?.source?.kind !== 'codex-skills'
      && message?.source?.kind !== MODEL_SWITCH_SOURCE_KIND)
    const userKey = lastUserMessage === undefined
      ? undefined
      : `${lastUserMessage.id ?? ''}:${textOfContent(lastUserMessage.content)}`
    const messageKind = lastUserMessage?.source?.kind === 'goal'
      ? 'goal'
      : lastUserMessage?.source?.kind === 'codex-review' ? 'review' : 'user'
    if (isCompaction) {
      const compactionPhase = sessionState.compactionMetadata?.phase ?? 'pre_turn'
      if (compactionPhase === 'standalone_turn') {
        // Codex runs manual /compact as its own standalone turn with a fresh
        // turn id/root turn, independent of the preceding user turn.
        const compactionMetadata = sessionState.compactionMetadata
        if (compactionMetadata.turnId === undefined) {
          compactionMetadata.turnId = hookTurnId ?? newUuidV7()
          sessionState.turnStartedAt = Date.now()
          sessionState.parentTurnId = undefined
        }
        if (sessionState.turnId !== compactionMetadata.turnId) {
          sessionState.previousTurnId = sessionState.turnId
          sessionState.turnId = compactionMetadata.turnId
          sessionState.rootTurnId = compactionMetadata.turnId
        }
      } else if (compactionPhase === 'pre_turn' && !isReview && sessionState.preTurnCompactionTurnId === undefined) {
        // Codex's pre-turn compaction opens the upcoming user turn with a
        // fresh turn id/root turn; the next real user turn reuses it. Mid-turn
        // and post-turn compactions stay inside the current turn.
        const previousTurnId = sessionState.turnId
        sessionState.previousTurnId = previousTurnId
        sessionState.turnId = hookTurnId ?? newUuidV7()
        sessionState.rootTurnId = sessionState.turnId
        sessionState.turnStartedAt = Date.now()
        sessionState.turnTrigger = 'exec'
        sessionState.parentTurnId = undefined
        sessionState.preTurnCompactionTurnId = sessionState.turnId
      }
    } else if (userKey !== undefined) {
      if (sessionState.lastUserKey === undefined && hookTurnId !== undefined && sessionState.turnId !== hookTurnId) {
        sessionState.turnId = hookTurnId
        sessionState.rootTurnId = hookTurnId
      }
      if (sessionState.preTurnCompactionTurnId !== undefined) {
        const isNewUserTurn = userKey !== sessionState.lastUserKey
        sessionState.preTurnCompactionTurnId = undefined
        if (isNewUserTurn) {
          if (!isReview) sessionState.reviewParentTurnId = undefined
          if (messageKind === 'goal') {
            sessionState.turnTrigger = 'goal'
            sessionState.parentTurnId = sessionState.previousTurnId
          } else {
            sessionState.turnTrigger = 'exec'
            sessionState.parentTurnId = undefined
          }
          sessionState.lastUserKey = userKey
        }
      } else if (userKey !== sessionState.lastUserKey) {
        if (!isReview) sessionState.reviewParentTurnId = undefined
        if (sessionState.lastUserKey !== undefined) {
          // A new user turn starts a fresh turn id; tool-call follow-ups keep
          // the turn id of the user message that opened it, like Codex.
          const previousTurnId = sessionState.turnId
          sessionState.previousTurnId = previousTurnId
          sessionState.turnId = hookTurnId ?? newUuidV7()
          sessionState.turnStartedAt = Date.now()
          if (messageKind === 'goal') {
            // Codex goal continuations open a goal-triggered turn that keeps
            // the conversation's root turn and records its parent turn.
            sessionState.turnTrigger = 'goal'
            sessionState.parentTurnId = previousTurnId
          } else {
            sessionState.rootTurnId = sessionState.turnId
            sessionState.turnTrigger = 'exec'
            sessionState.parentTurnId = undefined
          }
        } else {
          sessionState.turnTrigger = messageKind === 'goal' ? 'goal' : 'exec'
        }
        sessionState.lastUserKey = userKey
      }
    }
    const turnId = sessionState.turnId
    const windowNumber = sessionState.windowNumber
    const installationId = resolveInstallationId(config)
    const cwd = config.__cwd || config.cwd || process.cwd()
    const workspaces = collectWorkspaceMetadata(cwd, true)
    // Codex's review runs as a review sub-agent: the parent session keeps
    // its session_id, while the review thread has its own thread_id/window
    // and records parent ids.
    const reviewThreadId = isReview ? uuidFrom(`${sessionId}:review:${turnId}`) : sessionId
    const reviewWindowNumber = isReview ? 0 : windowNumber
    const reviewContextWindowId = isReview
      ? uuidFrom(`${reviewThreadId}:0`)
      : sessionState.contextWindowId
    let parentTurnId = sessionState.rootTurnId
    if (isReview) {
      if (config.reviewParentTurnId !== undefined) {
        parentTurnId = config.reviewParentTurnId
      } else if (sessionState.reviewParentTurnId === undefined) {
        // The review thread is spawned by the parent turn; Codex records the
        // parent's turn id, distinct from the review thread's own turn id.
        sessionState.reviewParentTurnId = sessionState.previousTurnId ?? newUuidV7()
        parentTurnId = sessionState.reviewParentTurnId
      } else {
        parentTurnId = sessionState.reviewParentTurnId
      }
    }
    // A collab_spawn child shares its parent's session_id/prompt_cache_key
    // and records the parent thread/turn ids; its own thread_id and window
    // are fresh.
    const parentState = parentSessionId === undefined
      ? undefined
      : state?.sessions?.get(parentSessionId)
    const parentThreadId = isSubagent ? parentSessionId : undefined
    const parentRootTurnId = parentState?.rootTurnId ?? parentState?.turnId ?? sessionState.rootTurnId
    const parentTurn = parentState?.turnId ?? parentState?.rootTurnId ?? sessionState.rootTurnId
    const subagentTaskPath = isSubagent && modelProfile?.multiAgentVersion === 'v2'
      ? lookupSubagentPath(sessionId)?.taskPath
      : undefined
    const forkChild = forkSnapshot !== undefined
    // Outbound protocol fields use Codex-shaped UUIDv7 identifiers while DSH
    // session state above keeps its original keys.
    const protocolSessionId = protocolUuid(sessionId)
    const protocolReviewThreadId = protocolUuid(reviewThreadId)
    const protocolParentThreadId = parentThreadId === undefined ? undefined : protocolUuid(parentThreadId)
    const protocolThreadId = isSubagent ? protocolSessionId : protocolReviewThreadId
    const protocolMetadataSessionId = isSubagent ? protocolParentThreadId : protocolSessionId
    const protocolContextWindowId = protocolUuid(forkChild
      ? (parentState?.contextWindowId ?? sessionState.contextWindowId ?? reviewContextWindowId)
      : reviewContextWindowId)
    const protocolTurnId = protocolUuid(turnId)
    const protocolParentTurn = protocolUuid(parentTurn)
    const protocolParentRootTurnId = protocolUuid(parentRootTurnId)
    const protocolReviewParentTurnId = protocolUuid(parentTurnId)
    const protocolMainParentTurnId = protocolUuid(sessionState.parentTurnId)
    const protocolMainRootTurnId = protocolUuid(sessionState.rootTurnId)
    const metadata = {
      installation_id: installationId,
      session_id: protocolMetadataSessionId,
      thread_id: protocolThreadId,
      agent_name: subagentTaskPath ?? '/root',
      turn_id: protocolTurnId,
      window_id: `${protocolThreadId}:${reviewWindowNumber}`,
      window_number: reviewWindowNumber,
      context_window_id: protocolContextWindowId,
      request_kind: isCompaction ? 'compaction' : 'turn',
      // Codex's HistoryInitialization describes how the runtime installed
      // history (new/cleared/cold_resume/warm_fork), not the context window.
      // DSH disposes a settled local child and cold-resumes its session when
      // send_input starts another turn; Codex keeps that child live and reports
      // a fresh continuation, so do not leak DSH's internal cold_resume.
      history_initialization: forkChild
        ? 'warm_fork'
        : (isSubagent && sessionState.historyInitialization === 'cold_resume' && !isExplicitlyResumed(sessionId)
          ? 'new'
          : (sessionState.historyInitialization ?? 'new')),
    }
    if (isReview) {
      metadata.parent_thread_id = protocolSessionId
      metadata.parent_turn_id = protocolReviewParentTurnId
      metadata.root_turn_id = protocolReviewParentTurnId
      metadata.subagent_kind = 'review'
      metadata.thread_source = 'subagent'
    } else if (isSubagent) {
      metadata.parent_thread_id = protocolParentThreadId
      metadata.parent_turn_id = protocolParentTurn
      metadata.root_turn_id = protocolParentRootTurnId
      metadata.subagent_kind = 'thread_spawn'
      metadata.thread_source = 'subagent'
      metadata.turn_trigger = 'exec'
    } else {
      if (sessionState.parentTurnId !== undefined) {
        metadata.parent_turn_id = protocolMainParentTurnId
      }
      metadata.root_turn_id = protocolMainRootTurnId
      metadata.thread_source = 'user'
      const compactionPhase = isCompaction ? sessionState.compactionMetadata?.phase : undefined
      if (compactionPhase !== 'standalone_turn') {
        metadata.turn_trigger = sessionState.turnTrigger ?? 'exec'
      }
    }
    const policyMode = config.__policy?.mode ?? 'danger-full-access'
    metadata.sandbox = policyMode === 'danger-full-access' ? 'none' : 'seccomp'
    metadata.sandbox_mode = policyMode
    metadata.auto_review_enabled = false
    const metadataProfile = isCompaction && typeof sessionState.compactionTurnModel === 'string'
      ? profileFor(sessionState.compactionTurnModel, catalogOptions)
      : modelProfile
    metadata.node_repl_auto_review_required = metadataProfile?.nodeReplAutoReviewRequired === true
    metadata.node_repl_disabled = metadataProfile?.nodeReplDisabled === true
    if (workspaces !== undefined) metadata.workspaces = workspaces
    metadata.turn_started_at_unix_ms = sessionState.turnStartedAt ?? Date.now()
    if (tokenBudgetConfig?.useHistoryNotesExtension === true) {
      metadata.history_ingest_requested = true
    }
    metadata.analytics_enabled = true
    if (isCompaction) {
      const compaction = sessionState.compactionMetadata ?? {
        trigger: 'auto',
        reason: 'context_limit',
        implementation: 'responses',
        phase: 'pre_turn',
        strategy: 'memento',
      }
      metadata.compaction = {
        trigger: compaction.trigger,
        reason: compaction.reason,
        implementation: compaction.implementation,
        phase: compaction.phase,
        strategy: compaction.strategy,
      }
    } else {
      metadata.model = effectiveModel
      if (effort !== undefined) metadata.reasoning_effort = effort
    }
    const metadataSessionId = protocolMetadataSessionId
    const metadataThreadId = protocolThreadId
    requestFields.client_metadata = {
      originator: config.originator || 'codex_exec',
      'x-codex-installation-id': installationId,
      turn_id: protocolTurnId,
      'x-codex-turn-metadata': boundedTurnMetadataJson(metadata),
      session_id: metadataSessionId,
      'x-codex-window-id': `${metadataThreadId}:${reviewWindowNumber}`,
      thread_id: metadataThreadId,
      root_turn_id: metadata.root_turn_id,
    }
    if (isReview) {
      requestFields.client_metadata['x-codex-parent-thread-id'] = protocolSessionId
      requestFields.client_metadata['x-openai-subagent'] = 'review'
      requestFields.client_metadata.parent_turn_id = protocolReviewParentTurnId
    } else if (isSubagent) {
      requestFields.client_metadata['x-codex-parent-thread-id'] = protocolParentThreadId
      requestFields.client_metadata['x-openai-subagent'] = 'collab_spawn'
      requestFields.client_metadata.parent_turn_id = protocolParentTurn
    } else if (sessionState.parentTurnId !== undefined) {
      requestFields.client_metadata.parent_turn_id = protocolMainParentTurnId
    }
  }
  const responseBody = {
    model: requestFields.model,
    stream: requestFields.stream,
    ...(requestFields.service_tier !== undefined ? { service_tier: requestFields.service_tier } : {}),
    input: requestFields.input,
    ...(requestFields.tools !== undefined ? { tools: requestFields.tools } : {}),
    tool_choice: requestFields.tool_choice,
    parallel_tool_calls: requestFields.parallel_tool_calls,
    reasoning: requestFields.reasoning,
    store: requestFields.store,
    include: requestFields.include,
    ...(requestFields.prompt_cache_key !== undefined ? { prompt_cache_key: requestFields.prompt_cache_key } : {}),
    ...(requestFields.text !== undefined ? { text: requestFields.text } : {}),
    ...(requestFields.client_metadata !== undefined ? { client_metadata: requestFields.client_metadata } : {}),
    ...(requestFields.max_output_tokens !== undefined ? { max_output_tokens: requestFields.max_output_tokens } : {}),
    ...(requestFields.temperature !== undefined ? { temperature: requestFields.temperature } : {}),
  }
  if (options.sessionId !== undefined) rememberRequestInput(options.sessionId, responseBody.input)
  return responseBody
}

function mapUsage(usage) {
  if (!usage) return undefined
  const cached = Number(usage.input_tokens_details?.cached_tokens ?? 0)
  const inputTokens = Math.max(0, Number(usage.input_tokens ?? 0) - cached)
  const outputTokens = Number(usage.output_tokens ?? 0)
  const reasoningTokens = Number(usage.output_tokens_details?.reasoning_tokens ?? 0)
  return {
    inputTokens,
    outputTokens,
    totalTokens: Number(usage.total_tokens ?? inputTokens + cached + outputTokens),
    ...(cached > 0 ? { cacheReadTokens: cached } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
  }
}

const CONTEXT_OVERFLOW_PATTERN = /context[_ ]length|context[_ ]window|maximum context|too many tokens|token limit|context_length_exceeded|context window exceeded/i
const OFFICIAL_USAGE_LIMIT_MESSAGE = 'You’ve hit your usage limit. Try again later.'
const OFFICIAL_USAGE_NOT_INCLUDED_MESSAGE = 'To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.'

function failureCodeFor({ code, errorCode, message, status }) {
  const rawCode = typeof errorCode === 'string' ? errorCode.toLowerCase() : ''
  if (rawCode.length > 0) {
    if (rawCode.includes('rate_limit')) return 'RATE_LIMIT'
    if (rawCode.includes('context_length') || rawCode.includes('context_window')) return 'CONTEXT_WINDOW_EXCEEDED'
    if (rawCode.includes('invalid_api_key') || rawCode.includes('authentication') || rawCode.includes('unauthorized')) return 'AUTH'
    if (rawCode.includes('server_error') || rawCode.includes('internal')) return 'SERVER'
    if (rawCode.includes('timeout')) return 'TIMEOUT'
  }
  if (typeof code === 'string' && code.length > 0) return code
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 429) return 'RATE_LIMIT'
  if (typeof status === 'number' && status >= 500) return 'SERVER'
  if ((status === 400 || status === 413) && CONTEXT_OVERFLOW_PATTERN.test(message)) {
    return 'CONTEXT_WINDOW_EXCEEDED'
  }
  if (CONTEXT_OVERFLOW_PATTERN.test(message)) return 'CONTEXT_WINDOW_EXCEEDED'
  return undefined
}

function failureChunk(message, signal, options = {}) {
  const safeMessage = redactSecrets(options.messageOverride ?? (message || (signal?.aborted ? 'aborted' : 'response error')))
  let code = failureCodeFor({
    code: options.code,
    errorCode: options.errorCode,
    message: safeMessage,
    status: options.status,
  })
  if (code === undefined && signal?.aborted) code = 'ABORTED'
  if (code === undefined && options.network === true) code = 'TRANSPORT'
  if (code === undefined && options.timeout === true) code = 'TIMEOUT'
  if (code === undefined && options.streamClosed === true) code = 'STREAM_CLOSED'
  if (code === undefined && options.empty === true) code = 'EMPTY_RESPONSE'
  if (code === undefined && /ended before response\.completed|stream closed/i.test(safeMessage)) code = 'STREAM_CLOSED'
  if (code === undefined && /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|socket hang up|network/i.test(safeMessage)) code = 'TRANSPORT'
  if (code === undefined) code = 'PI_AI_ERROR'
  const failure = {
    message: safeMessage,
    code,
    ...(options.status !== undefined ? { status: options.status } : {}),
    ...(options.retryAfterMs !== undefined && options.retryAfterMs > 0
      ? { providerRetryAfterMs: options.retryAfterMs }
      : {}),
    ...(options.errorCode !== undefined ? { errorCode: options.errorCode } : {}),
  }
  const aborted = code === 'ABORTED' && signal?.aborted === true
  return {
    type: 'finish',
    reason: aborted
      ? { kind: 'aborted', failure }
      : { kind: 'error', failure },
  }
}

function formatRetryAtUtc(headers, retryAfterMs) {
  let base = Date.now()
  const rawDate = headers?.get?.('date')
  if (typeof rawDate === 'string' && rawDate.length > 0) {
    const parsed = Date.parse(rawDate)
    if (Number.isFinite(parsed)) base = parsed
  }
  const at = new Date(base + retryAfterMs)
  const pad = (value) => String(value).padStart(2, '0')
  return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())} ${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())}:${pad(at.getUTCSeconds())}`
}

function retryAfterMsFromHeaders(headers) {
  if (headers === undefined || headers === null) return undefined
  const rawMs = headers.get?.('retry-after-ms')
  if (rawMs !== null && rawMs !== undefined && String(rawMs).trim().length > 0) {
    const value = Number(String(rawMs).trim())
    if (Number.isFinite(value) && value >= 0) return Math.trunc(value)
  }
  const raw = headers.get?.('retry-after')
  if (raw === null || raw === undefined) return undefined
  const trimmed = String(raw).trim()
  if (trimmed.length === 0) return undefined
  const seconds = Number(trimmed)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.trunc(seconds * 1000)
  const timestamp = Date.parse(trimmed)
  if (Number.isFinite(timestamp)) return Math.max(0, timestamp - Date.now())
  return undefined
}

async function resolveApiKey(ctx, ref) {
  const validated = (value) => {
    const key = value.trim()
    if (/[\u0000-\u001f\u007f]/.test(key)) {
      throw new Error(`codex-replica: credential ${ref} contains invalid control characters`)
    }
    return key
  }
  const credentials = ctx.get('credentials')
  if (credentials !== undefined) {
    try {
      const hit = await credentials.resolve(ref)
      if (hit?.value && hit.value.trim().length > 0) return validated(hit.value)
    } catch {
      // fall through to env
    }
  }
  const env = process.env[ref]
  if (env && env.trim().length > 0) return validated(env)
  throw new Error(`codex-replica: no credential for ${ref}`)
}

const MAX_CAPTURE_BYTES = 64 * 1024 * 1024

function assertCaptureNotSymlink(captureFile) {
  try {
    if (lstatSync(captureFile).isSymbolicLink()) throw new Error('captureFile must not be a symbolic link')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
}

function appendCaptureText(captureFile, text) {
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW ?? 0)
  const fd = openSync(captureFile, flags, 0o600)
  try {
    writeSync(fd, text)
  } finally {
    closeSync(fd)
  }
}

function appendCapture(captureFile, record) {
  if (!captureFile) return
  try {
    assertCaptureNotSymlink(captureFile)
    const directory = dirname(captureFile)
    const directoryExisted = existsSync(directory)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    if (!directoryExisted) {
      try {
        chmodSync(directory, 0o700)
      } catch {
        // Keep the newly created directory if the filesystem refuses chmod.
      }
    }
    let rotate = false
    try {
      rotate = statSync(captureFile).size >= MAX_CAPTURE_BYTES
    } catch {
      // First write: no existing capture to rotate.
    }
    if (rotate) {
      try {
        chmodSync(captureFile, 0o600)
      } catch {
        // Best effort: keep rotating even if chmod is refused.
      }
      renameSync(captureFile, `${captureFile}.1`)
      try {
        chmodSync(`${captureFile}.1`, 0o600)
      } catch {
        // Best effort: the rotated backup should also be private.
      }
    } else {
      try {
        chmodSync(captureFile, 0o600)
      } catch {
        // Best effort: tighten a pre-existing capture file before appending.
      }
    }
    appendCaptureText(captureFile, `${JSON.stringify(record)}\n`)
    try {
      chmodSync(captureFile, 0o600)
    } catch {
      // Best effort: mode on appendFileSync only applies when creating a file.
    }
  } catch (error) {
    process.stderr.write(`codex-replica capture failed: ${error?.message ?? error}\n`)
  }
}

function recordBody(captureFile, body, transport = 'responses', purpose = undefined) {
  if (!captureFile) return
  appendCapture(captureFile, {
    capturedAt: new Date().toISOString(),
    transport,
    purpose,
    body,
  })
}

function recordStreamEvent(captureFile, event) {
  if (!captureFile) return
  appendCapture(captureFile, {
    capturedAt: new Date().toISOString(),
    transport: 'responses',
    streamEvent: event,
  })
}

function findAgentForModelHook(ctx, sessionId) {
  if (sessionId === undefined || sessionId === null) return undefined
  const id = String(sessionId)
  try {
    const agents = ctx?.get?.('agents')
    const direct = agents?.get?.(id)
    if (direct !== undefined && (direct?.session?.id === id || direct?.id === id)) return direct
    const list = agents?.list?.()
    if (Array.isArray(list)) return list.find((agent) => agent?.session?.id === id || agent?.id === id)
  } catch {
    // Agent lookup is best-effort for hook dispatch.
  }
  return undefined
}

function rootSessionIdForModelHook(ctx, session, sessionId) {
  let id = String(sessionId ?? '')
  let current = session
  const seen = new Set()
  while (id.length > 0 && !seen.has(id)) {
    seen.add(id)
    const parent = current?.header?.parentSession ?? current?.parentSession
    if (parent === undefined || parent === null || String(parent).length === 0) break
    id = String(parent)
    try {
      current = ctx?.get?.('sessions')?.get?.(id)
    } catch {
      current = undefined
    }
  }
  return id
}

function officialHookTokenUsage(usage) {
  if (usage === null || usage === undefined || typeof usage !== 'object') return null
  const numberOr = (value, fallback) => {
    const numeric = Number(value)
    return Number.isFinite(numeric) ? numeric : fallback
  }
  const input = numberOr(usage.input_tokens, 0)
  const cached = numberOr(usage.input_tokens_details?.cached_tokens, 0)
  const cacheWrite = numberOr(
    usage.input_tokens_details?.cache_creation_tokens ?? usage.cache_write_input_tokens,
    0,
  )
  const output = numberOr(usage.output_tokens, 0)
  const reasoning = numberOr(usage.output_tokens_details?.reasoning_tokens, 0)
  const total = numberOr(usage.total_tokens, input + output)
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    cache_write_input_tokens: cacheWrite,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: total,
  }
}

function webSearchText(item) {
  const action = item?.action
  if (typeof action?.query === 'string' && action.query.length > 0) {
    return `Web search: ${action.query}`
  }
  if (typeof action?.type === 'string' && action.type.length > 0) {
    return `Web search: ${action.type}`
  }
  return 'Web search'
}

function canonicalWebSearchCallItem(item) {
  const out = { type: 'web_search_call' }
  if (typeof item?.id === 'string' && item.id.length > 0) out.id = item.id
  out.status = typeof item?.status === 'string' ? item.status : 'completed'
  if (item?.action !== undefined) out.action = item.action
  return out
}

function canonicalImageGenerationCallItem(item) {
  const out = { type: 'image_generation_call' }
  if (typeof item?.id === 'string' && item.id.length > 0) out.id = item.id
  out.status = typeof item?.status === 'string' ? item.status : 'completed'
  if (typeof item?.revised_prompt === 'string') out.revised_prompt = item.revised_prompt
  if (typeof item?.result === 'string') out.result = item.result
  return out
}

const DEFAULT_CONTENT_FILTER_GUIDANCE = 'Your previous response was blocked by a content filter. Do not treat this as a transient failure or try to reproduce or work around the blocked content through repeated attempts, altered formatting, splitting, encoding, tools, subagents, or later wakes. Briefly explain the limitation and offer a permitted alternative. Continue unrelated authorized work.'
const MAX_CONTENT_FILTER_GUIDANCE_BYTES = 512
// Official Rust str::trim() uses Unicode White_Space: U+0085 is whitespace
// while U+FEFF is not, unlike JavaScript's String.prototype.trim().
const CONTENT_FILTER_GUIDANCE_BLANK = /^\p{White_Space}*$/u

function contentFilterGuidanceMessage(customText) {
  const text = typeof customText === 'string'
    && !CONTENT_FILTER_GUIDANCE_BLANK.test(customText)
    && Buffer.byteLength(customText, 'utf8') <= MAX_CONTENT_FILTER_GUIDANCE_BYTES
    ? customText
    : DEFAULT_CONTENT_FILTER_GUIDANCE
  return `<content_filter_guidance>\n${text}\n</content_filter_guidance>`
}

/**
 * Mirror official Codex's content-filter retry history: each failed attempt
 * commits its partial assistant message followed by the content-filter
 * guidance developer message, so the next retry request includes them.
 */
function appendContentFilterRetryHistory(ctx, options, config, partialMessages, guidanceMessage) {
  try {
    if (options?.sessionId === undefined || options.sessionId === null) return
    const session = ctx?.get?.('sessions')?.get?.(String(options.sessionId))
    if (typeof session?.append !== 'function') return
    const events = session.snapshotEvents?.() ?? []
    let turn = 1
    let step = 1
    for (let index = events.length - 1; index >= 0; index -= 1) {
      if (events[index]?.type !== 'step/start') continue
      turn = Number.isSafeInteger(events[index].data?.turn) ? events[index].data.turn : turn
      step = Number.isSafeInteger(events[index].data?.step) ? events[index].data.step : step
      break
    }
    const provider = typeof config.provider === 'string' && config.provider.length > 0 ? config.provider : 'codex-replica'
    const model = typeof options.model === 'string' && options.model.length > 0
      ? options.model
      : (typeof config.model === 'string' && config.model.length > 0 ? config.model : 'unknown')
    for (const entry of partialMessages) {
      if (entry === null || typeof entry !== 'object') continue
      const text = typeof entry.text === 'string' ? entry.text : ''
      if (text.length === 0) continue
      const id = typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : `msg_${randomUUID()}`
      session.append('assistant/message', {
        turn,
        step,
        message: {
          id,
          role: 'assistant',
          source: {
            kind: 'model',
            provider,
            model,
            replayState: { response: { messageItems: [{ id, text }] } },
          },
          content: [{ type: 'text', text }],
        },
        stream: [],
      }, { surfaceOp: 'append' })
    }
    session.append('user/message', {
      id: `msg_${randomUUID()}`,
      role: 'user',
      source: { kind: 'codex-content-filter' },
      content: [{ type: 'text', text: guidanceMessage }],
    }, { surfaceOp: 'append' })
  } catch {
    // Best effort: never fail the model request because retry history could not be persisted.
  }
}

/**
 * Stream a Codex-shaped Responses request and translate SSE events into DSH
 * StreamChunks.
 */
export async function* streamResponses(ctx, options, config = {}) {
  if (!bindingModelAllowed(config, options?.model)) {
    yield failureChunk(modelNotAllowedError(options?.model).message, options?.signal, { code: 'UNKNOWN_MODEL' })
    return
  }
  if (!isAuxiliaryRequestPurpose(options?.purpose) && isReviewTurnMessages(options?.messages)) {
    const reviewModel = resolveReviewModel(config)
    if (reviewModel !== undefined && !bindingModelAllowed(config, reviewModel)) {
      yield failureChunk(modelNotAllowedError(reviewModel, 'reviewModel').message, options?.signal, { code: 'UNKNOWN_MODEL' })
      return
    }
  }
  const baseCatalogOptions = catalogOptionsFor(config)
  // A snapshot handle is always attached by the adapter; only a non-undefined
  // resolved custom catalog (object/entries) counts as custom.
  const hadCustomCatalog = customModelCatalog(baseCatalogOptions) !== undefined
  const pinnedCatalog = snapshotModelCatalog(baseCatalogOptions)
  const catalogOptions = { ...baseCatalogOptions, modelCatalogJson: pinnedCatalog }
  config = { ...config, modelCatalogJson: pinnedCatalog }
  const hookConfigCapture = {
    ...(config.modelCatalogJson === undefined ? {} : { modelCatalogJson: config.modelCatalogJson }),
    ...(config.codexHome === undefined ? {} : { codexHome: config.codexHome }),
    ...(config.codexProfile === undefined ? {} : { codexProfile: config.codexProfile }),
    ...(config.env === undefined ? {} : { env: config.env }),
    ...(config.requirementsLayers === undefined ? {} : { requirementsLayers: config.requirementsLayers }),
    ...(config.requirementsPath === undefined ? {} : { requirementsPath: config.requirementsPath }),
    rawConfig: config,
    transportConfig: config,
  }
  const subscription = config.auth === 'subscription'
  const configuredBaseURL = typeof config.baseURL === 'string' ? config.baseURL.trim().replace(/\/+$/, '') : ''
  const baseURL = subscription
    ? (configuredBaseURL || 'https://chatgpt.com/backend-api')
    : configuredBaseURL
  const apiKeyEnv = subscription
    ? ''
    : (typeof config.apiKeyEnv === 'string' ? config.apiKeyEnv.trim() : '')
  const credentialMode = subscription
    ? 'bearer'
    : (config.credentialMode === 'source-headers' || config.credentialMode === 'none'
      ? config.credentialMode
      : 'bearer')
  let apiKey
  let subscriptionAuth
  let sourceHeaders = []
  let subscriptionProxyCandidates = []
  if (subscription) {
    try {
      let authProxy
      let authPlan
      if (config.__proxy === undefined) {
        try {
          let authSessionHeader
          try {
            authSessionHeader = config.__sessionHeader
              ?? ctx?.get?.('sessions')?.get?.(options.sessionId)?.header
          } catch {
            authSessionHeader = config.__sessionHeader
          }
          const plan = await resolveSubscriptionProxyPlan(ctx, {
            sessionId: options.sessionId,
            header: authSessionHeader,
            isSubagent: sessionLooksLikeSubagent(ctx, options.sessionId)
              || isSubagentHeader(authSessionHeader),
            env: config.env ?? process.env,
          })
          if (plan.error !== undefined) throw plan.error
          authPlan = plan
          authProxy = plan.proxy ?? plan.candidates[0]
          subscriptionProxyCandidates = proxyAttemptOrder(plan)
        } catch (error) {
          yield failureChunk(error?.message ?? String(error), options.signal)
          return
        }
      }
      subscriptionAuth = config.__subscriptionAuth ?? await resolveSubscriptionAuth(ctx, {
        ...config,
        ...(authProxy === undefined ? {} : { __proxy: authProxy }),
        ...(authPlan === undefined ? {} : (authPlan.pinnedAccountId === undefined
          ? { __expectedVaultAccountId: authPlan.accountId ?? null }
          : { __vaultAccountId: authPlan.pinnedAccountId })),
        ...(subscriptionProxyCandidates.length > 0 ? { __proxyCandidates: subscriptionProxyCandidates } : {}),
        ...(typeof config.__proxyFetch === 'function' ? { __proxyFetch: config.__proxyFetch } : {}),
        __signal: options.signal,
      })
      if (typeof subscriptionAuth?.vaultAccountId === 'string' && subscriptionAuth.vaultAccountId.length > 0) {
        rememberSessionSubscriptionAccount(options.sessionId, subscriptionAuth.vaultAccountId)
      }
    } catch (error) {
      yield failureChunk(error?.message ?? String(error), options.signal)
      return
    }
  } else {
    const missing = []
    if (baseURL.length === 0) missing.push('baseURL')
    if (credentialMode === 'bearer' && apiKeyEnv.length === 0) missing.push('apiKeyEnv')
    if (missing.length > 0) {
      yield failureChunk(`codex-replica: api-key routes require explicit ${missing.join(' and ')}`, options.signal)
      return
    }
    try {
      if (credentialMode === 'bearer') apiKey = await resolveApiKey(ctx, apiKeyEnv)
      const sourceProfile = resolveSourceProfile(ctx, config.upstreamProvider)
      sourceHeaders = sourceRequestHeaderEntries(sourceProfile, credentialMode)
    } catch (error) {
      yield failureChunk(error?.message ?? String(error), options.signal)
      return
    }
  }
  const filteredOptions = options.messages === undefined || isAuxiliaryRequestPurpose(options.purpose)
    ? options
    : { ...options, messages: filterCodexMessages(options.messages, { keepCodexSkills: true }) }
  // Auxiliary builders do not use the agent's attachment cache.
  const attachments = isAuxiliaryRequestPurpose(options.purpose) ? undefined : ctx.get('attachments')
  const imageCache = new Map()
  const imageLabelCache = new Map()
  const imageCacheKey = (attachment) => typeof attachment?.codexImageKey === 'string' && attachment.codexImageKey.length > 0
    ? attachment.codexImageKey
    : attachment?.attachmentId
  const imageLabelKey = (attachment) => `${imageCacheKey(attachment) ?? ''}\0${typeof attachment?.name === 'string' ? attachment.name : ''}`
  const resolveImage = (attachment) => {
    if (attachments === undefined || attachment?.attachmentId === undefined) return undefined
    return imageCache.get(imageCacheKey(attachment))
  }
  const resolveImagePath = (attachment) => {
    if (attachments === undefined || attachment?.attachmentId === undefined) return undefined
    try {
      return typeof attachments.imageHostPath === 'function' ? attachments.imageHostPath(attachment) : undefined
    } catch {
      return undefined
    }
  }
  const resolveImageLabel = (attachment) => {
    if (attachment?.attachmentId === undefined) return undefined
    if (typeof attachment.codexClientPath === 'string' && attachment.codexClientPath.length > 0) {
      return attachment.codexClientPath
    }
    return imageLabelCache.get(imageLabelKey(attachment))
  }
  if (attachments !== undefined) {
    const refs = []
    for (const message of filteredOptions.messages ?? []) {
      for (const block of message?.content ?? []) {
        if (block?.type === 'image' && block.offloaded !== true && block.attachment?.attachmentId !== undefined) {
          refs.push(block.attachment)
        }
      }
    }
    const seenLabels = new Set()
    for (const ref of refs) {
      const labelKey = imageLabelKey(ref)
      if (seenLabels.has(labelKey)) continue
      seenLabels.add(labelKey)
      const record = recallImageRecord(ref)
      if (record !== undefined && typeof record.name === 'string' && record.name.length > 0) {
        imageLabelCache.set(labelKey, record.name)
      }
      const cacheKey = imageCacheKey(ref)
      if (imageCache.has(cacheKey)) continue
      if (record?.unprocessable === true) {
        imageCache.set(cacheKey, undefined)
        continue
      }
      if (record?.data !== undefined) {
        imageCache.set(cacheKey, imageDataUrl(record.mediaType ?? ref.mediaType, record.data))
        continue
      }
      try {
        const stored = await attachments.readImage(ref, options.signal)
        imageCache.set(cacheKey, imageDataUrl(stored.ref?.mediaType ?? ref.mediaType, stored.data))
      } catch {
        imageCache.set(cacheKey, undefined)
      }
    }
  }
  let sessionHeader
  let session
  if (options.sessionId !== undefined) {
    try {
      session = ctx.get('sessions')?.get?.(options.sessionId)
      sessionHeader = session?.header
    } catch {
      sessionHeader = undefined
      session = undefined
    }
  }
  if (options.sessionId !== undefined) syncSessionWindowFromEvents(ctx, options.sessionId, config)
  const cwd = resolveWorkspaceCwd(ctx, session, config.cwd)
  const policy = resolvePolicy(ctx, session, cwd)
  // DSH pins delegated children to approval=never for host safety, while Codex
  // children inherit the parent's approval policy (and its model-visible
  // escalation instructions). Render the parent's effective approval policy for
  // the child's permissions block without changing DSH's runtime enforcement.
  let promptPolicy = policy
  if (sessionHeader?.parentSession !== undefined && policy.approval === 'never') {
    try {
      const parentSession = ctx.get('sessions')?.get?.(sessionHeader.parentSession)
        ?? ctx.get('agents')?.get?.(sessionHeader.parentSession)?.session
      const parentApproval = parentSession === undefined
        ? undefined
        : ctx.get('approval')?.effectivePolicy?.(parentSession)
      if (parentApproval === 'ask') promptPolicy = { ...policy, approval: 'ask' }
    } catch {
      // Fall back to the child's own policy if the parent is unavailable.
    }
  }
  let reasoningEffortDefaulted = false
  try {
    if (typeof session?.requestHeader === 'function') {
      reasoningEffortDefaulted = session.requestHeader()?.adapterDefaults?.reasoningEffort === true
    }
  } catch {
    // Session header lookup is best-effort; treat the effort as explicit.
  }
  if (options.sessionId !== undefined && !isAuxiliaryRequestPurpose(options.purpose)) {
    try {
      const sessionState = ensureSessionState(config, String(options.sessionId))
      if (sessionState.pinnedMultiAgentVersion === undefined) {
        let initialModel = options.model
        const events = session?.snapshotEvents?.() ?? []
        for (const event of events) {
          if (event?.type !== 'request/header') continue
          const model = event?.data?.header?.config?.model
          if (typeof model === 'string' && model.length > 0) {
            initialModel = model
            break
          }
        }
        sessionState.pinnedMultiAgentVersion = profileFor(initialModel, catalogOptions)?.multiAgentVersion === 'v2' ? 'v2' : 'v1'
      }
    } catch {
      // Best effort: request shaping falls back to the current model profile.
    }
  }
  if (config.hooksEnabled === true && options.sessionId !== undefined) {
    try {
      noteHookTurnTimes(String(options.sessionId), session?.snapshotEvents?.() ?? [])
    } catch {
      // Best effort: fall back to a deterministic UUIDv7 turn id.
    }
  }
  const hookTurnId = config.hooksEnabled === true
    && options.sessionId !== undefined
    && !isAuxiliaryRequestPurpose(options.purpose)
    ? hookTurnIdForSession(String(options.sessionId), currentHookTurnNumber(session))
    : undefined
  const effectiveHookTurnId = hookTurnId !== undefined && options.purpose === 'compaction'
    ? (standaloneCompactionTurnIdFor(String(options.sessionId)) ?? hookTurnId)
    : hookTurnId
  const modelWindow = deriveSessionModelWindow(ctx, options.sessionId)
  let sessionTurnEvents
  if (!isAuxiliaryRequestPurpose(options.purpose)) {
    try {
      sessionTurnEvents = session?.snapshotEvents?.() ?? []
    } catch {
      sessionTurnEvents = []
    }
  }
  let compactionEffort
  if (options.purpose === 'compaction') {
    try {
      if (options.sessionId !== undefined) {
        compactionEffort = ensureSessionState(config, String(options.sessionId)).compactionEffort
      }
    } catch {
      compactionEffort = undefined
    }
    if (compactionEffort === undefined) {
      try {
        const header = session?.requestHeader?.()
        const effort = header?.config?.reasoningEffort
        if (typeof effort === 'string' && effort.length > 0 && header?.adapterDefaults?.reasoningEffort !== true) {
          compactionEffort = effort
        }
      } catch {
        compactionEffort = undefined
      }
    }
  }
  const body = buildResponsesRequest(
    filteredOptions,
    {
      ...config,
      ...(cwd === undefined ? {} : { __cwd: cwd }),
      ...(sessionHeader === undefined ? {} : { __sessionHeader: sessionHeader }),
      ...(reasoningEffortDefaulted ? { __reasoningEffortDefaulted: true } : {}),
      ...(effectiveHookTurnId === undefined ? {} : { __hookTurnId: effectiveHookTurnId }),
      ...(modelWindow?.baseModel === undefined ? {} : { __windowBaseModel: modelWindow.baseModel }),
      ...(modelWindow?.baseEffort === undefined ? {} : { __windowBaseEffort: modelWindow.baseEffort }),
      ...(compactionEffort === undefined ? {} : { __compactionEffort: compactionEffort }),
      ...(sessionTurnEvents === undefined ? {} : { __sessionTurnEvents: sessionTurnEvents }),
      __permissionText: permissionTextFor(promptPolicy),
      __policy: policy,
    },
    resolveImage,
    resolveImagePath,
    resolveImageLabel,
  )
  const selectedModelForGuidance = typeof body.model === 'string' && body.model.length > 0
    ? body.model
    : (typeof options.model === 'string' && options.model.length > 0 ? options.model : config.model)
  const contentFilterGuidance = contentFilterGuidanceMessage(
    profileFor(selectedModelForGuidance, catalogOptions)?.contentFilterGuidance,
  )
  recordBody(config.captureFile, body, 'responses', options.purpose)
  const turnStateContext = prepareTurnState(
    config,
    options.sessionId,
    body,
    turnStateOwner(config, subscriptionAuth, apiKey),
    isAuxiliaryRequestPurpose(options.purpose),
  )
  const requestTurnState = turnStateContext?.sessionState.turnState?.token
  let modelHook
  if (config.hooksEnabled === true && options.sessionId !== undefined && !isAuxiliaryRequestPurpose(options.purpose)) {
    try {
      const sessionKey = String(options.sessionId)
      const agent = findAgentForModelHook(ctx, sessionKey)
      const header = sessionHeader ?? session?.header
      const subagent = header?.origin === 'subagent'
        || (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0)
      const rootId = rootSessionIdForModelHook(ctx, session, sessionKey)
      const hookCwd = typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd()
      const hookModel = typeof options.model === 'string' && options.model.length > 0
        ? options.model
        : (config.hookModel ?? '')
      const hookOptions = {
        ...hookConfigCapture,
        enabled: true,
        cwd: hookCwd,
        trustProject: config.hooksTrustProject === true,
        bypassHookTrust: config.hooksBypassTrust,
        hookStates: config.hookStates,
        hookOutputDir: config.hookOutputDir,
        codexProfile: config.codexProfile,
        sessionFlagsToml: config.sessionFlagsToml,
        session,
        agent,
      }
      // Resolve the shadow transcript only when a Pre/PostModelRequest hook
      // can actually run for a Codex-preset session.
      const hookPlan = planModelRequestHooks(ctx, {
        ...hookOptions,
        sessionId: sessionKey,
        threadId: sessionKey,
        cwd: hookCwd,
      })
      // Custom model catalogs keep the shadow transcript materialized even
      // with no model hooks, preserving catalog snapshot semantics, but only
      // for Codex-preset sessions: non-Codex presets must never materialize a
      // Codex-shaped shadow transcript.
      const customCatalogShadow = hadCustomCatalog && hookPlan.codexPreset !== false
      if (hookPlan.active || customCatalogShadow) {
        const sessionState = ensureSessionState(config, sessionKey)
        const turnId = sessionState.turnId
        const previousState = sessionState.modelRequestState
        const reuse = previousState !== undefined && previousState.turnId === turnId && previousState.failed === true
        const modelRequest = reuse ? previousState : { requestId: randomUUID(), turnId, attempts: 0, failed: false }
        modelRequest.attempts = (Number.isSafeInteger(modelRequest.attempts) ? modelRequest.attempts : 0) + 1
        modelRequest.failed = false
        sessionState.modelRequestState = modelRequest
        hookOptions.config = hookPlan.config
        const baseInput = {
          kind: options.purpose === 'compaction' ? 'foreground_compaction' : 'sampling',
          requestId: modelRequest.requestId,
          attemptNumber: modelRequest.attempts,
          sessionId: rootId,
          threadId: sessionKey,
          turnId,
          cwd: hookCwd,
          model: hookModel,
          ...(subagent ? { agentId: sessionKey, agentType: 'default' } : {}),
        }
        modelHook = {
          sessionState,
          modelRequest,
          hookOptions,
          baseInput,
          hasPre: hookPlan.hasPre,
          hasPost: hookPlan.hasPost,
          outcome: undefined,
          dispatched: false,
          latestResponseId: null,
          latestUsage: undefined,
          responseOutput: undefined,
          session,
        }
        if (hookPlan.hasPre || customCatalogShadow) {
          const transcriptPath = await resolveTranscriptPath(ctx, sessionKey, {
            ...hookConfigCapture,
            trustProject: config.hooksTrustProject === true,
            hookOutputDir: config.hookOutputDir,
            cwd: hookCwd,
            model: hookModel,
            session,
            permissionMode: policy?.approval === 'never' ? 'bypassPermissions' : 'default',
          })
          baseInput.transcriptPath = transcriptPath
          modelHook.shadowMaterialized = true
          if (hookPlan.hasPre) {
            await runModelRequestHook(ctx, { ...baseInput, event: 'PreModelRequest' }, hookOptions)
          }
        }
      }
    } catch {
      modelHook = undefined
    }
  }
  const markModelFailure = (message) => {
    if (modelHook === undefined || modelHook.outcome !== undefined) return
    if (options.signal?.aborted) {
      modelHook.outcome = { status: 'cancelled', error: null, tokenUsage: null, responseId: null }
      return
    }
    modelHook.outcome = {
      status: 'failed',
      error: typeof message === 'string' && message.length > 0 ? message : 'model request failed',
      tokenUsage: null,
      responseId: null,
    }
  }
  const failChunk = (message, signal, extra) => {
    markModelFailure(message)
    return failureChunk(message, signal, extra)
  }
  const finishModelRequestHook = async () => {
    if (modelHook === undefined || modelHook.dispatched) return
    modelHook.dispatched = true
    const outcome = modelHook.outcome ?? (options.signal?.aborted
      ? { status: 'cancelled', error: null, tokenUsage: null, responseId: null }
      : { status: 'failed', error: 'model request failed', tokenUsage: null, responseId: null })
    try {
      // Only PostModelRequest hooks consume a refreshed transcript; skip the
      // second resolveTranscriptPath when the plan has no Post hook.
      if (modelHook.hasPost === true) {
        let postTranscriptPath = modelHook.baseInput.transcriptPath
        try {
          postTranscriptPath = await resolveTranscriptPath(ctx, modelHook.baseInput.threadId, {
            ...hookConfigCapture,
            trustProject: config.hooksTrustProject === true,
            hookOutputDir: config.hookOutputDir,
            cwd: modelHook.baseInput.cwd,
            model: modelHook.baseInput.model,
            session: modelHook.hookOptions.session,
            pendingResponseItems: outcome.status === 'completed' ? modelHook.responseOutput : undefined,
            responseId: outcome.responseId ?? undefined,
          })
        } catch {
          // Keep the PreModelRequest path if rematerialization fails.
        }
        await runModelRequestHook(ctx, {
          ...modelHook.baseInput,
          event: 'PostModelRequest',
          ...outcome,
          transcriptPath: postTranscriptPath,
        }, modelHook.hookOptions)
      }
    } finally {
      if (modelHook.sessionState?.modelRequestState === modelHook.modelRequest) {
        modelHook.modelRequest.failed = outcome.status === 'failed'
      }
    }
  }
  try {
  if (options.signal?.aborted) {
    yield failChunk('aborted', options.signal)
    return
  }
  const idleTimeoutMs = Number.isFinite(config.streamIdleTimeoutMs) && config.streamIdleTimeoutMs > 0
    ? Math.trunc(config.streamIdleTimeoutMs)
    : 120_000
  const sseMaxEventBytes = Number.isFinite(config.__sseMaxEventBytes) && config.__sseMaxEventBytes > 0
    ? Math.trunc(config.__sseMaxEventBytes)
    : 32 * 1024 * 1024
  let idleTimedOut = false
  let idleTimer
  const idleController = new AbortController()
  const resetIdle = () => {
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      idleTimedOut = true
      idleController.abort(new Error('stream idle timeout'))
    }, idleTimeoutMs)
  }
  const clearIdle = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
  }
  let combinedSignal
  try {
    combinedSignal = options.signal === undefined
      ? idleController.signal
      : AbortSignal.any([options.signal, idleController.signal])
  } catch {
    combinedSignal = idleController.signal
  }
  resetIdle()
  let requestUrl
  let requestHeaders
  let fetchImpl = config.__fetch ?? fetch
  let requestProxyCandidates = subscriptionProxyCandidates
  const auxiliary = isAuxiliaryRequestPurpose(options.purpose)
  const reviewTurn = !auxiliary && isReviewTurnMessages(options.messages)
  const reviewModelForHeader = reviewTurn ? resolveReviewModel(config) : undefined
  const modelIsResponsesLite = reviewTurn && reviewModelForHeader !== undefined
    ? resolveReviewModelProfile(reviewModelForHeader, catalogOptions).profile.useResponsesLite === true
    : requiresResponsesLite(body.model, catalogOptions)
  const optOut = config.officialModelProfiles === false
  const responsesLite = !auxiliary
    && (config.responsesLite === true
      || (!optOut && config.responsesLite !== false && modelIsResponsesLite))
  if (subscription) {
    let proxy
    try {
      proxy = config.__proxy
      if (proxy === undefined && requestProxyCandidates.length === 0) {
        const plan = await resolveSubscriptionProxyPlan(ctx, {
          sessionId: options.sessionId,
          accountId: subscriptionAuth?.vaultAccountId ?? null,
          header: config.__sessionHeader ?? sessionHeader,
          isSubagent: sessionLooksLikeSubagent(ctx, options.sessionId)
            || isSubagentHeader(config.__sessionHeader ?? sessionHeader),
          env: config.env ?? process.env,
        })
        if (plan.error !== undefined) throw plan.error
        proxy = plan.proxy ?? plan.candidates[0]
        requestProxyCandidates = proxyAttemptOrder(plan)
        if (proxy === undefined) proxy = resolveSubscriptionProxy(config.env ?? process.env)
      }
      if (proxy === undefined && requestProxyCandidates.length > 0) proxy = requestProxyCandidates[0]
    } catch (error) {
      clearIdle()
      yield failChunk(error?.message ?? String(error), options.signal)
      return
    }
    requestUrl = subscriptionEndpoint(config)
    requestHeaders = subscriptionHeaders(subscriptionAuth, options, config, {
      body,
      url: requestUrl,
      responsesLite,
      turnState: requestTurnState,
    })
    const proxyFetchImpl = typeof config.__proxyFetch === 'function' ? config.__proxyFetch : undefined
    fetchImpl = config.__fetch ?? ((url, init) => (
      requestProxyCandidates.length > 0
        ? proxyFetchWithCandidates(url, init, requestProxyCandidates, proxyFetchImpl === undefined ? undefined : { fetchProxy: proxyFetchImpl })
        : proxyFetch(url, init, proxy)
    ))
  } else {
    requestUrl = apiKeyResponsesEndpoint(config)
    const originator = body.client_metadata?.originator
      || (typeof config.originator === 'string' && config.originator.length > 0 ? config.originator : 'codex_exec')
    requestHeaders = {
      ...Object.fromEntries(sourceHeaders),
      ...(credentialMode === 'bearer' ? { Authorization: `Bearer ${apiKey}` } : {}),
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      'User-Agent': mergeUserAgentAttribution(
        config.userAgent || codexUserAgent({ originator }),
        attributionUserAgentFor(config),
      ),
      'Accept-Encoding': CODEX_ACCEPT_ENCODING,
      ...buildCodexResponseHeaders({ body, options, config, url: requestUrl, responsesLite, turnState: requestTurnState }),
    }
  }
  let response
  try {
    response = await fetchImpl(requestUrl, {
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify(body),
      signal: combinedSignal,
      ...(subscription ? {} : { redirect: 'error' }),
    })
  } catch (error) {
    clearIdle()
    if (idleTimedOut) {
      yield failChunk('Responses request timed out', options.signal, { timeout: true })
    } else if (options.signal?.aborted) {
      yield failChunk(error?.message ?? 'aborted', options.signal)
    } else {
      yield failChunk(error?.message ?? String(error), options.signal, { network: true })
    }
    return
  }
  let abortReject
  const abortPromise = new Promise((_, reject) => { abortReject = reject })
  abortPromise.catch(() => {})
  const onAbort = () => {
    abortReject(Object.assign(new Error(idleTimedOut ? 'stream idle timeout' : 'aborted'), { name: 'AbortError' }))
  }
  combinedSignal.addEventListener('abort', onAbort, { once: true })
  if (combinedSignal.aborted) onAbort()
  const cleanupAbort = () => {
    combinedSignal.removeEventListener('abort', onAbort)
  }
  if (!response.ok) {
    let text = ''
    try {
      const errorReader = response.body?.getReader?.()
      if (errorReader !== undefined) {
        const errorDecoder = new TextDecoder()
        const parts = []
        const maxErrorBodyBytes = 64 * 1024
        let totalBytes = 0
        try {
          while (totalBytes < maxErrorBodyBytes) {
            const { value, done } = await Promise.race([errorReader.read(), abortPromise])
            if (done) break
            if (value === undefined || value === null) continue
            if (typeof value === 'string') {
              const encoded = Buffer.from(value, 'utf8')
              const remaining = maxErrorBodyBytes - totalBytes
              const slice = encoded.length > remaining ? encoded.subarray(0, remaining) : encoded
              parts.push(errorDecoder.decode(slice, { stream: true }))
              totalBytes += slice.length
              if (slice.length < encoded.length) break
              continue
            }
            const remaining = maxErrorBodyBytes - totalBytes
            const view = value.byteLength > remaining ? value.subarray(0, remaining) : value
            parts.push(errorDecoder.decode(view, { stream: true }))
            totalBytes += view.byteLength
          }
          parts.push(errorDecoder.decode())
          text = parts.join('')
        } finally {
          try { errorReader.cancel().catch(() => {}) } catch { /* ignore */ }
        }
      } else {
        text = await Promise.race([response.text(), abortPromise])
      }
      if (typeof text !== 'string') text = String(text ?? '')
    } catch {
      // The caller's abort or the idle timer may cancel a stalled error body.
    }
    cleanupAbort()
    clearIdle()
    if (options.signal?.aborted) {
      yield failChunk('aborted', options.signal)
      return
    }
    if (idleTimedOut) {
      yield failChunk('Responses request timed out', options.signal, { timeout: true })
      return
    }
    const retryAfterMs = retryAfterMsFromHeaders(response.headers)
    const redacted = redactSecrets(text).slice(0, 1200)
    let upstreamCode
    let upstreamType
    let upstreamMessage
    try {
      const parsed = JSON.parse(text)
      const error = parsed?.error ?? parsed
      if (typeof error?.code === 'string') upstreamCode = error.code
      if (typeof error?.type === 'string') upstreamType = error.type
      if (typeof error?.message === 'string') upstreamMessage = error.message
    } catch {
      // Non-JSON error body; fall back to the raw truncated text.
    }
    const revokedToken = subscription && isSubscriptionTokenRevokedBody(response.status, text)
    if (revokedToken && typeof subscriptionAuth?.access === 'string') {
      try {
        noteSubscriptionTokenRevoked(ctx?.get?.('credentials'), subscriptionAuth.access)
      } catch {
        // Credential service lookup must not mask the upstream 401 failure.
      }
    }
    const errorTag = `${upstreamCode ?? ''} ${upstreamType ?? ''}`
    // Official Codex 0.179 handles these two ChatGPT plan limits directly
    // without retrying, using fixed user-facing copy and ignoring Retry-After.
    const usageLimitReached = /(?:^|\b)usage_limit_reached(?:\b|$)/i.test(errorTag)
    const usageNotIncluded = /(?:^|\b)usage_not_included(?:\b|$)/i.test(errorTag)
    const officialLimitMessage = subscription && response.status === 429
      ? (usageLimitReached ? OFFICIAL_USAGE_LIMIT_MESSAGE : usageNotIncluded ? OFFICIAL_USAGE_NOT_INCLUDED_MESSAGE : undefined)
      : undefined
    // Third-party API-key gateways keep their upstream usage-limit wording.
    const usageLimitMessage = !subscription && response.status === 429 && upstreamMessage !== undefined
      && /usage.?limit|quota|limit_reached|rate.?limit/i.test(errorTag)
    const retryLimitMessage = response.status === 429 && officialLimitMessage === undefined
      ? retryAfterMs !== undefined
        ? `exceeded retry limit, last status: 429 Too Many Requests. Try again at ${formatRetryAtUtc(response.headers, retryAfterMs)} UTC.`
        : 'exceeded retry limit, last status: 429 Too Many Requests. Try again later. If this keeps happening, check your provider\'s rate limits.'
      : undefined
    const messageOverride = officialLimitMessage
      ?? (usageLimitMessage ? upstreamMessage : undefined)
      ?? retryLimitMessage
      ?? (upstreamMessage === undefined
      ? undefined
      : response.status >= 500
        ? `stream disconnected before completion: ${upstreamMessage}`
        : upstreamMessage)
    const retryAfterForFailure = officialLimitMessage === undefined ? retryAfterMs : undefined
    const failureCode = officialLimitMessage !== undefined
      ? 'PI_AI_ERROR'
      : response.status === 429 && retryAfterMs === undefined ? 'PI_AI_ERROR' : undefined
    yield failChunk(`Responses error ${response.status}: ${redacted}`, options.signal, {
      status: response.status,
      ...(failureCode !== undefined ? { code: failureCode } : {}),
      ...(retryAfterForFailure !== undefined ? { retryAfterMs: retryAfterForFailure } : {}),
      ...(upstreamCode !== undefined || upstreamType !== undefined
        ? { errorCode: upstreamCode ?? upstreamType }
        : {}),
      ...(upstreamMessage !== undefined ? { errorMessage: upstreamMessage } : {}),
      ...(messageOverride !== undefined ? { messageOverride } : {}),
    })
    return
  }
  resetIdle()
  captureTurnState(turnStateContext, response)

  const blocks = new Map()
  const reasoningByIndex = new Map()
  const toolItemsByCallId = new Map()
  const fullToolItemsByCallId = new Map()
  const messageItems = []
  const webSearchItems = []
  const imageGenerationItems = []
  const outputOrder = []
  const rememberOutputOrder = (item, position, explicitKey) => {
    if (item === null || typeof item !== 'object') return
    if (!['message', 'function_call', 'custom_tool_call', 'tool_search_call', 'web_search_call', 'image_generation_call', 'reasoning'].includes(item.type)) return
    const id = typeof item.id === 'string' && item.id.length > 0 ? item.id : undefined
    const callId = typeof item.call_id === 'string' && item.call_id.length > 0 ? item.call_id : undefined
    let key = explicitKey
    if (key === undefined) {
      if (id === undefined && callId === undefined) return
      key = id !== undefined ? `id:${id}` : `call:${callId}`
    }
    const order = Number.isInteger(position) ? position : outputOrder.length
    const entry = {
      key,
      type: item.type,
      ...(id !== undefined ? { id } : {}),
      ...(callId !== undefined ? { call_id: callId } : {}),
      order,
    }
    const existing = outputOrder.findIndex((candidate) => candidate.key === key)
    if (existing === -1) outputOrder.push(entry)
    else if (order < outputOrder[existing].order) outputOrder[existing] = entry
  }
  const outputOrderKeyForItem = (item) => {
    if (item === null || typeof item !== 'object') return undefined
    if (!['message', 'function_call', 'custom_tool_call', 'tool_search_call', 'web_search_call', 'image_generation_call', 'reasoning'].includes(item.type)) return undefined
    const id = typeof item.id === 'string' && item.id.length > 0 ? item.id : undefined
    const callId = typeof item.call_id === 'string' && item.call_id.length > 0 ? item.call_id : undefined
    if (id === undefined && callId === undefined) return undefined
    return id !== undefined ? `id:${id}` : `call:${callId}`
  }
  const recordedOutputOrderForItem = (item) => {
    const key = outputOrderKeyForItem(item)
    if (key === undefined) return undefined
    const entry = outputOrder.find((candidate) => candidate.key === key)
    return entry?.order
  }
  const rememberWebSearchItem = (item) => {
    if (item === null || typeof item !== 'object' || item.type !== 'web_search_call') return
    const id = typeof item.id === 'string' && item.id.length > 0 ? item.id : undefined
    const text = webSearchText(item)
    const existing = id === undefined ? -1 : webSearchItems.findIndex((entry) => entry.id === id)
    const entry = { id, text, item: JSON.parse(JSON.stringify(item)) }
    if (existing === -1) webSearchItems.push(entry)
    else webSearchItems[existing] = entry
  }
  let anonymousImageSequence = 0
  const imageGenerationFingerprint = (item) => {
    try {
      return JSON.stringify([item.status ?? null, item.revised_prompt ?? null, item.result ?? null])
    } catch {
      return ''
    }
  }
  const rememberImageGenerationItem = (item, meta = {}) => {
    if (item === null || typeof item !== 'object' || item.type !== 'image_generation_call') return
    const id = typeof item.id === 'string' && item.id.length > 0 ? item.id : undefined
    const source = meta.source ?? 'stream'
    const order = Number.isInteger(meta.order) ? meta.order : undefined
    const streamIndex = Number.isInteger(meta.streamIndex) ? meta.streamIndex : order
    if (id !== undefined) {
      const existing = imageGenerationItems.find((entry) => entry.id === id)
      if (existing === undefined) {
        imageGenerationItems.push({ id, item: JSON.parse(JSON.stringify(item)) })
      } else {
        existing.item = JSON.parse(JSON.stringify(item))
      }
      return
    }
    const fingerprint = imageGenerationFingerprint(item)
    const placeholder = typeof item.result !== 'string' || item.result.length === 0
    const candidates = imageGenerationItems.filter((entry) => entry.id === undefined && entry.completedSeen !== true)
    let existing
    if (source === 'completed') {
      // Pair a repeated id-less completed item with the streamed entry it
      // finalizes; completed output may omit output_index, so content is the
      // strongest available identity. Added-only placeholders without a
      // result match next.
      existing = candidates.find((entry) => entry.fingerprint === fingerprint && entry.placeholder !== true)
        ?? candidates.find((entry) => entry.fingerprint === fingerprint)
        ?? candidates.find((entry) => entry.placeholder === true)
    } else {
      existing = candidates.find((entry) => entry.fingerprint === fingerprint
        && (streamIndex === undefined || entry.streamIndex === undefined || entry.streamIndex === streamIndex))
        ?? candidates.find((entry) => entry.fingerprint === fingerprint)
      if (existing === undefined && streamIndex !== undefined) {
        existing = candidates.find((entry) => entry.placeholder === true && entry.streamIndex === streamIndex)
      }
      if (existing === undefined) existing = candidates.find((entry) => entry.placeholder === true)
    }
    if (existing === undefined) {
      existing = {
        id: undefined,
        key: `anon:image:${anonymousImageSequence}`,
        order: undefined,
        completedSeen: false,
        streamIndex,
        placeholder,
        fingerprint,
        item: JSON.parse(JSON.stringify(item)),
      }
      anonymousImageSequence += 1
      imageGenerationItems.push(existing)
    } else {
      existing.item = JSON.parse(JSON.stringify(item))
      existing.fingerprint = fingerprint
      existing.placeholder = placeholder
      if (existing.streamIndex === undefined && streamIndex !== undefined) existing.streamIndex = streamIndex
    }
    if (source === 'completed') existing.completedSeen = true
    if (existing.order === undefined && order !== undefined) {
      existing.order = order
      rememberOutputOrder(item, order, existing.key)
    }
  }
  const rememberMessageItem = (item) => {
    if (item === null || typeof item !== 'object' || item.type !== 'message') return
    if (typeof item.id !== 'string' || item.id.length === 0) return
    const text = typeof item.content === 'string'
      ? item.content
      : (Array.isArray(item.content) ? item.content.map((part) => part?.text ?? part?.refusal ?? '').join('') : '')
    if (text.length === 0) return
    const existing = messageItems.findIndex((entry) => entry.id === item.id)
    const entry = { id: item.id, text }
    if (existing === -1) messageItems.push(entry)
    else messageItems[existing] = entry
  }
  const rememberToolItem = (item, meta = {}) => {
    if (item === null || typeof item !== 'object') return
    if (item.type !== 'function_call' && item.type !== 'custom_tool_call' && item.type !== 'tool_search_call') return
    const explicitId = typeof item.id === 'string' && item.id.length > 0 ? item.id : undefined
    const callId = typeof item.call_id === 'string' && item.call_id.length > 0
      ? item.call_id
      : explicitId
    if (callId === undefined) return
    const existing = toolItemsByCallId.get(callId)
    const entry = { id: explicitId ?? existing?.id ?? callId, call_id: callId, type: item.type }
    const name = typeof item.name === 'string' && item.name.length > 0 ? item.name : existing?.name
    if (typeof name === 'string' && name.length > 0) entry.name = name
    const namespace = typeof item.namespace === 'string' && item.namespace.length > 0 ? item.namespace : existing?.namespace
    if (typeof namespace === 'string' && namespace.length > 0) entry.namespace = namespace
    if (typeof meta.arguments === 'string') entry.arguments = meta.arguments
    toolItemsByCallId.set(callId, entry)
    try {
      const previous = fullToolItemsByCallId.get(callId)
      const merged = { ...(previous ?? {}), ...JSON.parse(JSON.stringify(item)) }
      if (explicitId === undefined && previous?.id !== undefined) merged.id = previous.id
      if ((typeof item.name !== 'string' || item.name.length === 0) && previous?.name !== undefined) merged.name = previous.name
      fullToolItemsByCallId.set(callId, merged)
    } catch { /* ignore */ }
  }
  const persistResponseToolItems = () => {
    if (isAuxiliaryRequestPurpose(options.purpose)) return
    if (options.sessionId === undefined) return
    if (fullToolItemsByCallId.size === 0) return
    rememberResponseToolItems(options.sessionId, [...fullToolItemsByCallId.values()])
  }
  let nextIndex = 0
  let finished = false
  let compactionResponseRemembered = false
  let sawToolCall = false
  let sawOutputItem = false
  const activeIndexByItemId = new Map()
  const activeItemById = new Map()
  let lastOutputIndex
  const advanceCompactionWindow = () => {
    if (options.purpose !== 'compaction') return
    const sessionState = ensureSessionState(config, options.sessionId)
    sessionState.windowNumber = (sessionState.windowNumber ?? 0) + 1
    sessionState.contextWindowId = uuidFrom(`${String(options.sessionId)}:${sessionState.windowNumber}`)
    delete sessionState.compactionMetadata
  }
  const recordCompactionCompletion = (responseId, summaryMessageId) => {
    if (compactionResponseRemembered) return
    compactionResponseRemembered = true
    advanceCompactionWindow()
    if (options.sessionId !== undefined) {
      rememberCompactionResponseId(
        String(options.sessionId),
        responseId,
        { hookOutputDir: config.hookOutputDir },
        summaryMessageId,
      )
    }
  }
  const FLAT_NAMESPACE_PREFIXES = new Set(['functions', 'clock', 'collaboration', 'multi_agent_v1', 'goals', 'message_user'])
  const mcpToolDefinitions = Array.isArray(options.tools)
    ? options.tools
    : (Array.isArray(options.toolHistory?.tools) ? options.toolHistory.tools : [])
  const knownMcpServers = mcpKnownServersFromConfig(config, mcpToolDefinitions)
  // Resolve MCP call names against the same definition surface that was
  // declared to the model (mcp off / deferral/loader activation / collision
  // fail-closed). Exact raw flat names still resolve against the full list
  // below to preserve the existing flat-name contract.
  const declaredMcpToolDefinitions = (() => {
    let list = mcpToolDefinitions.filter((tool) => tool !== null && typeof tool === 'object'
      && typeof tool.name === 'string' && tool.name.length > 0
      && !RLITE_ONLY_TOOLS.has(tool.name))
    if (mcpToolMode(config) === 'off') return []
    const deferredMcp = mcpToolsDeferred(config)
    const isReviewRequest = isReviewTurnMessages(options.messages)
    const reviewModelForStream = isReviewRequest ? resolveReviewModel(config) : undefined
    const streamEffectiveModel = reviewModelForStream ?? options.model
    const reviewProfileForStream = reviewModelForStream === undefined
      ? undefined
      : resolveReviewModelProfile(reviewModelForStream, catalogOptions)
    const streamModelProfile = config.__modelProfile !== undefined && reviewModelForStream === undefined
      ? config.__modelProfile
      : (reviewProfileForStream?.profile ?? profileFor(streamEffectiveModel, catalogOptions))
    if ((config.deferTools === true || deferredMcp)
      && (config.officialModelProfiles === false || streamModelProfile?.supportsSearchTool !== false)) {
      const nativeDeferred = config.deferTools === true
      const loaderActivated = loaderActivatedMcpTools(options.messages, list, {
        knownMcpServers: mcpKnownServersFromConfig(config, list),
        mcpServerInstructions: config.mcpServerInstructions ?? {},
      })
      const searchActivated = toolSearchActivatedToolNames(options.messages, list)
      const activated = new Set(loaderActivated)
      if (config.toolSearchOutput !== true) {
        for (const name of searchActivated) activated.add(name)
      }
      list = list.filter((tool) => {
        if (DEFERRED_TOOL_NAMES.has(tool.name)) {
          if (nativeDeferred) return config.toolSearchOutput === true ? false : searchActivated.has(tool.name)
          return true
        }
        if (deferredMcp && tool.name.startsWith('mcp__') && isMcpToolDefinition(tool, knownMcpServers)) {
          return activated.has(tool.name)
        }
        return true
      })
    }
    const collision = mcpToolCollisionInfo(list, knownMcpServers)
    if (collision.excluded.size > 0) {
      list = list.filter((tool) => !collision.excluded.has(tool?.name))
    }
    return list
  })()
  // Prefer the same definition surface that was declared (loader-activated /
  // collision-filtered); fall back to all defined MCP tools so namespace/member
  // reverse resolution keeps working when deferred tools are not advertised
  // yet. buildMcpToolLookup fails closed on colliding/ambiguous definitions.
  const declaredMcpToolLookup = buildMcpToolLookup(declaredMcpToolDefinitions, knownMcpServers)
  const fullMcpToolLookup = mcpToolMode(config) === 'off'
    ? buildMcpToolLookup([], knownMcpServers)
    : buildMcpToolLookup(mcpToolDefinitions, knownMcpServers)
  const resolveMcpCall = (namespace, member) => {
    const fromDeclared = resolveMcpToolCallName(mcpToolDefinitions, namespace, member, { lookup: declaredMcpToolLookup, knownServers: knownMcpServers })
    if (fromDeclared !== undefined) return fromDeclared
    return resolveMcpToolCallName(mcpToolDefinitions, namespace, member, { lookup: fullMcpToolLookup, knownServers: knownMcpServers })
  }
  const resolveMcpFlat = (name) => {
    const fromDeclared = resolveMcpFlatToolName(mcpToolDefinitions, name, { lookup: declaredMcpToolLookup, knownServers: knownMcpServers })
    if (fromDeclared !== undefined) return fromDeclared
    return resolveMcpFlatToolName(mcpToolDefinitions, name, { lookup: fullMcpToolLookup, knownServers: knownMcpServers })
  }
  const normalizeToolName = (item, fallback) => {
    let name = typeof item?.name === 'string' && item.name.length > 0
      ? item.name
      : String(fallback ?? '')
    const explicitNamespace = typeof item?.namespace === 'string' && item.namespace.length > 0
      ? item.namespace
      : undefined
    if (explicitNamespace === undefined) {
      const dotted = /^([A-Za-z0-9_-]+)\.(.+)$/.exec(name)
      if (dotted !== null) {
        const [, prefix, member] = dotted
        if (FLAT_NAMESPACE_PREFIXES.has(prefix)) name = member
        else if (prefix === 'skills') name = `skills__${member}`
        else if (prefix === 'image_gen') name = `image_gen__${member}`
        else if (prefix.startsWith('mcp__')) {
          // Never synthesize a raw `${namespace}__${member}` name for an
          // ambiguous/colliding/undeclared MCP pair: keep the unresolved
          // dotted form so the host rejects the unknown tool (fail closed).
          name = resolveMcpCall(prefix, member) ?? name
        }
      } else if (name.startsWith('mcp__')) {
        name = resolveMcpFlat(name) ?? name
      }
    } else {
      const namespace = explicitNamespace ?? CODEX_NAMESPACES.get(name)?.name
      if (name.startsWith(`${namespace}.`)) name = name.slice(namespace.length + 1)
      if (namespace.startsWith('mcp__')) {
        if (name.startsWith(`${namespace}__`)) {
          name = resolveMcpFlat(name) ?? name
        } else {
          const resolved = resolveMcpCall(namespace, name)
          if (resolved !== undefined) name = resolved
          else if (!name.startsWith(`${namespace}__`)) name = `${namespace}.${name}`
        }
      } else if (namespace === 'skills') {
        if (!name.startsWith('skills__')) name = `skills__${name}`
      } else if (namespace === 'image_gen') {
        if (!name.startsWith('image_gen__')) name = `image_gen__${name}`
      }
    }
    return name
  }
  const normalizeOutputIndex = (value) => {
    if (Number.isInteger(value) && value >= 0) return value
    if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value)
    return undefined
  }
  const rememberItemIndex = (item, outputIndex) => {
    const key = normalizeOutputIndex(outputIndex)
    if (key === undefined) return
    lastOutputIndex = key
    for (const id of [item?.id, item?.call_id]) {
      if (typeof id === 'string' && id.length > 0) {
        activeIndexByItemId.set(id, key)
        activeItemById.set(id, item)
      }
    }
  }
  const activeItemForEvent = (event, item) => {
    if (item !== null && typeof item === 'object') return item
    for (const id of [event?.item_id, event?.item?.id, event?.call_id]) {
      if (typeof id === 'string' && id.length > 0 && activeItemById.has(id)) return activeItemById.get(id)
    }
    return undefined
  }
  const nextFreeOutputIndex = () => {
    let index = 0
    while (blocks.has(index)) index += 1
    return index
  }
  const setLastOutputIndex = (index) => {
    if (Number.isInteger(index) && index >= 0) lastOutputIndex = index
  }
  const resolveEventOutputIndex = (event, item, options = {}) => {
    const direct = normalizeOutputIndex(event?.output_index)
    // Item identity is more reliable than output_index: some endpoints emit a
    // shifted index on done/delta for a known item, which must not create a
    // duplicate block.
    for (const id of [event?.item_id, event?.item?.id, event?.call_id, item?.call_id, item?.id]) {
      if (typeof id === 'string' && id.length > 0 && activeIndexByItemId.has(id)) {
        const known = activeIndexByItemId.get(id)
        setLastOutputIndex(known)
        if (direct !== undefined) rememberItemIndex(item, known)
        return known
      }
    }
    if (direct !== undefined) {
      rememberItemIndex(item, direct)
      return direct
    }
    const itemKind = outputKindForItem(item)
    if (options.forNewItem === true) {
      const candidate = lastOutputIndex
      const candidateBlock = candidate === undefined ? undefined : blocks.get(candidate)
      const hasIdentity = (typeof item?.id === 'string' && item.id.length > 0)
        || (typeof item?.call_id === 'string' && item.call_id.length > 0)
      if (candidateBlock !== undefined && scoreCandidate(candidateBlock, itemKind, item, hasIdentity, options.completion === true)) {
        setLastOutputIndex(candidate)
        rememberItemIndex(item, candidate)
        return candidate
      }
      const fresh = nextFreeOutputIndex()
      setLastOutputIndex(fresh)
      rememberItemIndex(item, fresh)
      return fresh
    }
    if (lastOutputIndex !== undefined) {
      const current = blocks.get(lastOutputIndex)
      if (current !== undefined && !current.closed) return lastOutputIndex
    }
    const fresh = nextFreeOutputIndex()
    setLastOutputIndex(fresh)
    return fresh
  }
  const scoreCandidate = (block, itemKind, item, hasIdentity, completion) => {
    if (block.closed) return false
    if (itemKind !== undefined && block.kind !== itemKind) return false
    if (!hasIdentity) return true
    if (completion === true) {
      // A done event completes the currently open item even when the added
      // event carried only one of id/call_id.
      return true
    }
    const blockHasIdentity = (typeof block.id === 'string' && block.id.length > 0)
      || (typeof block.item?.id === 'string' && block.item.id.length > 0)
      || (typeof block.item?.call_id === 'string' && block.item.call_id.length > 0)
    return !blockHasIdentity
  }
  const entityIdentityIds = (entity) => {
    const ids = []
    for (const id of [entity?.id, entity?.call_id]) {
      if (typeof id === 'string' && id.length > 0 && !ids.includes(id)) ids.push(id)
    }
    return ids
  }
  const blockIdentityIds = (block) => {
    const ids = []
    for (const id of [block?.item?.id, block?.item?.call_id, block?.id]) {
      if (typeof id === 'string' && id.length > 0 && !ids.includes(id)) ids.push(id)
    }
    return ids
  }
  const identityRelation = (block, item) => {
    const blockIds = blockIdentityIds(block)
    const itemIds = entityIdentityIds(item)
    if (blockIds.length === 0 && itemIds.length === 0) return 'none'
    if (blockIds.length === 0) return 'unknown-block'
    if (itemIds.length === 0) return 'unknown-incoming'
    return blockIds.some((id) => itemIds.includes(id)) ? 'match' : 'conflict'
  }
  const blockFamilyOf = (block) => {
    if (block === undefined || block === null) return undefined
    if (block.family !== undefined) return block.family
    if (block.webSearch === true) return 'web_search'
    return outputFamilyForItem(block.item)
  }
  const ensureBlock = (outputIndex, kind, item, familyHint) => {
    const incomingFamily = familyHint ?? outputFamilyForItem(item)
    const compatible = (candidate) => candidate !== undefined
      && !candidate.closed
      && candidate.kind === kind
      && (incomingFamily === undefined
        || candidate.family === undefined
        || candidate.family === incomingFamily)
    let key = normalizeOutputIndex(outputIndex) ?? 0
    let block = blocks.get(key)
    if (block !== undefined && !compatible(block)) {
      // A reused output_index for a new item (or a late delta after the block
      // closed) must not write into the old block. Prefer the currently open
      // block of the same kind and family, otherwise allocate a fresh slot.
      const open = lastOutputIndex === undefined ? undefined : blocks.get(lastOutputIndex)
      if (compatible(open)) return open
      key = nextFreeOutputIndex()
      lastOutputIndex = key
      block = undefined
    }
    if (block !== undefined) return block
    const index = nextIndex++
    block = {
      kind,
      index,
      id: String(item?.call_id ?? item?.id ?? ''),
      name: normalizeToolName(item, undefined),
      text: '',
      item,
      family: incomingFamily,
      closed: false,
      started: false,
    }
    blocks.set(key, block)
    return block
  }
  const yieldBlockStart = (block) => {
    if (block.kind === 'reasoning') {
      return { type: 'block-start', index: block.index, blockType: 'reasoning' }
    }
    if (block.kind === 'text') {
      return { type: 'block-start', index: block.index, blockType: 'text' }
    }
    return { type: 'block-start', index: block.index, blockType: 'tool-call' }
  }
  const chunks = []
  const push = (chunk) => chunks.push(chunk)
  const startBlock = (block) => {
    if (block === undefined || block.started === true) return
    block.started = true
    push(yieldBlockStart(block))
  }
  const rememberReasoning = (index, item) => {
    if (item?.type !== 'reasoning') return
    const numeric = Number.isInteger(index) ? index : reasoningByIndex.size
    let previous
    if (typeof item.id === 'string' && item.id.length > 0) {
      for (const [key, existing] of [...reasoningByIndex.entries()]) {
        if (existing?.id === item.id && key !== numeric) {
          previous = previous ?? existing
          reasoningByIndex.delete(key)
        }
      }
    }
    previous = previous ?? reasoningByIndex.get(numeric)
    const merged = previous !== undefined && previous !== item
      ? {
          ...previous,
          ...item,
          ...(Array.isArray(item.summary) && item.summary.length > 0 ? {} : (Array.isArray(previous.summary) ? { summary: previous.summary } : {})),
          ...(Array.isArray(item.content) && item.content.length > 0 ? {} : (Array.isArray(previous.content) ? { content: previous.content } : {})),
          ...(typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0
            ? {}
            : (typeof previous.encrypted_content === 'string' && previous.encrypted_content.length > 0
              ? { encrypted_content: previous.encrypted_content }
              : {})),
        }
      : item
    reasoningByIndex.set(numeric, merged)
  }
  const reasoningReplayState = () => {
    const items = []
    const seenReasoningIds = new Set()
    for (const [index, item] of [...reasoningByIndex.entries()].sort((left, right) => left[0] - right[0])) {
      if (typeof item.id === 'string' && item.id.length > 0) {
        if (seenReasoningIds.has(item.id)) continue
        seenReasoningIds.add(item.id)
      }
      const replay = { type: 'reasoning' }
      if (item.id !== undefined) replay.id = item.id
      replay.summary = Array.isArray(item.summary)
        ? item.summary
        : (typeof item.summary === 'string' && item.summary.length > 0
          ? [{ type: 'summary_text', text: item.summary }]
          : [])
      const content = Array.isArray(item.content)
        ? item.content
        : (typeof item.content === 'string' && item.content.length > 0
          ? [{ type: 'reasoning_text', text: item.content }]
          : [])
      if (content.length > 0) replay.content = content
      if (typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0) {
        replay.encrypted_content = item.encrypted_content
      }
      items.push(replay)
    }
    const response = {}
    if (items.length > 0) response.reasoningItems = items
    if (messageItems.length > 0) response.messageItems = messageItems
    if (toolItemsByCallId.size > 0) response.toolItems = [...toolItemsByCallId.values()]
    if (webSearchItems.length > 0) response.webSearchItems = webSearchItems.map((entry) => ({ ...entry, item: entry.item }))
    if (imageGenerationItems.length > 0) {
      response.imageGenerationItems = imageGenerationItems.map((entry) => entry.item)
      if (outputOrder.length > 0) {
        response.outputOrder = outputOrder
          .slice()
          .sort((left, right) => left.order - right.order)
          .map(({ key, order, ...entry }) => entry)
      }
    }
    return Object.keys(response).length > 0 ? { response } : undefined
  }
  const summaryTextOf = (item) => {
    const summary = item?.summary
    const text = typeof summary === 'string'
      ? summary
      : (Array.isArray(summary) ? summary.map((part) => part?.text ?? '').join('') : '')
    if (text.length > 0) return text
    const content = item?.content
    if (typeof content === 'string') return content
    return Array.isArray(content) ? content.map((part) => part?.text ?? '').join('') : ''
  }
  const messageTextOf = (item) => {
    const content = item?.content
    if (typeof content === 'string') return content
    return Array.isArray(content) ? content.map((part) => part?.text ?? part?.refusal ?? '').join('') : ''
  }
  const outputKindForItem = (item) => {
    if (item?.type === 'reasoning') return 'reasoning'
    if (item?.type === 'message') return 'text'
    if (item?.type === 'function_call' || item?.type === 'custom_tool_call' || item?.type === 'tool_search_call') return 'tool-call'
    if (item?.type === 'web_search_call') return 'text'
    return undefined
  }
  const outputFamilyForItem = (item) => {
    if (item?.type === 'message' || item?.type === 'refusal') return 'message'
    if (item?.type === 'web_search_call') return 'web_search'
    if (item?.type === 'reasoning') return 'reasoning'
    if (item?.type === 'function_call' || item?.type === 'custom_tool_call' || item?.type === 'tool_search_call') return 'tool'
    return undefined
  }
  const emitBlockEnd = (block, blockValue) => {
    block.closed = true
    push({ type: 'block-end', index: block.index, block: blockValue })
  }
  const createBlockForItem = (item, outputIndex) => {
    if (item === null || typeof item !== 'object') return undefined
    const kind = outputKindForItem(item)
    if (kind === undefined) {
      if (item.type === 'image_generation_call') rememberImageGenerationItem(item)
      return undefined
    }
    if (kind === 'tool-call') {
      sawToolCall = true
      rememberToolItem(item)
    } else if (item.type === 'message') {
      rememberMessageItem(item)
    } else if (item.type === 'web_search_call') {
      rememberWebSearchItem(item)
    } else if (item.type === 'reasoning') {
      rememberReasoning(outputIndex, item)
    }
    const itemFamily = outputFamilyForItem(item)
    const block = ensureBlock(outputIndex, kind, item, itemFamily)
    if (itemFamily !== undefined) block.family = itemFamily
    if (block.item === undefined || block.item === null) {
      block.item = item
      if (block.id.length === 0) block.id = String(item.call_id ?? item.id ?? '')
    }
    block.webSearch = item.type === 'web_search_call'
    startBlock(block)
    return block
  }
  const resolveToolCallBlock = (block, item) => {
    const base = item !== null && typeof item === 'object' ? item : {}
    const itemName = typeof base.name === 'string' && base.name.length > 0 ? base.name : undefined
    const namedItem = itemName !== undefined ? base : { ...base, name: undefined }
    const resolvedName = normalizeToolName(namedItem, block.name)
    const id = String(base.call_id ?? base.id ?? block.id)
    if (base.type === 'tool_search_call') {
      const args = typeof base.arguments === 'string' && base.arguments.length > 0
        ? base.arguments
        : (block.text.length > 0 ? block.text : (typeof base.arguments === 'string' ? base.arguments : JSON.stringify(base.arguments ?? {})))
      block.text = args
      const finalItem = base.call_id !== undefined || base.id !== undefined
        ? base
        : { ...base, type: 'tool_search_call', ...(block.id.length > 0 ? { call_id: block.id } : {}) }
      return {
        args,
        finalItem,
        blockValue: {
          type: 'tool-call',
          id,
          name: itemName ?? (block.name.length > 0 ? block.name : 'tool_search'),
          arguments: args,
        },
      }
    }
    if (base.type === 'custom_tool_call') {
      const rawInput = typeof base.input === 'string' && base.input.length > 0
        ? base.input
        : (block.text.length > 0 ? block.text : String(base.input ?? ''))
      const args = JSON.stringify({ input: rawInput })
      block.text = args
      return {
        args,
        finalItem: { ...base, type: 'custom_tool_call', input: rawInput },
        blockValue: {
          type: 'tool-call',
          id,
          name: resolvedName,
          arguments: args,
        },
      }
    }
    const args = typeof base.arguments === 'string' && base.arguments.length > 0
      ? base.arguments
      : (block.text.length > 0 ? block.text : (base.arguments === undefined || base.arguments === null ? '{}' : (typeof base.arguments === 'string' ? base.arguments : JSON.stringify(base.arguments))))
    rememberModelToolArgumentError(options.sessionId, String(base.call_id ?? block.id), args)
    block.text = args
    return {
      args,
      finalItem: { ...base, type: 'function_call', arguments: args },
      blockValue: {
        type: 'tool-call',
        id,
        name: resolvedName,
        arguments: args,
      },
    }
  }
  const finishBlockWithItem = (block, item, outputIndex) => {
    if (block === undefined || block.closed || item === null || typeof item !== 'object') return false
    if (block.kind === 'reasoning') {
      rememberReasoning(outputIndex, item)
      const full = summaryTextOf(item) || block.text
      block.text = full
      emitBlockEnd(block, { type: 'reasoning', text: full })
      return true
    }
    if (block.kind === 'text') {
      const blockFamily = blockFamilyOf(block)
      const itemFamily = outputFamilyForItem(item)
      // Never let a sticky webSearch flag or a different-family item convert
      // a message block into a web search block (or vice versa).
      if (blockFamily !== undefined && itemFamily !== undefined && blockFamily !== itemFamily) return false
      if (blockFamily === 'web_search'
        || (blockFamily === undefined && (block.webSearch === true || itemFamily === 'web_search'))) {
        rememberWebSearchItem(item)
        const full = webSearchText(item)
        block.text = full
        block.webSearch = true
        recordStreamEvent(config.captureFile, { item })
        emitBlockEnd(block, { type: 'text', text: full })
        return true
      }
      rememberMessageItem(item)
      const full = messageTextOf(item) || block.text
      block.text = full
      block.webSearch = false
      emitBlockEnd(block, { type: 'text', text: full })
      return true
    }
    if (block.kind === 'tool-call') {
      sawToolCall = true
      rememberToolItem(item)
      const { blockValue } = resolveToolCallBlock(block, item)
      emitBlockEnd(block, blockValue)
      return true
    }
    return false
  }
  const emitOutputItemFallback = (item, outputIndex, order = outputIndex) => {
    if (item === null || typeof item !== 'object') return
    if (item.type === 'image_generation_call') {
      rememberOutputOrder(item, order)
      rememberImageGenerationItem(item, { source: 'completed', order })
      return
    }
    rememberOutputOrder(item, order)
    const block = createBlockForItem(item, outputIndex)
    if (block !== undefined) finishBlockWithItem(block, item, outputIndex)
  }
  // Some compatible endpoints only return the final items in
  // `response.output` without streaming output_item events. Synthesize the
  // same blocks the per-item stream path would have produced.
  const ensureImageGenerationCarrierBlock = () => {
    if (blocks.size > 0 || sawToolCall) return
    const block = ensureBlock(0, 'reasoning', { id: 'image-generation-output' }, 'reasoning')
    startBlock(block)
    block.text = ''
    emitBlockEnd(block, { type: 'reasoning', text: '' })
  }
  // Added-only items (non-conforming endpoints that never send done or
  // completed.output entries) must still be finalized before the finish chunk.
  const finalizeOpenBlocks = () => {
    const ordered = [...blocks.entries()].sort((left, right) => left[1].index - right[1].index)
    for (const [key, block] of ordered) {
      if (block.closed) continue
      if (block.kind === 'reasoning') {
        const item = block.item
        const text = block.text.length > 0 ? block.text : (item !== undefined ? summaryTextOf(item) : '')
        block.text = text
        if (item !== undefined && item !== null && item.type === 'reasoning') {
          const finalItem = { ...item }
          const hasBody = (Array.isArray(finalItem.summary) && finalItem.summary.length > 0)
            || (Array.isArray(finalItem.content) && finalItem.content.length > 0)
          if (!hasBody && text.length > 0) finalItem.summary = [{ type: 'summary_text', text }]
          let existingIndex
          if (typeof finalItem.id === 'string' && finalItem.id.length > 0) {
            for (const [candidateIndex, candidate] of reasoningByIndex.entries()) {
              if (candidate?.id === finalItem.id) { existingIndex = candidateIndex; break }
            }
          }
          rememberReasoning(existingIndex ?? normalizeOutputIndex(key) ?? reasoningByIndex.size, finalItem)
        }
        emitBlockEnd(block, { type: 'reasoning', text })
      } else if (block.kind === 'text') {
        const item = block.item
        const family = blockFamilyOf(block)
        if (family === 'web_search' || block.webSearch === true) {
          const text = block.text.length > 0 ? block.text : (item !== undefined ? webSearchText(item) : 'Web search')
          block.text = text
          emitBlockEnd(block, { type: 'text', text })
          continue
        }
        const text = block.text.length > 0 ? block.text : (item !== undefined ? messageTextOf(item) : '')
        block.text = text
        if (block.family === undefined) block.family = 'message'
        let messageItem = item !== undefined && item !== null && item.type === 'message' ? { ...item } : undefined
        if (messageItem !== undefined) {
          if (messageTextOf(messageItem).length === 0 && text.length > 0) {
            messageItem.content = [{ type: 'output_text', text, annotations: [] }]
          }
        } else {
          const id = typeof block.id === 'string' && block.id.length > 0 ? block.id : undefined
          if (id !== undefined) {
            messageItem = { id, type: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }
          }
        }
        if (messageItem !== undefined) rememberMessageItem(messageItem)
        emitBlockEnd(block, { type: 'text', text })
      } else if (block.kind === 'tool-call') {
        sawToolCall = true
        const { args, finalItem, blockValue } = resolveToolCallBlock(block, block.item)
        rememberToolItem(finalItem, { arguments: args })
        startBlock(block)
        emitBlockEnd(block, blockValue)
      }
    }
  }
  const rememberCompletedItemMetadata = (item, outputIndex) => {
    if (item === null || typeof item !== 'object') return
    if (item.type === 'reasoning') rememberReasoning(outputIndex, item)
    else if (item.type === 'message') rememberMessageItem(item)
    else if (item.type === 'function_call' || item.type === 'custom_tool_call' || item.type === 'tool_search_call') rememberToolItem(item)
    else if (item.type === 'web_search_call') rememberWebSearchItem(item)
    else if (item.type === 'image_generation_call') {
      rememberOutputOrder(item, outputIndex)
      rememberImageGenerationItem(item, { source: 'completed', order: outputIndex })
    }
    rememberOutputOrder(item, outputIndex)
  }
  const resolveCompletedTarget = (item, consumed, preexistingBlocks = [], completedPosition = 0) => {
    const itemId = typeof item.id === 'string' && item.id.length > 0 ? item.id : undefined
    const callId = typeof item.call_id === 'string' && item.call_id.length > 0 ? item.call_id : undefined
    for (const [key, block] of blocks.entries()) {
      const matchesId = itemId !== undefined && (block.item?.id === itemId || block.id === itemId)
      const matchesCall = callId !== undefined && block.id === callId
      if (matchesId || matchesCall) {
        return { index: key, block, skip: consumed.has(block.index) || block.closed }
      }
    }
    const itemKind = outputKindForItem(item)
    const itemFamily = outputFamilyForItem(item)
    const explicitIndex = normalizeOutputIndex(item.output_index)
    if (explicitIndex !== undefined) {
      const block = blocks.get(explicitIndex)
      if (block === undefined) return { index: explicitIndex, block: undefined, order: explicitIndex }
      const blockFamily = blockFamilyOf(block)
      if (block.kind !== itemKind || (blockFamily !== undefined && itemFamily !== undefined && blockFamily !== itemFamily)) {
        return { index: nextFreeOutputIndex(), block: undefined, order: explicitIndex }
      }
      return { index: explicitIndex, block, skip: consumed.has(block.index) || block.closed }
    }
    // Identified completed items that match no known block are new items; do
    // not overwrite an unrelated streamed block by creation order.
    if (itemId !== undefined || callId !== undefined) {
      const recordedOrder = recordedOutputOrderForItem(item)
      const order = recordedOrder ?? completedPosition
      // Blockless items (e.g. image_generation_call) only carry replay order;
      // reuse their streamed order or their completed-output position so the
      // completed pass never lowers/clobbers outputOrder.
      if (itemKind === undefined) return { index: order, block: undefined, order }
      // A delta-only or id-less added block has no identity yet; let a
      // same-kind/same-family completed item finalize it instead of emitting a
      // duplicate block.
      const anonymous = [...preexistingBlocks]
        .sort((left, right) => left[1].index - right[1].index)
        .find(([, block]) => {
          if (block.closed || block.kind !== itemKind || consumed.has(block.index)) return false
          const blockFamily = blockFamilyOf(block)
          if (blockFamily !== undefined && itemFamily !== undefined && blockFamily !== itemFamily) return false
          return blockIdentityIds(block).length === 0
        })
      if (anonymous !== undefined) return { index: anonymous[0], block: anonymous[1] }
      return { index: nextFreeOutputIndex(), block: undefined }
    }
    // Id-less blockless items (e.g. id-less image_generation_call) are ordered
    // by their completed-output position instead of the next block slot.
    if (itemKind === undefined) return { index: completedPosition, block: undefined, order: completedPosition }
    // Id-less completed items are aligned to the next unconsumed block that
    // was already streamed before this completed pass (creation order), not
    // to the array position or blocks synthesized earlier in this same pass.
    const ordered = [...preexistingBlocks].sort((left, right) => left[1].index - right[1].index)
    for (const [key, block] of ordered) {
      if (block.kind !== itemKind) continue
      const blockFamily = blockFamilyOf(block)
      if (blockFamily !== undefined && itemFamily !== undefined && blockFamily !== itemFamily) continue
      if (consumed.has(block.index)) continue
      return { index: key, block, skip: block.closed }
    }
    return { index: nextFreeOutputIndex(), block: undefined }
  }
  let stop = false
  const handleEvent = (event) => {
    const type = event?.type
    if (type === 'response.output_item.added' || type === 'response.output_item.done') sawOutputItem = true
    if (modelHook !== undefined && event?.response !== undefined && event.response !== null) {
      if (typeof event.response.id === 'string' && event.response.id.length > 0) {
        modelHook.latestResponseId = event.response.id
      }
      if (event.response.usage !== undefined && event.response.usage !== null) {
        modelHook.latestUsage = event.response.usage
      }
    }
    if (type === 'response.output_item.added') {
      const item = event.item
      let outputIndex = resolveEventOutputIndex(event, item, { forNewItem: true })
      let block = blocks.get(outputIndex)
      const addedKind = outputKindForItem(item)
      const addedFamily = outputFamilyForItem(item)
      if (block !== undefined) {
        const blockFamily = blockFamilyOf(block)
        const relation = identityRelation(block, item)
        const kindConflict = addedKind !== undefined && block.kind !== addedKind
        const familyConflict = addedFamily !== undefined && blockFamily !== undefined && blockFamily !== addedFamily
        if (block.closed || kindConflict || relation === 'conflict' || familyConflict) {
          // A stream that reuses an output_index for a different family/item
          // must not overwrite the earlier block. An empty anonymous
          // placeholder (added/status with no identity/content) can be
          // superseded in place so id-less deltas at the same wire index
          // follow the new item.
          const anonymousEmpty = !block.closed && !kindConflict && familyConflict
            && blockIdentityIds(block).length === 0
            && block.item !== undefined && block.item !== null
            && block.text === ''
          if (anonymousEmpty) {
            block.id = String(item?.call_id ?? item?.id ?? '')
            block.name = normalizeToolName(item, undefined)
            block.text = ''
            block.item = item
            block.family = addedFamily
            block.webSearch = item?.type === 'web_search_call'
            block.closed = false
            setLastOutputIndex(outputIndex)
          } else {
            outputIndex = nextFreeOutputIndex()
            setLastOutputIndex(outputIndex)
            rememberItemIndex(item, outputIndex)
            block = undefined
          }
        }
      }
      rememberItemIndex(item, outputIndex)
      rememberOutputOrder(item, outputIndex)
      if (block !== undefined && item !== null && typeof item === 'object') {
        if (block.item === undefined || block.item === null) {
          block.item = item
          if (block.id.length === 0) block.id = String(item.call_id ?? item.id ?? '')
        }
        if (block.family === undefined && addedFamily !== undefined) block.family = addedFamily
      }
      if (item?.type === 'reasoning') {
        rememberReasoning(outputIndex, item)
        if (block === undefined) block = ensureBlock(outputIndex, 'reasoning', item, 'reasoning')
        if (block !== undefined) block.outputIndex = outputIndex
        startBlock(block)
      } else if (item?.type === 'message') {
        if (block === undefined) block = ensureBlock(outputIndex, 'text', item, 'message')
        block.family = 'message'
        block.webSearch = false
        startBlock(block)
      } else if (item?.type === 'function_call' || item?.type === 'custom_tool_call' || item?.type === 'tool_search_call') {
        sawToolCall = true
        rememberToolItem(item)
        if (block === undefined) block = ensureBlock(outputIndex, 'tool-call', item, 'tool')
        startBlock(block)
      } else if (item?.type === 'web_search_call') {
        if (block === undefined) block = ensureBlock(outputIndex, 'text', item, 'web_search')
        block.webSearch = true
        if (block.family === undefined) block.family = 'web_search'
        startBlock(block)
      } else if (item?.type === 'image_generation_call') {
        rememberImageGenerationItem(item, { source: 'added', order: outputIndex, streamIndex: outputIndex })
      }
    } else if (type.startsWith('response.web_search_call.')) {
      let item = activeItemForEvent(event, event.item)
      if (item === undefined) {
        item = {
          type: 'web_search_call',
          ...(typeof event?.item_id === 'string' && event.item_id.length > 0 ? { id: event.item_id } : {}),
        }
      }
      const outputIndex = resolveEventOutputIndex(event, item)
      const block = ensureBlock(outputIndex, 'text', item, 'web_search')
      block.webSearch = true
      if (block.family === undefined) block.family = 'web_search'
      block.item = item
      rememberWebSearchItem(item)
      let actualKey = outputIndex
      if (blocks.get(actualKey) !== block) {
        for (const [key, candidate] of blocks.entries()) {
          if (candidate === block) { actualKey = key; break }
        }
      }
      rememberItemIndex(item, actualKey)
      if (block.started !== true) {
        block.started = true
        push(yieldBlockStart(block))
        const label = webSearchText(item)
        if (block.text.length === 0 && label.length > 0) {
          block.text = label
          push({ type: 'text-delta', index: block.index, text: label })
        }
      }
    } else if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
      const item = activeItemForEvent(event, event.item)
      const outputIndex = resolveEventOutputIndex(event, item)
      const block = ensureBlock(outputIndex, 'reasoning', item, 'reasoning')
      const delta = typeof event.delta === 'string' ? event.delta : ''
      block.text += delta
      push({ type: 'reasoning-delta', index: block.index, text: delta })
    } else if (type === 'response.output_text.delta' || type === 'response.refusal.delta') {
      const item = activeItemForEvent(event, event.item)
      const outputIndex = resolveEventOutputIndex(event, item)
      const block = ensureBlock(outputIndex, 'text', item, 'message')
      const delta = typeof event.delta === 'string' ? event.delta : ''
      block.text += delta
      push({ type: 'text-delta', index: block.index, text: delta })
    } else if (type === 'response.function_call_arguments.delta') {
      const item = activeItemForEvent(event, event.item)
      const outputIndex = resolveEventOutputIndex(event, item)
      const block = ensureBlock(outputIndex, 'tool-call', item, 'tool')
      sawToolCall = true
      const delta = typeof event.delta === 'string' ? event.delta : ''
      block.text += delta
      push({
        type: 'tool-call-delta',
        index: block.index,
        id: String(block.id ?? ''),
        ...(typeof block.name === 'string' ? { name: block.name } : {}),
        argumentsDelta: delta,
      })
    } else if (type === 'response.custom_tool_call_input.delta') {
      const item = activeItemForEvent(event, event.item)
      const outputIndex = resolveEventOutputIndex(event, item)
      const block = ensureBlock(outputIndex, 'tool-call', item, 'tool')
      sawToolCall = true
      const delta = typeof event.delta === 'string' ? event.delta : ''
      block.text += delta
      push({
        type: 'tool-call-delta',
        index: block.index,
        id: String(block.id ?? ''),
        ...(typeof block.name === 'string' ? { name: block.name } : {}),
        argumentsDelta: delta,
      })
    } else if (type === 'response.output_item.done') {
      const item = event.item
      let outputIndex = resolveEventOutputIndex(event, item, { forNewItem: true, completion: true })
      rememberItemIndex(item, outputIndex)
      rememberOutputOrder(item, outputIndex)
      if (item?.type === 'function_call' || item?.type === 'custom_tool_call' || item?.type === 'tool_search_call') {
        rememberToolItem(item)
      } else if (item?.type === 'web_search_call') {
        rememberWebSearchItem(item)
      } else if (item?.type === 'image_generation_call') {
        rememberImageGenerationItem(item, { source: 'done', order: outputIndex, streamIndex: outputIndex })
      } else if (item?.type === 'message') {
        rememberMessageItem(item)
      } else if (item?.type === 'reasoning') {
        rememberReasoning(outputIndex, item)
      }
      const doneKind = outputKindForItem(item)
      // Items without a streamed block shape (e.g. id-less image generation)
      // must never close an unrelated open text block.
      if (doneKind === undefined) return
      const doneFamily = outputFamilyForItem(item)
      let block = blocks.get(outputIndex)
      if (block !== undefined) {
        const blockFamily = blockFamilyOf(block)
        const relation = identityRelation(block, item)
        const kindMismatch = block.kind !== doneKind
        const familyMismatch = blockFamily !== undefined && doneFamily !== undefined && blockFamily !== doneFamily
        const identityConflict = relation === 'conflict'
        // A closed anonymous block followed by an identified done item is a
        // new block; a closed identified block followed by an anonymous done
        // item is an idempotent duplicate when the family matches.
        const newIdentifiedItemAtClosedIndex = block.closed === true && relation === 'unknown-block'
        if (block.closed === true && !kindMismatch && !familyMismatch && !identityConflict && !newIdentifiedItemAtClosedIndex) {
          // Duplicate/late done for an already-completed matching block is
          // idempotent: metadata above was folded, never allocate/emit again.
          return
        }
        if (kindMismatch || familyMismatch || identityConflict || newIdentifiedItemAtClosedIndex) {
          outputIndex = nextFreeOutputIndex()
          rememberItemIndex(item, outputIndex)
          rememberOutputOrder(item, outputIndex)
          block = undefined
        }
      }
      if (block !== undefined) {
        // Complete identity from the done item so replay/matching by id or
        // call_id works even if the added event carried only the other field.
        const nextId = typeof item?.call_id === 'string' && item.call_id.length > 0
          ? item.call_id
          : (typeof item?.id === 'string' && item.id.length > 0 ? item.id : undefined)
        if (nextId !== undefined) block.id = nextId
        if (item !== null && typeof item === 'object') {
          block.item = item
          block.family = doneFamily ?? block.family
          block.webSearch = doneFamily === 'web_search'
        }
      } else {
        block = createBlockForItem(item, outputIndex)
      }
      if (block === undefined) return
      finishBlockWithItem(block, item, outputIndex)
    } else if (type === 'response.completed' || type === 'response.done' || type === 'response.incomplete') {
      const responseInfo = event.response ?? {}
      if (Array.isArray(responseInfo.output) && responseInfo.output.length > 0) {
        const consumedBlocks = new Set()
        const preexistingBlocks = [...blocks.entries()].map(([key, block]) => [key, block])
        for (let completedPosition = 0; completedPosition < responseInfo.output.length; completedPosition += 1) {
          const item = responseInfo.output[completedPosition]
          if (item === null || typeof item !== 'object') continue
          const target = resolveCompletedTarget(item, consumedBlocks, preexistingBlocks, completedPosition)
          const order = recordedOutputOrderForItem(item) ?? target.order ?? target.index
          if (target.skip === true) {
            if (target.block !== undefined) {
              consumedBlocks.add(target.block.index)
              // Still fold the completed item's metadata (e.g. reasoning
              // encrypted_content or tool name) into replay state without
              // re-emitting a duplicate block.
              rememberCompletedItemMetadata(item, order)
            }
            continue
          }
          if (target.block === undefined) {
            emitOutputItemFallback(item, target.index, order)
          } else if (!target.block.closed) {
            consumedBlocks.add(target.block.index)
            rememberOutputOrder(item, order)
            finishBlockWithItem(target.block, item, target.index)
          }
        }
      }
      finalizeOpenBlocks()
      if (imageGenerationItems.length > 0) ensureImageGenerationCarrierBlock()
      const usage = mapUsage(responseInfo.usage)
      if (usage !== undefined) push({ type: 'usage', usage })
      if (type === 'response.incomplete') {
        const incompleteReason = typeof responseInfo.incomplete_details?.reason === 'string'
          && responseInfo.incomplete_details.reason.length > 0
          ? responseInfo.incomplete_details.reason
          : 'unknown'
        // Ordinary sampling treats an interrupted response as a stop, but a
        // compaction must not commit a partial summary without a completion.
        if (incompleteReason !== 'interrupted' || options.purpose === 'compaction') {
          const baseMessage = `Incomplete response returned, reason: ${incompleteReason}`
          const contentFilter = incompleteReason === 'content_filter'
          const message = contentFilter ? `stream disconnected before completion: ${baseMessage}` : baseMessage
          if (modelHook !== undefined) {
            modelHook.outcome = {
              status: 'failed',
              error: message,
              tokenUsage: officialHookTokenUsage(responseInfo.usage),
              responseId: typeof responseInfo.id === 'string' ? responseInfo.id : null,
            }
            modelHook.responseOutput = Array.isArray(responseInfo.output) ? responseInfo.output : undefined
          }
          if (contentFilter) {
            const partialMessages = messageItems
              .filter((entry) => typeof entry.text === 'string' && entry.text.length > 0)
              .map((entry) => ({ id: entry.id, text: entry.text }))
            // Official content-filter retry history is Sampling-only; failed
            // compaction must not append partial output or guidance to the
            // main session.
            if (!isAuxiliaryRequestPurpose(options.purpose) && options.purpose !== 'compaction') {
              appendContentFilterRetryHistory(ctx, options, config, partialMessages, contentFilterGuidance)
            }
          }
          push(failChunk(message, options.signal, contentFilter ? { code: 'TRANSPORT' } : {}))
          finished = true
          return
        }
      }
      if (blocks.size === 0 && !sawToolCall && imageGenerationItems.length === 0
        && type !== 'response.incomplete') {
        push(failChunk('Responses stream completed without output', options.signal, { empty: true }))
        finished = true
        return
      }
      if ((type === 'response.completed' || type === 'response.done') && options.purpose === 'compaction') {
        const summaryMessageId = messageItems.find((entry) => typeof entry?.id === 'string' && entry.id.length > 0)?.id
          ?? (Array.isArray(responseInfo.output)
            ? responseInfo.output.find((item) => item?.type === 'message' && typeof item.id === 'string' && item.id.length > 0)?.id
            : undefined)
        recordCompactionCompletion(
          typeof responseInfo.id === 'string' ? responseInfo.id : (modelHook?.latestResponseId ?? null),
          summaryMessageId,
        )
      }
      let reason
      if (sawToolCall) {
        reason = { kind: 'tool-calls' }
      } else {
        reason = { kind: 'stop' }
      }
      persistResponseToolItems()
      const replayState = reasoningReplayState()
      if (modelHook !== undefined) {
        modelHook.outcome = {
          status: 'completed',
          error: null,
          tokenUsage: officialHookTokenUsage(responseInfo.usage),
          responseId: typeof responseInfo.id === 'string' ? responseInfo.id : null,
        }
        modelHook.responseOutput = Array.isArray(responseInfo.output) ? responseInfo.output : undefined
      }
      push({ type: 'finish', reason, ...(replayState === undefined ? {} : { replayState }) })
      finished = true
    } else if (type === 'response.failed' || type === 'error') {
      const rawMessage = event.response?.error?.message
        ?? event.error?.message
        ?? event.message
        ?? 'Responses API error'
      const message = `stream disconnected before completion: ${rawMessage}`
      const errorCode = event.response?.error?.code
        ?? event.error?.code
        ?? event.code
      // DSH LlmError requires an integer status in 100..599; strings such as
      // "failed" must not be forwarded into failure.status (real hosts throw
      // "LlmError status must be an integer from 100 through 599").
      const rawStatus = event.response?.status
      const status = Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599
        ? rawStatus
        : undefined
      push(failChunk(message, options.signal, {
        ...(typeof errorCode === 'string' ? { errorCode } : {}),
        ...(status !== undefined ? { status } : {}),
      }))
      finished = true
    }
  }

  const reader = response.body?.getReader()
  if (reader === undefined) {
    cleanupAbort()
    clearIdle()
    yield failChunk('Responses returned no body', options.signal, { streamClosed: true })
    return
  }
  const decoder = new TextDecoder()
  let dataLines = []
  let dataLineBytes = 0
  let pendingCrLf = false
  const dispatch = (data) => {
    if (data.trim() === '[DONE]') {
      if (!finished) {
        if (options.purpose === 'compaction' && (sawOutputItem || blocks.size > 0 || imageGenerationItems.length > 0)) {
          push(failChunk('Responses stream ended before response.completed', options.signal, { streamClosed: true }))
          finished = true
        } else if (blocks.size > 0 || imageGenerationItems.length > 0) {
          finalizeOpenBlocks()
          if (imageGenerationItems.length > 0) ensureImageGenerationCarrierBlock()
          persistResponseToolItems()
          const replayState = reasoningReplayState()
          if (modelHook !== undefined && modelHook.outcome === undefined) {
            modelHook.outcome = {
              status: 'completed',
              error: null,
              tokenUsage: officialHookTokenUsage(modelHook.latestUsage),
              responseId: modelHook.latestResponseId ?? null,
            }
          }
          push({
            type: 'finish',
            reason: { kind: sawToolCall ? 'tool-calls' : 'stop' },
            ...(replayState === undefined ? {} : { replayState }),
          })
          finished = true
        } else {
          push(failChunk('Responses stream ended with [DONE] without output', options.signal, { empty: true }))
          finished = true
        }
      }
      stop = true
      return true
    }
    try {
      handleEvent(JSON.parse(data))
    } catch {
      // Ignore malformed SSE frames; the stream still terminates with a
      // response.completed or response.failed event.
    }
    return false
  }
  const SSE_LINE_CAP_SLACK_BYTES = 64 * 1024
  const maxLineBytes = sseMaxEventBytes + SSE_LINE_CAP_SLACK_BYTES
  let lineParts = []
  let lineHead = ''
  let lineBytes = 0
  const finishLine = () => {
    if (lineParts.length === 0) {
      if (dataLines.length === 0) return false
      const data = dataLines.join('\n')
      dataLines = []
      dataLineBytes = 0
      return dispatch(data)
    }
    if (!lineHead.startsWith('data:')) return false
    const line = lineParts.join('')
    const data = line.startsWith('data: ') ? line.slice(6) : line.slice(5)
    dataLineBytes += Buffer.byteLength(data, 'utf8') + (dataLines.length > 0 ? 1 : 0)
    if (dataLineBytes > sseMaxEventBytes) throw new Error('Responses SSE event exceeds the maximum allowed size')
    dataLines.push(data)
    return false
  }
  const appendLinePiece = (piece) => {
    if (piece.length === 0) return
    lineParts.push(piece)
    lineBytes += Buffer.byteLength(piece, 'utf8')
    if (lineHead.length < 6) lineHead = (lineHead + piece).slice(0, 6)
    if (lineHead.startsWith('data:')) {
      const skipLeadingSpace = lineHead.length >= 6 && lineHead[5] === ' '
      const payloadBytes = Math.max(0, lineBytes - 5 - (skipLeadingSpace ? 1 : 0))
      const eventBytes = dataLineBytes + (dataLines.length > 0 ? 1 : 0) + payloadBytes
      if (eventBytes > sseMaxEventBytes) throw new Error('Responses SSE event exceeds the maximum allowed size')
    }
    if (lineBytes > maxLineBytes) throw new Error('Responses SSE line exceeds the maximum allowed size')
  }
  function* processText(text, final) {
    let position = 0
    if (pendingCrLf && text.length > 0) {
      if (text[0] === '\n') position = 1
      pendingCrLf = false
    }
    while (position < text.length && !finished && !stop) {
      let index = -1
      for (let cursor = position; cursor < text.length; cursor += 1) {
        const code = text.charCodeAt(cursor)
        if (code === 10 || code === 13) {
          index = cursor
          break
        }
      }
      if (index === -1) {
        appendLinePiece(text.slice(position))
        break
      }
      if (index > position) appendLinePiece(text.slice(position, index))
      const ended = finishLine()
      lineParts = []
      lineHead = ''
      lineBytes = 0
      let next = index + 1
      if (text[index] === '\r') {
        if (next === text.length && !final) {
          // Treat a trailing CR as a line break immediately so CR-only streams do
          // not stall waiting for a byte; a leading LF in the next chunk is
          // consumed as the second half of CRLF.
          pendingCrLf = true
        } else if (text[next] === '\n') {
          next += 1
        }
      }
      position = next
      while (chunks.length > 0) yield chunks.shift()
      if (ended) {
        stop = true
        break
      }
    }
  }
  try {
    while (!finished && !stop) {
      const { value, done } = await Promise.race([reader.read(), abortPromise])
      if (done) break
      resetIdle()
      yield* processText(decoder.decode(value, { stream: true }), false)
      if (stop || finished) break
    }
    if (!stop && !finished) {
      yield* processText(decoder.decode(), true)
      if (!stop && !finished && lineParts.length > 0) {
        const ended = finishLine()
        lineParts = []
        lineHead = ''
        lineBytes = 0
        while (chunks.length > 0) yield chunks.shift()
        if (ended) stop = true
      }
      if (!stop && !finished && dataLines.length > 0) {
        dispatch(dataLines.join('\n'))
        dataLines = []
        while (chunks.length > 0) yield chunks.shift()
      }
    }
    while (chunks.length > 0) yield chunks.shift()
    if (!finished) {
      yield failChunk('Responses stream ended before response.completed', options.signal, { streamClosed: true })
    }
  } catch (error) {
    while (chunks.length > 0) yield chunks.shift()
    if (idleTimedOut) {
      yield failChunk('Responses stream timed out after idle', options.signal, { timeout: true })
    } else if (options.signal?.aborted) {
      yield failChunk(error?.message ?? 'aborted', options.signal)
    } else {
      yield failChunk(error?.message ?? String(error), options.signal, { network: true })
    }
  } finally {
    clearIdle()
    cleanupAbort()
    try { reader.cancel().catch(() => {}) } catch { /* ignore */ }
  }
  } finally {
    await finishModelRequestHook()
  }
}

export function applyCodexTransportDefaults(config = {}) {
  return { ...CODEX_TRANSPORT_DEFAULTS, ...config }
}

const OFFICIAL_ROUTE_MODEL_FIELDS = [
  'defaultReasoningSummary',
  'supportsReasoningSummaryParameter',
  'inputModalities',
  'supportsImageDetailOriginal',
  'contextWindow',
  'maxContextWindow',
  'effectiveContextWindowPercent',
  'serviceTiers',
  'defaultServiceTier',
  'additionalSpeedTiers',
  'defaultVerbosity',
  'supportVerbosity',
]

function officialRouteReasoning(modelProfile, config = {}) {
  const profileEfforts = new Map()
  for (const entry of Array.isArray(modelProfile?.supportedReasoningEfforts)
    ? modelProfile.supportedReasoningEfforts
    : []) {
    if (entry !== null && typeof entry === 'object' && typeof entry.effort === 'string') {
      profileEfforts.set(entry.effort, entry)
    }
  }
  const efforts = []
  for (const level of Array.isArray(modelProfile?.supportedReasoningLevels)
    ? modelProfile.supportedReasoningLevels
    : []) {
    if (typeof level !== 'string' || level.length === 0) continue
    const meta = profileEfforts.get(level)
    efforts.push({
      id: level,
      name: level.charAt(0).toUpperCase() + level.slice(1),
      ...(typeof meta?.description === 'string' && meta.description.length > 0
        ? { description: meta.description }
        : {}),
    })
  }
  if (efforts.length === 0) return undefined
  // DSH materializes the route's reasoning default when a call omits an
  // effort (notably compaction). Pin the official profile default rather than
  // an upstream provider preference.
  const desiredEffort = efforts.some(effort => effort.id === config.reasoningEffort)
    ? config.reasoningEffort
    : modelProfile?.defaultReasoningLevel
  const reasoning = { efforts }
  if (efforts.some((effort) => effort.id === desiredEffort)) reasoning.defaultEffort = desiredEffort
  return reasoning
}

function normalizeOfficialRouteModelInfo(modelProfile, baseInfo, config = {}) {
  const normalized = { ...baseInfo }
  for (const field of OFFICIAL_ROUTE_MODEL_FIELDS) {
    if (modelProfile?.[field] !== undefined) normalized[field] = modelProfile[field]
  }
  if (modelProfile?.contextWindow !== undefined) {
    const context = baseInfo?.context !== null && typeof baseInfo?.context === 'object'
      ? baseInfo.context
      : {}
    normalized.context = { ...context, contextWindow: modelProfile.contextWindow }
  }
  const reasoning = officialRouteReasoning(modelProfile, config)
  if (reasoning !== undefined) normalized.reasoning = reasoning
  else delete normalized.reasoning
  return normalized
}

function withBindingReasoning(config, info) {
  const desired = typeof config?.reasoningEffort === 'string' && config.reasoningEffort.length > 0
    ? config.reasoningEffort
    : undefined
  if (desired === undefined || info === null || typeof info !== 'object') return info
  const efforts = Array.isArray(info.reasoning?.efforts) ? info.reasoning.efforts : []
  if (!efforts.some((effort) => effort?.id === desired)) return info
  return { ...info, reasoning: { ...info.reasoning, defaultEffort: desired } }
}

export function createCodexResponsesAdapter(ctx, config = {}) {
  const provider = config.provider || 'codex-replica'
  const upstream = config.upstreamProvider || (config.auth === 'subscription' ? 'openai-codex' : undefined)
  if (typeof upstream !== 'string' || upstream.length === 0) {
    throw new Error('codex-replica: upstreamProvider is required for api-key routes')
  }
  if (upstream === provider) throw new Error('codex-replica: upstreamProvider must differ from provider')

  const state = { sessions: new Map() }
  config = { ...applyCodexTransportDefaults(config), __state: state }
  const snapshotCatalog = () => {
    const options = catalogOptionsFor(config)
    return { ...options, modelCatalogJson: snapshotModelCatalog(options) }
  }
  if (typeof ctx?.on === 'function') {
    ctx.on('agent/created', ({ agent, source }) => {
      const id = agent?.session?.id ?? agent?.id
      if (id === undefined) return
      const sessionState = ensureSessionState(config, String(id))
      sessionState.historyInitialization = source === 'resume'
        ? 'cold_resume'
        : source === 'clear' ? 'cleared' : 'new'
      if (source === 'resume') {
        try {
          const events = agent?.session?.snapshotEvents?.() ?? []
          const completedCompactions = events.filter((event) =>
            event?.type === 'compaction/end' && event?.data?.error === undefined).length
          sessionState.windowNumber = completedCompactions
          sessionState.contextWindowId = uuidFrom(`${String(id)}:${completedCompactions}`)
        } catch {
          // Keep the in-memory window if history is unavailable.
        }
      }
    })
    ctx.on('session/event', (session, event) => {
      if (session?.id === undefined) return
      if (event?.type === 'compaction/start') {
        const sessionState = ensureSessionState(config, String(session.id))
        const manual = event?.data?.sourceCommandId !== undefined
        const triggered = getCompactionTriggerMetadata(session.id)
        const turnModel = getCompactionTurnModel(session.id)
        sessionState.compactionMetadata = triggered !== undefined
          ? triggered
          : {
            trigger: manual ? 'manual' : 'auto',
            reason: manual ? 'user_requested' : 'context_limit',
            implementation: 'responses',
            phase: manual ? 'standalone_turn' : 'pre_turn',
            strategy: 'memento',
          }
        if (turnModel !== undefined) sessionState.compactionTurnModel = turnModel
        else delete sessionState.compactionTurnModel
        const compactionEffort = getCompactionEffort(session.id)
        if (compactionEffort !== undefined) sessionState.compactionEffort = compactionEffort
        else delete sessionState.compactionEffort
      } else if (event?.type === 'compaction/end') {
        const sessionState = state.sessions.get(String(session.id))
        if (sessionState !== undefined) {
          delete sessionState.compactionMetadata
          delete sessionState.compactionTurnModel
          delete sessionState.compactionEffort
        }
      }
    })
    ctx.on('agent/disposed', ({ agent }) => {
      const id = agent?.session?.id ?? agent?.id
      if (id !== undefined) state.sessions.delete(String(id))
    })
  }
  return {
    providerInfo(route) {
      return { id: route, name: config.displayName || 'Codex Replica' }
    },
    providerRetryPolicy() {
      try {
        return typeof ctx?.llm?.providerRetryPolicy === 'function'
          ? ctx.llm.providerRetryPolicy(upstream)
          : undefined
      } catch {
        return undefined
      }
    },
    imageRequestPricing() {
      return undefined
    },
    imageRequestTarget(_route, _model, image) {
      return {
        width: image.width,
        height: image.height,
        maxImageBytes: image.bytes,
        imageTargetBytes: image.bytes,
      }
    },
    async listModels(route) {
      // DSH validates that every catalog entry belongs to the queried route,
      // so re-brand upstream entries with this route's provider id.
      const catalogOptions = snapshotCatalog()
      const models = await ctx.llm.listModels(upstream)
      const seen = new Set()
      const out = []
      for (const model of models ?? []) {
        const id = model?.id
        if (typeof id !== 'string' || id.length === 0 || seen.has(id)) continue
        if (!bindingModelAllowed(config, id)) continue
        seen.add(id)
        const modelProfile = profileFor(id, catalogOptions)
        const normalized = modelProfile?.synthetic === true || config.officialModelProfiles === false
          ? withBindingReasoning(config, { ...model })
          : normalizeOfficialRouteModelInfo(modelProfile, model, config)
        out.push({
          ...normalized,
          provider: route,
          id,
          name: model.name || id,
        })
      }
      return out
    },
    async resolveModel(route, model, signal, catalogOptions = snapshotCatalog()) {
      if (!bindingModelAllowed(config, model)) {
        throw modelNotAllowedError(model)
      }
      const info = await ctx.llm.resolveModelInfo(upstream, model, signal)
      const modelProfile = profileFor(model, catalogOptions)
      // Synthetic/unknown models do not invent Codex catalog capabilities, but
      // the upstream DSH provider still owns its selectable reasoning levels.
      const normalizedInfo = modelProfile?.synthetic === true || config.officialModelProfiles === false
        ? withBindingReasoning(config, info ?? {})
        : normalizeOfficialRouteModelInfo(modelProfile, info ?? {}, config)
      const { reasoning: _discardedReasoning, ...baseInfo } = normalizedInfo
      return {
        ...baseInfo,
        ...(normalizedInfo.reasoning === undefined ? {} : { reasoning: normalizedInfo.reasoning }),
        provider: route,
        id: model,
        name: info?.name ?? model,
      }
    },
    async prepareCall(route, model, signal) {
      // Keep the catalog selection used for DSH admission, but still snapshot
      // live MCP instructions and other request-scoped settings at dispatch.
      const catalog = snapshotCatalog()
      const info = await this.resolveModel(route, model, signal, catalog)
      return {
        model: info,
        stream: (options) => streamResponses(ctx, options, { ...presetConfigOverrides(config, options?.sessionId), modelCatalogJson: catalog.modelCatalogJson }),
      }
    },
    stream(options) {
      const catalog = snapshotCatalog()
      return streamResponses(ctx, options, { ...presetConfigOverrides(config, options?.sessionId), modelCatalogJson: catalog.modelCatalogJson })
    },
  }
}

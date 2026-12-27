// Shared Codex 0.179.0 HTTP header conventions for the Responses transport.
//
// These headers mirror the official `codex exec` request contract: static
// beta/exclusion negotiation headers, client metadata correlation headers,
// the derived User-Agent, and the trusted-OpenAI installation-id rule.

import { readFileSync } from 'node:fs'
import { protocolUuid } from './protocol-ids.js'

export const CODEX_CLIENT_VERSION = '0.179.0'
export const CODEX_BETA_FEATURES = 'remote_compaction_v2'
export const CODEX_EXCLUDE = 'tools,usage.attribution'
export const CODEX_EXCLUDE_STREAM_FIELDS = 'delta.sequence_number,reasoning.added.encrypted_content'
export const CODEX_ACCEPT_ENCODING = 'zstd,gzip'
export const CODEX_ROUTING_HINT_HEADER = 'x-codex-routing-hint'
export const CODEX_TURN_STATE_HEADER = 'x-codex-turn-state'

const TRUSTED_OPENAI_HOSTS = new Set([
  'api.openai.com',
  'chatgpt.com',
  'chatgpt-staging.com',
  'gov.chatgpt.com',
])

let cachedOsInfo

function unquote(value) {
  const text = String(value ?? '').trim()
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) return text.slice(1, -1)
  return text
}

function formatOsVersion(raw) {
  const text = unquote(raw)
  if (text.length === 0) return ''
  const parts = text.split('.')
  if (parts.length > 0 && parts.every((part) => /^\d+$/.test(part))) {
    const numbers = parts.map((part) => String(Number(part)))
    while (numbers.length < 3) numbers.push('0')
    return numbers.slice(0, 3).join('.')
  }
  return text
}

export function detectOsInfo() {
  if (cachedOsInfo !== undefined) return cachedOsInfo
  let name
  let version
  try {
    const entries = {}
    for (const line of readFileSync('/etc/os-release', 'utf8').split(/\r?\n/)) {
      const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim())
      if (match !== null) entries[match[1]] = unquote(match[2])
    }
    name = entries.NAME || entries.ID
    version = formatOsVersion(entries.VERSION_ID || entries.VERSION || '')
  } catch {
    // Non-Linux hosts or restricted environments fall back to Node's platform.
  }
  const fallbackName = process.platform === 'darwin' ? 'macOS' : process.platform
  cachedOsInfo = {
    name: name && name.length > 0 ? name : fallbackName,
    version: version && version.length > 0 ? version : 'unknown',
  }
  return cachedOsInfo
}

function detectArch(arch = process.arch) {
  const names = {
    x64: 'x86_64',
    arm64: 'aarch64',
    arm: 'arm',
    ia32: 'x86',
    riscv64: 'riscv64',
    ppc64: 'powerpc64',
    s390x: 's390x',
  }
  return names[arch] ?? arch
}

/**
 * Build the official Codex User-Agent shape:
 *   <originator>/<version> (<os name> <os version>; <arch>) <terminal> (<originator>; <version>)
 */
export function codexUserAgent({ originator = 'codex_exec', userAgent, env = process.env } = {}) {
  if (typeof userAgent === 'string' && userAgent.length > 0) return userAgent
  const os = detectOsInfo()
  const rawTerm = env?.TERM
  const term = typeof rawTerm === 'string' && rawTerm.length > 0
    ? rawTerm.replace(/[\x00-\x1f\x7f]/g, '')
    : ''
  const terminal = term.length > 0 ? term : 'unknown'
  return `${originator}/${CODEX_CLIENT_VERSION} (${os.name} ${os.version}; ${detectArch()}) ${terminal} (${originator}; ${CODEX_CLIENT_VERSION})`
}

/**
 * Official Codex attaches x-codex-installation-id only for trusted OpenAI API
 * destinations (not arbitrary custom/local gateways).
 */
export function isTrustedOpenAIUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return false
  let url
  try {
    url = new URL(rawUrl)
  } catch {
    return false
  }
  if (url.protocol !== 'https:') return false
  const host = url.hostname.toLowerCase()
  if (TRUSTED_OPENAI_HOSTS.has(host)) return true
  return host.endsWith('.openai.com')
    || host.endsWith('.chatgpt.com')
    || host.endsWith('.chatgpt-staging.com')
}

/**
 * Official Codex's Codex-backend routing hint:
 *   model=<model>[;tier=<tier>]
 * Only Codex backend auth (ChatGPT/subscription) sends this header.
 */
export function buildCodexRoutingHintHeader({ model, serviceTier } = {}) {
  if (typeof model !== 'string' || model.length === 0) return undefined
  if (typeof serviceTier === 'string' && serviceTier.length > 0) {
    return `model=${model};tier=${serviceTier}`
  }
  return `model=${model}`
}

/**
 * Build Codex's functional Responses request headers. Transport headers
 * (Authorization, Content-Type, Accept, User-Agent, Accept-Encoding) and
 * subscription-specific auth headers are supplied by the caller.
 */
export function buildCodexResponseHeaders({
  body,
  options = {},
  config = {},
  url,
  responsesLite = false,
  turnState,
} = {}) {
  const cm = body?.client_metadata && typeof body.client_metadata === 'object'
    ? body.client_metadata
    : undefined
  const headers = {
    'x-codex-beta-features': CODEX_BETA_FEATURES,
    'x-codex-exclude': CODEX_EXCLUDE,
    'x-codex-exclude-stream-fields': CODEX_EXCLUDE_STREAM_FIELDS,
  }
  const originator = typeof cm?.originator === 'string' && cm.originator.length > 0
    ? cm.originator
    : (typeof config.originator === 'string' && config.originator.length > 0
      ? config.originator
      : 'codex_exec')
  headers.originator = originator

  const fallbackSessionId = options.sessionId !== undefined && options.sessionId !== null
    ? String(protocolUuid(String(options.sessionId)))
    : undefined
  const sessionId = typeof cm?.session_id === 'string' && cm.session_id.length > 0
    ? cm.session_id
    : fallbackSessionId
  const threadId = typeof cm?.thread_id === 'string' && cm.thread_id.length > 0
    ? cm.thread_id
    : sessionId
  if (sessionId !== undefined && sessionId.length > 0) headers['session-id'] = sessionId
  if (threadId !== undefined && threadId.length > 0) {
    headers['thread-id'] = threadId
    headers['x-client-request-id'] = threadId
  }
  if (typeof cm?.['x-codex-window-id'] === 'string' && cm['x-codex-window-id'].length > 0) {
    headers['x-codex-window-id'] = cm['x-codex-window-id']
  }
  if (typeof cm?.['x-codex-turn-metadata'] === 'string' && cm['x-codex-turn-metadata'].length > 0) {
    headers['x-codex-turn-metadata'] = cm['x-codex-turn-metadata']
  }
  if (typeof cm?.['x-codex-parent-thread-id'] === 'string' && cm['x-codex-parent-thread-id'].length > 0) {
    headers['x-codex-parent-thread-id'] = cm['x-codex-parent-thread-id']
  }
  if (typeof cm?.['x-openai-subagent'] === 'string' && cm['x-openai-subagent'].length > 0) {
    headers['x-openai-subagent'] = cm['x-openai-subagent']
  }
  if (typeof cm?.['x-codex-installation-id'] === 'string'
    && cm['x-codex-installation-id'].length > 0
    && isTrustedOpenAIUrl(url)) {
    headers['x-codex-installation-id'] = cm['x-codex-installation-id']
  }
  if (responsesLite === true) {
    headers['x-openai-internal-codex-responses-lite'] = 'true'
  }
  if (typeof turnState === 'string' && turnState.length > 0) {
    headers[CODEX_TURN_STATE_HEADER] = turnState
  }
  return headers
}

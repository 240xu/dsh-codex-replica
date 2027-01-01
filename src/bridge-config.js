// Normalization and validation for Codex Replica provider bridge bindings.
//
// A binding mirrors one DSH provider (model catalog + credentials) under a new
// provider id and sends its requests through the Codex Responses transport.

import { isDeepStrictEqual } from 'node:util'
import { homedir, tmpdir } from 'node:os'
import { resolve, sep } from 'node:path'

export const SHAPING_DEFAULTS = Object.freeze({
  freeformApplyPatch: true,
  namespaces: true,
  toolSearch: true,
  toolSearchCall: true,
  toolSearchOutput: true,
  goalObjectiveContext: true,
  hostedWebSearch: true,
  toolsContext: true,
  skillsInstructions: true,
  deferTools: true,
})

export const PROTECTED_PROVIDER_IDS = new Set(['openai-codex'])
export const MAX_BRIDGE_BINDINGS = 32
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const DEFAULT_SUBSCRIPTION_BASE_URL = 'https://chatgpt.com/backend-api'

// Tool names that must never be exposed to the Codex model through the
// binding/preset `extraTools` opt-in. DSH-native orchestration/shell/file
// tools and MCP tools (which are governed by `mcpTools`) are excluded; the
// documented plugin tools and explicit worktree/voice/skydive opt-ins remain
// available. Keep this in sync with the public docs for `extraTools`.
export const BLOCKED_EXTRA_TOOL_NAMES = Object.freeze([
  'subagent',
  'subagent_fork',
  'subagent_claude_code',
  'subagent_codex',
  'plugin_manager',
  'bash',
  'pwsh',
  'workflow',
  'read',
  'write',
  'edit',
  'glob',
  'grep',
  'todo_write',
  'skill',
  'ask_user_question',
])
const BLOCKED_EXTRA_TOOL_PREFIXES = Object.freeze([
  'mcp__',
  'subagent_',
  'team_task_',
  'terminal_',
  'user_terminal_',
  'job_',
  'schedule_',
])

export function isBlockedExtraToolName(name) {
  if (typeof name !== 'string') return false
  const normalized = name.trim().toLowerCase()
  if (normalized.length === 0) return false
  if (BLOCKED_EXTRA_TOOL_NAMES.includes(normalized)) return true
  return BLOCKED_EXTRA_TOOL_PREFIXES.some((prefix) => normalized.startsWith(prefix))
}

// Runtime control keys that are valid on preset rows/modules but must never be
// supplied by a bridge binding: forwarded into adapter config they could
// change hook/trust behavior or other transport-wide switches.
export const FORBIDDEN_RUNTIME_BINDING_KEYS = Object.freeze(new Set([
  'sessionflagstoml',
  'sessionflags',
  'hookstates',
  'hookmodel',
  'hookoutputdir',
  'hooksenabled',
  'hooksbypasstrust',
  'hookstrustproject',
  'hooksenvmode',
  'hooks',
  'features',
  'modelprofile',
  'modelmessages',
  'mcptools',
  'enableexectool',
  'enableupdateplan',
  'updateplanenabled',
  'codemodealltoolsschema',
  'hostskillsread',
  'pathlesshostskills',
  'multitenantconfig',
  'multiagentconfig',
  'multiagentenabled',
  'multiagentversion',
  'collabenabled',
  'agentsenabled',
  'agents',
  'tokenbudget',
  'websearch',
  'includeauth',
  'autocompactfallbackprompt',
  'autocompactfallbackbuffertokens',
  'streamidletimeoutms',
  'maxwaittimeoutms',
  'minwaittimeoutms',
  'defaultwaittimeoutms',
  'imagegeneration',
  'imagegenerationanimation',
  'skill',
  'skills',
]))

export function isForbiddenRuntimeBindingKey(key) {
  return FORBIDDEN_RUNTIME_BINDING_KEYS.has(normalizedKey(key))
}

const BINDING_RUNTIME_FIELDS = Object.freeze([
  'provider',
  'upstreamProvider',
  'displayName',
  'transport',
  'auth',
  'baseURL',
  'credentialMode',
  'apiKeyEnv',
  'officialModelProfiles',
  'sendMaxOutputTokens',
  'freeformApplyPatch',
  'namespaces',
  'toolSearch',
  'toolSearchCall',
  'toolSearchOutput',
  'goalObjectiveContext',
  'hostedWebSearch',
  'toolsContext',
  'skillsInstructions',
  'deferTools',
  'enabled',
  'models',
  'endpoint',
  'captureFile',
  'env',
  'extraTools',
  'webFetch',
  'includeDshSkills',
  'requirementsLayers',
  'requirementsPath',
  'catalogPath',
  'codexHome',
  'codexProfile',
  'modelCatalogJson',
  'reviewModel',
  'review_model',
  'environmentTimezone',
  'environment_timezone',
  'reasoningEffort',
  'userAgent',
  'originator',
])

// Only documented binding fields may reach the runtime adapter. Unknown
// persisted extension fields stay in config for forward-compatible editing
// but never become runtime switches.
export function bindingRuntimeConfig(binding) {
  const out = {}
  if (binding === null || typeof binding !== 'object' || Array.isArray(binding)) return out
  for (const key of BINDING_RUNTIME_FIELDS) {
    if (Object.hasOwn(binding, key) && binding[key] !== undefined) out[key] = binding[key]
  }
  return out
}

// Env var names that can change code execution/loading in child processes.
// CODEX_HOME is blocked from the settings surface (documented bindings use
// `codexHome`/`catalogPath`); direct profile configuration keeps its
// documented env.CODEX_HOME catalog feature.
export const SETTINGS_BLOCKED_ENV_KEYS = Object.freeze(new Set([
  'NODE_OPTIONS',
  'CODEX_HOME',
  'NODE_PATH',
  'NODE_REPL_EXTERNAL_MODULE',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'BASH_ENV',
  'ENV',
  'PERL5OPT',
  'RUBYOPT',
  'JAVA_TOOL_OPTIONS',
  'PYTHONSTARTUP',
]))

const ENV_KEY_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
const RAW_PATH_VALUE = /^[^\u0000-\u001f\u007f]+$/

function isAbsoluteFilesystemPath(value) {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
}

function hasPathTraversalSegment(value) {
  return value.split(/[\\/]/).some((segment) => segment === '..')
}

function allowedPathRoots() {
  const roots = new Set([
    '/tmp',
    '/var/tmp',
    resolve(tmpdir()),
    resolve(homedir(), '.codex'),
    resolve(process.cwd()),
  ])
  return [...roots]
}

function isAllowedPath(value, { allowRelative = false } = {}) {
  if (typeof value !== 'string' || value.length === 0) return false
  if (value.trim() !== value || !RAW_PATH_VALUE.test(value)) return false
  if (hasPathTraversalSegment(value)) return false
  if (!isAbsoluteFilesystemPath(value)) {
    if (!allowRelative || /[\\/]/.test(value)) return false
  }
  const resolved = resolve(value)
  return allowedPathRoots().some((root) => resolved === root || resolved.startsWith(root.endsWith(sep) ? root : `${root}${sep}`))
}
const SENSITIVE_KEY_NAMES = new Set([
  'apikey',
  'xapikey',
  'apikeyvalue',
  'secret',
  'secretkey',
  'secretaccesskey',
  'clientsecret',
  'privatekey',
  'signingkey',
  'encryptionkey',
  'masterkey',
  'accesskey',
  'accesskeyid',
  'keyid',
  'token',
  'authtoken',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'password',
  'passwd',
  'authorization',
  'proxyauthorization',
  'cookie',
  'setcookie',
  'auth',
  'jwt',
  'session',
  'sessionid',
  'phpsessid',
  'jsessionid',
  'sas',
  'connectionstring',
  'dsn',
  'signature',
  'authcode',
  'oauthcode',
  'codeverifier',
  'csrf',
  'xsrf',
  'webhook',
  'webhookurl',
  'authvalue',
  'bearer',
  'storepass',
  'keypass',
  'keys',
])
const SENSITIVE_KEY_SUFFIXES = [
  'apikey',
  'secret',
  'token',
  'password',
  'passwd',
  'credential',
  'credentials',
  'authorization',
  'cookie',
  'privatekey',
  'signingkey',
  'encryptionkey',
  'masterkey',
  'accesskey',
  'accesskeyid',
  'keyid',
  'sas',
  'signature',
  'webhook',
  'webhookurl',
  'authvalue',
  'storepass',
  'keypass',
  'codeverifier',
  'authcode',
  'oauthcode',
]
const TOKEN_COUNTER_WORDS = new Set([
  'max',
  'min',
  'num',
  'n',
  'input',
  'output',
  'context',
  'prompt',
  'completion',
  'generated',
  'audio',
  'text',
  'image',
  'video',
  'vision',
  'speech',
  'tool',
  'embed',
  'embedding',
  'new',
  'billable',
  'uncached',
  'total',
  'cached',
  'cache',
  'reasoning',
  'budget',
  'buffer',
  'threshold',
  'limit',
  'compact',
  'auto',
  'window',
  'used',
  'remaining',
  'sync',
])
const LAST_SENSITIVE_TOKENS = new Set([
  'key',
  'secret',
  'token',
  'tokens',
  'password',
  'passwd',
  'pass',
  'pwd',
  'passphrase',
  'pat',
  'credential',
  'credentials',
  'authorization',
  'cookie',
  'apikey',
  'header',
  'headers',
])
const ANY_SENSITIVE_TOKENS = new Set([
  'secret',
  'password',
  'passwd',
  'passphrase',
  'credential',
  'credentials',
  'cookie',
  'authorization',
])
const REFERENCE_SUFFIX_TOKENS = new Set(['path', 'file', 'dir', 'name', 'url', 'env', 'type', 'mode'])
const COMPOUND_KEY_PREFIXES = new Set(['private', 'secret', 'signing', 'encryption', 'master', 'access', 'api', 'auth', 'client'])
export const REDACTED_VALUE = '[REDACTED]'
const CREDENTIAL_MODES = new Set(['bearer', 'source-headers', 'none'])

function normalizedKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, '')
}

function keyTokens(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Za-z])([0-9]+)/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((token) => token.toLowerCase())
}

export function isSensitiveKey(key) {
  const normalized = normalizedKey(key)
  if (normalized.length === 0) return false
  if (normalized === 'header' || normalized.endsWith('headers')) return true
  const withoutTrailingDigits = normalized.replace(/[0-9]+$/, '')
  const tokens = keyTokens(key)
  while (tokens.length > 0 && /^[0-9]+$/.test(tokens[tokens.length - 1])) tokens.pop()
  if (tokens.length === 0) return false
  const last = tokens[tokens.length - 1]
  if (last === 'tokens') {
    const prefix = tokens.slice(0, -1)
    return !prefix.some((token) => TOKEN_COUNTER_WORDS.has(token))
  }
  if (tokens.includes('webhook')) return true
  const candidates = [withoutTrailingDigits]
  if (withoutTrailingDigits.endsWith('s') && withoutTrailingDigits.length > 3) {
    candidates.push(withoutTrailingDigits.slice(0, -1))
  }
  if (candidates.some((candidate) => SENSITIVE_KEY_NAMES.has(candidate))) return true
  for (const candidate of candidates) {
    for (const suffix of SENSITIVE_KEY_SUFFIXES) {
      if (candidate.endsWith(suffix)) return true
    }
  }
  const isPublicKey = last === 'key' && tokens.includes('public') && !tokens.some((token) => token === 'private' || token === 'secret')
  if (REFERENCE_SUFFIX_TOKENS.has(last) || isPublicKey) return false
  if (last === 'auth') {
    if (normalized !== 'auth' && tokens.length > 1) return true
  } else if (LAST_SENSITIVE_TOKENS.has(last)) {
    return true
  }
  if (tokens.some((token) => ANY_SENSITIVE_TOKENS.has(token))) return true
  if (
    tokens.includes('key')
    && tokens.some((token) => COMPOUND_KEY_PREFIXES.has(token))
    && !tokens.includes('public')
  ) return true
  return false
}

export function isSensitiveQueryName(name) {
  if (isSensitiveKey(name)) return true
  const normalized = normalizedKey(name)
  return normalized === 'sig'
    || normalized === 'signature'
    || normalized.endsWith('signature')
    || normalized === 'code'
    || normalized === 'codeverifier'
    || normalized === 'nonce'
    || normalized === 'bearer'
    || normalized === 'authvalue'
    || normalized === 'webhook'
    || normalized === 'webhookurl'
}

// Userinfo may contain a raw `@` (WHATWG URLs use the last `@` in the
// authority as the delimiter), so the prefix class is greedy up to the last
// `@` before the authority ends at `/`, `?`, `#`, whitespace or quotes.
const URL_SCHEME_USERINFO = /(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s"'<>]*@)([^/\s"'<>]*)/gi
const URL_PROTOCOL_RELATIVE_USERINFO = /(^|[\s"'(=,;:\[])(\/\/)([^/\s"'<>]*@)([^/\s"'<>]*)/g
const SCHEMELESS_USERINFO = /^(\s*)([^\s/@:]+:[^\s/?#]+)@(\[[0-9a-fA-F:]+\](?::\d+)?|[A-Za-z0-9._-]+(?::\d+)?)((?:[/?#].*)?)(\s*)$/
const SCHEME_URL_TOKEN = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>]+/g
const SENSITIVE_BARE_ASSIGNMENT = /(?<![A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]*)(\s*=\s*)/gi
const SENSITIVE_COLON_ASSIGNMENT = /(?<![A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]*)(\s*:\s*)/gi
const JSON_SENSITIVE_STRING_PAIR = /(["'])([A-Za-z_][A-Za-z0-9_.-]*)\1(\s*:\s*)(["'])((?:\\.|[^\\])*?)\4/g

function decodeQueryName(rawName) {
  try {
    return decodeURIComponent(rawName.replace(/\+/g, ' '))
  } catch {
    return rawName
  }
}

function redactKeyValueSegments(segmentText) {
  let changed = false
  const parts = segmentText.split(/([&;])/)
  for (let index = 0; index < parts.length; index += 2) {
    const part = parts[index]
    const equals = part.indexOf('=')
    if (equals <= 0) continue
    const rawName = part.slice(0, equals)
    if (!isSensitiveQueryName(decodeQueryName(rawName))) continue
    const value = part.slice(equals + 1)
    if (value.length === 0 || value === REDACTED_VALUE) continue
    parts[index] = `${rawName}=${REDACTED_VALUE}`
    changed = true
  }
  return changed ? parts.join('') : segmentText
}

function redactUrlToken(token) {
  // Known webhook URL shapes carry their bearer token in the path.
  token = token.replace(
    /^([a-z][a-z0-9+.-]*:\/\/hooks\.slack\.com\/services\/)[^/?#]+(?:\/[^/?#]+)?(?:\/[^/?#]+)?/i,
    `$1${REDACTED_VALUE}`,
  )
  token = token.replace(
    /^([a-z][a-z0-9+.-]*:\/\/(?:[A-Za-z0-9-]+\.)?discord(?:app)?\.com\/api\/webhooks\/)[^/?#]+(?:\/[^/?#]+)?/i,
    `$1${REDACTED_VALUE}`,
  )
  const hashIndex = token.indexOf('#')
  const beforeHash = hashIndex >= 0 ? token.slice(0, hashIndex) : token
  const fragment = hashIndex >= 0 ? token.slice(hashIndex + 1) : undefined
  const queryIndex = beforeHash.indexOf('?')
  const path = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash
  const query = queryIndex >= 0 ? beforeHash.slice(queryIndex + 1) : undefined
  const maskedPath = query === undefined ? path : `${path}?${redactKeyValueSegments(query)}`
  const maskedFragment = fragment === undefined ? undefined : redactKeyValueSegments(fragment)
  return `${maskedPath}${maskedFragment === undefined ? '' : `#${maskedFragment}`}`
}

function redactSchemeToken(token) {
  const pieces = token.split(/(?<=[,;])(?=[A-Za-z][A-Za-z0-9+.-]*:\/\/)/)
  let changed = false
  const masked = pieces.map((piece) => {
    let end = piece.length
    while (end > 0 && ')]},.;'.includes(piece[end - 1])) end -= 1
    const core = piece.slice(0, end)
    const suffix = piece.slice(end)
    if (core.length === 0) return piece
    const redactedCore = redactUrlToken(core)
    if (redactedCore !== core) changed = true
    return `${redactedCore}${suffix}`
  }).join('')
  return { masked, changed }
}

function redactJsonStringPairs(text) {
  return text.replace(JSON_SENSITIVE_STRING_PAIR, (match, quote, name, separator, valueQuote, value) => {
    if (!isSensitiveKey(name) && !isSensitiveQueryName(name)) return match
    if (value.length === 0 || value === REDACTED_VALUE) return match
    return `${quote}${name}${quote}${separator}${valueQuote}${REDACTED_VALUE}${valueQuote}`
  })
}

function assignmentLineEnd(text, start) {
  let end = start
  while (end < text.length && text[end] !== '\n' && text[end] !== '\r') end += 1
  return end
}

function isHeaderLikeSensitiveKey(name) {
  const normalized = normalizedKey(name)
  return normalized === 'authorization'
    || normalized === 'proxyauthorization'
    || normalized === 'cookie'
    || normalized === 'setcookie'
}

function parseAssignmentValue(text, start, delimiters, headerLike = false) {
  if (start >= text.length) return undefined
  const first = text[start]
  if (first === '"' || first === "'") {
    let index = start + 1
    let value = ''
    while (index < text.length) {
      const char = text[index]
      if (char === '\\' && index + 1 < text.length) {
        value += text[index + 1]
        index += 2
        continue
      }
      if (char === first) return { value, end: index + 1, quote: first }
      if (char === '\n' || char === '\r') return { value, end: index, quote: first, unterminated: true }
      value += char
      index += 1
    }
    return { value, end: text.length, quote: first, unterminated: true }
  }
  if (headerLike) {
    // Header-style values (Authorization/Cookie/Set-Cookie/Digest) can contain
    // multiple delimiter-separated parameters or leading punctuation; mask the
    // whole value through the end of the line instead of stopping early.
    const end = assignmentLineEnd(text, start)
    if (end === start) return undefined
    return { value: text.slice(start, end), end, quote: '' }
  }
  const bearer = /^(?:Bearer|Basic|Token|Digest)\s+/i.exec(text.slice(start))
  const valueStart = bearer === null ? start : start + bearer[0].length
  if (valueStart >= text.length) {
    if (bearer !== null) return { value: text.slice(start), end: text.length, quote: '' }
    return undefined
  }
  const firstValue = text[valueStart]
  if (delimiters.test(firstValue) || firstValue === '<' || firstValue === '[' || firstValue === '{') {
    // A leading delimiter or angle-bracketed value must not make the whole
    // secret invisible to the redactor.
    if (firstValue === '<' || firstValue === '[' || firstValue === '{') {
      const closer = firstValue === '<' ? '>' : firstValue === '[' ? ']' : '}'
      const close = text.indexOf(closer, valueStart + 1)
      const lineEnd = assignmentLineEnd(text, valueStart)
      if (close !== -1 && close < lineEnd) {
        return { value: text.slice(valueStart, close + 1), end: close + 1, quote: '' }
      }
      return { value: text.slice(valueStart, lineEnd), end: lineEnd, quote: '' }
    }
    let end = valueStart + 1
    while (
      end < text.length
      && text[end] !== '\n'
      && text[end] !== '\r'
      && text[end] !== ';'
    ) end += 1
    return { value: text.slice(valueStart, end), end, quote: '' }
  }
  let end = valueStart
  while (end < text.length && !delimiters.test(text[end])) end += 1
  if (end === valueStart) return undefined
  return { value: text.slice(valueStart, end), end, quote: '' }
}

function redactAssignments(text, { pattern, delimiters }) {
  let result = ''
  let cursor = 0
  let changed = false
  const regex = new RegExp(pattern.source, pattern.flags)
  let match
  while ((match = regex.exec(text)) !== null) {
    const [full, name, separator] = match
    if (!isSensitiveKey(name) && !isSensitiveQueryName(name)) {
      // Keep scanning inside non-sensitive values (e.g. `FOO=token=SECRET`).
      regex.lastIndex = match.index + 1
      continue
    }
    const valueStart = match.index + name.length + separator.length
    const parsed = parseAssignmentValue(text, valueStart, delimiters, isHeaderLikeSensitiveKey(name))
    if (parsed === undefined || parsed.value.length === 0 || parsed.value === REDACTED_VALUE) {
      regex.lastIndex = match.index + full.length
      continue
    }
    result += text.slice(cursor, match.index)
    const closingQuote = parsed.unterminated === true ? '' : parsed.quote
    result += `${name}${separator}${parsed.quote}${REDACTED_VALUE}${closingQuote}`
    cursor = parsed.end
    regex.lastIndex = parsed.end
    changed = true
  }
  if (!changed) return text
  result += text.slice(cursor)
  return result
}

function redactBareAssignments(text) {
  return redactAssignments(text, { pattern: SENSITIVE_BARE_ASSIGNMENT, delimiters: /[\s;&,"']/ })
}

function redactColonAssignments(text) {
  return redactAssignments(text, { pattern: SENSITIVE_COLON_ASSIGNMENT, delimiters: /[\s,;'"<>}\]]/ })
}

function redactNonUrlText(text) {
  let output = redactJsonStringPairs(text)
  if (/[?#].*=/.test(output)) output = redactUrlToken(output)
  output = redactColonAssignments(output)
  return redactBareAssignments(output)
}

/**
 * Mask URL userinfo and sensitive query/fragment parameter values for
 * settings responses. This never mutates or replaces persisted config values.
 */
export function redactSensitiveString(value) {
  if (typeof value !== 'string' || value.length === 0) return value
  let output = value
  if (output.includes('@')) {
    let userinfoChanged = false
    const schemeRedacted = output.replace(URL_SCHEME_USERINFO, `$1${REDACTED_VALUE}@$3`)
    if (schemeRedacted !== output) {
      output = schemeRedacted
      userinfoChanged = true
    }
    const protocolRelative = output.replace(URL_PROTOCOL_RELATIVE_USERINFO, `$1$2${REDACTED_VALUE}@$4`)
    if (protocolRelative !== output) {
      output = protocolRelative
      userinfoChanged = true
    }
    if (!userinfoChanged) {
      const match = SCHEMELESS_USERINFO.exec(output)
      if (match !== null) {
        output = `${match[1]}${REDACTED_VALUE}@${match[3]}${match[4]}${match[5]}`
      }
    }
  }
  let result = ''
  let lastIndex = 0
  const tokenPattern = new RegExp(SCHEME_URL_TOKEN.source, 'g')
  let match
  while ((match = tokenPattern.exec(output)) !== null) {
    result += redactNonUrlText(output.slice(lastIndex, match.index))
    result += redactSchemeToken(match[0]).masked
    lastIndex = match.index + match[0].length
  }
  result += redactNonUrlText(output.slice(lastIndex))
  return result
}

/**
 * Mask sensitive URL credentials/query parameters for display. URLs without
 * sensitive parts are returned unchanged to avoid canonicalizing them.
 */
export function redactSensitiveUrl(value) {
  return redactSensitiveString(value)
}

function redactValueForResponse(value, seen = new WeakSet()) {
  if (typeof value === 'string') return redactSensitiveString(value)
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return undefined
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => redactValueForResponse(entry, seen)).filter((entry) => entry !== undefined)
    }
    const output = {}
    for (const [key, entry] of Object.entries(value)) {
      output[key] = redactValueForResponse(entry, seen)
    }
    return output
  } finally {
    seen.delete(value)
  }
}

/** Return a settings-safe copy of a normalized binding without mutating it. */
export function redactBindingForResponse(binding) {
  if (binding === null || typeof binding !== 'object' || Array.isArray(binding)) return binding
  return redactValueForResponse(binding)
}

function restoreFieldValue(incoming, current, redact) {
  if (typeof incoming === 'string') {
    if (
      typeof current === 'string'
      && incoming !== current
      && incoming.includes(REDACTED_VALUE)
      && redact(current) === incoming
    ) {
      return current
    }
    return incoming
  }
  if (Array.isArray(incoming)) {
    if (!Array.isArray(current)) return incoming
    return incoming.map((entry, index) => {
      if (!containsRedactedPlaceholder(entry)) return entry
      // Unchanged echo (same length and shape per slot) can be restored
      // positionally without cross-assigning credentials.
      if (incoming.length === current.length) {
        const samePosition = current[index]
        if (typeof entry === 'string') {
          if (typeof samePosition === 'string' && samePosition !== entry && redact(samePosition) === entry) {
            return samePosition
          }
        } else if (
          samePosition !== null && typeof samePosition === 'object'
          && isDeepStrictEqual(redactValueForResponse(samePosition), entry)
        ) {
          return restoreFieldValue(entry, samePosition, redact)
        }
      }
      if (typeof entry === 'string') {
        const matches = current.filter((candidate) => (
          typeof candidate === 'string' && candidate !== entry && redact(candidate) === entry
        ))
        return matches.length === 1 ? matches[0] : entry
      }
      const matches = current.filter((candidate) => isDeepStrictEqual(redactValueForResponse(candidate), entry))
      if (matches.length === 1) return restoreFieldValue(entry, matches[0], redact)
      return entry
    })
  }
  if (incoming !== null && typeof incoming === 'object') {
    const output = {}
    for (const [key, entry] of Object.entries(incoming)) {
      const currentEntry = current !== null && typeof current === 'object' && !Array.isArray(current)
        ? current[key]
        : undefined
      output[key] = restoreFieldValue(entry, currentEntry, redact)
    }
    return output
  }
  return incoming
}

/**
 * Restore redacted placeholder values from the current persisted binding when
 * a settings client echoes a redacted GET payload back on save.
 */
export function restoreRedactedBinding(incoming, current) {
  if (incoming === null || typeof incoming !== 'object' || Array.isArray(incoming)) return incoming
  const output = {}
  const currentBinding = current !== null && typeof current === 'object' && !Array.isArray(current) ? current : {}
  for (const [key, entry] of Object.entries(incoming)) {
    const currentEntry = currentBinding[key]
    output[key] = restoreFieldValue(entry, currentEntry, redactSensitiveString)
  }
  return output
}

function containsRedactedPlaceholder(value, seen = new WeakSet()) {
  if (typeof value === 'string') {
    return /\[REDACTED\]@|=\s*\[REDACTED\](?=$|[&#,;\s"'<>)\]])|:\s*\[REDACTED\](?=$|[,\s"'<>}\])])|\[REDACTED\](?=$|[/?#&,;\s"'<>)\]])|["']\[REDACTED\]["']|%5BREDACTED%5D/.test(value)
  }
  if (value === null || typeof value !== 'object') return false
  if (seen.has(value)) return false
  seen.add(value)
  try {
    if (Array.isArray(value)) return value.some((entry) => containsRedactedPlaceholder(entry, seen))
    return Object.values(value).some((entry) => containsRedactedPlaceholder(entry, seen))
  } finally {
    seen.delete(value)
  }
}

/** Whether a binding still contains a redaction placeholder rather than a real value. */
export function hasRedactedPlaceholder(binding) {
  return containsRedactedPlaceholder(binding)
}

function sanitizeBindingValue(value, seen = new WeakSet(), depth = 0) {
  if (value === null || typeof value !== 'object') return value
  // Fail closed past a generous nesting limit instead of returning raw values.
  if (depth > 64) return undefined
  if (seen.has(value)) return undefined
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value
        .map((entry) => sanitizeBindingValue(entry, seen, depth + 1))
        .filter((entry) => entry !== undefined)
    }
    const output = {}
    for (const [key, entry] of Object.entries(value)) {
      if (key.startsWith('__') || key === 'constructor' || key === 'prototype' || isSensitiveKey(key)) continue
      const clean = sanitizeBindingValue(entry, seen, depth + 1)
      if (clean !== undefined || entry === undefined) output[key] = clean
    }
    return output
  } finally {
    seen.delete(value)
  }
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function requireProviderId(value, label, index) {
  const id = text(value)
  if (!PROVIDER_ID.test(id)) {
    throw new Error(`bindings[${index}].${label} must be a provider id matching ${PROVIDER_ID}`)
  }
  return id
}

function requireBaseURL(value, label, index, { httpsOnly = false } = {}) {
  const url = text(value)
  if (url.length === 0) throw new Error(`bindings[${index}].${label} is required`)
  if (/[\u0000-\u0020\u007f]/.test(url)) {
    throw new Error(`bindings[${index}].${label} must not contain whitespace or control characters`)
  }
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`bindings[${index}].${label} must be an absolute URL`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`bindings[${index}].${label} must be an http(s) URL`)
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error(`bindings[${index}].${label} must not contain credentials`)
  }
  if (httpsOnly && parsed.protocol !== 'https:') {
    throw new Error(`bindings[${index}].${label} must be an https URL for subscription auth`)
  }
  return url.replace(/\/+$/, '')
}

function optionalModels(value, index) {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error(`bindings[${index}].models must be an array`)
  const models = []
  const seen = new Set()
  for (const raw of value) {
    const id = text(raw)
    if (id.length === 0) throw new Error(`bindings[${index}].models entries must be non-empty strings`)
    if (CONTROL_CHARS.test(id)) throw new Error(`bindings[${index}].models entries must not contain control characters`)
    if (seen.has(id)) continue
    seen.add(id)
    models.push(id)
  }
  return models
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isValidRequirementLayerEntry(entry) {
  if (typeof entry === 'string') return true
  if (!isRecord(entry)) return false
  for (const key of [
    'text',
    'path',
    'file',
    'source',
    'managedDir',
    'windowsManagedDir',
    'managed_dir',
    'windows_managed_dir',
  ]) {
    if (entry[key] !== undefined && typeof entry[key] !== 'string') return false
  }
  for (const key of ['allowManagedHooksOnly', 'allow_managed_hooks_only']) {
    if (entry[key] !== undefined && typeof entry[key] !== 'boolean') return false
  }
  for (const key of ['hooks', 'hookEvents']) {
    if (entry[key] !== undefined && !isRecord(entry[key])) return false
  }
  return (typeof entry.text === 'string' && entry.text.length > 0)
    || (typeof entry.path === 'string' && entry.path.length > 0)
    || (typeof entry.file === 'string' && entry.file.length > 0)
    || isRecord(entry.hooks)
    || isRecord(entry.hookEvents)
}

function validateExtensionFields(input, index) {
  for (const key of [
    'codexHome',
    'catalogPath',
    'codexProfile',
    'captureFile',
    'requirementsPath',
    'reviewModel',
    'review_model',
    'environmentTimezone',
    'environment_timezone',
  ]) {
    const value = input[key]
    if (value === undefined) continue
    if (typeof value !== 'string') {
      throw new Error(`bindings[${index}].${key} must be a string`)
    }
    if (/[\u0000-\u001f\u007f]/.test(value)) {
      throw new Error(`bindings[${index}].${key} must not contain control characters`)
    }
    if (['codexHome', 'catalogPath', 'captureFile', 'requirementsPath'].includes(key) && value.length > 0) {
      if (!isAllowedPath(value, { allowRelative: key === 'captureFile' })) {
        throw new Error(`bindings[${index}].${key} must be an absolute path inside an allowed root (temp, CODEX_HOME, or current workspace)`)
      }
    }
  }
  for (const key of ['webFetch', 'includeDshSkills']) {
    const value = input[key]
    if (value === undefined) continue
    if (typeof value !== 'boolean') {
      throw new Error(`bindings[${index}].${key} must be a boolean`)
    }
  }
  if (input.extraTools !== undefined) {
    if (
      !Array.isArray(input.extraTools)
      || input.extraTools.some((entry) => typeof entry !== 'string' || entry.trim().length === 0)
    ) {
      throw new Error(`bindings[${index}].extraTools must be an array of non-empty strings`)
    }
  }
  if (input.env !== undefined) {
    if (!isRecord(input.env) || Object.values(input.env).some((entry) => typeof entry !== 'string')) {
      throw new Error(`bindings[${index}].env must be an object of string values`)
    }
    for (const [key, value] of Object.entries(input.env)) {
      if (!ENV_KEY_NAME.test(key) || CONTROL_CHARS.test(key)) {
        throw new Error(`bindings[${index}].env keys must be valid environment variable names without control characters`)
      }
      if (CONTROL_CHARS.test(value)) {
        throw new Error(`bindings[${index}].env values must not contain control characters`)
      }
      if (key.toUpperCase() !== 'CODEX_HOME' && SETTINGS_BLOCKED_ENV_KEYS.has(key.toUpperCase())) {
        throw new Error(`bindings[${index}].env must not set ${key.toUpperCase()}`)
      }
    }
  }
  if (input.requirementsLayers !== undefined) {
    if (
      !Array.isArray(input.requirementsLayers)
      || input.requirementsLayers.some((entry) => !isValidRequirementLayerEntry(entry))
    ) {
      throw new Error(`bindings[${index}].requirementsLayers must be an array of strings or layer objects`)
    }
  }
  if (input.modelCatalogJson !== undefined) {
    const value = input.modelCatalogJson
    if (typeof value !== 'string' && !isRecord(value)) {
      throw new Error(`bindings[${index}].modelCatalogJson must be a string or object`)
    }
  }
  if (input.displayName !== undefined) {
    if (typeof input.displayName !== 'string') {
      throw new Error(`bindings[${index}].displayName must be a string`)
    }
    if (/[\u0000-\u001f\u007f]/.test(input.displayName)) {
      throw new Error(`bindings[${index}].displayName must not contain control characters`)
    }
  }
}

/** Whether a binding exposes the given model. An omitted allowlist means all models. */
export function bindingModelAllowed(binding, model) {
  if (!Array.isArray(binding?.models)) return true
  return binding.models.includes(String(model ?? ''))
}

/** Build the structured rejection for a model outside the binding allowlist. */
export function modelNotAllowedError(model, kind = 'model') {
  const label = kind === 'reviewModel' ? 'reviewModel' : 'model'
  const message = `codex-replica: ${label} "${String(model)}" is not allowed by this provider binding`
  const error = new Error(message)
  error.code = 'UNKNOWN_MODEL'
  error.failure = { message, code: 'UNKNOWN_MODEL' }
  return error
}

/**
 * Preserve public transport extensions such as captureFile. Double-underscore
 * fields belong to the live transport, never to a persisted binding.
 */
export function normalizeBinding(input, index = 0) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error(`bindings[${index}] must be an object`)
  }
  const {
    id: _legacyId,
    sourceProvider: _legacySourceProvider,
    source: _legacySource,
    baseURL: rawBaseURL,
    apiKeyEnv: rawApiKeyEnv,
    endpoint: rawEndpoint,
    models: rawModels,
    credentialMode: rawCredentialMode,
    officialModelProfiles: rawOfficialModelProfiles,
    sendMaxOutputTokens: rawSendMaxOutputTokens,
    ...rest
  } = input
  // Inline secrets must never enter the persisted binding or the settings
  // response; credentials are referenced by name through apiKeyEnv instead.
  const sanitizedRest = sanitizeBindingValue(rest)
  for (const key of Object.keys(rest)) delete rest[key]
  Object.assign(rest, sanitizedRest)
  for (const key of Object.keys(rest)) {
    if (isForbiddenRuntimeBindingKey(key)) delete rest[key]
  }
  if (Array.isArray(rest.extraTools)) {
    rest.extraTools = rest.extraTools.filter((name) => !isBlockedExtraToolName(name))
  }
  validateExtensionFields(input, index)
  const provider = requireProviderId(input.provider ?? input.id, 'provider', index)
  if (PROTECTED_PROVIDER_IDS.has(provider)) {
    throw new Error(`bindings[${index}].provider "${provider}" is owned by another provider plugin; choose an alias provider id`)
  }
  if (input.auth !== undefined && typeof input.auth !== 'string') {
    throw new Error(`bindings[${index}].auth must be a string`)
  }
  const auth = text(input.auth) || 'api-key'
  if (auth !== 'api-key' && auth !== 'subscription') {
    throw new Error(`bindings[${index}].auth must be "api-key" or "subscription"`)
  }
  const rawUpstream = input.upstreamProvider ?? input.sourceProvider ?? input.source
  const upstreamProvider = requireProviderId(
    text(rawUpstream).length > 0 ? rawUpstream : (auth === 'subscription' ? 'openai-codex' : rawUpstream),
    'upstreamProvider',
    index,
  )
  if (upstreamProvider === provider) {
    throw new Error(`bindings[${index}].provider must differ from upstreamProvider`)
  }
  if (input.transport !== undefined && typeof input.transport !== 'string') {
    throw new Error(`bindings[${index}].transport must be a string`)
  }
  const transport = text(input.transport) || 'responses'
  if (transport !== 'responses' && transport !== 'chat-completions' && transport !== 'forward') {
    throw new Error(`bindings[${index}].transport must be "responses", "chat-completions", or "forward"`)
  }
  if (auth === 'subscription' && transport !== 'responses') {
    throw new Error(`bindings[${index}] with auth "subscription" requires transport "responses"`)
  }
  const forwarded = transport !== 'responses'
  let baseURL = ''
  if (!forwarded) {
    baseURL = text(rawBaseURL)
    if (baseURL.length === 0) {
      baseURL = auth === 'subscription'
        ? DEFAULT_SUBSCRIPTION_BASE_URL
        : ''
    }
    if (baseURL.length === 0) throw new Error(`bindings[${index}].baseURL is required`)
    baseURL = requireBaseURL(baseURL, 'baseURL', index, { httpsOnly: auth === 'subscription' })
  }
  let apiKeyEnv = text(rawApiKeyEnv)
  let credentialMode
  if (auth === 'api-key' && !forwarded) {
    if (rawCredentialMode !== undefined && typeof rawCredentialMode !== 'string') {
      throw new Error(`bindings[${index}].credentialMode must be a string`)
    }
    const rawMode = text(rawCredentialMode)
    credentialMode = rawMode || 'bearer'
    if (!CREDENTIAL_MODES.has(credentialMode)) {
      throw new Error(`bindings[${index}].credentialMode must be "bearer", "source-headers", or "none"`)
    }
    if (credentialMode === 'bearer' && apiKeyEnv.length === 0) {
      throw new Error(`bindings[${index}].apiKeyEnv is required for api-key auth`)
    }
  }
  let officialModelProfiles
  if (auth === 'api-key' && !forwarded && rawOfficialModelProfiles !== undefined) {
    if (typeof rawOfficialModelProfiles !== 'boolean') {
      throw new Error(`bindings[${index}].officialModelProfiles must be a boolean`)
    }
    officialModelProfiles = rawOfficialModelProfiles
  }
  let sendMaxOutputTokens
  if (auth === 'api-key' && !forwarded && rawSendMaxOutputTokens !== undefined) {
    if (typeof rawSendMaxOutputTokens !== 'boolean') {
      throw new Error(`bindings[${index}].sendMaxOutputTokens must be a boolean`)
    }
    sendMaxOutputTokens = rawSendMaxOutputTokens
  }
  const displayName = text(input.displayName) || provider
  const shaping = {}
  for (const [key, fallback] of Object.entries(SHAPING_DEFAULTS)) {
    if (input[key] === undefined) {
      shaping[key] = fallback
      continue
    }
    if (typeof input[key] !== 'boolean') {
      throw new Error(`bindings[${index}].${key} must be a boolean`)
    }
    shaping[key] = input[key]
  }
  let enabled = true
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') {
      throw new Error(`bindings[${index}].enabled must be a boolean`)
    }
    enabled = input.enabled
  }
  const endpoint = text(rawEndpoint)
  const normalizedEndpoint = endpoint.length > 0 && !forwarded
    ? requireBaseURL(endpoint, 'endpoint', index, { httpsOnly: auth === 'subscription' })
    : ''
  const models = optionalModels(rawModels, index)
  return {
    ...rest,
    provider,
    upstreamProvider,
    displayName,
    transport,
    auth,
    ...(baseURL.length > 0 ? { baseURL } : {}),
    ...(auth === 'api-key' && !forwarded
      ? { credentialMode, ...(credentialMode === 'bearer' && apiKeyEnv.length > 0 ? { apiKeyEnv } : {}) }
      : {}),
    ...(officialModelProfiles === undefined ? {} : { officialModelProfiles }),
    ...(sendMaxOutputTokens === undefined ? {} : { sendMaxOutputTokens }),
    ...shaping,
    enabled,
    ...(models === undefined ? {} : { models }),
    ...(normalizedEndpoint.length > 0 ? { endpoint: normalizedEndpoint } : {}),
  }
}

/**
 * Read either the new `bindings` array or a legacy single-provider config.
 * @returns {Array<ReturnType<typeof normalizeBinding>>}
 */
const LEGACY_SINGLE_KEYS = ['provider', 'id', 'upstreamProvider', 'sourceProvider', 'source']

export function normalizeBindings(config) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('bridge config must be an object')
  }
  if (config.bindings !== undefined && !Array.isArray(config.bindings)) {
    throw new Error('bridge config bindings must be an array')
  }
  const legacy = config.bindings === undefined
    && LEGACY_SINGLE_KEYS.some((key) => config[key] !== undefined)
  const raw = Array.isArray(config.bindings) ? config.bindings : legacy ? [config] : []
  if (raw.length > MAX_BRIDGE_BINDINGS) throw new Error(`at most ${MAX_BRIDGE_BINDINGS} bridge bindings are allowed`)
  const seen = new Set()
  const normalizedBindings = raw.map((binding, index) => {
    const input = legacy
      && binding !== null && typeof binding === 'object' && !Array.isArray(binding)
      && binding.provider === undefined && binding.id === undefined
      ? { ...binding, provider: 'codex-replica' }
      : binding
    const normalized = normalizeBinding(input, index)
    if (seen.has(normalized.provider)) {
      throw new Error(`duplicate bridge provider id "${normalized.provider}"`)
    }
    seen.add(normalized.provider)
    return normalized
  })
  const byProvider = new Map(normalizedBindings.map((binding) => [binding.provider, binding]))
  for (const binding of normalizedBindings) {
    const visited = new Set([binding.provider])
    let current = binding
    while (byProvider.has(current.upstreamProvider)) {
      const next = byProvider.get(current.upstreamProvider)
      if (visited.has(next.provider)) {
        throw new Error(`bridge bindings form a provider cycle through "${binding.provider}" and "${next.provider}"`)
      }
      visited.add(next.provider)
      current = next
    }
  }
  return normalizedBindings
}

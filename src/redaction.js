// Redact credentials and secret-shaped values from diagnostic text before it
// reaches session messages, hook transcripts, errors, or logs.

const AUTH_HEADER_KEY = '(?:authorization|proxy[-_]?authorization|x[-_]?api[-_]?key|api[-_]?key)'
const QUOTED_OR_TOKEN = '"[^"]*"|\'[^\']*\'|[^\\s,;&}\\]]+'
const AUTH_KEY_VALUE = new RegExp(
  `(["']?${AUTH_HEADER_KEY}["']?\\s*[:=]\\s*)(?:(?:Bearer|Basic|Digest|ApiKey|Token)\\s+)?(?:${QUOTED_OR_TOKEN})`,
  'gi',
)
const SENSITIVE_KEY = '(?:access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|password|passwd|cookie|set[-_]?cookie|secret)'
const SENSITIVE_KEY_VALUE = new RegExp(
  `(["']?${SENSITIVE_KEY}["']?\\s*[:=]\\s*)(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s,;&}\\]]+)`,
  'gi',
)
// Require credential-length tokens for bare scheme mentions so ordinary prose
// such as "Basic plan" or "Token bucket" is not rewritten.
const AUTH_SCHEME_TOKEN = /\b(Bearer|Basic|Digest|ApiKey|Token)\s+[A-Za-z0-9._~+/=-]{12,}/gi
const URL_USERINFO = /(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s@]+(?::[^/\s@]*)?)@/gi
const JWT_TOKEN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g
const PROVIDER_TOKEN = /\b(?:(?:sk|rk|pk)[-_][A-Za-z0-9._-]{8,}|(?:gh[pousr]|npm)_[A-Za-z0-9_]{8,})\b/gi
const API_KEY_PROSE = /\b(api[ _-]?key\s+(?:provided\s*:\s*)?)([A-Za-z0-9._-]{8,})\b/gi

/**
 * Mask authorization headers, API keys, OAuth tokens, URL userinfo, JWTs, and
 * token-shaped values. Diagnostic text without credentials is returned intact.
 */
export function redactSecrets(input) {
  let text = String(input ?? '')
  text = text.replace(AUTH_KEY_VALUE, '$1[REDACTED]')
  text = text.replace(SENSITIVE_KEY_VALUE, '$1[REDACTED]')
  text = text.replace(AUTH_SCHEME_TOKEN, '$1 [REDACTED]')
  text = text.replace(URL_USERINFO, '$1[REDACTED]@')
  text = text.replace(JWT_TOKEN, '[REDACTED]')
  text = text.replace(PROVIDER_TOKEN, '[REDACTED]')
  text = text.replace(API_KEY_PROSE, '$1[REDACTED]')
  return text
}

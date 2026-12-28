// Resolve the harness attribution User-Agent required by DSH providers without
// importing a host-private package from the profile's module graph.

import { createRequire } from 'node:module'

/**
 * Read `attributionHeaders()` from the running host's `@deepseek-ai/dsh-llm`
 * package when its location is resolvable from the host entry script.
 * @param {{ anchor?: string }} options absolute host entry path (defaults to `process.argv[1]`).
 * @returns {string|undefined} the host attribution User-Agent, or undefined when unavailable.
 */
export function hostAttributionUserAgent({ anchor = process.argv[1] } = {}) {
  if (typeof anchor !== 'string' || anchor.length === 0) return undefined
  try {
    const require = createRequire(anchor)
    const resolved = require.resolve('@deepseek-ai/dsh-llm')
    const mod = require(resolved)
    const headers = typeof mod?.attributionHeaders === 'function' ? mod.attributionHeaders() : undefined
    const userAgent = headers?.['user-agent']
    return typeof userAgent === 'string' && userAgent.length > 0 ? userAgent : undefined
  } catch {
    return undefined
  }
}

/**
 * Append the DSH product token after a Codex-compatible User-Agent. Both
 * product tokens remain valid RFC 9110 comments, and explicit configuration
 * that already contains the DSH product token is returned unchanged.
 */
export function mergeUserAgentAttribution(codexUserAgent, attributionUserAgent) {
  if (typeof attributionUserAgent !== 'string' || attributionUserAgent.length === 0) return codexUserAgent
  if (typeof codexUserAgent !== 'string' || codexUserAgent.length === 0) return attributionUserAgent
  const token = attributionUserAgent.split(/\s+/, 1)[0]
  if (token.length > 0 && codexUserAgent.includes(token)) return codexUserAgent
  return `${codexUserAgent} ${attributionUserAgent}`
}

export function attributionUserAgentFor(config = {}) {
  if (typeof config?.__attributionUserAgent === 'string' && config.__attributionUserAgent.length > 0) {
    return config.__attributionUserAgent
  }
  return hostAttributionUserAgent()
}

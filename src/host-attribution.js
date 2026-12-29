// Resolve the harness attribution User-Agent required by DSH providers without
// importing a host-private package from the profile's module graph.

import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

function hostAnchorCandidates(seed) {
  const anchors = []
  const add = (value) => {
    if (typeof value !== 'string' || value.length === 0) return
    let resolved = value
    try {
      resolved = realpathSync(value)
    } catch {
      // Keep the raw path as a last-resort anchor.
    }
    if (!anchors.includes(resolved)) anchors.push(resolved)
  }
  add(seed)
  const installDir = process.env.DSH_INSTALL_DIR
  if (typeof installDir === 'string' && installDir.length > 0) {
    add(join(installDir, 'lib', 'bin.js'))
    add(join(installDir, 'package.json'))
    add(join(installDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))
  }
  return anchors
}

/**
 * Read `attributionHeaders()` from the running host's `@deepseek-ai/dsh-llm`
 * package when its location is resolvable from the host entry script.
 * @param {{ anchor?: string }} options absolute host entry path (defaults to `process.argv[1]`).
 * @returns {string|undefined} the host attribution User-Agent, or undefined when unavailable.
 */
export function hostAttributionUserAgent({ anchor = process.argv[1] } = {}) {
  for (const candidate of hostAnchorCandidates(anchor)) {
    let resolved
    try {
      const require = createRequire(candidate)
      resolved = require.resolve('@deepseek-ai/dsh-llm')
    } catch {
      continue
    }
    const mod = createRequire(candidate)(resolved)
    if (typeof mod?.attributionHeaders !== 'function') continue
    // Resolution failures mean this anchor cannot host the package; a throw from
    // the resolved host module is a host configuration error (for example an
    // invalid DSH_USER_AGENT_SUFFIX) and must not silently drop attribution.
    const headers = mod.attributionHeaders()
    const userAgent = headers?.['user-agent']
    return typeof userAgent === 'string' && userAgent.length > 0 ? userAgent : undefined
  }
  return undefined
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

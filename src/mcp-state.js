// Runtime MCP server metadata captured from DSH system-prompt sections.
// The DSH MCP client publishes literal server instructions under the
// `mcp:<server>` section; Codex uses those instructions as the MCP namespace
// description, so the replica snapshots them for the Responses transport and
// Code Mode nested-tool catalog.
//
// State is keyed by session/agent identity so concurrent Codex sessions (or
// agent-scoped MCP servers) do not overwrite each other's instructions. The
// unscoped/global map remains for direct callers and backward compatibility.

const MAX_SCOPES = 512
const globalInstructions = new Map()
const instructionsByScope = new Map()
// Direct test/legacy seeding via setMcpServerInstructions is distinct from a
// keyless system-prompt assembly: legacy seeds remain a deterministic fallback
// for explicit session keys, while unscoped assemblies must not leak globally.
let legacySeeded = false

function normalizeKeys(keys) {
  const raw = Array.isArray(keys) ? keys : [keys]
  const out = []
  for (const key of raw) {
    if (typeof key === 'string' && key.length > 0 && !out.includes(key)) out.push(key)
  }
  return out.length > 0 ? out : ['global']
}

export function mcpStateKeysForContext(context) {
  const scopeAgent = context?.scope !== null && typeof context?.scope === 'object' ? context.scope : undefined
  const agent = context?.agent ?? scopeAgent
  const session = context?.session ?? agent?.session ?? scopeAgent?.session
  const keys = []
  if (typeof session?.id === 'string' && session.id.length > 0) keys.push(String(session.id))
  for (const id of [context?.agent?.id, scopeAgent?.id]) {
    if (typeof id === 'string' && id.length > 0 && !keys.includes(String(id))) keys.push(String(id))
  }
  return keys.length > 0 ? keys : ['global']
}

export function mcpStateKeysForAgent(agent) {
  return mcpStateKeysForContext({ agent })
}

function scopeMapFor(keys) {
  if (keys === undefined || keys === null) return undefined
  const raw = Array.isArray(keys) ? keys : [keys]
  for (const key of raw) {
    if (typeof key !== 'string' || key.length === 0 || key === 'global') continue
    const scoped = instructionsByScope.get(key)
    if (scoped !== undefined) {
      // Refresh LRU position.
      instructionsByScope.delete(key)
      instructionsByScope.set(key, scoped)
      return scoped
    }
  }
  return undefined
}

export function setMcpServerInstructions(server, instructions) {
  if (typeof server !== 'string' || server.length === 0) return
  if (typeof instructions !== 'string') return
  globalInstructions.set(server, instructions)
  legacySeeded = true
}

export function getMcpServerInstructions(server, keys = undefined) {
  if (typeof server !== 'string') return undefined
  const scoped = scopeMapFor(keys)
  if (scoped !== undefined) return scoped.get(server)
  const explicit = (Array.isArray(keys) ? keys : [keys]).filter((key) => typeof key === 'string' && key.length > 0 && key !== 'global')
  if (explicit.length > 0 && !legacySeeded) return undefined
  return globalInstructions.get(server)
}

export function clearMcpServerInstructions(server) {
  if (typeof server !== 'string' || server.length === 0) return
  globalInstructions.delete(server)
  for (const map of instructionsByScope.values()) map.delete(server)
}

export function snapshotMcpServerInstructions(keys = undefined) {
  const scoped = scopeMapFor(keys)
  if (scoped !== undefined) return Object.fromEntries(scoped.entries())
  const explicit = (Array.isArray(keys) ? keys : [keys]).filter((key) => typeof key === 'string' && key.length > 0 && key !== 'global')
  if (explicit.length > 0 && !legacySeeded) return {}
  return Object.fromEntries(globalInstructions.entries())
}

function cleanInstructions(instructions) {
  const clean = new Map()
  if (instructions === null || typeof instructions !== 'object' || Array.isArray(instructions)) return clean
  for (const [server, text] of Object.entries(instructions)) {
    if (typeof server === 'string' && server.length > 0 && server !== '__proto__' && server !== 'constructor' && server !== 'prototype'
      && typeof text === 'string') {
      clean.set(server, text)
    }
  }
  return clean
}

export function replaceMcpServerInstructions(instructions = {}, keys = 'global') {
  const clean = cleanInstructions(instructions)
  const keyList = normalizeKeys(keys)
  if (keyList.includes('global')) {
    globalInstructions.clear()
    legacySeeded = false
    for (const [server, text] of clean) globalInstructions.set(server, text)
  }
  for (const key of keyList) {
    if (key === 'global') continue
    instructionsByScope.delete(key)
    instructionsByScope.set(key, new Map(clean))
    while (instructionsByScope.size > MAX_SCOPES) {
      const oldest = instructionsByScope.keys().next().value
      if (typeof oldest === 'string') instructionsByScope.delete(oldest)
      else break
    }
  }
}

export function clearMcpSessionInstructions(keys) {
  const keyList = normalizeKeys(keys)
  for (const key of keyList) {
    if (key === 'global') continue
    instructionsByScope.delete(key)
  }
}

export function resetMcpServerInstructions() {
  globalInstructions.clear()
  instructionsByScope.clear()
  legacySeeded = false
}

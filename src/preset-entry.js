// Bundle-side wrapper around DSH's AgentPreset declaration plugin.
//
// Our preset row is an `@deepseek-ai/dsh-agent-preset` declaration: that
// package owns the EntryGroup marker, Config schema, and registration through
// `ctx.agentPresets`. It ships no `./icon` export, so DSH falls back to its
// generic component artwork for the row. Serving the same class through this
// package subpath lets the bundle export `./preset/icon` and
// `./preset/locale/*.json` alongside identical runtime behavior.

import { pathToFileURL } from 'node:url'
import { resolveHostPackageEntry } from './mcp-host-bridge.js'

const HOST_PACKAGE = '@deepseek-ai/dsh-agent-preset'

async function loadHostAgentPreset() {
  const resolved = resolveHostPackageEntry(HOST_PACKAGE)
  if (resolved !== undefined) {
    const module = await import(pathToFileURL(resolved).href)
    if (module?.default !== undefined) return module.default
  }
  // Under DSH's module hooks the bare specifier can resolve even when no
  // process anchor located the installation.
  const fallback = await import(HOST_PACKAGE)
  if (fallback?.default === undefined) {
    throw new Error(`Codex Replica preset: ${HOST_PACKAGE} exports no default plugin`)
  }
  return fallback.default
}

const AgentPreset = await loadHostAgentPreset()
export default AgentPreset

// Host plugin for the Codex replica preset: registers Codex model-facing
// tools and the Codex world-state context injector in the preset's scope.

import { registerContext } from './src/context.js'
import { registerTools } from './src/tools.js'
import { registerModeCommands, resolveMode } from './src/modes.js'
import { registerHooks } from './src/hooks.js'
import { installFilteredToolRoot } from './src/tool-root.js'
import { clearSubagentPathsForRoot } from './src/subagent-paths.js'
import { setPresetTransportConfig } from './src/preset-config.js'

export const name = 'dsh-codex-replica'
export const inject = ['tools', 'workingDirectory']

export function resetAgentState(state, agentId) {
  const key = String(agentId)
  state.startInjected?.delete(key)
  state.modes?.delete(key)
  state.lastModes?.delete(key)
  state.fingerprints?.delete(key)
  state.snapshots?.delete(key)
  if (state.goalObjectives !== undefined) {
    for (const objectiveKey of [...state.goalObjectives.keys()]) {
      if (objectiveKey.startsWith(`${key}:`)) state.goalObjectives.delete(objectiveKey)
    }
  }
}

export function apply(ctx, config = {}) {
  // Host-level carrier row for the bundle's client settings page; it shares
  // the package manifest (and therefore dsh.client) without registering tools.
  if (config?.uiOnly === true) return
  setPresetTransportConfig({
    mcpTools: config.mcpTools,
    extraTools: config.extraTools,
    includeDshSkills: config.includeDshSkills,
    updatePlanEnabled: config.enableUpdatePlan === true,
  })
  const state = {
    startInjected: new Set(),
    modes: new Map(),
    lastModes: new Map(),
    fingerprints: new Map(),
    snapshots: new Map(),
    goalObjectives: new Map(),
  }
  // Codex mode needs a dynamic tool predicate (fixed Codex tools plus MCP
  // tools and opted-in plugin tools). Install the preset root before
  // registering tools; DSH passes the scope-resolved registrations through
  // include() and our root filters lookups without hiding MCP tools.
  if (typeof ctx.tools?.setRoot === 'function') {
    const disposeRoot = installFilteredToolRoot(ctx, {
      extraTools: config.extraTools,
      mcpTools: config.mcpTools,
    })
    ctx.effect(() => disposeRoot, 'codex-replica tool root')
  }
  const disposeTools = registerTools(ctx, {
    ...config,
    modeOf: (agent) => resolveMode(agent, state),
  })
  ctx.effect(() => disposeTools, 'codex-replica tools')
  registerContext(ctx, state, {
    updatePlanEnabled: config.enableUpdatePlan === true,
    includeDshSkills: config.includeDshSkills !== false,
  })
  if (typeof ctx.on === 'function') {
    ctx.on('agent/disposed', ({ agent }) => {
      const id = agent?.id ?? agent?.session?.id
      if (id !== undefined) {
        resetAgentState(state, id)
        clearSubagentPathsForRoot(id)
      }
    })
  }
  if (config.hooks !== false) registerHooks(ctx, { model: config.hookModel, trustProject: config.hooksTrustProject === true })
  // `commands` is an optional service; use the dependency-scoped child so the
  // preset still loads when a composition has no command registry.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['commands'], (commandCtx) => {
      registerModeCommands(commandCtx, state)
    })
  } else {
    registerModeCommands(ctx, state)
  }
}

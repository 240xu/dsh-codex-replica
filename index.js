// Host plugin for the Codex replica preset: registers Codex model-facing
// tools and the Codex world-state context injector in the preset's scope.

import { registerContext } from './src/context.js'
import { tokenBudgetFromConfig } from './src/token-budget.js'
import { setTokenBudgetRuntimeConfig, setTokenBudgetRuntimeRawConfig } from './src/token-budget-runtime.js'
import { registerTools } from './src/tools.js'
import { registerModeCommands, resolveMode } from './src/modes.js'
import { registerHooks } from './src/hooks.js'
import { installFilteredToolRoot } from './src/tool-root.js'
import { createMcpResourceToolOverrides } from './src/mcp-runtime.js'
import { getHostMcpBridge } from './src/mcp-host-bridge.js'
import { setMcpServerInstructions } from './src/mcp-state.js'
import { clearSubagentPathsForRoot } from './src/subagent-paths.js'
import { setPresetTransportConfig } from './src/preset-config.js'
import { ensureCodexSystemSkills } from './src/system-skills.js'
import * as modelProfilesModule from './src/model-profiles.js'

// Namespace import keeps a long-running Host's older cached model-profiles
// module loadable while new sessions resolve the model-specific prompt.
const codexInstructionsForModel = typeof modelProfilesModule.codexInstructionsForModel === 'function'
  ? modelProfilesModule.codexInstructionsForModel
  : (model, options = {}) => {
    const profile = modelProfilesModule.profileFor(model)
    if (profile?.useResponsesLite === true) return modelProfilesModule.loadGpt6Assets(model).instructions
    return modelProfilesModule.classicInstructionsText(options.updatePlanEnabled === true)
  }

export const name = 'dsh-codex-replica'
export const inject = ['tools', 'workingDirectory']

const hostMcpBridgePreload = getHostMcpBridge()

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
  // Start resolving/patching the host MCP SDK immediately (Ajv compile
  // fallback must be in place before later mcp-client rows sync tools).
  const hostMcpBridgeReady = hostMcpBridgePreload
  // Match official Codex startup: materialize bundled system skills in
  // CODEX_HOME before skills discovery/instructions can run.
  try {
    ensureCodexSystemSkills({ codexHome: config.codexHome })
  } catch {
    // Best effort: system skill installation must never break plugin startup.
  }
  setPresetTransportConfig({
    mcpTools: config.mcpTools,
    extraTools: config.extraTools,
    includeDshSkills: config.includeDshSkills,
    hostSkillsRead: config.hostSkillsRead ?? config.features?.host_skills_read,
    pathlessHostSkills: config.pathlessHostSkills ?? config.features?.pathless_host_skills,
    updatePlanEnabled: config.enableUpdatePlan === true,
    codeModeAllToolsSchema: config.codeModeAllToolsSchema ?? config.features?.code_mode_all_tools_schema,
    indirectDescriptionPrefixes: config.indirectDescriptionPrefixes ?? config.indirect_description_prefixes,
    functionsNamespaceFunctionPrefixes: config.functionsNamespaceFunctionPrefixes ?? config.functions_namespace_functions_description_prefixes,
    namespaceDescriptions: config.namespaceDescriptions ?? config.namespace_descriptions,
    reviewModel: config.reviewModel ?? config.review_model,
    environmentTimezone: config.environmentTimezone ?? config.environment_timezone,
    hooksEnabled: config.hooks !== false,
    hookModel: config.hookModel,
    hooksTrustProject: config.hooksTrustProject,
    hooksBypassTrust: config.hooksBypassTrust,
    hookStates: config.hookStates,
    hookOutputDir: config.hookOutputDir,
    codexProfile: config.codexProfile,
    sessionFlagsToml: config.sessionFlagsToml,
    requirementsLayers: config.requirementsLayers,
  })
  const tokenBudget = tokenBudgetFromConfig(config)
  setTokenBudgetRuntimeConfig(tokenBudget)
  setTokenBudgetRuntimeRawConfig(config)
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
  const overrides = new Map()
  if (typeof ctx.tools?.setRoot === 'function') {
    const disposeRoot = installFilteredToolRoot(ctx, {
      extraTools: config.extraTools,
      mcpTools: config.mcpTools,
      overrides,
      hostContext: ctx,
    })
    ctx.effect(() => disposeRoot, 'codex-replica tool root')
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (promptCtx) => {
      if (typeof promptCtx.systemPrompt?.variable !== 'function') return
      promptCtx.effect(() => promptCtx.systemPrompt.variable('codex_instructions', (context) => {
        let model = context?.modelSelection?.model
        if (typeof model !== 'string' || model.length === 0) {
          try { model = context?.agent?.model?.current?.()?.model } catch { model = undefined }
        }
        if (typeof model !== 'string' || model.length === 0) model = context?.agent?.options?.model
        return codexInstructionsForModel(model, {
          updatePlanEnabled: config.enableUpdatePlan === true,
          ...(typeof config.codexHome === 'string' ? { codexHome: config.codexHome } : {}),
          ...(typeof config.codexProfile === 'string' ? { codexProfile: config.codexProfile } : {}),
          ...(config.modelCatalogJson === undefined ? {} : { modelCatalogJson: config.modelCatalogJson }),
          ...(config.env === undefined ? {} : { env: config.env }),
        })
      }), 'codex-replica: model-specific Codex instructions')
    })
    ctx.inject(['mcpResources'], (resourceCtx) => {
      const resourceOverrides = createMcpResourceToolOverrides(resourceCtx.mcpResources)
      for (const [name, definition] of resourceOverrides) overrides.set(name, definition)
      return () => {
        for (const name of resourceOverrides.keys()) {
          if (overrides.get(name) === resourceOverrides.get(name)) overrides.delete(name)
        }
      }
    })
  }
  if (typeof ctx.on === 'function') {
    // DSH publishes literal MCP server instructions as `mcp:<server>` system
    // prompt sections; Codex uses the same text as the MCP namespace
    // description. Capture them before the complete Codex persona replaces the
    // presentation sections.
    ctx.on('system-prompt/assemble', async (assembly, _context, next) => {
      for (const section of assembly?.sections ?? []) {
        if (section?.retire === true) continue
        const name = section?.name
        if (typeof name !== 'string' || !name.startsWith('mcp:')) continue
        const server = name.slice('mcp:'.length)
        let text = String(section.text ?? '')
        const prefix = `### MCP server: ${server}\n\n`
        if (text.startsWith(prefix)) text = text.slice(prefix.length)
        setMcpServerInstructions(server, text)
      }
      return next()
    })
  }
  const hostSkillsRead = config.hostSkillsRead ?? config.features?.host_skills_read
  const pathlessHostSkills = config.pathlessHostSkills ?? config.features?.pathless_host_skills
  const disposeTools = registerTools(ctx, {
    ...config,
    ...(hostSkillsRead === undefined ? {} : { hostSkillsRead: hostSkillsRead === true }),
    ...(pathlessHostSkills === undefined ? {} : { pathlessHostSkills: pathlessHostSkills === true }),
    modeOf: (agent) => resolveMode(agent, state),
  })
  ctx.effect(() => disposeTools, 'codex-replica tools')
  registerContext(ctx, state, {
    updatePlanEnabled: config.enableUpdatePlan === true,
    includeDshSkills: config.includeDshSkills !== false,
    rawConfig: config,
    hookOptions: {
      enabled: config.hooks !== false,
      trustProject: config.hooksTrustProject === true,
      bypassHookTrust: config.hooksBypassTrust,
      hookStates: config.hookStates,
      hookOutputDir: config.hookOutputDir,
      codexProfile: config.codexProfile,
      sessionFlagsToml: config.sessionFlagsToml,
      requirementsLayers: config.requirementsLayers,
    },
  })
  if (typeof ctx.on === 'function') {
    ctx.on('agent/disposed', ({ agent }) => {
      const id = agent?.id ?? agent?.session?.id
      if (id !== undefined) {
        resetAgentState(state, id)
        // Only drop the tree's /root/... path registry when its root goes
        // away. DSH also disposes settled child Agents, and clearing paths on
        // that event makes FINAL_ANSWER fall back to the raw child session id.
        const header = agent?.session?.header
        if (header?.parentSession === undefined && header?.origin !== 'subagent') {
          // Keep the durable mapping for a later cold resume of the same root
          // session (the transport resolves replayed V2 sender paths from it).
          clearSubagentPathsForRoot(id, { persist: false })
        }
      }
    })
  }
  if (config.hooks !== false) {
    registerHooks(ctx, {
      model: config.hookModel,
      trustProject: config.hooksTrustProject === true,
      bypassHookTrust: config.hooksBypassTrust,
      hookStates: config.hookStates,
      hookOutputDir: config.hookOutputDir,
      codexProfile: config.codexProfile,
      sessionFlagsToml: config.sessionFlagsToml,
      requirementsLayers: config.requirementsLayers,
      hooksEnvMode: config.hooksEnvMode,
    })
  }
  // `commands` is an optional service; use the dependency-scoped child so the
  // preset still loads when a composition has no command registry.
  const commandOptions = {
    resolveCwd: async (agent, signal) => {
      try {
        const cwd = await ctx.workingDirectory?.ensure?.(agent, signal)
        if (typeof cwd === 'string' && cwd.length > 0) return cwd
      } catch {
        // Fall back to the durable session header cwd.
      }
      const headerCwd = agent?.session?.header?.cwd
      return typeof headerCwd === 'string' && headerCwd.length > 0 ? headerCwd : undefined
    },
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['commands'], (commandCtx) => {
      registerModeCommands(commandCtx, state, commandOptions)
    })
  } else {
    registerModeCommands(ctx, state, commandOptions)
  }
  return hostMcpBridgeReady
}

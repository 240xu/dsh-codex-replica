// Host plugin for the Codex replica preset: registers Codex model-facing
// tools and the Codex world-state context injector in the preset's scope.

import { clearContextStateForSessions, registerContext } from './src/context.js'
import { tokenBudgetFromConfig } from './src/token-budget.js'
import { setTokenBudgetRuntimeConfig, setTokenBudgetRuntimeRawConfig } from './src/token-budget-runtime.js'
import { registerTools, webRouteProvider } from './src/tools.js'
import { resolveMode } from './src/modes.js'
import { registerCodexCommands } from './src/commands.js'
import { registerHooks } from './src/hooks.js'
import { installFilteredToolRoot } from './src/tool-root.js'
import { appendPluginGuidanceToVariables } from './src/plugin-guidance.js'
import { createMcpResourceToolOverrides } from './src/mcp-runtime.js'
import { getHostMcpBridge } from './src/mcp-host-bridge.js'
import { clearMcpSessionInstructions, mcpStateKeysForContext, replaceMcpServerInstructions } from './src/mcp-state.js'
import { clearSubagentPathsForRoot } from './src/subagent-paths.js'
import { clearCompactionStateForSessions } from './src/compaction-state.js'
import { forgetSpawnedAgentSettings, restoreSpawnedAgentSettings } from './src/multi-agent-runtime.js'
import { clearGoalStateForSessions } from './src/goal-state.js'
import { clearCodeModeNotifySession } from './src/code-mode-notify.js'
import { getPresetTransportConfig, setPresetTransportConfig } from './src/preset-config.js'
import { ensureCodexSystemSkills } from './src/system-skills.js'
import * as imageGenerationModule from './src/image-generation.js'
import { imageGenerationEligibleForAgent } from './src/image-generation.js'
const refreshImageGenerationAccountPlan = typeof imageGenerationModule.refreshImageGenerationAccountPlan === 'function'
  ? imageGenerationModule.refreshImageGenerationAccountPlan
  : async () => undefined

export const name = 'dsh-codex-replica'
export const inject = ['tools', 'workingDirectory']

const hostMcpBridgePreload = getHostMcpBridge()
// Cordis 4.3.1+ treats function-plugin return values as effects and rejects
// a Promise resolving to a plain object with TypeError('Invalid effect');
// keep preload failures from becoming unhandled rejections.
hostMcpBridgePreload?.catch?.(() => undefined)

export function resetAgentState(state, agentId, sessionId = undefined) {
  const keys = []
  for (const id of [agentId, sessionId]) {
    if (id === undefined || id === null) continue
    const key = String(id)
    if (key.length > 0 && !keys.includes(key)) keys.push(key)
  }
  for (const key of keys) {
    state.startInjected?.delete(key)
    state.modes?.delete(key)
    state.lastModes?.delete(key)
    state.fingerprints?.delete(key)
    state.snapshots?.delete(key)
    state.modelSnapshots?.delete(key)
    state.persistentModes?.delete(key)
    if (state.goalObjectives !== undefined) {
      for (const objectiveKey of [...state.goalObjectives.keys()]) {
        if (objectiveKey.startsWith(`${key}:`)) state.goalObjectives.delete(objectiveKey)
      }
    }
    if (state.goalBudgetNotices !== undefined) {
      for (const noticeKey of [...state.goalBudgetNotices]) {
        if (typeof noticeKey === 'string' && noticeKey.startsWith(`${key}:`)) state.goalBudgetNotices.delete(noticeKey)
      }
    }
  }
}

export async function apply(ctx, config = {}) {
  // Host-level carrier row for the bundle's client settings page; it shares
  // the package manifest (and therefore dsh.client) without registering tools.
  if (config?.uiOnly === true) return
  const hooksEnabled = config.hooks !== false && config.hooksEnabled !== false
  const hooksTrustProject = config.hooksTrustProject === true
  const hooksBypassTrust = config.hooksBypassTrust === true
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
    hooksEnabled,
    hookModel: config.hookModel,
    hooksTrustProject,
    hooksBypassTrust,
    hookStates: config.hookStates,
    hookOutputDir: config.hookOutputDir,
    codexProfile: config.codexProfile,
    codexHome: config.codexHome,
    modelCatalogJson: config.modelCatalogJson,
    env: config.env,
    sessionFlagsToml: config.sessionFlagsToml,
    requirementsLayers: config.requirementsLayers,
    requirementsPath: config.requirementsPath,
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
    modelSnapshots: new Map(),
    persistentModes: new Map(),
    goalObjectives: new Map(),
  }
  // Codex mode needs a dynamic tool predicate (fixed Codex tools plus MCP
  // tools and opted-in plugin tools). Install the preset root before
  // registering tools; DSH passes the scope-resolved registrations through
  // include() and our root filters lookups without hiding MCP tools.
  // Web tools follow the selected provider's per-route readiness
  // (`web.fetchReady` / `web.searchReady`), like host `dsh-tool-web`. Those
  // checks are asynchronous while `admits()` is synchronous, so cache the
  // last known answer per (kind, provider), fail closed while a check is
  // pending, and refresh on the same lifecycle events the host uses.
  const webReadiness = new Map()
  const webReadinessPending = new Map()
  const webReadinessKeys = new Map()
  const lastImagePlanRefresh = new Map()
  let webReadinessGeneration = 0
  const providerForScope = (scope) => webRouteProvider(scope)
  const webReadinessKey = (kind, provider) => {
    const key = `${kind}\u0000${provider ?? ''}`
    if (!webReadinessKeys.has(key)) webReadinessKeys.set(key, { kind, provider })
    return key
  }
  const checkWebReadiness = (kind, provider, force = false) => {
    const web = ctx.get?.('web')
    const fn = kind === 'fetch' ? web?.fetchReady : web?.searchReady
    if (typeof fn !== 'function') return undefined
    const key = webReadinessKey(kind, provider)
    if (force && !webReadinessPending.has(key)) {
      webReadiness.delete(key)
    }
    if (webReadiness.has(key)) return webReadiness.get(key)
    if (!webReadinessPending.has(key)) {
      const generation = webReadinessGeneration
      let value
      try {
        value = fn.call(web, provider)
      } catch {
        webReadiness.set(key, false)
        return false
      }
      if (value !== null && typeof value === 'object' && typeof value.then === 'function') {
        const pending = Promise.resolve(value).then((ready) => {
          if (webReadinessGeneration === generation) {
            webReadiness.set(key, ready !== false)
          }
          return ready !== false
        }, () => {
          if (webReadinessGeneration === generation) {
            webReadiness.set(key, false)
          }
          return false
        }).finally(() => {
          if (webReadinessPending.get(key) === pending) webReadinessPending.delete(key)
        })
        webReadinessPending.set(key, pending)
        return false
      }
      const ready = value !== false
      webReadiness.set(key, ready)
      return ready
    }
    return false
  }
  const refreshAgentImagePlan = (agent, force = false) => {
    if (providerForScope(agent) === undefined) return
    const key = String(agent?.session?.id ?? agent?.id ?? '')
    if (!force && key.length > 0) {
      const previous = lastImagePlanRefresh.get(key)
      if (previous !== undefined && Date.now() - previous < 30_000) return
    }
    if (key.length > 0) lastImagePlanRefresh.set(key, Date.now())
    try {
      Promise.resolve(refreshImageGenerationAccountPlan(ctx, agent, config)).catch(() => {})
    } catch {
      // Best effort: a missing credentials service leaves admission unchanged.
    }
  }
  if (typeof ctx.on === 'function') {
    const refreshAgent = (agent, force = false) => {
      const provider = providerForScope(agent)
      checkWebReadiness('fetch', provider, force)
      checkWebReadiness('search', provider, force)
    }
    ctx.on('agent/created', ({ agent, source }) => {
      const header = agent?.session?.header
      const resumedOrChild = source === 'resume'
        || header?.origin === 'subagent'
        || (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0)
        || header?.parentSession !== undefined
      // Root teardown keeps descendant role settings on disk but clears them
      // from memory (bounded); cold-resuming a child in the same process must
      // rehydrate them before the resumed agent's first pre-step/lookup.
      if (resumedOrChild) {
        restoreSpawnedAgentSettings([agent?.session?.id, agent?.id, header?.id])
      }
      refreshAgent(agent, true)
      refreshAgentImagePlan(agent, true)
    })
    ctx.on('session/event', (session, event) => {
      if (event?.type !== 'model/selection' && event?.type !== 'request/header' && event?.type !== 'agent-preset/selected') return
      const agent = ctx.get?.('agents')?.get?.(session?.id)
      if (agent === undefined) return
      refreshAgent(agent, event.type === 'agent-preset/selected')
      if (event.type === 'model/selection' || event.type === 'agent-preset/selected') {
        refreshAgentImagePlan(agent, true)
      }
    })
    const invalidateWebReadiness = () => {
      webReadinessGeneration += 1
      webReadiness.clear()
      webReadinessPending.clear()
      for (const entry of webReadinessKeys.values()) checkWebReadiness(entry.kind, entry.provider)
      const agents = ctx.get?.('agents')?.list?.()
      if (Array.isArray(agents)) for (const agent of agents) refreshAgent(agent)
    }
    ctx.on('web/providers-changed', invalidateWebReadiness)
    ctx.on('credentials/reference-updated', invalidateWebReadiness)
    ctx.on('credentials/record-updated', invalidateWebReadiness)
  }
  const overrides = new Map()
  if (typeof ctx.tools?.setRoot === 'function') {
    const disposeRoot = installFilteredToolRoot(ctx, {
      extraTools: config.extraTools,
      mcpTools: config.mcpTools,
      admitTool: (name, scope, admission = {}) => {
        if (name === 'image_gen__imagegen') {
          refreshAgentImagePlan(scope, false)
          return imageGenerationEligibleForAgent({ agent: scope, config })
        }
        if (name === 'web_fetch') {
          if (admission?.explicit === true) return true
          if (config.webFetch === false || config.features?.web_fetch === false) return false
          const ready = checkWebReadiness('fetch', providerForScope(scope))
          if (ready !== undefined) return ready
          try {
            const providers = ctx.get?.('web')?.listProviders?.()?.fetch
            return Array.isArray(providers) && providers.length > 0
          } catch {
            return false
          }
        }
        if (name === 'web_search') {
          if (admission?.explicit === true) return true
          if (config.webSearch === false || config.features?.web_search === false) return false
          const ready = checkWebReadiness('search', providerForScope(scope))
          return ready === undefined ? true : ready
        }
        return true
      },
      overrides,
      hostContext: ctx,
    })
    ctx.effect(() => disposeRoot, 'codex-replica tool root')
  }
  if (typeof ctx.inject === 'function') {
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
      const current = Object.create(null)
      for (const section of assembly?.sections ?? []) {
        const name = section?.name
        if (typeof name !== 'string' || !name.startsWith('mcp:')) continue
        if (section?.retire === true) continue
        const server = name.slice('mcp:'.length)
        if (server.length === 0 || server.endsWith(':tools')) continue
        let text = String(section.text ?? '')
        if (text.startsWith('### On-demand tools from MCP server ')) continue
        const prefix = `### MCP server: ${server}\n\n`
        if (text.startsWith(prefix)) text = text.slice(prefix.length)
        current[server] = text
      }
      replaceMcpServerInstructions(current, mcpStateKeysForContext(_context))
      const transformed = await next()
      const header = _context?.agent?.session?.header
      const subagent = header?.origin === 'subagent'
        || (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0)
      const effectiveMcpTools = getPresetTransportConfig()?.mcpTools ?? config.mcpTools
      return appendPluginGuidanceToVariables(assembly, transformed, { subagent, mcpTools: effectiveMcpTools })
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
  if (hooksEnabled) {
    registerHooks(ctx, {
      model: config.hookModel,
      trustProject: hooksTrustProject,
      bypassHookTrust: hooksBypassTrust,
      hookStates: config.hookStates,
      hookOutputDir: config.hookOutputDir,
      codexProfile: config.codexProfile,
      codexHome: config.codexHome,
      sessionFlagsToml: config.sessionFlagsToml,
      requirementsLayers: config.requirementsLayers,
      requirementsPath: config.requirementsPath,
      hooksEnvMode: config.hooksEnvMode,
    })
  }
  registerContext(ctx, state, {
    updatePlanEnabled: config.enableUpdatePlan === true,
    includeDshSkills: config.includeDshSkills !== false,
    rawConfig: config,
    codexHome: config.codexHome,
    hookOptions: {
      enabled: hooksEnabled,
      trustProject: hooksTrustProject,
      bypassHookTrust: hooksBypassTrust,
      hookStates: config.hookStates,
      hookOutputDir: config.hookOutputDir,
      codexProfile: config.codexProfile,
      codexHome: config.codexHome,
      modelCatalogJson: config.modelCatalogJson,
      env: config.env,
      rawConfig: config,
      sessionFlagsToml: config.sessionFlagsToml,
      requirementsLayers: config.requirementsLayers,
      requirementsPath: config.requirementsPath,
    },
  })
  if (typeof ctx.on === 'function') {
    ctx.on('agent/disposed', ({ agent }) => {
      const id = agent?.id ?? agent?.session?.id
      if (id !== undefined) {
        const sessionId = agent?.session?.id
        const disposedIds = [id]
        if (sessionId !== undefined && sessionId !== null && String(sessionId) !== String(id)) {
          disposedIds.push(sessionId)
        }
        resetAgentState(state, id, sessionId)
        clearContextStateForSessions(disposedIds)
        clearCompactionStateForSessions(disposedIds)
        // DSH disposes settled child Agents immediately, but a Codex child can
        // still be followed up, explicitly resumed, or cold-resumed. Keep its
        // role settings (memory + durable sidecar) for those paths; only
        // root-like agents release settings on disposal.
        const header = agent?.session?.header
        const continuableChild = header?.origin === 'subagent'
          || (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0)
          || header?.parentSession !== undefined
        // Root teardown clears descendant role settings from memory (bounded)
        // while retaining the durable entries so a cold resume can restore
        // them; exact root settings are removed from disk as well.
        if (!continuableChild) forgetSpawnedAgentSettings(disposedIds, { keepDescendantDisk: true })
        clearGoalStateForSessions(disposedIds)
        clearCodeModeNotifySession(disposedIds)
        try {
          clearMcpSessionInstructions(mcpStateKeysForContext({ agent }))
        } catch {
          // MCP state cleanup is best effort.
        }
        // Only drop the tree's /root/... path registry when its root goes
        // away. DSH also disposes settled child Agents, and clearing paths on
        // that event makes FINAL_ANSWER fall back to the raw child session id.
        if (header?.parentSession === undefined && header?.origin !== 'subagent') {
          // Keep the durable mapping for a later cold resume of the same root
          // session (the transport resolves replayed V2 sender paths from it).
          const sessionId = agent?.session?.id
          clearSubagentPathsForRoot(id, { persist: false })
          if (sessionId !== undefined && sessionId !== id) {
            clearSubagentPathsForRoot(sessionId, { persist: false })
          }
        }
      }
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
      registerCodexCommands(commandCtx, state, commandOptions)
    })
  } else {
    registerCodexCommands(ctx, state, commandOptions)
  }
  // Cordis 4.3.1+ validates function-plugin return values as effects. Await
  // the MCP bridge preload (patching must finish before later mcp-client rows
  // sync tools) and resolve to undefined, never to the bridge state object
  // (which fails the fiber with TypeError('Invalid effect')).
  await hostMcpBridgeReady
}

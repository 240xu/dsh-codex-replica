// Shared Responses Lite tool declaration builder and world_state hashes.
//
// Used by the Responses transport to serialize `additional_tools` and by the
// hook shadow transcript to materialize the official RLite initial
// `additional_tools` response item and `world_state.top_level_tools` hashes.

import { createHash } from 'node:crypto'
import {
  applyStructuredExecDescription,
  codeModeAllToolsSchemaEnabled,
} from './all-tools.js'
import {
  CODEX_NESTED_BLOCKED_TOOLS,
  CODEX_NESTED_TOOL_NAME_MAP,
  augmentCodeModeExecDescription,
  namespaceForCodeModeName,
  resolveCodeModeToolMeta,
  resolveDescriptionPrefixes,
} from './code-mode-meta.js'
import {
  isMcpLoaderDefinition,
  isMcpToolDefinition,
  loaderActivatedMcpTools,
  mcpKnownServersFromConfig,
  mcpToolCollisionInfo,
} from './mcp-compat.js'
import { canonicalizeToolSpec } from './tool-search-output.js'
import {
  applyV2SpawnToolSpec,
  applyV2WaitToolSpec,
  loadMultiAgentConfig,
} from './multi-agent-config.js'
import { effectiveMultiAgentVersion, loadGpt6Assets, profileFor } from './model-profiles.js'

export const CODEX_TRANSPORT_DEFAULTS = Object.freeze({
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

export const RLITE_ONLY_TOOLS = new Set([
  'exec', 'wait', 'request_user_input_async', 'send_message_to_user_async', 'sleep',
  'followup_task', 'interrupt_agent', 'list_agents', 'send_message',
])

export const RLITE_TOOL_NAMESPACES = new Map([
  ['wait', 'functions'],
  ['request_user_input_async', 'functions'],
  ['send_message_to_user_async', 'functions'],
  ['list_agent_models', 'functions'],
  ['sleep', 'clock'],
  ['followup_task', 'collaboration'],
  ['interrupt_agent', 'collaboration'],
  ['list_agents', 'collaboration'],
  ['send_message', 'collaboration'],
  ['spawn_agent', 'collaboration'],
  ['wait_agent', 'collaboration'],
])

export const REVIEW_BLOCKED_TOOLS = new Set([
  'web_search',
  'list_agent_models',
  'spawn_agent',
  'send_input',
  'wait_agent',
  'close_agent',
  'resume_agent',
  'get_goal',
  'create_goal',
  'update_goal',
  'request_user_input',
  'request_user_input_async',
  'send_message_to_user_async',
])

export const SUBAGENT_BLOCKED_TOOLS = new Set([
  'list_agent_models',
  'spawn_agent',
  'send_input',
  'wait_agent',
  'close_agent',
  'resume_agent',
])

// Responses Lite collaboration tools (and list_agent_models) are disabled for
// review threads and spawned children; exec/wait/async user-message/sleep
// remain available.
export const RLITE_BLOCKED_TOOLS = new Set([
  'list_agent_models',
  'followup_task',
  'interrupt_agent',
  'list_agents',
  'send_message',
  'spawn_agent',
  'wait_agent',
])

// A non-forked V2 child cannot ask the user or send async user messages;
// Codex omits these two entries from the child's fresh additional_tools list.
export const V2_NON_FORK_CHILD_BLOCKED_TOOLS = new Set([
  'request_user_input_async',
  'send_message_to_user_async',
])

export function wrapMultiAgentTag(text, tag) {
  const value = String(text ?? '')
  if (value.includes(`<${tag}>`) || value.includes(`</${tag}>`)) return value
  return `<${tag}>${value}</${tag}>`
}

export function mcpToolMode(config = {}) {
  if (config.mcpTools === 'off' || config.mcpTools === false) return 'off'
  if (config.mcpTools === 'direct') return 'direct'
  return 'auto'
}

export function mcpToolsDeferred(config = {}) {
  return mcpToolMode(config) === 'auto'
    && config.deferTools === true
    && config.toolSearch !== false
}

function loadEffectiveMultiAgentConfig(options, config = {}) {
  if (options?.multiAgentConfig !== undefined) return options.multiAgentConfig
  if (config?.multiAgentConfig !== undefined) return config.multiAgentConfig
  if (config !== null && typeof config === 'object'
    && (config.v2 !== undefined
      || config.agentsEnabled !== undefined
      || config.multiAgentEnabled !== undefined
      || config.collabEnabled !== undefined
      || config.agents !== undefined)) {
    return config
  }
  return loadMultiAgentConfig({
    codexHome: config?.codexHome,
    profile: config?.codexProfile,
    env: config?.env ?? process.env,
    sessionFlagsToml: config?.sessionFlagsToml,
  })
}

function modelProfileFromOptions(options = {}) {
  const profile = options.modelProfile ?? options.profile
  if (profile !== undefined) return profile
  if (options !== null && typeof options === 'object'
    && (Object.hasOwn(options, 'multiAgentVersion') || Object.hasOwn(options, 'useResponsesLite'))) {
    return options
  }
  return undefined
}

/**
 * Resolve the effective RLite multi-agent surface: 'v2' (collaboration),
 * 'v1' (deferred multi_agent_v1 namespace), or 'disabled'. Honors the model
 * profile's multi_agent_version plus runtime config overrides and review /
 * child restrictions.
 */
export function rliteMultiAgentSurface(options = {}) {
  const input = options !== null && typeof options === 'object' ? options : {}
  let modelProfile = modelProfileFromOptions(input)
  if (modelProfile === undefined && typeof input.model === 'string' && input.model.length > 0) {
    modelProfile = profileFor(input.model, input)
  }
  const config = input.config ?? {}
  let multiAgentConfig = input.multiAgentConfig ?? input.options?.multiAgentConfig ?? config.multiAgentConfig
  if (multiAgentConfig === undefined
    && (config.v2 !== undefined
      || config.agentsEnabled !== undefined
      || config.multiAgentEnabled !== undefined
      || config.collabEnabled !== undefined
      || config.agents !== undefined
      || config.features !== undefined)) {
    multiAgentConfig = config
  }
  if (input.isReview === true) return 'disabled'
  const version = effectiveMultiAgentVersion(modelProfile ?? null, {
    modelProfile,
    multiAgentConfig,
  })
  if (version === 'disabled') return 'disabled'
  if (input.legacyRliteSurface === true) {
    return input.isSubagent === true ? 'disabled' : 'v1'
  }
  if (version === 'v1') {
    return input.isSubagent === true ? 'disabled' : 'v1'
  }
  if (version === 'v2') {
    if (multiAgentConfig?.v2?.disableNativeTools === true
      || multiAgentConfig?.v2?.raw?.disable_native_tools === true) return 'disabled'
    return 'v2'
  }
  return 'disabled'
}

/**
 * Deferred `<tools>` namespace entries contributed by the RLite multi-agent
 * surface. V1 surfaces expose multi_agent_v1 as a deferred namespace; V2
 * surfaces send collaboration tools directly in additional_tools instead.
 */
export function rliteDeferredToolNamespaces(options = {}) {
  if (rliteMultiAgentSurface(options) !== 'v1') return {}
  return { multi_agent_v1: 'Tools for spawning and managing sub-agents.' }
}

function experimentalToolSet(modelProfile) {
  if (modelProfile === undefined || modelProfile === null) return null
  if (!Array.isArray(modelProfile.experimentalSupportedTools)) return null
  return new Set(modelProfile.experimentalSupportedTools.filter((name) => typeof name === 'string'))
}

function experimentalAllowsTool(experimental, name) {
  if (experimental === null) return true
  if (name === 'request_user_input_async') {
    return experimental.has('request_user_input_async') || experimental.has('send_user_message_async')
  }
  if (name === 'send_user_message_async') return experimental.has('send_user_message_async')
  if (name === 'send_message_to_user_async') return experimental.has('send_message_to_user_async')
  if (name === 'sleep' || name === 'curr_time' || name === 'clock__curr_time' || name === 'clock') {
    return experimental.has('clock')
  }
  return true
}

function sendMessageToUserFeatureEnabled(options, config) {
  let multiAgentConfig = options?.multiAgentConfig ?? config?.multiAgentConfig
  if (multiAgentConfig === undefined
    && (config?.v2 !== undefined
      || config?.agentsEnabled !== undefined
      || config?.multiAgentEnabled !== undefined
      || config?.features !== undefined)) {
    multiAgentConfig = config
  }
  return config?.enableSendMessageToUserAsync === true
    || config?.features?.send_message_to_user_async === true
    || config?.features?.sendMessageToUserAsync === true
    || multiAgentConfig?.features?.sendMessageToUserAsync === true
    || multiAgentConfig?.sendMessageToUserAsync === true
}

function canonicalAdditionalTools() {
  return loadGpt6Assets('gpt-6.3-astra').additionalTools
}

function baseAdditionalToolsForSurface(rlite, surface) {
  const source = Array.isArray(rlite?.additionalTools) ? rlite.additionalTools : []
  if (surface === 'v2') {
    const hasFunctions = source.some((namespace) => namespace?.name === 'functions')
    const hasCollaboration = source.some((namespace) => namespace?.name === 'collaboration')
    const hasListModels = source.some((namespace) =>
      namespace?.name === 'functions'
      && (namespace.tools ?? []).some((tool) => tool?.name === 'list_agent_models'))
    if (hasFunctions && hasCollaboration && hasListModels) return source
    return canonicalAdditionalTools()
  }
  if (source.some((namespace) => namespace?.name === 'functions')) return source
  return canonicalAdditionalTools()
}

function filterAdditionalToolsForSurface(
  additionalTools,
  { options, isReview, isSubagent, surface, forkChild, profile, config },
) {
  const available = new Set((options?.tools ?? [])
    .map((tool) => tool?.name)
    .filter((name) => typeof name === 'string'))
  const experimental = experimentalToolSet(profile)
  const allowSendMessage = experimentalAllowsTool(experimental, 'send_message_to_user_async')
    || sendMessageToUserFeatureEnabled(options ?? {}, config)
  const restricted = isReview || (isSubagent && surface !== 'v2')
  const filtered = []
  for (const namespace of additionalTools ?? []) {
    const namespaceName = namespace?.name
    if (namespaceName === 'multi_agent_v1') continue
    if (surface !== 'v2' && namespaceName === 'collaboration') continue
    const tools = (namespace?.tools ?? []).filter((tool) => {
      const name = tool?.name
      if (typeof name !== 'string') return false
      if (!available.has(name)) return false
      if (name === 'request_user_input_async' && !experimentalAllowsTool(experimental, name)) return false
      if (name === 'send_user_message_async' && !experimentalAllowsTool(experimental, name)) return false
      if (name === 'send_message_to_user_async' && !allowSendMessage) return false
      if ((name === 'sleep' || name === 'curr_time') && !experimentalAllowsTool(experimental, 'sleep')) return false
      if (surface !== 'v2' && name === 'list_agent_models') return false
      if (surface === 'v2' && name === 'list_agent_models' && isReview) return false
      if (isReview && REVIEW_BLOCKED_TOOLS.has(name)) return false
      if (restricted && RLITE_BLOCKED_TOOLS.has(name)) return false
      if (isSubagent && surface === 'v2' && !forkChild && V2_NON_FORK_CHILD_BLOCKED_TOOLS.has(name)) return false
      return true
    })
    if (tools.length === 0) continue
    filtered.push(canonicalizeToolSpec({ ...namespace, type: namespace.type ?? 'namespace', tools }))
  }
  return filtered
}

export function filterRliteAdditionalTools(additionalTools, options, isReview, isSubagent, v2 = false, forkChild = false, legacyMultiAgent = false) {
  const available = new Set((options.tools ?? [])
    .map((tool) => tool?.name)
    .filter((name) => typeof name === 'string'))
  // MultiAgentV2 children remain able to delegate (and list models), so the
  // collaboration surface stays visible; only V1 children lose those tools.
  const restricted = isReview || (isSubagent && !v2)
  const filtered = []
  for (const namespace of additionalTools ?? []) {
    if (legacyMultiAgent && namespace.name === 'collaboration') continue
    const tools = (namespace.tools ?? []).filter((tool) =>
      available.has(tool.name)
      && !(legacyMultiAgent && tool.name === 'list_agent_models')
      && !(restricted && RLITE_BLOCKED_TOOLS.has(tool.name))
      && !(isSubagent && v2 && !forkChild && V2_NON_FORK_CHILD_BLOCKED_TOOLS.has(tool.name))
      && !(isReview && REVIEW_BLOCKED_TOOLS.has(tool.name)))
    if (tools.length === 0) continue
    filtered.push(canonicalizeToolSpec({ ...namespace, type: namespace.type ?? 'namespace', tools }))
  }
  return filtered
}

export function codeModeExecEntries(tools, config, skillsToolsVisible, context = {}) {
  const rawConfig = config !== null && typeof config === 'object' ? config : {}
  const list = Array.isArray(tools) ? tools : []
  const knownServers = mcpKnownServersFromConfig(rawConfig, list)
  const effectiveConfig = {
    ...rawConfig,
    knownMcpServers: knownServers,
    // Never fall back to the legacy keyless global MCP instruction map from
    // request shaping; callers that need global semantics use direct APIs.
    mcpServerInstructions: rawConfig.mcpServerInstructions ?? {},
  }
  const collision = mcpToolCollisionInfo(list, knownServers)
  const activatedMcpTools = context.activatedMcpTools instanceof Set ? context.activatedMcpTools : undefined
  const mcpMode = mcpToolMode(rawConfig)
  const modelProfile = modelProfileFromOptions(context)
    ?? effectiveConfig.__modelProfile
    ?? effectiveConfig.modelProfile
  const experimental = experimentalToolSet(modelProfile)
  const builtinNamespaces = new Set(['clock', 'functions'])
  for (const tool of list) {
    const dshName = tool?.name
    if (typeof dshName !== 'string' || dshName.length === 0) continue
    if (dshName.startsWith('mcp__') && (isMcpToolDefinition(tool, knownServers) || isMcpLoaderDefinition(tool, knownServers))) continue
    if (Array.isArray(effectiveConfig.extraTools) && effectiveConfig.extraTools.includes(dshName)) continue
    const exposed = CODEX_NESTED_TOOL_NAME_MAP.get(dshName) ?? dshName
    builtinNamespaces.add(namespaceForCodeModeName(exposed).namespace)
  }
  const prefixes = resolveDescriptionPrefixes(effectiveConfig, { builtinNamespaces })
  const entries = []
  const seen = new Set()
  const deferredMcp = mcpMode !== 'direct'
  for (const tool of list) {
    const dshName = tool?.name
    if (typeof dshName !== 'string' || dshName.length === 0) continue
    if (CODEX_NESTED_BLOCKED_TOOLS.has(dshName)) continue
    if ((dshName === 'skills__list' || dshName === 'skills__read') && !skillsToolsVisible) continue
    if (dshName.startsWith('mcp__')) {
      if (mcpMode === 'off') continue
      if (collision.excluded.has(dshName)) continue
      const loader = isMcpLoaderDefinition(tool, knownServers)
      if (deferredMcp && !loader && !(activatedMcpTools !== undefined && activatedMcpTools.has(dshName))) continue
    }
    const resolved = resolveCodeModeToolMeta({
      dshName,
      description: tool.description,
      tool,
      config: effectiveConfig,
      prefixes,
      builtinNamespaces,
    })
    if (resolved.namespace === 'goals' || resolved.namespace === 'message_user') continue
    const exposedName = CODEX_NESTED_TOOL_NAME_MAP.get(dshName) ?? dshName
    if (exposedName === 'clock__curr_time'
      && !experimentalAllowsTool(experimental, 'clock')) continue
    if (seen.has(exposedName)) continue
    seen.add(exposedName)
    entries.push({
      ...resolved,
      exposedName,
      builtinNamespaces,
      thirdParty: dshName.startsWith('mcp__')
        || (Array.isArray(effectiveConfig.extraTools) && effectiveConfig.extraTools.includes(dshName)),
    })
  }
  return entries
}

export function removeCodeModeToolSection(description, name) {
  if (typeof description !== 'string' || description.length === 0) return description
  const marker = `### \`${name}\`\n`
  const index = description.indexOf(marker)
  if (index === -1) return description
  let start = index
  if (start >= 2 && description.slice(start - 2, start) === '\n\n') start -= 2
  const restStart = index + marker.length
  const next = /\n\n(?:### `|## )/.exec(description.slice(restStart))
  const end = next === null ? description.length : restStart + next.index
  return `${description.slice(0, start)}${description.slice(end)}`
}

// Codex's V1 multi-agent surface exposes list_agent_models as a nested code
// mode tool inside exec (not as a direct RLite additional tool). Port the
// missing exec description section for classic-session -> RLite switches.
export function addLegacyCodeModeToolSection(description, tool) {
  if (typeof description !== 'string' || tool?.name !== 'list_agent_models') return description
  if (description.includes('### `list_agent_models`')) return description
  const section = '### `list_agent_models`\n' + `${tool.description ?? ''}\n\nexec tool declaration:\n\`\`\`ts\ndeclare const tools: { list_agent_models(args: {}): Promise<unknown>; };\n\`\`\`\n\n`
  const headings = [...description.matchAll(/^### `([^`]+)`/gm)]
  const next = headings.find((match) => match[1] > 'list_agent_models')
  if (next !== undefined) {
    return `${description.slice(0, next.index)}${section}${description.slice(next.index)}`
  }
  const top = /^## /m.exec(description.slice(description.search(/^### /m)))
  if (top !== null) {
    const offset = description.search(/^### /m) + top.index
    return `${description.slice(0, offset)}${section}${description.slice(offset)}`
  }
  return `${description}${description.endsWith('\n') ? '' : '\n'}${section}`
}

function removeEmptyCodeModeNamespace(description, namespace) {
  if (typeof description !== 'string' || description.length === 0) return description
  const heading = `\n## ${namespace}\n`
  let index = description.indexOf(heading)
  if (index === -1) {
    if (!description.startsWith(`## ${namespace}\n`)) return description
    index = 0
  }
  const bodyStart = index + (index === 0 ? 0 : 1) + `## ${namespace}\n`.length
  const rest = description.slice(bodyStart)
  const next = /\n(?:## |# )/.exec(rest)
  const bodyEnd = next === null ? rest.length : next.index
  const body = rest.slice(0, bodyEnd)
  if (/^### `/m.test(body)) return description
  let removeStart = index === 0 ? 0 : index
  while (removeStart > 0 && description[removeStart - 1] === '\n') removeStart -= 1
  let removeEnd = bodyStart + bodyEnd
  while (removeEnd < description.length && description[removeEnd] === '\n') removeEnd += 1
  return `${description.slice(0, removeStart)}${description.slice(removeEnd)}`
}

function listAgentModelsToolDefinition(options = {}) {
  const available = (options.tools ?? []).find((tool) => tool?.name === 'list_agent_models')
  if (available !== undefined) return available
  const canonical = canonicalAdditionalTools()
    .find((namespace) => namespace?.name === 'functions')
    ?.tools?.find((tool) => tool?.name === 'list_agent_models')
  return canonical === undefined ? undefined : { name: canonical.name, description: canonical.description }
}

function adjustExecDescription(additionalTools, { surface, profile, options }) {
  const experimental = experimentalToolSet(profile)
  const allowClock = experimentalAllowsTool(experimental, 'clock')
  return additionalTools.map((namespace) => {
    if (namespace.name !== 'functions') return namespace
    return {
      ...namespace,
      tools: (namespace.tools ?? []).map((tool) => {
        if (tool?.name !== 'exec') return tool
        let description = tool.description
        if (!allowClock) {
          description = removeCodeModeToolSection(description, 'clock__curr_time')
          description = removeEmptyCodeModeNamespace(description, 'clock')
        }
        if (surface === 'v1') {
          const listTool = listAgentModelsToolDefinition(options)
          if (listTool !== undefined) description = addLegacyCodeModeToolSection(description, listTool)
        }
        return { ...tool, description }
      }),
    }
  })
}

/**
 * Build the canonical RLite `additional_tools` namespace declarations for a
 * request. Mirrors the transport's request shaping so shadow transcripts can
 * record the exact official response item and `top_level_tools` hashes.
 */
export function buildRliteAdditionalTools({
  rlite,
  options = {},
  config = {},
  isReview = false,
  isSubagent = false,
  forkSnapshot = undefined,
  modelProfile = undefined,
  legacyRliteSurface = false,
  skillsToolsVisible = false,
}) {
  if (rlite === undefined) return []
  const effectiveModelProfile = modelProfile
    ?? options.modelProfile
    ?? options.profile
    ?? config.__modelProfile
    ?? config.modelProfile
  const multiAgentConfig = loadEffectiveMultiAgentConfig(options, config)
  const surface = rliteMultiAgentSurface({
    modelProfile: effectiveModelProfile ?? { multiAgentVersion: 'v2' },
    config,
    multiAgentConfig,
    isReview,
    isSubagent,
    legacyRliteSurface,
  })
  const v2Surface = surface === 'v2'
  const baseTools = baseAdditionalToolsForSurface(rlite, surface)
  let additionalTools = filterAdditionalToolsForSurface(baseTools, {
    options,
    isReview,
    isSubagent,
    surface,
    forkChild: forkSnapshot !== undefined,
    profile: effectiveModelProfile,
    config,
  })
  if (v2Surface) {
    const v2Config = multiAgentConfig?.v2 ?? {}
    const multiAgentNamespace = typeof v2Config.toolNamespace === 'string' && v2Config.toolNamespace.length > 0
      ? v2Config.toolNamespace
      : 'collaboration'
    additionalTools = additionalTools
      .map((namespace) => {
        if (namespace.name === 'functions' && v2Config.exposeSpawnAgentModelOverrides === false) {
          const tools = (namespace.tools ?? []).filter((tool) => tool?.name !== 'list_agent_models')
          return tools.length > 0 ? { ...namespace, tools } : undefined
        }
        return namespace
      })
      .filter((namespace) => namespace !== undefined)
      .map((namespace) => namespace.name !== 'collaboration'
      ? namespace
      : {
        ...namespace,
        name: multiAgentNamespace,
        tools: (namespace.tools ?? [])
          .filter((tool) => !(v2Config.waitAgentEnabled === false && tool?.name === 'wait_agent'))
          .filter((tool) => !(v2Config.disableDirectMessage === true
            && (tool?.name === 'send_message' || tool?.name === 'followup_task')))
          .map((tool) => applyV2WaitToolSpec(applyV2SpawnToolSpec(tool, multiAgentConfig ?? { v2: v2Config }), multiAgentConfig ?? { v2: v2Config })),
      })
    if (v2Config.waitAgentEnabled === false) {
      additionalTools = additionalTools.filter((namespace) => (namespace.tools ?? []).length > 0)
    }
  }
  additionalTools = adjustExecDescription(additionalTools, {
    surface,
    profile: effectiveModelProfile,
    options,
  })
  const newContextTool = (options.tools ?? []).find((tool) => tool?.name === 'new_context')
  if (newContextTool !== undefined) {
    const spec = canonicalizeToolSpec({
      type: 'function',
      name: 'new_context',
      description: newContextTool.description,
      strict: false,
      parameters: newContextTool.parameters,
    })
    additionalTools = additionalTools.map((namespace) => {
      if (namespace.name !== 'functions') return namespace
      if ((namespace.tools ?? []).some((tool) => tool.name === 'new_context')) return namespace
      const tools = [...namespace.tools]
      const listIndex = tools.findIndex((tool) => tool.name === 'list_agent_models')
      if (listIndex === -1) tools.push(spec)
      else tools.splice(listIndex, 0, spec)
      return { ...namespace, tools }
    })
  }
  if (codeModeAllToolsSchemaEnabled(config)) {
    additionalTools = additionalTools.map((namespace) => {
      if (namespace.name !== 'functions') return namespace
      return {
        ...namespace,
        tools: (namespace.tools ?? []).map((tool) => (tool.name === 'exec'
          ? { ...tool, description: applyStructuredExecDescription(tool.description) }
          : tool)),
      }
    })
  }
  const availableTools = new Map((options.tools ?? []).map((tool) => [tool?.name, tool]))
  const directNames = new Set()
  for (const name of Array.isArray(config.extraTools) ? config.extraTools : []) {
    if (typeof name === 'string' && name.length > 0) directNames.add(name)
  }
  const represented = new Set(additionalTools.flatMap((namespace) => (namespace.tools ?? []).map((tool) => tool.name)))
  const directTools = []
  for (const name of directNames) {
    if (represented.has(name)) continue
    if (name.startsWith('mcp__') || name.startsWith('skills__') || RLITE_ONLY_TOOLS.has(name)) continue
    if (!experimentalAllowsTool(experimentalToolSet(effectiveModelProfile), name)) continue
    if (surface !== 'v2' && name === 'list_agent_models') continue
    if (isReview && REVIEW_BLOCKED_TOOLS.has(name)) continue
    if (isSubagent && surface !== 'v2' && SUBAGENT_BLOCKED_TOOLS.has(name)) continue
    const tool = availableTools.get(name)
    if (tool === undefined) continue
    represented.add(name)
    directTools.push({
      type: 'function',
      name,
      description: tool.description,
      strict: false,
      parameters: tool.parameters,
    })
  }
  if (directTools.length > 0) {
    const functionsIndex = additionalTools.findIndex((namespace) => namespace.name === 'functions')
    if (functionsIndex === -1) {
      additionalTools = [...additionalTools, { type: 'namespace', name: 'functions', description: '', tools: directTools }]
    } else {
      additionalTools = additionalTools.map((namespace, index) => index === functionsIndex
        ? { ...namespace, tools: [...namespace.tools, ...directTools] }
        : namespace)
    }
  }
  if (skillsToolsVisible || additionalTools.some((namespace) => namespace.name === 'functions')) {
    const knownServers = mcpKnownServersFromConfig(config, options.tools ?? [])
    const activatedMcpTools = options.activatedMcpTools instanceof Set
      ? options.activatedMcpTools
      : loaderActivatedMcpTools(options.messages, options.tools ?? [], {
        knownMcpServers: knownServers,
        mcpServerInstructions: config?.mcpServerInstructions ?? {},
        inferLoadedFromScope: true,
      })
    const entries = codeModeExecEntries(options.tools, config, skillsToolsVisible, {
      modelProfile: effectiveModelProfile,
      activatedMcpTools,
      knownServers,
    })
    if (entries.length > 0) {
      const builtinNamespaces = entries[0].builtinNamespaces
      const prefixes = resolveDescriptionPrefixes(config, { builtinNamespaces })
      additionalTools = additionalTools.map((namespace) => {
        if (namespace.name !== 'functions') return namespace
        return {
          ...namespace,
          tools: (namespace.tools ?? []).map((tool) => (tool.name === 'exec'
            ? {
              ...tool,
              description: (Array.isArray(options.disabledNestedTools) ? options.disabledNestedTools : [])
                .reduce((text, name) => removeCodeModeToolSection(text, name),
                  augmentCodeModeExecDescription(tool.description, entries, config, prefixes, { builtinNamespaces })),
            }
            : tool)),
        }
      })
    }
  }
  return additionalTools.map(canonicalizeToolSpec)
}

function sortAllObjects(value) {
  if (Array.isArray(value)) return value.map(sortAllObjects)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortAllObjects(value[key])]))
}

/** WorldStateHash::from_json for one tool declaration (sorted object keys). */
export function hashToolDeclaration(value) {
  return createHash('sha1').update(JSON.stringify(sortAllObjects(value))).digest('hex')
}

/** Official TopLevelToolsState hash map for RLite namespace declarations. */
export function topLevelToolsHashes(definitions) {
  const hashes = {}
  for (const definition of Array.isArray(definitions) ? definitions : []) {
    if (definition === null || typeof definition !== 'object') continue
    const name = typeof definition.name === 'string'
      ? definition.name
      : (definition.type ?? '')
    const header = { ...definition }
    if (Array.isArray(definition.tools)) {
      delete header.tools
      for (const tool of definition.tools) {
        if (typeof tool?.name === 'string' && tool.name.length > 0) {
          hashes[`${name}.${tool.name}`] = hashToolDeclaration(tool)
        }
      }
    }
    hashes[name] = hashToolDeclaration(header)
  }
  return Object.fromEntries(Object.keys(hashes).sort().map((key) => [key, hashes[key]]))
}

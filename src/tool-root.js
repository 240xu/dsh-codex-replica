// Preset-scoped tool root for the Codex replica.
//
// DSH's native registry root can only admit a static `allow` list. Codex mode
// needs a dynamic predicate instead: its fixed tool set plus MCP tools and
// explicitly opted-in plugin tools, while staying isolated from DSH-native
// tools such as subagent, plugin_manager, or team tasks. This wrapper uses the
// documented root contract: ToolRuntime passes its scope-resolved registrations
// through include(), and lookups delegate to that view before filtering.

import {
  isMcpLoaderName,
  isMcpToolName,
} from './mcp-tools.js'
import {
  isMcpToolDefinition,
  mcpKnownServersFromConfig,
} from './mcp-compat.js'
import { wrapMcpToolDefinition } from './mcp-runtime.js'
import { hasBridgeExtraTools } from './preset-config.js'
import { isBlockedExtraToolName } from './bridge-compat.js'

export const CODEX_STATIC_TOOLS = Object.freeze([
  'exec_command',
  'exec',
  'wait',
  'request_user_input_async',
  'send_message_to_user_async',
  'sleep',
  'followup_task',
  'interrupt_agent',
  'list_agents',
  'send_message',
  'write_stdin',
  'new_context',
  'get_context_remaining',
  'apply_patch',
  'update_plan',
  'view_image',
  'list_agent_models',
  'image_gen__imagegen',
  'tool_search',
  'spawn_agent',
  'send_input',
  'wait_agent',
  'close_agent',
  'resume_agent',
  'request_user_input',
  'get_goal',
  'create_goal',
  'update_goal',
  'web_search',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
  'skills__list',
  'skills__read',
])

// Exact model-facing tool names contributed by user-configured DSH plugins.
// Keeping this an explicit set (never a prefix match) prevents unrelated or
// DSH-native tools from bypassing the preset's isolation.
export const CONFIGURED_DSH_PLUGIN_TOOLS = Object.freeze([
  'timeline_tree',
  'timeline_tasks',
  'timeline_pull',
  'timeline_read',
  'timeline_reply',
  'sidebar_open',
  'codex_subscription_preferences',
  'codex_image_generate',
  'codex_sketch',
  'chatgpt_connectors_search',
  'chatgpt_connectors_describe',
  'chatgpt_connectors_call',
  'message_ops',
  'web_fetch',
])

const configuredDshPluginTools = new Set(CONFIGURED_DSH_PLUGIN_TOOLS)

export function isConfiguredDshPluginTool(name) {
  return typeof name === 'string' && configuredDshPluginTools.has(name)
}

export function createFilteredToolRoot(options = {}) {
  const explicitAllowed = new Set([
    ...(Array.isArray(options.allowedTools) ? options.allowedTools : []),
    ...(Array.isArray(options.extraTools) ? options.extraTools : []).filter((name) => !isBlockedExtraToolName(name)),
  ])
  const allowed = new Set([
    ...CODEX_STATIC_TOOLS,
    ...explicitAllowed,
  ])
  const mcpEnabled = options.mcpTools !== 'off' && options.mcpTools !== false
  const mcpResourceTools = new Set(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'])
  const overrides = options.overrides instanceof Map
    ? options.overrides
    : new Map(Object.entries(options.overrides ?? {}))
  const own = new Map()
  let included
  const admitTool = typeof options.admitTool === 'function' ? options.admitTool : undefined
  const knownServersFor = (scope) => {
    const tools = [...own.values()]
    try {
      const registered = included?.getAll?.(scope)
      if (Array.isArray(registered)) tools.push(...registered)
    } catch {
      // Fall back to plugin-owned definitions for known servers.
    }
    return mcpKnownServersFromConfig(options, tools)
  }
  const present = (definition, scope) => {
    if (definition === null || typeof definition !== 'object' || typeof definition.name !== 'string') return definition
    const override = overrides.get(definition.name)
    if (override !== undefined) return override
    if (mcpEnabled && isMcpToolDefinition(definition, knownServersFor(scope))) {
      return wrapMcpToolDefinition(definition, knownServersFor(scope), options.hostContext)
    }
    return definition
  }
  const officialImageToolAvailable = (scope) => {
    const present = own.has('image_gen__imagegen')
      || (() => {
        try {
          return typeof included?.get === 'function' && included.get('image_gen__imagegen', scope) !== undefined
        } catch {
          return false
        }
      })()
    if (!present) return false
    if (admitTool === undefined) return true
    try {
      return admitTool('image_gen__imagegen', scope, { explicit: false }) !== false
    } catch {
      return false
    }
  }
  const admits = (name, scope) => {
    if (typeof name !== 'string' || name.length === 0) return false
    if (mcpResourceTools.has(name)) return mcpEnabled
    const bridgeExtra = !isBlockedExtraToolName(name) && hasBridgeExtraTools(name, scope)
    if (allowed.has(name) || bridgeExtra) {
      const explicit = explicitAllowed.has(name) || bridgeExtra
      return admitTool === undefined || admitTool(name, scope, { explicit }) !== false
    }
    if (isConfiguredDshPluginTool(name)) {
      // Avoid exposing two overlapping image-generation tools at once: when
      // Replica's official image_gen__imagegen is actually admitted for this
      // scope, keep the subscription plugin's codex_image_generate hidden
      // (unless explicitly listed in extraTools).
      if (name === 'codex_image_generate' && officialImageToolAvailable(scope)) return false
      return admitTool === undefined || admitTool(name, scope, { explicit: false }) !== false
    }
    return mcpEnabled && (isMcpToolName(name) || isMcpLoaderName(name))
  }
  return {
    register(definition) {
      if (definition === null || typeof definition !== 'object' || typeof definition.name !== 'string') {
        throw new TypeError('tool definition requires a string name')
      }
      own.set(definition.name, definition)
      return () => {
        if (own.get(definition.name) === definition) own.delete(definition.name)
      }
    },
    include(registry) {
      if (registry === null || typeof registry !== 'object' || typeof registry.getAll !== 'function' || typeof registry.get !== 'function') {
        throw new TypeError('included tool registry must expose get() and getAll()')
      }
      included = registry
      return () => {
        if (included === registry) included = undefined
      }
    },
    get(name, scope) {
      if (!admits(name, scope)) return undefined
      const local = own.get(name)
      if (local !== undefined) return local
      const definition = included?.get?.(name, scope)
      return definition === undefined ? undefined : present(definition, scope)
    },
    getAll(scope) {
      const result = []
      for (const tool of own.values()) {
        if (admits(tool?.name, scope)) result.push(tool)
      }
      const registered = included?.getAll?.(scope)
      if (Array.isArray(registered)) {
        for (const tool of registered) {
          if (admits(tool?.name, scope)) result.push(present(tool, scope))
        }
      }
      return result
    },
    // Exposed for diagnostics/tests; not part of the ToolRegistry contract.
    isAdmitted(name, scope) {
      return admits(name, scope)
    },
  }
}

export function installFilteredToolRoot(ctx, options = {}) {
  const root = createFilteredToolRoot(options)
  const dispose = ctx.tools.setRoot(root)
  return () => {
    try {
      if (typeof dispose === 'function') dispose()
    } catch {
      // Disposal is best effort during unload.
    }
  }
}

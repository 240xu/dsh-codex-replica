// Preset-scoped tool root for the Codex replica.
//
// DSH's native registry root can only admit a static `allow` list. Codex mode
// needs a dynamic predicate instead: its fixed tool set plus MCP tools and
// explicitly opted-in plugin tools, while staying isolated from DSH-native
// tools such as subagent, plugin_manager, or team tasks. This wrapper uses the
// documented root contract: ToolRuntime passes its scope-resolved registrations
// through include(), and lookups delegate to that view before filtering.

import { isMcpToolName, isMcpLoaderName } from './mcp-tools.js'
import { wrapMcpToolDefinition } from './mcp-runtime.js'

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
  // Model-facing tools contributed by DSH bundles/plugins configured in the
  // profile (timeline, sidebar, codex subscription, message ops, worktrees).
  // They remain optional: absent plugins simply never register them.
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
  'enter_worktree',
  'exit_worktree',
])

// Model-facing tools contributed by user-configured DSH plugins (timeline,
// sidebar, codex subscription/connectors, message ops, worktrees). They are
// admitted when registered; DSH-native orchestration tools remain isolated.
export function isConfiguredDshPluginTool(name) {
  if (typeof name !== 'string' || name.length === 0) return false
  return name.startsWith('timeline_')
    || name.startsWith('codex_subscription')
    || name.startsWith('codex_connector_')
    || name.startsWith('chatgpt_connector')
    || name === 'sidebar_open'
    || name === 'codex_sketch'
    || name === 'codex_image_generate'
    || name === 'message_ops'
    || name === 'enter_worktree'
    || name === 'exit_worktree'
}

export function createFilteredToolRoot(options = {}) {
  const allowed = new Set([
    ...CODEX_STATIC_TOOLS,
    ...(Array.isArray(options.allowedTools) ? options.allowedTools : []),
    ...(Array.isArray(options.extraTools) ? options.extraTools : []),
  ])
  const mcpEnabled = options.mcpTools !== 'off' && options.mcpTools !== false
  const mcpResourceTools = new Set(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'])
  const overrides = options.overrides instanceof Map
    ? options.overrides
    : new Map(Object.entries(options.overrides ?? {}))
  const own = new Map()
  let included
  const admitTool = typeof options.admitTool === 'function' ? options.admitTool : undefined
  const present = (definition) => {
    if (definition === null || typeof definition !== 'object' || typeof definition.name !== 'string') return definition
    const override = overrides.get(definition.name)
    if (override !== undefined) return override
    if (mcpEnabled && isMcpToolName(definition.name)) return wrapMcpToolDefinition(definition, [], options.hostContext)
    return definition
  }
  const admits = (name, scope) => {
    if (typeof name !== 'string' || name.length === 0) return false
    if (mcpResourceTools.has(name)) return mcpEnabled
    if (allowed.has(name)) return admitTool === undefined || admitTool(name, scope) !== false
    if (isConfiguredDshPluginTool(name)) return admitTool === undefined || admitTool(name, scope) !== false
    return mcpEnabled && isMcpToolName(name)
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
      return definition === undefined ? undefined : present(definition)
    },
    getAll(scope) {
      const result = []
      for (const tool of own.values()) {
        if (admits(tool?.name, scope)) result.push(tool)
      }
      const registered = included?.getAll?.(scope)
      if (Array.isArray(registered)) {
        for (const tool of registered) {
          if (admits(tool?.name, scope)) result.push(present(tool))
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

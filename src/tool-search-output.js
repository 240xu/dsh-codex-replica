// Shared Codex tool-schema canonicalization and `tool_search_output.tools`
// payload builder (used by the Responses transport and shadow rollout).

import {
  mcpNamespaceDescription,
  normalizeMcpSchema,
  parseMcpToolName,
} from './mcp-tools.js'
import {
  mcpKnownServersFromConfig,
  mcpToolCollisionInfo,
} from './mcp-compat.js'

// Codex's `JsonSchema` struct serializes fields in declaration order, stores
// `properties`/`$defs`/`definitions` in BTreeMaps (lexicographic UTF-8 key
// order), and recursively uses the same representation for child schemas.
const JSON_SCHEMA_KEY_ORDER = Object.freeze([
  '$ref', 'type', 'description', 'encrypted', 'enum', 'items', 'minItems',
  'properties', 'required', 'additionalProperties', 'anyOf', 'oneOf', 'allOf',
  '$defs', 'definitions',
])
const JSON_SCHEMA_SORTED_MAPS = new Set(['properties', '$defs', 'definitions'])
const JSON_SCHEMA_CHILD_KEYS = new Set(['items', 'anyOf', 'oneOf', 'allOf', 'additionalProperties'])

function compareSchemaMapKey(left, right) {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
}

function orderKnownObjectKeys(value, order) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  const ordered = {}
  for (const key of order) {
    if (Object.hasOwn(value, key)) ordered[key] = value[key]
  }
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(ordered, key)) ordered[key] = value[key]
  }
  return ordered
}

export function canonicalizeJsonSchema(value) {
  if (Array.isArray(value)) return value.map(canonicalizeJsonSchema)
  if (value === null || typeof value !== 'object') return value
  const ordered = orderKnownObjectKeys(value, JSON_SCHEMA_KEY_ORDER)
  for (const key of Object.keys(ordered)) {
    const child = ordered[key]
    if (JSON_SCHEMA_SORTED_MAPS.has(key) && child !== null && typeof child === 'object' && !Array.isArray(child)) {
      const sorted = {}
      for (const name of Object.keys(child).sort(compareSchemaMapKey)) {
        sorted[name] = canonicalizeJsonSchema(child[name])
      }
      ordered[key] = sorted
    } else if (JSON_SCHEMA_CHILD_KEYS.has(key)) {
      ordered[key] = canonicalizeJsonSchema(child)
    }
  }
  return ordered
}

function canonicalizeToolFormat(format) {
  return orderKnownObjectKeys(format, ['type', 'syntax', 'definition'])
}

export function canonicalizeToolSpec(tool) {
  if (tool === null || typeof tool !== 'object' || Array.isArray(tool)) return tool
  if (tool.type === 'namespace') {
    return {
      type: 'namespace',
      name: tool.name,
      description: tool.description,
      tools: Array.isArray(tool.tools) ? tool.tools.map(canonicalizeToolSpec) : tool.tools,
    }
  }
  if (tool.type === 'custom') {
    return {
      type: 'custom',
      name: tool.name,
      description: tool.description,
      ...(tool.defer_loading === undefined ? {} : { defer_loading: tool.defer_loading }),
      format: canonicalizeToolFormat(tool.format),
    }
  }
  if (tool.type === 'function') {
    return {
      type: 'function',
      name: tool.name,
      description: tool.description,
      strict: tool.strict === true,
      ...(tool.defer_loading === undefined ? {} : { defer_loading: tool.defer_loading }),
      parameters: canonicalizeJsonSchema(tool.parameters),
    }
  }
  return tool
}

export const CODEX_NAMESPACES = new Map([
  ['request_user_input', { name: 'message_user', description: 'Ask the user questions.' }],
  ['spawn_agent', { name: 'multi_agent_v1', description: 'Tools for spawning and managing sub-agents.' }],
  ['send_input', { name: 'multi_agent_v1', description: 'Tools for spawning and managing sub-agents.' }],
  ['wait_agent', { name: 'multi_agent_v1', description: 'Tools for spawning and managing sub-agents.' }],
  ['close_agent', { name: 'multi_agent_v1', description: 'Tools for spawning and managing sub-agents.' }],
  ['resume_agent', { name: 'multi_agent_v1', description: 'Tools for spawning and managing sub-agents.' }],
  ['get_goal', { name: 'goals', description: 'Tools in the goals namespace.' }],
  ['create_goal', { name: 'goals', description: 'Tools in the goals namespace.' }],
  ['update_goal', { name: 'goals', description: 'Tools in the goals namespace.' }],
  ['image_gen__imagegen', { name: 'image_gen', description: 'Tools in the image_gen namespace.', memberName: 'imagegen' }],
])


// Build Codex's `tool_search_output.tools` namespace payload for a
// tool_search result. Codex returns namespaced tools grouped under their
// namespace (goals, message_user, multi_agent_v1) with `defer_loading: true`.
export function toolSearchOutputPayload(matchedNames, toolDefs, config = {}) {
  const byNamespace = new Map()
  const ordered = []
  const instructions = config.mcpServerInstructions ?? config.instructionsByServer ?? {}
  const toolDefinitions = [...toolDefs.values()]
  const knownServers = mcpKnownServersFromConfig(config, toolDefinitions)
  const collision = mcpToolCollisionInfo(toolDefinitions, knownServers)
  for (const name of matchedNames) {
    const definition = toolDefs.get(name)
    if (definition === undefined) continue
    if (collision.excluded.has(name)) continue
    const mcp = parseMcpToolName(name, knownServers)
    const namespace = CODEX_NAMESPACES.get(name)
      ?? (mcp !== undefined
        ? {
          name: mcp.namespace,
          description: mcpNamespaceDescription(mcp.namespace, instructions[mcp.server]),
        }
        : undefined)
    const entry = canonicalizeToolSpec({
      type: 'function',
      name: mcp !== undefined ? mcp.member : name,
      description: definition.description,
      strict: false,
      defer_loading: true,
      parameters: mcp !== undefined
        ? normalizeMcpSchema(definition.parameters)
        : definition.parameters,
    })
    if (namespace === undefined) {
      ordered.push(entry)
      continue
    }
    let group = byNamespace.get(namespace.name)
    if (group === undefined) {
      group = {
        type: 'namespace',
        name: namespace.name,
        description: namespace.description,
        tools: [],
      }
      byNamespace.set(namespace.name, group)
      ordered.push(group)
    }
    group.tools.push(entry)
  }
  return ordered.map(canonicalizeToolSpec)
}

/** Parse DSH's text tool_search result into matched deferred tool names. */
export function deferredToolNamesFromSearchOutput(output) {
  const text = String(output ?? '').trim()
  if (text.length === 0 || /^No deferred tools matched\.?$/i.test(text)) return []
  const body = text.replace(/^Available deferred tools:\s*/i, '')
  return body
    .split(/[,\s]+/)
    .map((value) => value.trim())
    .filter((value) => value.length > 0 && value !== 'No')
}

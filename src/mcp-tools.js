// Codex-compatible mapping between DSH flat MCP tool names
// (`mcp__<server>__<raw>`) and Codex namespace declarations
// (`{ namespace: 'mcp__<server>', name: '<raw>' }`), plus the Codex MCP
// schema/description/TS-declaration helpers used by the Responses transport
// and Code Mode nested-tool catalog.

import { getMcpServerInstructions } from './mcp-state.js'
import { composeCodeModeDescription, normalizeCodeModeIdentifier } from './all-tools.js'

const MCP_PREFIX = 'mcp__'
const MCP_LOADER_SUFFIX = '__load_tools'
const MAX_NAMESPACE_DESCRIPTION_CHARS = 250
const DESCRIPTION_TRUNCATION_SUFFIX = '...'

export function isMcpToolName(name) {
  return typeof name === 'string'
    && name.startsWith(MCP_PREFIX)
    && name.length > MCP_PREFIX.length
    && !name.endsWith(MCP_LOADER_SUFFIX)
}

export function isMcpLoaderName(name) {
  return typeof name === 'string' && name.startsWith(MCP_PREFIX) && name.endsWith(MCP_LOADER_SUFFIX)
}

export function parseMcpToolName(name, knownServers = []) {
  if (!isMcpToolName(name)) return undefined
  const rest = name.slice(MCP_PREFIX.length)
  const servers = [...new Set((Array.isArray(knownServers) ? knownServers : [])
    .filter((server) => typeof server === 'string' && server.length > 0))]
    .sort((left, right) => right.length - left.length)
  for (const server of servers) {
    if (rest.startsWith(`${server}__`) && rest.length > server.length + 2) {
      return { server, namespace: `${MCP_PREFIX}${server}`, member: rest.slice(server.length + 2) }
    }
  }
  const index = rest.indexOf('__')
  if (index <= 0 || index + 2 >= rest.length) return undefined
  const server = rest.slice(0, index)
  return { server, namespace: `${MCP_PREFIX}${server}`, member: rest.slice(index + 2) }
}

// Codex's built-in MCP resource tools (core/src/tools/handlers/mcp_resource_spec.rs).
// DSH's host mcp-resources plugin registers equivalent tools with different
// model-visible text; the transport/root overrides these names with the
// official declarations so the request bytes match.
export const MCP_RESOURCE_TOOL_NAMES = Object.freeze([
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
])

const MCP_RESOURCE_DEFINITIONS = Object.freeze({
  list_mcp_resources: {
    name: 'list_mcp_resources',
    description: 'Lists resources provided by MCP servers. Resources allow servers to share data that provides context to language models, such as files, database schemas, or application-specific information. Prefer resources over web search when possible.',
    parameters: {
      type: 'object',
      properties: {
        cursor: {
          type: 'string',
          description: 'Opaque cursor from a previous list_mcp_resources call; omit for the first page.',
        },
        server: {
          type: 'string',
          description: 'MCP server name. Omit to list resources from every configured server.',
        },
      },
      additionalProperties: false,
    },
  },
  list_mcp_resource_templates: {
    name: 'list_mcp_resource_templates',
    description: 'Lists resource templates provided by MCP servers. Parameterized resource templates allow servers to share data that takes parameters and provides context to language models, such as files, database schemas, or application-specific information. Prefer resource templates over web search when possible.',
    parameters: {
      type: 'object',
      properties: {
        cursor: {
          type: 'string',
          description: 'Opaque cursor from a previous list_mcp_resource_templates call; omit for the first page.',
        },
        server: {
          type: 'string',
          description: 'MCP server name. Omit to list resource templates from every configured server.',
        },
      },
      additionalProperties: false,
    },
  },
  read_mcp_resource: {
    name: 'read_mcp_resource',
    description: 'Read a specific resource from an MCP server given the server name and resource URI.',
    parameters: {
      type: 'object',
      properties: {
        server: {
          type: 'string',
          description: "MCP server name exactly as configured. Must match the 'server' field returned by list_mcp_resources.",
        },
        uri: {
          type: 'string',
          description: 'Resource URI to read. Must be one of the URIs returned by list_mcp_resources.',
        },
      },
      required: ['server', 'uri'],
      additionalProperties: false,
    },
  },
})

export function isMcpResourceToolName(name) {
  return typeof name === 'string' && Object.hasOwn(MCP_RESOURCE_DEFINITIONS, name)
}

export function mcpResourceToolDefinition(name) {
  if (!Object.hasOwn(MCP_RESOURCE_DEFINITIONS, name)) return undefined
  return JSON.parse(JSON.stringify(MCP_RESOURCE_DEFINITIONS[name]))
}

export function mcpNamespaceDescription(namespace, instructions) {
  const text = typeof instructions === 'string' ? instructions.trim() : ''
  if (text.length > 0) return text
  return `Tools in the ${namespace} namespace.`
}

// Codex's deferred-tools world-state section renders only the first line of a
// namespace description, truncated to 250 characters; an empty description
// renders the namespace as a name-only row.
export function mcpNamespaceSummary(namespace, instructions) {
  void namespace
  const raw = typeof instructions === 'string' ? instructions : ''
  const first = raw.split(/\r?\n/, 1)[0].trim()
  if (first.length === 0) return ''
  const chars = [...first]
  if (chars.length <= MAX_NAMESPACE_DESCRIPTION_CHARS) return first
  return `${chars.slice(0, MAX_NAMESPACE_DESCRIPTION_CHARS - DESCRIPTION_TRUNCATION_SUFFIX.length).join('')}${DESCRIPTION_TRUNCATION_SUFFIX}`
}

function cloneJsonValue(value) {
  if (value === undefined) return undefined
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return value
  }
}

// Codex's codex-tools JsonSchema model normalizes MCP input schemas: object
// properties are sorted, only the represented JSON Schema keywords survive,
// `const` becomes a single-value `enum`, and unsupported metadata is dropped.
function stripSchemaDescriptions(value) {
  if (Array.isArray(value)) return value.map(stripSchemaDescriptions)
  if (value === null || typeof value !== 'object') return value
  const out = {}
  for (const [key, child] of Object.entries(value)) {
    if (key === 'description') continue
    out[key] = stripSchemaDescriptions(child)
  }
  return out
}

export function normalizeMcpSchema(schema, options = {}) {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return {}
  const out = {}
  let hasType = false
  if (typeof schema.type === 'string') {
    out.type = schema.type
    hasType = true
  } else if (Array.isArray(schema.type) && schema.type.length > 0 && schema.type.every((entry) => typeof entry === 'string')) {
    out.type = [...schema.type]
    hasType = true
  }
  const properties = schema.properties !== null && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
    ? schema.properties
    : undefined
  const required = Array.isArray(schema.required)
    ? schema.required.filter((entry) => typeof entry === 'string')
    : undefined
  const additional = schema.additionalProperties !== undefined
    && (typeof schema.additionalProperties === 'boolean'
      || (schema.additionalProperties !== null && typeof schema.additionalProperties === 'object' && !Array.isArray(schema.additionalProperties)))
  const itemsPresent = schema.items !== undefined
  const enumValues = Array.isArray(schema.enum)
    ? schema.enum.map(cloneJsonValue)
    : (schema.const !== undefined ? [cloneJsonValue(schema.const)] : undefined)
  const anyOf = Array.isArray(schema.anyOf) ? schema.anyOf : undefined
  const oneOf = Array.isArray(schema.oneOf) ? schema.oneOf : undefined
  const allOf = Array.isArray(schema.allOf) ? schema.allOf : undefined
  const minItems = typeof schema.minItems === 'number' ? schema.minItems : undefined
  const structural = hasType
    || properties !== undefined
    || (required !== undefined && required.length > 0)
    || additional
    || itemsPresent
    || enumValues !== undefined
    || anyOf !== undefined
    || oneOf !== undefined
    || allOf !== undefined
    || minItems !== undefined
  if (schema.description !== undefined && structural) out.description = String(schema.description)
  if (properties !== undefined) {
    const normalizedProperties = {}
    for (const key of Object.keys(properties).sort()) {
      normalizedProperties[key] = normalizeMcpSchema(properties[key], { _nested: true })
    }
    out.properties = normalizedProperties
  }
  if (required !== undefined && required.length > 0) out.required = required
  if (additional) {
    out.additionalProperties = typeof schema.additionalProperties === 'boolean'
      ? schema.additionalProperties
      : normalizeMcpSchema(schema.additionalProperties, { _nested: true })
  }
  if (itemsPresent) {
    out.items = Array.isArray(schema.items)
      ? schema.items.map((item) => normalizeMcpSchema(item, { _nested: true }))
      : normalizeMcpSchema(schema.items, { _nested: true })
  }
  if (enumValues !== undefined) out.enum = enumValues
  if (anyOf !== undefined) out.anyOf = anyOf.map((entry) => normalizeMcpSchema(entry, { _nested: true }))
  if (oneOf !== undefined) out.oneOf = oneOf.map((entry) => normalizeMcpSchema(entry, { _nested: true }))
  if (allOf !== undefined) out.allOf = allOf.map((entry) => normalizeMcpSchema(entry, { _nested: true }))
  if (minItems !== undefined) out.minItems = minItems
  if (options._nested !== true) {
    const maxSchemaBytes = options.maxSchemaBytes ?? 5000
    if (maxSchemaBytes > 0 && Buffer.byteLength(JSON.stringify(out), 'utf8') > maxSchemaBytes) {
      return stripSchemaDescriptions(out)
    }
  }
  return out
}

function pushSearchPart(parts, part) {
  if (typeof part !== 'string') return
  const trimmed = part.trim()
  if (trimmed.length > 0) parts.push(trimmed)
}

// Mirrors codex-rs/core/src/tools/handlers/mcp.rs build_mcp_search_text:
// flat tool name, callable name, raw tool name, server name, title,
// description, connector name, namespace description, plugin display names,
// then sorted input-schema property names.
export function mcpToolSearchText(tool, knownServers = [], options = {}) {
  const parsed = parseMcpToolName(tool?.name, knownServers)
  if (parsed === undefined) return ''
  const instructions = options.instructionsByServer?.[parsed.server]
    ?? options.instructions
    ?? getMcpServerInstructions(parsed.server)
  const parts = []
  pushSearchPart(parts, `${parsed.namespace}${parsed.member}`)
  pushSearchPart(parts, parsed.member)
  pushSearchPart(parts, parsed.member)
  pushSearchPart(parts, parsed.server)
  pushSearchPart(parts, tool?.title)
  pushSearchPart(parts, tool?.description)
  pushSearchPart(parts, typeof instructions === 'string' ? instructions : '')
  if (tool?.parameters !== null && typeof tool?.parameters === 'object') {
    const properties = tool.parameters.properties
    if (properties !== null && typeof properties === 'object' && !Array.isArray(properties)) {
      for (const name of Object.keys(properties).sort()) pushSearchPart(parts, name)
    }
  }
  return parts.join(' ')
}

export function formatMcpToolSpecs(tools, { knownServers = [], deferLoading = false, instructionsByServer = {} } = {}) {
  const groups = new Map()
  for (const tool of Array.isArray(tools) ? tools : []) {
    const parsed = parseMcpToolName(tool?.name, knownServers)
    if (parsed === undefined) continue
    let group = groups.get(parsed.namespace)
    if (group === undefined) {
      group = {
        type: 'namespace',
        name: parsed.namespace,
        description: mcpNamespaceDescription(parsed.namespace, instructionsByServer?.[parsed.server]),
        tools: [],
      }
      groups.set(parsed.namespace, group)
    }
    group.tools.push({
      type: 'function',
      name: parsed.member,
      description: String(tool.description ?? ''),
      parameters: normalizeMcpSchema(tool.parameters ?? { type: 'object', properties: {} }),
      strict: false,
      ...(deferLoading ? { defer_loading: true } : {}),
    })
  }
  const specs = [...groups.values()]
  for (const spec of specs) {
    spec.tools.sort((left, right) => left.name.localeCompare(right.name))
  }
  return specs
}

export function namespaceForFlatTool(name, knownServers = []) {
  if (typeof name !== 'string') return undefined
  const mcp = parseMcpToolName(name, knownServers)
  if (mcp !== undefined) return { namespace: mcp.namespace, name: mcp.member }
  const skills = /^skills__(list|read)$/.exec(name)
  if (skills !== null) return { namespace: 'skills', name: skills[1] }
  return undefined
}

export function itemNameForFlatTool(name, knownServers = []) {
  return namespaceForFlatTool(name, knownServers)?.name ?? name
}

function isObjectSchema(schema) {
  return schema !== null && typeof schema === 'object'
    && (schema.type === 'object' || schema.properties !== undefined || schema.additionalProperties !== undefined)
}

function tsLiteral(value) {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null) return 'null'
  return 'unknown'
}

function schemaHasDescriptions(schema) {
  if (!isObjectSchema(schema)) return false
  for (const child of Object.values(schema.properties ?? {})) {
    if (typeof child?.description === 'string' && child.description.trim().length > 0) return true
    if (schemaHasDescriptions(child)) return true
  }
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    if (Array.isArray(schema[key]) && schema[key].some((entry) => schemaHasDescriptions(entry))) return true
  }
  if (isObjectSchema(schema.items) && schemaHasDescriptions(schema.items)) return true
  return false
}

function tsInlineObject(schema) {
  const properties = schema.properties ?? {}
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  const parts = []
  for (const key of Object.keys(properties)) {
    const child = properties[key]
    parts.push(`${key}${required.has(key) ? '' : '?'}: ${tsTypeForSchema(child)};`)
  }
  if (schema.additionalProperties === true) parts.push('[key: string]: unknown;')
  else if (isObjectSchema(schema.additionalProperties)) parts.push(`[key: string]: ${tsTypeForSchema(schema.additionalProperties)};`)
  if (parts.length === 0) return '{}'
  return `{ ${parts.join(' ')} }`
}

function tsMultilineObject(schema) {
  const properties = schema.properties ?? {}
  const keys = Object.keys(properties)
  if (keys.length === 0) return tsInlineObject(schema)
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  const lines = []
  for (const key of keys) {
    const child = properties[key]
    if (typeof child?.description === 'string' && child.description.trim().length > 0) {
      for (const line of child.description.trim().split(/\r?\n/)) lines.push(`  // ${line}`)
    }
    lines.push(`  ${key}${required.has(key) ? '' : '?'}: ${tsTypeForSchema(child)};`)
  }
  if (schema.additionalProperties === true) lines.push('  [key: string]: unknown;')
  else if (isObjectSchema(schema.additionalProperties)) lines.push(`  [key: string]: ${tsTypeForSchema(schema.additionalProperties)};`)
  return `{\n${lines.join('\n')}\n}`
}

export function tsTypeForSchema(inputSchema) {
  const schema = normalizeMcpSchema(inputSchema)
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.map(tsLiteral).join(' | ')
  }
  const variants = []
  const append = (type) => {
    if (typeof type === 'string' && type.length > 0 && !variants.includes(type)) variants.push(type)
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    for (const type of types) {
      if (type === 'object') {
        append(schemaHasDescriptions(schema) ? tsMultilineObject(schema) : tsInlineObject(schema))
      } else if (type === 'array') {
        const itemType = schema.items === undefined ? 'unknown' : tsTypeForSchema(schema.items)
        append(`Array<${itemType}>`)
      } else if (type === 'string') append('string')
      else if (type === 'number' || type === 'integer') append('number')
      else if (type === 'boolean') append('boolean')
      else if (type === 'null') append('null')
      else append('unknown')
    }
  } else if (isObjectSchema(schema)) {
    append(schemaHasDescriptions(schema) ? tsMultilineObject(schema) : tsInlineObject(schema))
  }
  for (const key of ['anyOf', 'oneOf']) {
    if (Array.isArray(schema[key])) {
      for (const variant of schema[key]) append(tsTypeForSchema(variant))
    }
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const types = schema.allOf.map((entry) => tsTypeForSchema(entry))
    append(types.length === 1 ? types[0] : types.join(' & '))
  }
  if (variants.length === 0) return 'unknown'
  return variants.join(' | ')
}

export function execToolSignature(name, inputSchema, { outputSchema, resourceTool = false } = {}) {
  const normalized = normalizeMcpSchema(inputSchema ?? { type: 'object', properties: {} })
  const argsType = isObjectSchema(normalized) || Object.keys(normalized).length === 0
    ? (Object.keys(normalized).length === 0 ? '{}' : tsTypeForSchema(normalized))
    : tsTypeForSchema(normalized)
  const returnType = resourceTool
    ? 'Promise<unknown>'
    : outputSchema === undefined
      ? 'Promise<CallToolResult>'
      : `Promise<CallToolResult<${tsTypeForSchema(outputSchema)}>>`
  return `${normalizeCodeModeIdentifier(name)}(args: ${argsType}): ${returnType};`
}

export function execToolDeclaration(name, inputSchema, options = {}) {
  return `exec tool declaration:\n\`\`\`ts\ndeclare const tools: { ${execToolSignature(name, inputSchema, options)} };\n\`\`\``
}

export function mcpCodeModeMetadata({ name, description, server, instructions, inputSchema, outputSchema }) {
  void server
  return {
    description: typeof description === 'string' ? description : String(description ?? ''),
    namespaceDescription: typeof instructions === 'string' ? instructions : '',
    signature: execToolSignature(name, inputSchema, { outputSchema }),
  }
}

export function mcpCodeModeDescription(params) {
  return composeCodeModeDescription(mcpCodeModeMetadata(params), 'legacy')
}

export function resourceCodeModeMetadata(name) {
  const definition = mcpResourceToolDefinition(name)
  if (definition === undefined) return undefined
  return {
    description: definition.description,
    namespaceDescription: '',
    signature: execToolSignature(name, definition.parameters, { resourceTool: true }),
  }
}

export function resourceCodeModeDescription(name) {
  const metadata = resourceCodeModeMetadata(name)
  if (metadata === undefined) return undefined
  return composeCodeModeDescription(metadata, 'legacy')
}

export function officialMcpRpcErrorText(server, rawName, code, message) {
  return `tool call error: tool call failed for \`${server}/${rawName}\`\n\nCaused by:\n    Mcp error: ${code}: ${message}`
}

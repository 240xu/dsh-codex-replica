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

export function parseMcpLoaderName(name, knownServers = []) {
  if (!isMcpLoaderName(name)) return undefined
  const base = name.slice(0, -MCP_LOADER_SUFFIX.length)
  if (!base.startsWith(MCP_PREFIX) || base.length <= MCP_PREFIX.length) return undefined
  const rest = base.slice(MCP_PREFIX.length)
  const servers = [...new Set((Array.isArray(knownServers) ? knownServers : [])
    .filter((server) => typeof server === 'string' && server.length > 0))]
    .sort((left, right) => right.length - left.length)
  const server = servers.find((candidate) => rest === candidate) ?? rest
  return {
    server,
    namespace: `${MCP_PREFIX}${sanitizeMcpToolNameComponent(server)}`,
    member: 'load_tools',
    rawMember: 'load_tools',
    loader: true,
  }
}

// Codex's Responses API sanitizer:
// codex-rs/codex-mcp/src/mcp/mod.rs sanitize_responses_api_tool_name keeps
// only ASCII alphanumerics and `_`, replacing everything else (including
// hyphens) with `_`, and falls back to `_` when nothing remains.
export function sanitizeMcpToolNameComponent(value) {
  const sanitized = String(value ?? '').replace(/[^A-Za-z0-9_]/g, '_')
  return sanitized.length > 0 ? sanitized : '_'
}

export function parseMcpToolName(name, knownServers = []) {
  if (!isMcpToolName(name)) return undefined
  const rest = name.slice(MCP_PREFIX.length)
  const servers = [...new Set((Array.isArray(knownServers) ? knownServers : [])
    .filter((server) => typeof server === 'string' && server.length > 0))]
    .sort((left, right) => right.length - left.length)
  for (const server of servers) {
    if (rest.startsWith(`${server}__`) && rest.length > server.length + 2) {
      const rawMember = rest.slice(server.length + 2)
      return {
        server,
        namespace: `${MCP_PREFIX}${sanitizeMcpToolNameComponent(server)}`,
        member: sanitizeMcpToolNameComponent(rawMember),
        rawMember,
      }
    }
  }
  const index = rest.indexOf('__')
  if (index <= 0 || index + 2 >= rest.length) return undefined
  const server = rest.slice(0, index)
  const rawMember = rest.slice(index + 2)
  return {
    server,
    namespace: `${MCP_PREFIX}${sanitizeMcpToolNameComponent(server)}`,
    member: sanitizeMcpToolNameComponent(rawMember),
    rawMember,
  }
}

// Model-visible flat Code Mode identifier for one raw DSH MCP tool name.
// Official code_mode identifiers already normalize every non-identifier
// character to `_`; keeping the same rule here makes the exposed declaration
// and dispatch lookup agree.
export function mcpModelToolName(name, knownServers = []) {
  const parsed = parseMcpToolName(name, knownServers)
  if (parsed === undefined) return undefined
  return `${parsed.namespace}__${parsed.member}`
}

function mcpLookupKeysForDefinition(name, knownServers = []) {
  const parsed = parseMcpToolName(name, knownServers)
  if (parsed === undefined) return undefined
  const callKey = `${parsed.namespace}\u0000${parsed.member}`
  const withDelimiter = `${parsed.namespace}__${parsed.member}`
  const officialFlat = `${parsed.namespace}${parsed.member}`
  const sanitizedFull = String(name).replace(/[^A-Za-z0-9_]/g, '_')
  return { callKey, withDelimiter, officialFlat, sanitizedFull }
}

/**
 * Build a reverse lookup from the model-visible sanitized MCP names to the
 * exact host tool definition names. Sanitization is lossy (hyphens and
 * underscores collide), so receive-side routing always consults the known
 * tool definitions instead of guessing with replaceAll.
 */
export function buildMcpToolLookup(tools, knownServers = []) {
  const byCall = new Map()
  const byFlat = new Map()
  for (const tool of Array.isArray(tools) ? tools : []) {
    const rawName = tool?.name
    if (!isMcpToolName(rawName)) continue
    const keys = mcpLookupKeysForDefinition(rawName, knownServers)
    if (keys === undefined) continue
    if (!byCall.has(keys.callKey)) byCall.set(keys.callKey, rawName)
    if (!byFlat.has(rawName)) byFlat.set(rawName, rawName)
    for (const key of [keys.withDelimiter, keys.officialFlat, keys.sanitizedFull]) {
      if (!byFlat.has(key)) byFlat.set(key, rawName)
    }
  }
  return { byCall, byFlat }
}

export function resolveMcpToolCallName(tools, namespace, name, options = {}) {
  if (typeof namespace !== 'string' || !namespace.startsWith(MCP_PREFIX)) return undefined
  if (typeof name !== 'string' || name.length === 0) return undefined
  const knownServers = Array.isArray(options.knownServers) ? options.knownServers : []
  const lookup = options.lookup ?? buildMcpToolLookup(tools, knownServers)
  const member = sanitizeMcpToolNameComponent(name)
  const namespaces = [namespace]
  const sanitizedNamespace = `${MCP_PREFIX}${sanitizeMcpToolNameComponent(namespace.slice(MCP_PREFIX.length))}`
  if (sanitizedNamespace !== namespace) namespaces.push(sanitizedNamespace)
  for (const candidate of namespaces) {
    const found = lookup.byCall.get(`${candidate}\u0000${member}`)
    if (found !== undefined) return found
  }
  return undefined
}

export function resolveMcpFlatToolName(tools, name, options = {}) {
  if (typeof name !== 'string' || !isMcpToolName(name)) return undefined
  const knownServers = Array.isArray(options.knownServers) ? options.knownServers : []
  const lookup = options.lookup ?? buildMcpToolLookup(tools, knownServers)
  const candidates = [
    name,
    name.replace(/[^A-Za-z0-9_]/g, '_'),
  ]
  for (const candidate of candidates) {
    const found = lookup.byFlat.get(candidate)
    if (found !== undefined) return found
  }
  return undefined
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
  const first = raw.split(/\r?\n/, 1)[0]
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .trim()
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

const SCHEMA_DEFINITION_TABLE_KEYS = Object.freeze(['$defs', 'definitions'])
const SCHEMA_CHILD_KEYS = Object.freeze(['items', 'anyOf', 'oneOf', 'allOf'])
const SCHEMA_COMPOSITION_KEYS = Object.freeze(['anyOf', 'oneOf', 'allOf'])
const VALID_SCHEMA_PRIMITIVE_TYPES = new Set([
  'string', 'number', 'boolean', 'integer', 'object', 'array', 'null',
])
const JSON_SCHEMA_KEY_ORDER = Object.freeze([
  '$ref', 'type', 'description', 'encrypted', 'enum', 'items', 'minItems',
  'properties', 'required', 'additionalProperties', 'anyOf', 'oneOf', 'allOf',
  '$defs', 'definitions',
])
const DEFAULT_COMPACT_TOOL_SCHEMA_BYTES = 5000
const MAX_COMPACT_TOOL_SCHEMA_DEPTH = 3

function isSchemaObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function compareSchemaMapKeys(left, right) {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
}

function sortedSchemaMap(value, transform = (child) => child) {
  const out = {}
  for (const key of Object.keys(value).sort(compareSchemaMapKeys)) {
    out[key] = transform(value[key])
  }
  return out
}

function normalizedSchemaTypes(value) {
  if (typeof value === 'string') {
    return VALID_SCHEMA_PRIMITIVE_TYPES.has(value) ? [value] : []
  }
  if (Array.isArray(value)) {
    return value
      .filter((entry) => typeof entry === 'string' && VALID_SCHEMA_PRIMITIVE_TYPES.has(entry))
  }
  return []
}

// Codex's codex-tools `sanitize_json_schema` converts external tool schemas
// into the JsonSchema subset: unsupported metadata is dropped, boolean
// schemas coerce to text, `const` collapses to a single-value `enum`, missing
// types are inferred from structural keywords, and object/array schemas gain
// permissive default children.
function sanitizeSchemaValue(value) {
  if (typeof value === 'boolean') return { type: 'string' }
  if (Array.isArray(value)) return value.map(sanitizeSchemaValue)
  if (!isSchemaObject(value)) return {}
  const source = value
  const out = {}

  if (Object.hasOwn(source, 'properties') && isSchemaObject(source.properties)) {
    out.properties = sortedSchemaMap(source.properties, sanitizeSchemaValue)
  }
  for (const tableKey of SCHEMA_DEFINITION_TABLE_KEYS) {
    if (!Object.hasOwn(source, tableKey)) continue
    if (isSchemaObject(source[tableKey])) {
      out[tableKey] = sortedSchemaMap(source[tableKey], sanitizeSchemaValue)
    }
  }
  if (Object.hasOwn(source, 'items')) {
    const items = source.items
    out.items = Array.isArray(items)
      ? items.map(sanitizeSchemaValue)
      : sanitizeSchemaValue(items)
  }
  for (const key of ['anyOf', 'oneOf', 'allOf', 'prefixItems']) {
    if (!Object.hasOwn(source, key)) continue
    const child = source[key]
    if (Array.isArray(child)) out[key] = child.map(sanitizeSchemaValue)
  }
  if (Object.hasOwn(source, 'additionalProperties')) {
    const additional = source.additionalProperties
    if (typeof additional === 'boolean') out.additionalProperties = additional
    else if (isSchemaObject(additional)) out.additionalProperties = sanitizeSchemaValue(additional)
  }
  if (Object.hasOwn(source, 'const')) {
    out.enum = [cloneJsonValue(source.const)]
  } else if (Array.isArray(source.enum)) {
    out.enum = source.enum.map(cloneJsonValue)
  }
  if (typeof source.$ref === 'string') out.$ref = source.$ref
  if (typeof source.description === 'string') out.description = source.description
  if (typeof source.encrypted === 'boolean') out.encrypted = source.encrypted
  if (Number.isInteger(source.minItems) && source.minItems >= 0) out.minItems = source.minItems
  if (Array.isArray(source.required)) {
    out.required = source.required.filter((entry) => typeof entry === 'string')
  }

  let schemaTypes = normalizedSchemaTypes(source.type)
  const hasRef = out.$ref !== undefined
  const hasComposition = SCHEMA_COMPOSITION_KEYS.some((key) => Object.hasOwn(out, key))
  if (schemaTypes.length === 0 && (hasRef || hasComposition)) {
    return finalizeSchemaNode(out)
  }

  if (schemaTypes.length === 0) {
    if (out.properties !== undefined
      || out.required !== undefined
      || out.additionalProperties !== undefined) {
      schemaTypes = ['object']
    } else if (out.items !== undefined || out.prefixItems !== undefined) {
      schemaTypes = ['array']
    } else if (out.enum !== undefined || Object.hasOwn(source, 'format')) {
      schemaTypes = ['string']
    } else if (['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf']
      .some((key) => Object.hasOwn(source, key))) {
      schemaTypes = ['number']
    } else {
      const empty = {}
      if (out.encrypted === true) empty.encrypted = true
      return empty
    }
  }

  out.type = schemaTypes.length === 1 ? schemaTypes[0] : schemaTypes
  if (schemaTypes.includes('object') && out.properties === undefined) out.properties = {}
  if (schemaTypes.includes('array') && out.items === undefined) out.items = { type: 'string' }
  delete out.prefixItems
  return finalizeSchemaNode(out)
}

function finalizeSchemaNode(value) {
  if (Array.isArray(value)) return value.map(finalizeSchemaNode)
  if (!isSchemaObject(value)) return {}
  const out = {}
  for (const key of JSON_SCHEMA_KEY_ORDER) {
    if (!Object.hasOwn(value, key)) continue
    const child = value[key]
    switch (key) {
      case '$ref':
        if (typeof child === 'string') out.$ref = child
        break
      case 'type': {
        const types = normalizedSchemaTypes(child)
        if (types.length === 1) out.type = types[0]
        else if (types.length > 1) out.type = types
        break
      }
      case 'description':
        if (typeof child === 'string') out.description = child
        break
      case 'encrypted':
        if (typeof child === 'boolean') out.encrypted = child
        break
      case 'enum':
        if (Array.isArray(child)) out.enum = child.map(cloneJsonValue)
        break
      case 'items':
        out.items = finalizeSchemaNode(child)
        break
      case 'minItems':
        if (Number.isInteger(child) && child >= 0) out.minItems = child
        break
      case 'properties':
        if (isSchemaObject(child)) out.properties = sortedSchemaMap(child, finalizeSchemaNode)
        break
      case 'required':
        if (Array.isArray(child)) {
          out.required = child.filter((entry) => typeof entry === 'string')
        }
        break
      case 'additionalProperties':
        if (typeof child === 'boolean') out.additionalProperties = child
        else if (isSchemaObject(child)) out.additionalProperties = finalizeSchemaNode(child)
        break
      case 'anyOf':
      case 'oneOf':
      case 'allOf':
        if (Array.isArray(child)) out[key] = child.map(finalizeSchemaNode)
        break
      case '$defs':
      case 'definitions':
        if (isSchemaObject(child)) out[key] = sortedSchemaMap(child, finalizeSchemaNode)
        break
      default:
        break
    }
  }
  return out
}

function unescapeJsonPointerToken(token) {
  return token.replaceAll('~1', '/').replaceAll('~0', '~')
}

function parseLocalDefinitionRef(ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#')) return undefined
  let fragment
  try {
    fragment = decodeURIComponent(ref.slice(1))
  } catch {
    fragment = ref.slice(1)
  }
  if (!fragment.startsWith('/')) return undefined
  const tokens = fragment.slice(1).split('/').map(unescapeJsonPointerToken)
  if (tokens.length < 2) return undefined
  if (!SCHEMA_DEFINITION_TABLE_KEYS.includes(tokens[0])) return undefined
  return { table: tokens[0], name: tokens[1] }
}

function collectSchemaRefsOutsideDefinitions(value, refs) {
  if (Array.isArray(value)) {
    for (const child of value) collectSchemaRefsOutsideDefinitions(child, refs)
    return
  }
  if (!isSchemaObject(value)) return
  const local = parseLocalDefinitionRef(value.$ref)
  if (local !== undefined) refs.push(local)
  if (isSchemaObject(value.properties)) {
    for (const child of Object.values(value.properties)) {
      collectSchemaRefsOutsideDefinitions(child, refs)
    }
  }
  for (const key of SCHEMA_CHILD_KEYS) {
    if (Object.hasOwn(value, key)) collectSchemaRefsOutsideDefinitions(value[key], refs)
  }
  if (Object.hasOwn(value, 'additionalProperties') && typeof value.additionalProperties !== 'boolean') {
    collectSchemaRefsOutsideDefinitions(value.additionalProperties, refs)
  }
}

function collectSchemaRefs(value, refs) {
  if (Array.isArray(value)) {
    for (const child of value) collectSchemaRefs(child, refs)
    return
  }
  if (!isSchemaObject(value)) return
  const local = parseLocalDefinitionRef(value.$ref)
  if (local !== undefined) refs.push(local)
  for (const child of Object.values(value)) collectSchemaRefs(child, refs)
}

function pruneUnreachableDefinitions(root) {
  if (!isSchemaObject(root)) return
  const reachable = new Map()
  const pending = []
  collectSchemaRefsOutsideDefinitions(root, pending)
  const markReachable = (pointer) => {
    let names = reachable.get(pointer.table)
    if (names === undefined) {
      names = new Set()
      reachable.set(pointer.table, names)
    }
    if (names.has(pointer.name)) return false
    names.add(pointer.name)
    return true
  }
  while (pending.length > 0) {
    const pointer = pending.pop()
    if (!markReachable(pointer)) continue
    const definition = isSchemaObject(root[pointer.table]) ? root[pointer.table][pointer.name] : undefined
    if (definition !== undefined) {
      const refs = []
      collectSchemaRefs(definition, refs)
      pending.push(...refs)
    }
  }
  for (const tableKey of SCHEMA_DEFINITION_TABLE_KEYS) {
    if (!isSchemaObject(root[tableKey])) continue
    const names = reachable.get(tableKey)
    const kept = {}
    for (const [name, definition] of Object.entries(root[tableKey])) {
      if (names?.has(name) === true) kept[name] = definition
    }
    if (Object.keys(kept).length === 0) delete root[tableKey]
    else root[tableKey] = kept
  }
}

function schemaSerializedBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function stripSchemaDescriptions(value) {
  if (Array.isArray(value)) return value.map(stripSchemaDescriptions)
  if (!isSchemaObject(value)) return value
  const out = {}
  for (const [key, child] of Object.entries(value)) {
    if (key === 'description') continue
    if ((key === 'properties' || SCHEMA_DEFINITION_TABLE_KEYS.includes(key)) && isSchemaObject(child)) {
      const transformed = {}
      for (const [name, entry] of Object.entries(child)) {
        transformed[name] = stripSchemaDescriptions(entry)
      }
      out[key] = transformed
    } else if (SCHEMA_CHILD_KEYS.includes(key)) {
      out[key] = stripSchemaDescriptions(child)
    } else if (key === 'additionalProperties' && typeof child !== 'boolean') {
      out[key] = stripSchemaDescriptions(child)
    } else {
      out[key] = cloneJsonValue(child)
    }
  }
  return out
}

function rewriteDefinitionRefsToEmptySchemas(value) {
  if (Array.isArray(value)) return value.map(rewriteDefinitionRefsToEmptySchemas)
  if (!isSchemaObject(value)) return value
  if (parseLocalDefinitionRef(value.$ref) !== undefined) return {}
  const out = {}
  for (const [key, child] of Object.entries(value)) {
    if (key === 'properties' && isSchemaObject(child)) {
      const transformed = {}
      for (const [name, entry] of Object.entries(child)) {
        transformed[name] = rewriteDefinitionRefsToEmptySchemas(entry)
      }
      out.properties = transformed
    } else if (SCHEMA_CHILD_KEYS.includes(key)) {
      out[key] = rewriteDefinitionRefsToEmptySchemas(child)
    } else if (key === 'additionalProperties' && typeof child !== 'boolean') {
      out[key] = rewriteDefinitionRefsToEmptySchemas(child)
    } else {
      out[key] = cloneJsonValue(child)
    }
  }
  return out
}

function dropSchemaDefinitions(value) {
  const rewritten = rewriteDefinitionRefsToEmptySchemas(value)
  if (!isSchemaObject(rewritten)) return rewritten
  const out = { ...rewritten }
  for (const tableKey of SCHEMA_DEFINITION_TABLE_KEYS) delete out[tableKey]
  return out
}

function isComplexSchemaObject(map) {
  return SCHEMA_CHILD_KEYS.some((key) => Object.hasOwn(map, key))
    || Object.hasOwn(map, 'properties')
    || Object.hasOwn(map, 'additionalProperties')
    || Object.hasOwn(map, '$ref')
}

function collapseDeepSchemaObjects(value, depth) {
  if (Array.isArray(value)) return value.map((entry) => collapseDeepSchemaObjects(entry, depth))
  if (!isSchemaObject(value)) return value
  if (depth >= MAX_COMPACT_TOOL_SCHEMA_DEPTH && isComplexSchemaObject(value)) return {}
  const out = {}
  for (const [key, child] of Object.entries(value)) {
    if (key === 'properties' && isSchemaObject(child)) {
      const transformed = {}
      for (const [name, entry] of Object.entries(child)) {
        transformed[name] = collapseDeepSchemaObjects(entry, depth + 1)
      }
      out.properties = transformed
    } else if (SCHEMA_CHILD_KEYS.includes(key)) {
      out[key] = collapseDeepSchemaObjects(child, depth + 1)
    } else if (key === 'additionalProperties' && typeof child !== 'boolean') {
      out[key] = collapseDeepSchemaObjects(child, depth + 1)
    } else {
      out[key] = cloneJsonValue(child)
    }
  }
  return out
}

function pruneSchemaCompositions(value) {
  if (Array.isArray(value)) return value.map(pruneSchemaCompositions)
  if (!isSchemaObject(value)) return value
  if (SCHEMA_COMPOSITION_KEYS.some((key) => Object.hasOwn(value, key))) return {}
  const out = {}
  for (const [key, child] of Object.entries(value)) {
    if (key === 'properties' && isSchemaObject(child)) {
      const transformed = {}
      for (const [name, entry] of Object.entries(child)) {
        transformed[name] = pruneSchemaCompositions(entry)
      }
      out.properties = transformed
    } else if (SCHEMA_CHILD_KEYS.includes(key)) {
      out[key] = pruneSchemaCompositions(child)
    } else if (key === 'additionalProperties' && typeof child !== 'boolean') {
      out[key] = pruneSchemaCompositions(child)
    } else {
      out[key] = cloneJsonValue(child)
    }
  }
  return out
}

export function normalizeMcpSchema(schema, options = {}) {
  let root = schema
  if (typeof root === 'boolean') {
    root = sanitizeSchemaValue(root)
  } else if (!isSchemaObject(root)) {
    return {}
  } else {
    // parse_mcp_tool inserts an empty properties map when the root MCP schema
    // omits it (or sets it to null) before running sanitize_json_schema.
    const insertRootProperties = options.rootProperties !== false
    if (insertRootProperties
      && (!Object.hasOwn(root, 'properties') || root.properties === undefined || root.properties === null)) {
      root = { ...root, properties: {} }
    }
    root = sanitizeSchemaValue(root)
  }
  pruneUnreachableDefinitions(root)
  let result = finalizeSchemaNode(root)
  const maxSchemaBytes = options.maxSchemaBytes ?? DEFAULT_COMPACT_TOOL_SCHEMA_BYTES
  if (Number.isFinite(maxSchemaBytes) && maxSchemaBytes > 0) {
    const passes = [
      stripSchemaDescriptions,
      dropSchemaDefinitions,
      (value) => collapseDeepSchemaObjects(value, 0),
      pruneSchemaCompositions,
    ]
    for (const pass of passes) {
      if (schemaSerializedBytes(result) <= maxSchemaBytes) break
      result = finalizeSchemaNode(pass(result))
    }
  }
  return finalizeSchemaNode(result)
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
  const instructions = options.instructionsByServer !== undefined
    ? (typeof options.instructionsByServer?.[parsed.server] === 'string' ? options.instructionsByServer[parsed.server] : '')
    : (options.instructions ?? getMcpServerInstructions(parsed.server, options.sessionKeys))
  const parts = []
  pushSearchPart(parts, `${parsed.namespace}${parsed.member}`)
  pushSearchPart(parts, parsed.member)
  pushSearchPart(parts, parsed.rawMember)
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
  // Recursive schema nodes are already sanitized; root MCP input schemas get
  // the empty-properties injection only at the tool boundary, not on union
  // member schemas (otherwise `anyOf: [{type:string}, ...]` gains a `{}` arm).
  const schema = normalizeMcpSchema(inputSchema, { rootProperties: false })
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

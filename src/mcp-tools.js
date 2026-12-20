// Codex-compatible mapping between DSH flat MCP tool names
// (`mcp__<server>__<raw>`) and Codex namespace declarations
// (`{ namespace: 'mcp__<server>', name: '<raw>' }`).

const MCP_PREFIX = 'mcp__'
const MCP_LOADER_SUFFIX = '__load_tools'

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

export function mcpNamespaceDescription(namespace) {
  return `Tools in the ${namespace} namespace.`
}

function pushSearchPart(parts, part) {
  if (typeof part !== 'string') return
  const trimmed = part.trim()
  if (trimmed.length > 0) parts.push(trimmed)
}

function schemaSearchParts(schema, parts) {
  if (schema === null || typeof schema !== 'object') return
  if (schema.description !== undefined) pushSearchPart(parts, String(schema.description))
  if (schema.properties !== null && typeof schema.properties === 'object') {
    for (const [name, child] of Object.entries(schema.properties)) {
      pushSearchPart(parts, name)
      pushSearchPart(parts, name.replaceAll('_', ' '))
      schemaSearchParts(child, parts)
    }
  }
  if (Array.isArray(schema.items)) {
    for (const item of schema.items) schemaSearchParts(item, parts)
  } else if (schema.items !== undefined) {
    schemaSearchParts(schema.items, parts)
  }
  for (const key of ['anyOf', 'any_of', 'allOf', 'all_of', 'oneOf']) {
    if (Array.isArray(schema[key])) {
      for (const variant of schema[key]) schemaSearchParts(variant, parts)
    }
  }
}

export function mcpToolSearchText(tool, knownServers = []) {
  const parsed = parseMcpToolName(tool?.name, knownServers)
  if (parsed === undefined) return ''
  const parts = []
  pushSearchPart(parts, String(tool.name))
  pushSearchPart(parts, String(tool.name).replaceAll('_', ' '))
  pushSearchPart(parts, parsed.member)
  pushSearchPart(parts, parsed.member.replaceAll('_', ' '))
  pushSearchPart(parts, parsed.server)
  if (typeof tool.description === 'string') pushSearchPart(parts, tool.description)
  schemaSearchParts(tool.parameters, parts)
  return parts.join(' ')
}

export function formatMcpToolSpecs(tools, { knownServers = [], deferLoading = false } = {}) {
  const groups = new Map()
  for (const tool of Array.isArray(tools) ? tools : []) {
    const parsed = parseMcpToolName(tool?.name, knownServers)
    if (parsed === undefined) continue
    let group = groups.get(parsed.namespace)
    if (group === undefined) {
      group = {
        type: 'namespace',
        name: parsed.namespace,
        description: mcpNamespaceDescription(parsed.namespace),
        tools: [],
      }
      groups.set(parsed.namespace, group)
    }
    group.tools.push({
      type: 'function',
      name: parsed.member,
      description: String(tool.description ?? ''),
      parameters: tool.parameters ?? { type: 'object', properties: {} },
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

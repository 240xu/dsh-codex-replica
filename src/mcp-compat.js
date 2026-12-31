// Hot-reload compatibility layer for MCP helpers introduced after a host process
// may already have cached an older copy of ./mcp-tools.js. New modules import
// newly added helpers from here; a fresh process gets the real implementations,
// while an HMR reload falls back to behavior built on the older cached exports.
import * as mcpTools from './mcp-tools.js'

const has = (name) => typeof mcpTools[name] === 'function'
const MCP_PREFIX = 'mcp__'

export const mcpLoaderPublicName = has('mcpLoaderPublicName')
  ? mcpTools.mcpLoaderPublicName
  : (serverName) => `${MCP_PREFIX}${String(serverName ?? '').replace(/[^A-Za-z0-9_-]/g, '_')}__load_tools`

export const mcpLoaderServerFromDefinition = has('mcpLoaderServerFromDefinition')
  ? mcpTools.mcpLoaderServerFromDefinition
  : (tool) => {
    const section = tool?.guidance?.section
    if (typeof section === 'string' && section.startsWith('mcp:') && section.endsWith(':tools')) {
      const server = section.slice(4, -6)
      if (server.length > 0) return server
    }
    const match = /^Add tools from MCP server (.+?) to your tool list\./.exec(typeof tool?.description === 'string' ? tool.description : '')
    return match !== null && match[1].length > 0 ? match[1] : undefined
  }

export const isMcpLoaderDefinition = has('isMcpLoaderDefinition')
  ? mcpTools.isMcpLoaderDefinition
  : (tool) => {
    if (tool === null || typeof tool !== 'object' || typeof tool.name !== 'string' || !tool.name.startsWith(MCP_PREFIX)) return false
    if (mcpLoaderServerFromDefinition(tool) !== undefined) return tool.name === mcpLoaderPublicName(mcpLoaderServerFromDefinition(tool))
    return typeof mcpTools.isMcpLoaderName === 'function' && mcpTools.isMcpLoaderName(tool.name)
  }

export const isMcpSurfaceName = has('isMcpSurfaceName')
  ? mcpTools.isMcpSurfaceName
  : (name) => typeof name === 'string' && name.startsWith(MCP_PREFIX) && name.length > MCP_PREFIX.length

export const parseMcpToolDefinitionName = has('parseMcpToolDefinitionName')
  ? mcpTools.parseMcpToolDefinitionName
  : (tool, knownServers = []) => {
    if (tool === null || typeof tool !== 'object' || typeof tool.name !== 'string' || !tool.name.startsWith(MCP_PREFIX)) return undefined
    if (isMcpLoaderDefinition(tool, knownServers)) return undefined
    return mcpTools.parseMcpToolName(tool.name, knownServers)
  }

export const isMcpToolDefinition = has('isMcpToolDefinition')
  ? mcpTools.isMcpToolDefinition
  : (tool, knownServers = []) => parseMcpToolDefinitionName(tool, knownServers) !== undefined

export const mcpKnownServersFromConfig = has('mcpKnownServersFromConfig')
  ? mcpTools.mcpKnownServersFromConfig
  : (config = {}, tools = []) => {
    const servers = new Set()
    const explicit = config?.knownMcpServers ?? config?.knownServers
    if (Array.isArray(explicit)) for (const server of explicit) if (typeof server === 'string' && server.length > 0) servers.add(server)
    const instructions = config?.mcpServerInstructions ?? config?.instructionsByServer
    if (instructions !== null && typeof instructions === 'object' && !Array.isArray(instructions)) {
      for (const key of Object.keys(instructions)) if (key.length > 0) servers.add(key)
    }
    for (const tool of Array.isArray(tools) ? tools : []) {
      const server = mcpLoaderServerFromDefinition(tool)
      if (server !== undefined) servers.add(server)
      else if (isMcpLoaderDefinition(tool, [...servers])) {
        const parsed = mcpTools.parseMcpLoaderName?.(tool.name, [...servers])
        if (parsed?.server !== undefined) servers.add(parsed.server)
      }
    }
    return [...servers].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0))
  }

export const mcpModelToolDefinitionName = has('mcpModelToolDefinitionName')
  ? mcpTools.mcpModelToolDefinitionName
  : (tool, knownServers = []) => {
    const parsed = parseMcpToolDefinitionName(tool, knownServers)
    return parsed === undefined ? undefined : `${parsed.namespace}__${parsed.member}`
  }

export const mcpToolCollisionInfo = has('mcpToolCollisionInfo')
  ? mcpTools.mcpToolCollisionInfo
  : (tools, knownServers = []) => {
    const entries = []
    for (const tool of Array.isArray(tools) ? tools : []) {
      const parsed = parseMcpToolDefinitionName(tool, knownServers)
      if (parsed !== undefined) entries.push({ tool, name: tool.name, parsed, callKey: `${parsed.namespace}\u0000${parsed.member}` })
    }
    const namespaceServers = new Map()
    const callCounts = new Map()
    const sanitizedCounts = new Map()
    for (const entry of entries) {
      if (!namespaceServers.has(entry.parsed.namespace)) namespaceServers.set(entry.parsed.namespace, new Set())
      namespaceServers.get(entry.parsed.namespace).add(entry.parsed.server)
      callCounts.set(entry.callKey, (callCounts.get(entry.callKey) ?? 0) + 1)
      const sanitized = `${entry.parsed.namespace}__${entry.parsed.member}`
      sanitizedCounts.set(sanitized, (sanitizedCounts.get(sanitized) ?? 0) + 1)
    }
    const ambiguousNamespaces = new Set([...namespaceServers.entries()].filter(([, servers]) => servers.size > 1).map(([namespace]) => namespace))
    const ambiguousCallKeys = new Set([...callCounts.entries()].filter(([, count]) => count > 1).map(([key]) => key))
    const ambiguousSanitized = new Set([...sanitizedCounts.entries()].filter(([, count]) => count > 1).map(([key]) => key))
    const excluded = new Map()
    for (const entry of entries) {
      if (ambiguousNamespaces.has(entry.parsed.namespace)) excluded.set(entry.name, 'namespace')
      else if (ambiguousCallKeys.has(entry.callKey)) excluded.set(entry.name, 'member')
    }
    const usable = new Set(entries.filter((entry) => !excluded.has(entry.name)).map((entry) => entry.name))
    return { entries, excluded, usable, ambiguousNamespaces, ambiguousCallKeys, ambiguousSanitized, parsedByRaw: new Map(entries.map((entry) => [entry.name, entry.parsed])) }
  }

export const namespaceForToolDefinition = has('namespaceForToolDefinition')
  ? mcpTools.namespaceForToolDefinition
  : (tool, knownServers = []) => {
    const parsed = parseMcpToolDefinitionName(tool, knownServers)
    if (parsed !== undefined) return { namespace: parsed.namespace, name: parsed.member }
    const skills = /^skills__(list|read)$/.exec(tool?.name)
    return skills !== null ? { namespace: 'skills', name: skills[1] } : undefined
  }

function resultTextForFallback(message) {
  if (typeof message?.content === 'string') return message.content
  if (Array.isArray(message?.content)) return message.content.map((part) => typeof part === 'string' ? part : (part?.text ?? '')).join('\n')
  return ''
}

export const loaderActivatedMcpTools = has('loaderActivatedMcpTools')
  ? mcpTools.loaderActivatedMcpTools
  : (messages, tools) => {
    const defs = new Map((Array.isArray(tools) ? tools : []).filter((tool) => typeof tool?.name === 'string').map((tool) => [tool.name, tool]))
    const results = new Map()
    for (const message of Array.isArray(messages) ? messages : []) {
      for (const block of Array.isArray(message?.content) ? message.content : []) {
        if (block?.type === 'tool-result') {
          results.set(block.call_id ?? block.callId ?? block.toolCallId ?? block.id, block)
        }
      }
    }
    const activated = new Set()
    for (const message of Array.isArray(messages) ? messages : []) {
      if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
      for (const block of message.content) {
        if (block?.type !== 'tool-call' || typeof block.name !== 'string') continue
        const definition = defs.get(block.name)
        const loader = definition !== undefined ? isMcpLoaderDefinition(definition) : typeof mcpTools.isMcpLoaderName === 'function' && mcpTools.isMcpLoaderName(block.name)
        if (!loader) continue
        const result = results.get(block.callId ?? block.call_id ?? block.id)
        const text = resultTextForFallback(result)
        if (result?.isError === true || /^Error\b/i.test(text.trim())) continue
        for (const match of text.matchAll(/mcp__[A-Za-z0-9_-]+/g)) {
          if (defs.has(match[0])) activated.add(match[0])
        }
      }
    }
    return activated
  }

export const toolSearchActivatedToolNames = has('toolSearchActivatedToolNames')
  ? mcpTools.toolSearchActivatedToolNames
  : (messages, tools) => {
    const names = new Set((Array.isArray(tools) ? tools : []).map((tool) => tool?.name).filter((name) => typeof name === 'string'))
    const results = new Map()
    for (const message of Array.isArray(messages) ? messages : []) {
      for (const block of Array.isArray(message?.content) ? message.content : []) {
        if (block?.type === 'tool-result') results.set(block.call_id ?? block.callId ?? block.toolCallId ?? block.id, block)
      }
    }
    const activated = new Set()
    for (const message of Array.isArray(messages) ? messages : []) {
      if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
      for (const block of message.content) {
        if (block?.type !== 'tool-call' || block.name !== 'tool_search') continue
        const result = results.get(block.callId ?? block.call_id ?? block.id)
        if (result === undefined || result.isError === true) continue
        const text = resultTextForFallback(result).trim()
        if (text.length === 0 || /^No deferred tools matched\.?$/i.test(text)) continue
        for (const value of text.replace(/^Available deferred tools:\s*/i, '').split(/[,\s]+/)) {
          if (value.length > 0 && names.has(value)) activated.add(value)
        }
      }
    }
    return activated
  }

// Hot-reload compatibility layer for MCP helpers introduced after a host process
// may already have cached an older copy of ./mcp-tools.js. New modules import
// newly added helpers from here; a fresh process gets the real implementations,
// while an HMR reload falls back to behavior built on the older cached exports.
//
// The fallbacks below deliberately mirror the 0.2.20 implementations in
// ./mcp-tools.js rather than delegating to the pre-0.2.20 helpers (whose
// parsing, loader classification, name hashing, and activation semantics are
// not equivalent). This keeps an HMR-reloaded process observationally identical
// to a fresh 0.2.20 process when the old mcp-tools.js stays cached.
import { createHash } from 'node:crypto'
import * as mcpTools from './mcp-tools.js'

const has = (name) => typeof mcpTools[name] === 'function'
const MCP_PREFIX = 'mcp__'
const MCP_LOADER_SUFFIX = '__load_tools'
const MCP_LOADER_RAW_NAME = 'load_tools'
const MCP_MAX_PUBLIC_NAME_LENGTH = 64
const MCP_NAME_HASH_LENGTH = 12

function normalizeKnownServers(knownServers = []) {
  return [...new Set((Array.isArray(knownServers) ? knownServers : [])
    .filter((server) => typeof server === 'string' && server.length > 0))]
    .sort((left, right) => right.length - left.length)
}

function sanitizeMcpToolNameComponent(value) {
  const sanitized = String(value ?? '').replace(/[^A-Za-z0-9_]/g, '_')
  return sanitized.length > 0 ? sanitized : '_'
}

function isMcpLoaderNameFallback(name) {
  return typeof name === 'string' && name.startsWith(MCP_PREFIX) && name.endsWith(MCP_LOADER_SUFFIX)
}

function parseMcpNameFallback(name, knownServers = [], includeLoaderSuffix = false) {
  if (typeof name !== 'string' || !name.startsWith(MCP_PREFIX) || name.length <= MCP_PREFIX.length) return undefined
  if (!includeLoaderSuffix && name.endsWith(MCP_LOADER_SUFFIX)) return undefined
  const rest = name.slice(MCP_PREFIX.length)
  const servers = normalizeKnownServers(knownServers)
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

function parseMcpLoaderNameFallback(name, knownServers = []) {
  const servers = normalizeKnownServers(knownServers)
  if (typeof name === 'string' && name.startsWith(MCP_PREFIX)) {
    const hashedServer = servers.find((server) => mcpLoaderPublicName(server) === name)
    if (hashedServer !== undefined) {
      return {
        server: hashedServer,
        namespace: `${MCP_PREFIX}${sanitizeMcpToolNameComponent(hashedServer)}`,
        member: MCP_LOADER_RAW_NAME,
        rawMember: MCP_LOADER_RAW_NAME,
        loader: true,
      }
    }
  }
  if (!isMcpLoaderNameFallback(name)) return undefined
  const base = name.slice(0, -MCP_LOADER_SUFFIX.length)
  if (!base.startsWith(MCP_PREFIX) || base.length <= MCP_PREFIX.length) return undefined
  const rest = base.slice(MCP_PREFIX.length)
  const server = servers.find((candidate) => rest === candidate) ?? rest
  return {
    server,
    namespace: `${MCP_PREFIX}${sanitizeMcpToolNameComponent(server)}`,
    member: 'load_tools',
    rawMember: 'load_tools',
    loader: true,
  }
}

function mcpLoaderPublicNameFallback(serverName) {
  const server = String(serverName ?? '')
  const joined = `${MCP_PREFIX}${server}__${MCP_LOADER_RAW_NAME}`
  const normalized = joined.replace(/[^A-Za-z0-9_-]/g, '_')
  if (normalized === joined && normalized.length <= MCP_MAX_PUBLIC_NAME_LENGTH) return normalized
  const hash = createHash('sha256').update(`${server}\0${MCP_LOADER_RAW_NAME}`).digest('hex').slice(0, MCP_NAME_HASH_LENGTH)
  return `${normalized.slice(0, MCP_MAX_PUBLIC_NAME_LENGTH - MCP_NAME_HASH_LENGTH - 1)}_${hash}`
}

function mcpToolResultText(message) {
  if (typeof message?.content === 'string') return message.content
  if (Array.isArray(message?.content)) {
    return message.content
      .map((part) => (typeof part === 'string' ? part : (typeof part?.text === 'string' ? part.text : '')))
      .join('\n')
  }
  return ''
}

function isSuccessfulMcpToolResult(message) {
  if (message === undefined || message === null) return false
  if (message.isError === true) return false
  const text = mcpToolResultText(message).trim()
  if (text.length === 0) return false
  if (/^Error\b/i.test(text)) return false
  if (/^MCP server .+ does not offer\b/i.test(text)) return false
  return true
}

function mcpToolResultsByCallId(messages) {
  const results = new Map()
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role !== 'tool') continue
    const callId = message.toolCallId ?? message.callId ?? message.source?.callId
    if (typeof callId === 'string' && callId.length > 0) results.set(callId, message)
  }
  return results
}

function mcpToolCallId(block) {
  return block?.id ?? block?.callId ?? block?.toolCallId
}

export const mcpLoaderPublicName = has('mcpLoaderPublicName')
  ? mcpTools.mcpLoaderPublicName
  : mcpLoaderPublicNameFallback

export const mcpLoaderServerFromDefinition = has('mcpLoaderServerFromDefinition')
  ? mcpTools.mcpLoaderServerFromDefinition
  : (tool) => {
    if (tool === null || typeof tool !== 'object') return undefined
    const section = tool?.guidance?.section
    if (typeof section === 'string' && section.startsWith('mcp:') && section.endsWith(':tools')) {
      const server = section.slice('mcp:'.length, -':tools'.length)
      if (server.length > 0) return server
    }
    const description = typeof tool?.description === 'string' ? tool.description : ''
    const match = /^Add tools from MCP server (.+?) to your tool list\./.exec(description)
    return match !== null && match[1].length > 0 ? match[1] : undefined
  }

export const isMcpLoaderDefinition = has('isMcpLoaderDefinition')
  ? mcpTools.isMcpLoaderDefinition
  : (tool, knownServers = []) => {
    if (tool === null || typeof tool !== 'object' || typeof tool.name !== 'string' || !tool.name.startsWith(MCP_PREFIX)) return false
    const loaderServer = mcpLoaderServerFromDefinition(tool)
    if (loaderServer !== undefined) {
      if (tool.name === mcpLoaderPublicName(loaderServer)) return true
      // Explicit non-loader guidance (or a mismatched name) is authoritative.
      if (tool.guidance !== undefined && tool.guidance !== null) return false
    }
    if (!isMcpLoaderNameFallback(tool.name)) return false
    // Synthetic/legacy loader definitions without host guidance metadata.
    const desc = typeof tool.description === 'string' ? tool.description.trim() : ''
    if (desc.length === 0) return true
    if (/^(Load tools\b|Add tools from MCP server\b|loader$)/i.test(desc)) return true
    return false
  }

export const isMcpSurfaceName = has('isMcpSurfaceName')
  ? mcpTools.isMcpSurfaceName
  : (name) => typeof name === 'string' && name.startsWith(MCP_PREFIX) && name.length > MCP_PREFIX.length

export const parseMcpToolDefinitionName = has('parseMcpToolDefinitionName')
  ? mcpTools.parseMcpToolDefinitionName
  : (tool, knownServers = []) => {
    if (tool === null || typeof tool !== 'object' || typeof tool.name !== 'string') return undefined
    if (!tool.name.startsWith(MCP_PREFIX)) return undefined
    if (isMcpLoaderDefinition(tool, knownServers)) return undefined
    return parseMcpNameFallback(tool.name, knownServers, true)
  }

export const isMcpToolDefinition = has('isMcpToolDefinition')
  ? mcpTools.isMcpToolDefinition
  : (tool, knownServers = []) => parseMcpToolDefinitionName(tool, knownServers) !== undefined

export const mcpKnownServersFromConfig = has('mcpKnownServersFromConfig')
  ? mcpTools.mcpKnownServersFromConfig
  : (config = {}, tools = []) => {
    const servers = new Set()
    const explicitServers = config?.knownMcpServers ?? config?.knownServers
    if (Array.isArray(explicitServers)) {
      for (const server of explicitServers) {
        if (typeof server === 'string' && server.length > 0) servers.add(server)
      }
    }
    const instructions = config?.mcpServerInstructions ?? config?.instructionsByServer
    if (instructions !== null && typeof instructions === 'object' && !Array.isArray(instructions)) {
      for (const key of Object.keys(instructions)) {
        if (key.length > 0) servers.add(key)
      }
    }
    for (const tool of Array.isArray(tools) ? tools : []) {
      if (tool === null || typeof tool !== 'object' || typeof tool.name !== 'string') continue
      if (mcpLoaderServerFromDefinition(tool) !== undefined && isMcpLoaderDefinition(tool, [...servers])) {
        servers.add(mcpLoaderServerFromDefinition(tool))
      } else if (isMcpLoaderDefinition(tool, [...servers])) {
        const parsed = parseMcpLoaderNameFallback(tool.name, [...servers])
        if (parsed !== undefined) servers.add(parsed.server)
      }
    }
    return normalizeKnownServers([...servers])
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
      if (tool === null || typeof tool !== 'object' || typeof tool.name !== 'string') continue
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
    if (tool === null || typeof tool !== 'object' || typeof tool.name !== 'string') return undefined
    const parsed = parseMcpToolDefinitionName(tool, knownServers)
    if (parsed !== undefined) return { namespace: parsed.namespace, name: parsed.member }
    const skills = /^skills__(list|read)$/.exec(tool.name)
    return skills !== null ? { namespace: 'skills', name: skills[1] } : undefined
  }

export const loaderActivatedMcpTools = has('loaderActivatedMcpTools')
  ? mcpTools.loaderActivatedMcpTools
  : (messages, tools, options = {}) => {
    const list = Array.isArray(tools) ? tools : []
    const servers = mcpKnownServersFromConfig({
      knownMcpServers: options.knownMcpServers ?? options.knownServers,
      mcpServerInstructions: options.mcpServerInstructions,
    }, list)
    const results = mcpToolResultsByCallId(messages)
    const definitions = new Map(list.filter((tool) => tool !== null && typeof tool === 'object' && typeof tool.name === 'string')
      .map((tool) => [tool.name, tool]))
    const activated = new Set()
    const handledServers = new Set()
    const failedServers = new Set()
    for (const message of Array.isArray(messages) ? messages : []) {
      if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
      for (const block of message.content) {
        if (block?.type !== 'tool-call' || typeof block.name !== 'string') continue
        const definition = definitions.get(block.name)
        const loader = definition !== undefined
          ? isMcpLoaderDefinition(definition, servers)
          : isMcpLoaderNameFallback(block.name)
        if (!loader) continue
        const callId = mcpToolCallId(block)
        let server = definition === undefined ? undefined : mcpLoaderServerFromDefinition(definition)
        if (server === undefined) {
          const parsedLoader = parseMcpLoaderNameFallback(block.name, servers)
          server = parsedLoader?.server
        }
        if (server === undefined) continue
        handledServers.add(server)
        if (typeof callId !== 'string' || !isSuccessfulMcpToolResult(results.get(callId))) {
          failedServers.add(server)
          continue
        }
        let args = {}
        try {
          args = JSON.parse(block.arguments ?? '{}') ?? {}
        } catch {
          args = {}
        }
        const loaded = Array.isArray(args.tools)
          ? args.tools.filter((name) => typeof name === 'string' && name.length > 0)
          : []
        if (loaded.length === 0) continue
        for (const tool of list) {
          if (tool === null || typeof tool !== 'object' || typeof tool.name !== 'string' || !tool.name.startsWith(MCP_PREFIX)) continue
          if (isMcpLoaderDefinition(tool, servers)) continue
          const parsed = parseMcpToolDefinitionName(tool, servers)
          if (parsed === undefined || parsed.server !== server) continue
          if (loaded.includes(parsed.rawMember) || loaded.includes(parsed.member) || loaded.includes(tool.name)) {
            activated.add(tool.name)
          }
        }
      }
    }
    // RLite calls loaders inside Code Mode `exec`, so the top-level history only
    // contains the `exec` call. DSH registers loaded tools in the calling
    // agent's scope; for on-demand servers (identified by a loader tool in the
    // request definitions) any non-loader MCP tool present in that scope is
    // already loaded. Failed direct loader calls still suppress inference.
    if (options.inferLoadedFromScope === true) {
      const onDemandServers = new Set()
      for (const tool of list) {
        if (tool === null || typeof tool !== 'object' || typeof tool.name !== 'string') continue
        if (!isMcpLoaderDefinition(tool, servers)) continue
        const server = mcpLoaderServerFromDefinition(tool) ?? parseMcpLoaderNameFallback(tool.name, servers)?.server
        if (server !== undefined) onDemandServers.add(server)
      }
      if (onDemandServers.size > 0) {
        for (const tool of list) {
          if (tool === null || typeof tool !== 'object' || typeof tool.name !== 'string' || !tool.name.startsWith(MCP_PREFIX)) continue
          if (isMcpLoaderDefinition(tool, servers)) continue
          const parsed = parseMcpToolDefinitionName(tool, servers)
          if (parsed === undefined || !onDemandServers.has(parsed.server)) continue
          if (failedServers.has(parsed.server) || handledServers.has(parsed.server)) continue
          activated.add(tool.name)
        }
      }
    }
    return activated
  }

export const toolSearchActivatedToolNames = has('toolSearchActivatedToolNames')
  ? mcpTools.toolSearchActivatedToolNames
  : (messages, tools) => {
    const names = new Set((Array.isArray(tools) ? tools : [])
      .map((tool) => tool?.name)
      .filter((name) => typeof name === 'string' && name.length > 0))
    const results = mcpToolResultsByCallId(messages)
    const activated = new Set()
    for (const message of Array.isArray(messages) ? messages : []) {
      if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
      for (const block of message.content) {
        if (block?.type !== 'tool-call' || block.name !== 'tool_search') continue
        const callId = mcpToolCallId(block)
        if (typeof callId !== 'string') continue
        const result = results.get(callId)
        if (!isSuccessfulMcpToolResult(result)) continue
        const text = mcpToolResultText(result).trim()
        if (text.length === 0 || /^No deferred tools matched\.?$/i.test(text)) continue
        const body = text.replace(/^Available deferred tools:\s*/i, '')
        for (const value of body.split(/[,\s]+/)) {
          const name = value.trim()
          if (name.length > 0 && name !== 'No' && names.has(name)) activated.add(name)
        }
      }
    }
    return activated
  }

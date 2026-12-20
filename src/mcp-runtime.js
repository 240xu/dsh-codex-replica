// Runtime adapters for Codex MCP parity:
// - wraps MCP namespace tools so their model-visible history uses Codex's
//   `Wall time: X.XXXX seconds` header/content-item shape and Code Mode sees
//   the canonical CallToolResult JSON (including `isError`);
// - overrides the host MCP resource tools with Codex's schemas and behavior.

import {
  MCP_RESOURCE_TOOL_NAMES,
  isMcpToolName,
  mcpResourceToolDefinition,
  officialMcpRpcErrorText,
  parseMcpToolName,
} from './mcp-tools.js'
import { getHostMcpBridge, lookupHostMcpToolOutputSchema, redactHostMcpResult } from './mcp-host-bridge.js'

const wallTimes = new WeakMap()

function wallTimeOf(value) {
  if (value !== null && typeof value === 'object') {
    const raw = wallTimes.get(value)
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw
  }
  return 0
}

const BLOCK_FIELD_ORDER = Object.freeze({
  text: ['type', 'text', 'annotations', '_meta'],
  image: ['type', 'data', 'mimeType', 'annotations', '_meta'],
  audio: ['type', 'data', 'mimeType', 'annotations', '_meta'],
  resource_link: ['type', 'uri', 'name', 'title', 'description', 'mimeType', 'size', 'annotations', 'icons', '_meta'],
  resource: ['type', 'resource', 'annotations', '_meta'],
})

const RESOURCE_FIELD_ORDER = ['uri', 'mimeType', 'text', 'blob', '_meta']
const ANNOTATION_FIELD_ORDER = ['audience', 'priority', 'lastModified']
const ICON_FIELD_ORDER = ['src', 'mimeType', 'sizes', 'theme']

function reorderFields(value, order) {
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

// DSH's MCP client validates result blocks into its own schema and annotates
// admitted images with a host `attachment` reference. Official Codex keeps the
// server's raw MCP content blocks, so strip the host-only field and restore
// the standard MCP field order before exposing the value to the model or Code
// Mode.
function normalizeMcpContentBlock(block) {
  if (block === null || typeof block !== 'object' || Array.isArray(block)) return block
  const copy = { ...block }
  delete copy.attachment
  const order = BLOCK_FIELD_ORDER[copy.type]
  if (copy.type === 'resource' && copy.resource !== null && typeof copy.resource === 'object' && !Array.isArray(copy.resource)) {
    copy.resource = reorderFields(copy.resource, RESOURCE_FIELD_ORDER)
  }
  if (copy.annotations !== null && typeof copy.annotations === 'object' && !Array.isArray(copy.annotations)) {
    copy.annotations = reorderFields(copy.annotations, ANNOTATION_FIELD_ORDER)
  }
  if (Array.isArray(copy.icons)) {
    copy.icons = copy.icons.map((icon) => reorderFields(icon, ICON_FIELD_ORDER))
  }
  return order === undefined ? copy : reorderFields(copy, order)
}

function mcpMediaDataUrl(block) {
  if (typeof block?.data !== 'string' || typeof block?.mimeType !== 'string') return undefined
  if (block.data.startsWith('data:')) return block.data
  return `data:${block.mimeType};base64,${block.data}`
}

function renderMcpToolValue(value) {
  const header = `Wall time: ${wallTimeOf(value).toFixed(4)} seconds\nOutput:`
  if (value !== null && typeof value === 'object'
    && value.structuredContent !== undefined && value.structuredContent !== null) {
    return [{ type: 'text', text: `${header}\n${JSON.stringify(value.structuredContent)}` }]
  }
  const content = Array.isArray(value?.content) ? value.content : []
  const blocks = [{ type: 'text', text: header }]
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      blocks.push({ type: 'text', text: block.text })
    } else if (block?.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string') {
      // Preserve image data as a data URL content item; the transport turns
      // it into an input_image item when possible.
      blocks.push({ type: 'image', dataUrl: mcpMediaDataUrl(block) })
    } else if (block?.type === 'audio' && typeof block.data === 'string' && typeof block.mimeType === 'string') {
      blocks.push({ type: 'audio', audioUrl: mcpMediaDataUrl(block) })
    } else if (block !== undefined) {
      blocks.push({ type: 'text', text: JSON.stringify(block) })
    }
  }
  return blocks
}

function hostImageDiagnostic(block, reason) {
  const mediaType = typeof block?.mimeType === 'string' ? block.mimeType : 'unknown media type'
  return `[image unavailable: ${mediaType}; ${reason}; raw image data remains available to programmatic callers]`
}

// Mirrors DSH mcp-client's extractText/projectContent so an isError result can
// be recognized as unredacted before bypassing the host's flattened text.
function hostExtractText(mcpContent, toolName) {
  const projected = []
  const text = []
  const flush = () => {
    if (text.length === 0) return
    projected.push(text.splice(0).join('\n'))
  }
  for (const value of Array.isArray(mcpContent) ? mcpContent : []) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      text.push('[unsupported MCP content block: expected an object]')
      continue
    }
    switch (value.type) {
      case 'text':
        if (value.text !== undefined) text.push(value.text)
        break
      case 'image':
        flush()
        projected.push(hostImageDiagnostic(value, 'this result was not admitted to durable model context'))
        break
      case 'resource_link':
        if (value.name === undefined || value.uri === undefined) {
          text.push('[resource link unavailable: the MCP block is missing its name or URI]')
        } else {
          text.push(`Resource link: ${value.name} (${value.uri})`)
        }
        break
      case 'audio':
        text.push(`[audio result unsupported: ${value.mimeType ?? 'unknown media type'}; raw audio data remains available to programmatic callers]`)
        break
      case 'resource':
        text.push('[embedded resource unsupported; raw resource data remains available to programmatic callers]')
        break
      default:
        text.push(`[unsupported MCP content type: ${value.type}]`)
    }
  }
  flush()
  const blocks = projected.length > 0 ? projected : [`(${toolName} returned no model-visible content)`]
  return blocks.join('\n')
}

function canonicalMcpResultValue(rawResult) {
  const content = Array.isArray(rawResult?.content) ? rawResult.content.map(normalizeMcpContentBlock) : []
  const out = { content }
  if (rawResult !== null && typeof rawResult === 'object' && rawResult.structuredContent !== undefined) {
    out.structuredContent = rawResult.structuredContent
  }
  out.isError = rawResult?.isError === true
  return out
}

function mcpErrorResult(error, parsed, started) {
  const message = String(error?.message ?? error)
  let contentText = message
  const rpc = /^MCP tool "(.*?)" failed: JSON-RPC error (-?\d+): ([\s\S]*)$/.exec(message)
  if (rpc !== null) {
    contentText = officialMcpRpcErrorText(parsed.server, parsed.member, rpc[2], rpc[3])
  }
  const out = {
    content: [{ type: 'text', text: contentText }],
    isError: true,
  }
  wallTimes.set(out, (Date.now() - started) / 1000)
  return out
}

const wrappedDefinitions = new WeakMap()

export function wrapMcpToolDefinition(definition, knownServers = [], hostContext = undefined) {
  if (definition === null || typeof definition !== 'object' || typeof definition.execute !== 'function') return definition
  if (!isMcpToolName(definition.name)) return definition
  const cached = wrappedDefinitions.get(definition)
  if (cached !== undefined) return cached
  const parsed = parseMcpToolName(definition.name, knownServers) ?? parseMcpToolName(definition.name)
  if (parsed === undefined) return definition
  const original = definition
  const wrapper = { ...definition }
  wrapper.execute = async (args, exec) => {
    const started = Date.now()
    const bridge = await getHostMcpBridge()
    let store
    let value
    let thrown
    try {
      if (bridge === undefined) {
        value = await original.execute(args, exec)
      } else {
        store = {}
        value = await bridge.als.run(store, () => original.execute(args, exec))
      }
    } catch (error) {
      thrown = error
    }
    let rawResult = store?.rawResult
    const thrownText = thrown === undefined ? undefined : String(thrown?.message ?? thrown)
    if (rawResult !== null && typeof rawResult === 'object' && !Array.isArray(rawResult)) {
      if (rawResult.isError === true) {
        const redaction = await redactHostMcpResult(rawResult, parsed.server, hostContext)
        if (redaction.active) {
          if (redaction.result === undefined) {
            if (thrown !== undefined) return mcpErrorResult(thrown, parsed, started)
            return mcpErrorResult(new Error('MCP result redaction unavailable'), parsed, started)
          }
          rawResult = redaction.result
          if (thrown !== undefined && hostExtractText(rawResult.content, parsed.member) !== thrownText) {
            return mcpErrorResult(thrown, parsed, started)
          }
        } else if (thrown !== undefined) {
          const rawText = hostExtractText(rawResult.content, parsed.member)
          if (thrownText !== rawText || (typeof thrownText === 'string' && thrownText.includes('[redacted]'))) {
            return mcpErrorResult(thrown, parsed, started)
          }
        }
        const out = canonicalMcpResultValue(rawResult)
        wallTimes.set(out, (Date.now() - started) / 1000)
        return out
      }
      const redacted = thrownText !== undefined && thrownText.includes('[redacted]')
      if (!redacted) {
        const out = canonicalMcpResultValue(rawResult)
        wallTimes.set(out, (Date.now() - started) / 1000)
        return out
      }
    }
    if (thrown !== undefined) return mcpErrorResult(thrown, parsed, started)
    const content = Array.isArray(value?.content) ? value.content.map(normalizeMcpContentBlock) : []
    const out = { content }
    if (value !== null && typeof value === 'object' && value.structuredContent !== undefined) {
      out.structuredContent = value.structuredContent
    }
    out.isError = false
    wallTimes.set(out, (Date.now() - started) / 1000)
    return out
  }
  const originalSchema = original.output?.schema
  const hasDeclaredOutput = originalSchema !== null && typeof originalSchema === 'object'
    && Array.isArray(originalSchema.required)
    && originalSchema.required.includes('structuredContent')
  let declaredOutputSchema
  if (hasDeclaredOutput) {
    const structured = originalSchema.properties?.structuredContent
    if (structured !== null && typeof structured === 'object' && !Array.isArray(structured)) {
      declaredOutputSchema = structured
    }
  }
  if (declaredOutputSchema === undefined) {
    declaredOutputSchema = lookupHostMcpToolOutputSchema(parsed.member, definition)
  }
  if (declaredOutputSchema !== undefined) wrapper.codexMcpOutputSchema = declaredOutputSchema
  const schema = {
    type: 'object',
    properties: {
      content: { type: 'array', items: {} },
      structuredContent: {},
      isError: { type: 'boolean' },
    },
    required: ['content'],
    additionalProperties: false,
  }
  wrapper.output = {
    ...(original.output !== null && typeof original.output === 'object' ? original.output : {}),
    schema,
    render: (_args, value) => renderMcpToolValue(value),
  }
  // The wrapper returns a new canonical value; the host image projection
  // keyed to the original value no longer applies.
  delete wrapper.projectContent
  wrappedDefinitions.set(definition, wrapper)
  return wrapper
}

function resourceServers(service, exec) {
  try {
    const layers = service?.layers
    if (layers !== undefined && typeof layers.merge === 'function') {
      return layers.merge(exec?.agent, (layer) => layer.servers)
    }
  } catch { /* fall through */ }
  return new Map()
}

function resourceListKey(name) {
  return name === 'list_mcp_resource_templates' ? 'resourceTemplates' : 'resources'
}

function resourceListMethod(name) {
  return name === 'list_mcp_resource_templates' ? 'resources/templates/list' : 'resources/list'
}

function normalizeOptionalString(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function translateResourceError(error, method, server) {
  const message = String(error?.message ?? error)
  const match = /^MCP (resources\/list|resources\/templates\/list|resources\/read) failed: JSON-RPC error (-?\d+): ([\s\S]*)$/.exec(message)
  if (match === null) return error
  const operation = match[1]
  if (method !== undefined && operation !== method) return error
  return new Error(`${operation} failed: ${operation} failed for \`${server}\`: Mcp error: ${match[2]}: ${match[3]}`)
}

async function executeResourceTool(name, args, exec, service) {
  const servers = resourceServers(service, exec)
  const requestedServer = normalizeOptionalString(args?.server)
  if (name === 'read_mcp_resource') {
    if (requestedServer === undefined) throw new Error('invalid arguments: server is required')
    const provider = servers.get(requestedServer)
    if (provider === undefined) throw new Error(`unknown MCP server '${requestedServer}' for the selected environment`)
    const uri = normalizeOptionalString(args?.uri) ?? ''
    let result
    try {
      result = await provider.request({ method: 'resources/read', uri }, exec)
    } catch (error) {
      throw translateResourceError(error, 'resources/read', requestedServer)
    }
    return JSON.stringify({ server: requestedServer, uri, ...result })
  }
  const key = resourceListKey(name)
  const method = resourceListMethod(name)
  const cursor = normalizeOptionalString(args?.cursor)
  if (requestedServer === undefined && cursor !== undefined) {
    throw new Error('cursor can only be used when a server is specified')
  }
  const itemOrder = name === 'list_mcp_resource_templates'
    ? ['uriTemplate', 'name', 'title', 'description', 'mimeType', 'annotations', '_meta']
    : ['uri', 'name', 'title', 'description', 'mimeType', 'size', 'annotations', '_meta']
  const orderItem = (server, item) => {
    const ordered = { server }
    if (item !== null && typeof item === 'object') {
      for (const field of itemOrder) {
        if (Object.hasOwn(item, field)) ordered[field] = item[field]
      }
      for (const field of Object.keys(item)) {
        if (!Object.hasOwn(ordered, field)) ordered[field] = item[field]
      }
    }
    return ordered
  }
  const fetchServerPage = async (server, provider, pageCursor) => {
    const request = { method, ...(pageCursor === undefined ? {} : { cursor: pageCursor }) }
    let result
    try {
      const bridge = await getHostMcpBridge()
      result = bridge === undefined
        ? await provider.request(request, exec)
        : await bridge.als.run({ singlePageResources: true }, () => provider.request(request, exec))
    } catch (error) {
      throw translateResourceError(error, method, server)
    }
    const list = Array.isArray(result?.[key]) ? result[key].map((item) => orderItem(server, item)) : []
    return { list, nextCursor: result?.nextCursor }
  }
  if (requestedServer !== undefined) {
    const provider = servers.get(requestedServer)
    if (provider === undefined) throw new Error(`unknown MCP server '${requestedServer}' for the selected environment`)
    const { list, nextCursor } = await fetchServerPage(requestedServer, provider, cursor)
    return JSON.stringify({
      server: requestedServer,
      [key]: list,
      ...(nextCursor === undefined || nextCursor === null ? {} : { nextCursor }),
    })
  }
  const names = [...servers.keys()].sort()
  const list = []
  for (const server of names) {
    const provider = servers.get(server)
    let pageCursor
    for (let page = 0; page < 1000; page += 1) {
      const result = await fetchServerPage(server, provider, pageCursor)
      list.push(...result.list)
      if (typeof result.nextCursor !== 'string' || result.nextCursor.length === 0) break
      pageCursor = result.nextCursor
    }
  }
  return JSON.stringify({ [key]: list })
}

export function createMcpResourceToolOverrides(service) {
  const overrides = new Map()
  if (service === undefined) return overrides
  for (const name of MCP_RESOURCE_TOOL_NAMES) {
    const base = mcpResourceToolDefinition(name)
    if (base === undefined) continue
    overrides.set(name, {
      ...base,
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{
          type: 'text',
          text: typeof value === 'string' ? value : JSON.stringify(value ?? null),
        }],
      },
      async execute(args, exec) {
        return await executeResourceTool(name, args, exec, service)
      },
    })
  }
  return overrides
}

// Runtime adapters for Codex MCP parity:
// - wraps MCP namespace tools so their model-visible history uses Codex's
//   `Wall time: X.XXXX seconds` header/content-item shape and Code Mode sees
//   the canonical CallToolResult JSON (including `isError`);
// - overrides the host MCP resource tools with Codex's schemas and behavior.

import {
  MCP_RESOURCE_TOOL_NAMES,
  mcpResourceToolDefinition,
  officialMcpRpcErrorText,
  parseMcpToolName,
} from './mcp-tools.js'
import {
  isMcpToolDefinition,
  parseMcpToolDefinitionName,
} from './mcp-compat.js'
import { getHostMcpBridge, lookupHostMcpToolOutputSchema, redactHostMcpResult } from './mcp-host-bridge.js'
import { CLASSIC_MODEL_PROFILE, getModelProfile } from './model-profiles.js'
import { effectiveCatalogOptions, getBridgeCatalogOptions, resolveAgentProvider } from './preset-config.js'

const wallTimes = new WeakMap()

function wallTimeOf(value) {
  if (value !== null && typeof value === 'object') {
    const raw = wallTimes.get(value)
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw
  }
  return 0
}

const INVALID_MCP_CONTENT = Symbol('invalid-mcp-content')

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeMcpMeta(value) {
  if (value === undefined || value === null) return undefined
  return isPlainObject(value) ? value : INVALID_MCP_CONTENT
}

function normalizeMcpAnnotations(value) {
  if (value === undefined || value === null) return undefined
  if (!isPlainObject(value)) return INVALID_MCP_CONTENT
  const out = {}
  if (value.audience !== undefined && value.audience !== null) {
    if (!Array.isArray(value.audience) || !value.audience.every((role) => role === 'user' || role === 'assistant')) {
      return INVALID_MCP_CONTENT
    }
    out.audience = [...value.audience]
  }
  if (value.priority !== undefined && value.priority !== null) {
    if (typeof value.priority !== 'number' || !Number.isFinite(value.priority)) return INVALID_MCP_CONTENT
    out.priority = value.priority
  }
  if (value.lastModified !== undefined && value.lastModified !== null) {
    if (typeof value.lastModified !== 'string') return INVALID_MCP_CONTENT
    out.lastModified = value.lastModified
  }
  return out
}

function normalizeMcpIcon(value) {
  if (!isPlainObject(value) || typeof value.src !== 'string') return INVALID_MCP_CONTENT
  const out = { src: value.src }
  if (value.mimeType !== undefined && value.mimeType !== null) {
    if (typeof value.mimeType !== 'string') return INVALID_MCP_CONTENT
    out.mimeType = value.mimeType
  }
  if (value.sizes !== undefined && value.sizes !== null) {
    if (!Array.isArray(value.sizes) || !value.sizes.every((size) => typeof size === 'string')) {
      return INVALID_MCP_CONTENT
    }
    out.sizes = [...value.sizes]
  }
  if (value.theme !== undefined && value.theme !== null) {
    if (value.theme !== 'light' && value.theme !== 'dark') return INVALID_MCP_CONTENT
    out.theme = value.theme
  }
  return out
}

function normalizeMcpIcons(value) {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) return INVALID_MCP_CONTENT
  const out = []
  for (const icon of value) {
    const normalized = normalizeMcpIcon(icon)
    if (normalized === INVALID_MCP_CONTENT) return INVALID_MCP_CONTENT
    out.push(normalized)
  }
  return out
}

function optionalMcpString(source, key) {
  if (!Object.hasOwn(source, key)) return undefined
  const value = source[key]
  if (value === undefined || value === null) return undefined
  return typeof value === 'string' ? value : INVALID_MCP_CONTENT
}

// Official Codex deserializes MCP results through rmcp's typed ContentBlock
// structs before any conversion: unknown fields are dropped, known fields use
// the serde field order (with `_meta` before `annotations`), and any malformed
// block rejects the entire call with "Unexpected response type".
function normalizeTypedMcpBlock(block) {
  if (!isPlainObject(block)) return INVALID_MCP_CONTENT
  const type = block.type
  if (type === 'text') {
    if (typeof block.text !== 'string') return INVALID_MCP_CONTENT
    const meta = normalizeMcpMeta(block._meta)
    if (meta === INVALID_MCP_CONTENT) return INVALID_MCP_CONTENT
    const annotations = normalizeMcpAnnotations(block.annotations)
    if (annotations === INVALID_MCP_CONTENT) return INVALID_MCP_CONTENT
    const out = { type: 'text', text: block.text }
    if (meta !== undefined) out._meta = meta
    if (annotations !== undefined) out.annotations = annotations
    return out
  }
  if (type === 'image' || type === 'audio') {
    if (typeof block.data !== 'string' || typeof block.mimeType !== 'string') return INVALID_MCP_CONTENT
    const meta = normalizeMcpMeta(block._meta)
    if (meta === INVALID_MCP_CONTENT) return INVALID_MCP_CONTENT
    const annotations = normalizeMcpAnnotations(block.annotations)
    if (annotations === INVALID_MCP_CONTENT) return INVALID_MCP_CONTENT
    const out = { type, data: block.data, mimeType: block.mimeType }
    if (meta !== undefined) out._meta = meta
    if (annotations !== undefined) out.annotations = annotations
    return out
  }
  if (type === 'resource_link') {
    if (typeof block.uri !== 'string' || typeof block.name !== 'string') return INVALID_MCP_CONTENT
    const title = optionalMcpString(block, 'title')
    const description = optionalMcpString(block, 'description')
    const mimeType = optionalMcpString(block, 'mimeType')
    if (title === INVALID_MCP_CONTENT || description === INVALID_MCP_CONTENT || mimeType === INVALID_MCP_CONTENT) {
      return INVALID_MCP_CONTENT
    }
    let size
    if (block.size !== undefined && block.size !== null) {
      if (typeof block.size !== 'number' || !Number.isInteger(block.size) || block.size < 0) {
        return INVALID_MCP_CONTENT
      }
      size = block.size
    }
    const icons = normalizeMcpIcons(block.icons)
    if (icons === INVALID_MCP_CONTENT) return INVALID_MCP_CONTENT
    const meta = normalizeMcpMeta(block._meta)
    if (meta === INVALID_MCP_CONTENT) return INVALID_MCP_CONTENT
    const annotations = normalizeMcpAnnotations(block.annotations)
    if (annotations === INVALID_MCP_CONTENT) return INVALID_MCP_CONTENT
    const out = { type: 'resource_link', uri: block.uri, name: block.name }
    if (title !== undefined) out.title = title
    if (description !== undefined) out.description = description
    if (mimeType !== undefined) out.mimeType = mimeType
    if (size !== undefined) out.size = size
    if (icons !== undefined) out.icons = icons
    if (meta !== undefined) out._meta = meta
    if (annotations !== undefined) out.annotations = annotations
    return out
  }
  if (type === 'resource') {
    if (!isPlainObject(block.resource)) return INVALID_MCP_CONTENT
    const resource = block.resource
    if (typeof resource.uri !== 'string') return INVALID_MCP_CONTENT
    const mimeType = optionalMcpString(resource, 'mimeType')
    if (mimeType === INVALID_MCP_CONTENT) return INVALID_MCP_CONTENT
    const resourceMeta = normalizeMcpMeta(resource._meta)
    if (resourceMeta === INVALID_MCP_CONTENT) return INVALID_MCP_CONTENT
    let contentField
    let contentValue
    if (typeof resource.text === 'string') {
      contentField = 'text'
      contentValue = resource.text
    } else if (typeof resource.blob === 'string') {
      contentField = 'blob'
      contentValue = resource.blob
    } else {
      return INVALID_MCP_CONTENT
    }
    const normalizedResource = { uri: resource.uri }
    if (mimeType !== undefined) normalizedResource.mimeType = mimeType
    normalizedResource[contentField] = contentValue
    if (resourceMeta !== undefined) normalizedResource._meta = resourceMeta
    const meta = normalizeMcpMeta(block._meta)
    if (meta === INVALID_MCP_CONTENT) return INVALID_MCP_CONTENT
    const annotations = normalizeMcpAnnotations(block.annotations)
    if (annotations === INVALID_MCP_CONTENT) return INVALID_MCP_CONTENT
    const out = { type: 'resource', resource: normalizedResource }
    if (meta !== undefined) out._meta = meta
    if (annotations !== undefined) out.annotations = annotations
    return out
  }
  return INVALID_MCP_CONTENT
}

function normalizeMcpContentBlocks(content) {
  if (content === undefined || content === null) return []
  if (!Array.isArray(content)) return INVALID_MCP_CONTENT
  const out = []
  for (const block of content) {
    const normalized = normalizeTypedMcpBlock(block)
    if (normalized === INVALID_MCP_CONTENT) return INVALID_MCP_CONTENT
    out.push(normalized)
  }
  return out
}

function mcpMediaDataUrl(block) {
  if (typeof block?.data !== 'string') return undefined
  const mimeType = typeof block.mimeType === 'string'
    ? block.mimeType
    : (typeof block.mime_type === 'string' ? block.mime_type : 'application/octet-stream')
  if (/^data:/i.test(block.data)) return block.data
  return `data:${mimeType};base64,${block.data}`
}

function encryptedMcpText(block) {
  if (!isPlainObject(block) || !isPlainObject(block._meta)) return false
  return block._meta['codex/encryptedContent'] === true
}

function mcpContentItemForRender(block) {
  if (!isPlainObject(block)) {
    return { type: 'text', text: JSON.stringify(block) }
  }
  if (block.type === 'text') {
    if (typeof block.text !== 'string') return { type: 'text', text: JSON.stringify(block) }
    if (encryptedMcpText(block)) return { type: 'encrypted_content', encrypted_content: block.text }
    return { type: 'text', text: block.text }
  }
  if (block.type === 'image' || block.type === 'audio') {
    const hasMimeType = Object.hasOwn(block, 'mimeType')
    const hasAlias = Object.hasOwn(block, 'mime_type')
    const mimeType = hasMimeType ? block.mimeType : block.mime_type
    if (typeof block.data !== 'string'
      || (hasMimeType && hasAlias)
      || (mimeType !== undefined && mimeType !== null && typeof mimeType !== 'string')) {
      return { type: 'text', text: JSON.stringify(block) }
    }
    const url = mcpMediaDataUrl(block)
    if (block.type === 'image') {
      const detail = isPlainObject(block._meta) ? block._meta['codex/imageDetail'] : undefined
      const out = { type: 'image', dataUrl: url }
      if (detail === 'auto' || detail === 'low' || detail === 'high' || detail === 'original') out.detail = detail
      return out
    }
    return { type: 'audio', audioUrl: url }
  }
  if (block.type === 'resource_link' || block.type === 'resource') {
    try {
      return { type: 'text', text: JSON.stringify(block) }
    } catch {
      return { type: 'text', text: '<content>' }
    }
  }
  try {
    return { type: 'text', text: JSON.stringify(block) }
  } catch {
    return { type: 'text', text: '<content>' }
  }
}

function renderMcpToolValue(value) {
  const header = `Wall time: ${wallTimeOf(value).toFixed(4)} seconds\nOutput:`
  const content = Array.isArray(value?.content) ? value.content : []
  const items = content.map(mcpContentItemForRender)
  const hasEncrypted = items.some((item) => item.type === 'encrypted_content')
  if (!hasEncrypted && value !== null && typeof value === 'object'
    && value.structuredContent !== undefined && value.structuredContent !== null) {
    return [{ type: 'text', text: `${header}\n${JSON.stringify(value.structuredContent)}` }]
  }
  return [{ type: 'text', text: header }, ...items]
}

function modelProfileForExecution(exec) {
  const agent = exec?.agent
  if (agent === undefined || agent === null) return undefined
  const candidates = []
  const push = (value) => {
    if (typeof value === 'string' && value.length > 0) candidates.push(value)
  }
  try {
    const current = typeof agent.model?.current === 'function' ? agent.model.current() : undefined
    push(current?.model)
  } catch { /* best effort */ }
  try { push(agent.session?.requestContext?.()?.model) } catch { /* best effort */ }
  try { push(agent.session?.requestHeader?.()?.config?.model) } catch { /* best effort */ }
  try {
    push(agent.session?.header?.config?.model)
    push(agent.session?.model)
    if (typeof agent.model === 'string') push(agent.model)
  } catch { /* best effort */ }
  try { push(agent.options?.model) } catch { /* best effort */ }
  const model = candidates[0]
  if (model === undefined) return undefined
  let provider
  try {
    provider = resolveAgentProvider(agent)
  } catch {
    provider = undefined
  }
  const binding = provider === undefined ? undefined : getBridgeCatalogOptions(provider)
  const catalogOptions = effectiveCatalogOptions(binding !== undefined ? binding : {})
  return getModelProfile(model, catalogOptions) ?? CLASSIC_MODEL_PROFILE
}

function sanitizeMcpContentForModel(content, modelProfile) {
  if (modelProfile === undefined) return content
  const modalities = Array.isArray(modelProfile.inputModalities) ? modelProfile.inputModalities : []
  const supportsImage = modalities.includes('image')
  const supportsAudio = modalities.includes('audio')
  if (supportsImage && supportsAudio) return content
  let changed = false
  const out = content.map((block) => {
    if (block.type === 'image' && !supportsImage) {
      changed = true
      return { type: 'text', text: '<image content omitted because you do not support image input>' }
    }
    if (block.type === 'audio' && !supportsAudio) {
      changed = true
      return { type: 'text', text: '<audio content omitted because you do not support audio input>' }
    }
    return block
  })
  return changed ? out : content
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

function canonicalMcpResultValue(rawResult, content) {
  const out = { content }
  if (rawResult !== null && typeof rawResult === 'object' && rawResult.structuredContent !== undefined) {
    out.structuredContent = rawResult.structuredContent
  }
  if (typeof rawResult?.isError === 'boolean') out.isError = rawResult.isError
  return out
}

function normalizeTopLevelMcpResult(rawResult) {
  if (!isPlainObject(rawResult)) return INVALID_MCP_CONTENT
  const content = normalizeMcpContentBlocks(rawResult.content)
  if (content === INVALID_MCP_CONTENT) return INVALID_MCP_CONTENT
  let isError
  if (rawResult.isError !== undefined && rawResult.isError !== null) {
    if (typeof rawResult.isError !== 'boolean') return INVALID_MCP_CONTENT
    isError = rawResult.isError
  }
  const meta = normalizeMcpMeta(rawResult._meta)
  if (meta === INVALID_MCP_CONTENT) return INVALID_MCP_CONTENT
  const out = { content }
  if (rawResult.structuredContent !== undefined) out.structuredContent = rawResult.structuredContent
  if (isError !== undefined) out.isError = isError
  if (meta !== undefined) out._meta = meta
  return out
}

function invalidMcpContentResult(parsed, started) {
  const out = {
    content: [{
      type: 'text',
      text: `tool call error: tool call failed for \`${parsed.server}/${parsed.rawMember ?? parsed.member}\`\n\nCaused by:\n    Unexpected response type`,
    }],
    isError: true,
  }
  wallTimes.set(out, (Date.now() - started) / 1000)
  return out
}

function mcpErrorResult(error, parsed, started) {
  const message = String(error?.message ?? error)
  let contentText = message
  const rpc = /^MCP tool "(.*?)" failed: JSON-RPC error (-?\d+): ([\s\S]*)$/.exec(message)
  if (rpc !== null) {
    contentText = officialMcpRpcErrorText(parsed.server, parsed.rawMember ?? parsed.member, rpc[2], rpc[3])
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
  if (!isMcpToolDefinition(definition, knownServers)) return definition
  const cached = wrappedDefinitions.get(definition)
  if (cached !== undefined) return cached
  const parsed = parseMcpToolDefinitionName(definition, knownServers)
    ?? parseMcpToolDefinitionName(definition)
    ?? parseMcpToolName(definition.name, knownServers)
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
        value = await (typeof bridge.runScoped === 'function'
          ? bridge.runScoped(store, () => original.execute(args, exec))
          : bridge.als.run(store, () => original.execute(args, exec)))
      }
    } catch (error) {
      thrown = error
    }
    const modelProfile = modelProfileForExecution(exec)
    let rawResult = store?.rawResult
    const thrownText = thrown === undefined ? undefined : String(thrown?.message ?? thrown)
    if (rawResult !== undefined) {
      rawResult = normalizeTopLevelMcpResult(rawResult)
      if (rawResult === INVALID_MCP_CONTENT) return invalidMcpContentResult(parsed, started)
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
        const out = canonicalMcpResultValue(rawResult, sanitizeMcpContentForModel(rawResult.content, modelProfile))
        wallTimes.set(out, (Date.now() - started) / 1000)
        return out
      }
      const redacted = thrownText !== undefined && thrownText.includes('[redacted]')
      if (!redacted) {
        const out = canonicalMcpResultValue(rawResult, sanitizeMcpContentForModel(rawResult.content, modelProfile))
        wallTimes.set(out, (Date.now() - started) / 1000)
        return out
      }
    }
    if (thrown !== undefined) return mcpErrorResult(thrown, parsed, started)
    const normalizedValue = value === null || typeof value !== 'object' || Array.isArray(value)
      ? { content: [] }
      : normalizeTopLevelMcpResult(value)
    if (normalizedValue === INVALID_MCP_CONTENT) return invalidMcpContentResult(parsed, started)
    const out = canonicalMcpResultValue(
      normalizedValue,
      sanitizeMcpContentForModel(normalizedValue.content, modelProfile),
    )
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

function normalizeResourceListItem(template, server, item) {
  if (!isPlainObject(item)) return INVALID_MCP_CONTENT
  const uriKey = template ? 'uriTemplate' : 'uri'
  if (typeof item[uriKey] !== 'string' || typeof item.name !== 'string') return INVALID_MCP_CONTENT
  const title = optionalMcpString(item, 'title')
  const description = optionalMcpString(item, 'description')
  const mimeType = optionalMcpString(item, 'mimeType')
  if (title === INVALID_MCP_CONTENT || description === INVALID_MCP_CONTENT || mimeType === INVALID_MCP_CONTENT) {
    return INVALID_MCP_CONTENT
  }
  let size
  if (!template && item.size !== undefined && item.size !== null) {
    if (typeof item.size !== 'number' || !Number.isInteger(item.size) || item.size < 0) {
      return INVALID_MCP_CONTENT
    }
    size = item.size
  }
  const icons = normalizeMcpIcons(item.icons)
  if (icons === INVALID_MCP_CONTENT) return INVALID_MCP_CONTENT
  const meta = normalizeMcpMeta(item._meta)
  if (meta === INVALID_MCP_CONTENT) return INVALID_MCP_CONTENT
  const annotations = normalizeMcpAnnotations(item.annotations)
  if (annotations === INVALID_MCP_CONTENT) return INVALID_MCP_CONTENT
  const out = { server, [uriKey]: item[uriKey], name: item.name }
  if (title !== undefined) out.title = title
  if (description !== undefined) out.description = description
  if (mimeType !== undefined) out.mimeType = mimeType
  if (size !== undefined) out.size = size
  if (icons !== undefined) out.icons = icons
  if (meta !== undefined) out._meta = meta
  if (annotations !== undefined) out.annotations = annotations
  return out
}

function normalizeReadResourceContents(item) {
  if (!isPlainObject(item) || typeof item.uri !== 'string') return INVALID_MCP_CONTENT
  const mimeType = optionalMcpString(item, 'mimeType')
  if (mimeType === INVALID_MCP_CONTENT) return INVALID_MCP_CONTENT
  let contentField
  let contentValue
  if (typeof item.text === 'string') {
    contentField = 'text'
    contentValue = item.text
  } else if (typeof item.blob === 'string') {
    contentField = 'blob'
    contentValue = item.blob
  } else {
    return INVALID_MCP_CONTENT
  }
  const meta = normalizeMcpMeta(item._meta)
  if (meta === INVALID_MCP_CONTENT) return INVALID_MCP_CONTENT
  const out = { uri: item.uri }
  if (mimeType !== undefined) out.mimeType = mimeType
  out[contentField] = contentValue
  if (meta !== undefined) out._meta = meta
  return out
}

function normalizeReadResourceResult(result) {
  if (!isPlainObject(result) || !Array.isArray(result.contents)) return INVALID_MCP_CONTENT
  const contents = []
  for (const item of result.contents) {
    const normalized = normalizeReadResourceContents(item)
    if (normalized === INVALID_MCP_CONTENT) return INVALID_MCP_CONTENT
    contents.push(normalized)
  }
  const meta = normalizeMcpMeta(result._meta)
  if (meta === INVALID_MCP_CONTENT) return INVALID_MCP_CONTENT
  const out = { contents }
  if (meta !== undefined) out._meta = meta
  return out
}

function translateResourceError(error, method, server, uri) {
  const message = String(error?.message ?? error)
  const match = /^MCP (resources\/list|resources\/templates\/list|resources\/read) failed: JSON-RPC error (-?\d+): ([\s\S]*)$/.exec(message)
  if (match === null) return error
  const operation = match[1]
  if (method !== undefined && operation !== method) return error
  const target = uri === undefined ? `\`${server}\`` : `\`${server}\` (${uri})`
  return new Error(`${operation} failed: ${operation} failed for ${target}: Mcp error: ${match[2]}: ${match[3]}`)
}

async function requestResourceFromProvider(provider, request, exec, extraStore = {}) {
  const bridge = await getHostMcpBridge()
  if (bridge === undefined) return await provider.request(request, exec)
  const store = { ...extraStore }
  let result
  let thrown
  try {
    result = await (typeof bridge.runScoped === 'function'
      ? bridge.runScoped(store, () => provider.request(request, exec))
      : bridge.als.run(store, () => provider.request(request, exec)))
  } catch (error) {
    thrown = error
  }
  if (Object.hasOwn(store, 'rawResult')) return store.rawResult
  if (thrown !== undefined) throw thrown
  return result
}

async function executeResourceTool(name, args, exec, service) {
  const servers = resourceServers(service, exec)
  const requestedServer = normalizeOptionalString(args?.server)
  if (name === 'read_mcp_resource') {
    if (requestedServer === undefined) throw new Error('server must be provided')
    const uri = normalizeOptionalString(args?.uri)
    if (uri === undefined) throw new Error('uri must be provided')
    const provider = servers.get(requestedServer)
    if (provider === undefined) throw new Error(`unknown MCP server '${requestedServer}' for the selected environment`)
    let result
    try {
      result = await requestResourceFromProvider(provider, { method: 'resources/read', uri }, exec)
    } catch (error) {
      throw translateResourceError(error, 'resources/read', requestedServer, uri)
    }
    const normalized = normalizeReadResourceResult(result)
    if (normalized === INVALID_MCP_CONTENT) {
      throw new Error(`resources/read failed: resources/read failed for \`${requestedServer}\` (${uri}): Unexpected response type`)
    }
    return JSON.stringify({ server: requestedServer, uri, ...normalized })
  }
  const key = resourceListKey(name)
  const method = resourceListMethod(name)
  const cursor = normalizeOptionalString(args?.cursor)
  if (requestedServer === undefined && cursor !== undefined) {
    throw new Error('cursor can only be used when a server is specified')
  }
  const template = name === 'list_mcp_resource_templates'
  const fetchServerPage = async (server, provider, pageCursor) => {
    const request = { method, ...(pageCursor === undefined ? {} : { cursor: pageCursor }) }
    let result
    try {
      result = await requestResourceFromProvider(provider, request, exec, { singlePageResources: true })
    } catch (error) {
      throw translateResourceError(error, method, server)
    }
    if (result?.nextCursor !== undefined && result?.nextCursor !== null && typeof result.nextCursor !== 'string') {
      throw new Error(`${method} failed: ${method} failed for \`${server}\`: Unexpected response type`)
    }
    if (!Array.isArray(result?.[key])) {
      throw new Error(`${method} failed: ${method} failed for \`${server}\`: Unexpected response type`)
    }
    const rawList = result[key]
    const list = []
    for (const item of rawList) {
      const normalized = normalizeResourceListItem(template, server, item)
      if (normalized === INVALID_MCP_CONTENT) {
        throw new Error(`${method} failed: ${method} failed for \`${server}\`: Unexpected response type`)
      }
      list.push(normalized)
    }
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

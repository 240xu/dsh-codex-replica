// Shared Code Mode nested-tool metadata resolution for ALL_TOOLS (exec runtime)
// and the Responses Lite exec tool description.
//
// Mirrors official rust-v0.179.0 codex-tools/code_mode + indirect_namespace_prefixes:
// flat DSH tool names map to Codex namespaces, custom namespaces carry their
// own or default namespace descriptions, and model-configured indirect
// description prefixes annotate flat ALL_TOOLS entries and exec namespace
// headers without changing tool dispatch names.

import {
  OFFICIAL_NESTED_TOOL_METADATA,
  parseNamespaceDeclarationSuffix,
  renderCodeModeSignature,
} from './all-tools.js'
import { getMcpServerInstructions } from './mcp-state.js'
import { OFFICIAL_SKILLS_CODE_MODE_METADATA } from './skills-tools.js'
import {
  isMcpResourceToolName,
  isMcpToolName,
  mcpCodeModeMetadata,
  mcpModelToolName,
  parseMcpToolName,
  resourceCodeModeMetadata,
} from './mcp-tools.js'

export const CODEX_NESTED_TOOL_NAME_MAP = Object.freeze(new Map([
  ['create_goal', 'goals__create_goal'],
  ['get_goal', 'goals__get_goal'],
  ['update_goal', 'goals__update_goal'],
  ['request_user_input', 'message_user__request_user_input'],
]))

export const CODEX_NESTED_TOOL_DSH_NAME = Object.freeze(new Map(
  [...CODEX_NESTED_TOOL_NAME_MAP].map(([dshName, codeModeName]) => [codeModeName, dshName]),
))

export const CODEX_NESTED_BLOCKED_TOOLS = Object.freeze(new Set([
  'exec', 'wait',
  'spawn_agent', 'send_input', 'wait_agent', 'close_agent', 'resume_agent',
  'send_message', 'followup_task', 'interrupt_agent', 'list_agents',
  'list_agent_models', 'sleep', 'tool_search', 'web_search',
  'request_user_input_async', 'send_message_to_user_async',
  'new_context',
]))

const NESTED_TOOL_DESCRIPTION_SUFFIXES = new Map([
  ['create_goal', 'Tools in the goals namespace.\n\nexec tool declaration:\n```ts\ndeclare const tools: { goals__create_goal(args: {\n  // Required. The concrete objective to start pursuing. This starts a new active goal when no goal exists or replaces the current goal when it is complete.\n  objective: string;\n  // Positive token budget for the new goal. Omit unless explicitly requested.\n  token_budget?: number;\n}): Promise<unknown>; };\n```'],
  ['get_goal', 'Tools in the goals namespace.\n\nexec tool declaration:\n```ts\ndeclare const tools: { goals__get_goal(args: {}): Promise<unknown>; };\n```'],
  ['update_goal', 'Tools in the goals namespace.\n\nexec tool declaration:\n```ts\ndeclare const tools: { goals__update_goal(args: {\n  // Required. `paused` requires an explicit user request. Set to `complete` only when the objective is achieved and no required work remains. Set to `blocked` only after the same blocking condition has recurred for at least three consecutive goal turns and the agent is at an impasse. After a previously blocked goal is resumed, the resumed run starts a fresh blocked audit.\n  status: "complete" | "blocked" | "paused";\n}): Promise<unknown>; };\n```'],
  ['request_user_input', 'Ask the user questions.\n\nexec tool declaration:\n```ts\ndeclare const tools: { message_user__request_user_input(args: {\n  // Questions to show the user. Prefer 1 and do not exceed 3\n  questions: Array<{\n  // Short header label shown in the UI (12 or fewer chars).\n  header: string;\n  // Stable identifier for mapping answers (snake_case).\n  id: string;\n  // Provide 2-3 mutually exclusive choices. Put the recommended option first and suffix its label with "(Recommended)". Do not include an "Other" option in this list; the client will add a free-form "Other" option automatically.\n  options: Array<{\n  // One short sentence explaining impact/tradeoff if selected.\n  description: string;\n  // User-facing label (1-5 words).\n  label: string;\n}>;\n  // Single-sentence prompt shown to the user.\n  question: string;\n}>;\n}): Promise<unknown>; };\n```'],
  ['get_context_remaining', '\n\nexec tool declaration:\n```ts\ndeclare const tools: { get_context_remaining(args: {}): Promise<{\n  // Remaining tokens in the current context window, or null when unavailable.\n  tokens_left: number | null;\n}>; };\n```'],
])

const NESTED_SUFFIX_METADATA = new Map()
for (const [dshName, suffix] of NESTED_TOOL_DESCRIPTION_SUFFIXES) {
  const metadata = parseNamespaceDeclarationSuffix(suffix)
  if (metadata !== undefined) NESTED_SUFFIX_METADATA.set(dshName, metadata)
}

function stringRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const out = {}
  for (const [key, raw] of Object.entries(value)) {
    if (typeof key === 'string' && key.length > 0 && typeof raw === 'string') out[key] = raw
  }
  return out
}

function toolsMessagesFromConfig(config = {}) {
  return config?.modelMessages?.tools
    ?? config?.model_messages?.tools
    ?? config?.modelProfile?.modelMessages?.tools
    ?? config?.__modelProfile?.modelMessages?.tools
    ?? {}
}

function prefixConflict(namespace, firstSource, secondSource) {
  return new Error(`Conflicting indirect description prefixes for namespace \`${namespace}\`: \`${firstSource}\` and \`${secondSource}\``)
}

// Resolve the official model-owned prefix dictionaries from either the
// camelCase preset config or the catalog's snake_case model_messages.tools.
// `options.builtinNamespaces` limits builtin_tool_namespaces to registered
// builtin tool namespaces, matching official IndirectNamespacePrefixes::new;
// missing options retain the legacy permissive validation behavior.
export function resolveDescriptionPrefixes(config = {}, options = {}) {
  const messages = toolsMessagesFromConfig(config)
  const indirect = config?.indirectDescriptionPrefixes
    ?? config?.indirect_description_prefixes
    ?? messages.indirect_description_prefixes
    ?? messages.indirectDescriptionPrefixes
    ?? {}
  const functions = config?.functionsNamespaceFunctionPrefixes
    ?? config?.functions_namespace_functions_description_prefixes
    ?? messages.functions_namespace_functions_description_prefixes
    ?? messages.functionsNamespaceFunctionPrefixes
    ?? {}
  const trimMap = (value, { keepEmpty = true } = {}) => {
    const out = {}
    for (const [key, raw] of Object.entries(stringRecord(value))) {
      const trimmed = raw.trim()
      if (keepEmpty || trimmed.length > 0) out[key] = trimmed
    }
    return out
  }
  const rawNamespaces = indirect?.namespaces
  const rawMcpServers = indirect?.mcpServers ?? indirect?.mcp_servers
  const rawBuiltin = indirect?.builtinToolNamespaces ?? indirect?.builtin_tool_namespaces
  const namespaces = trimMap(rawNamespaces)
  const mcpServers = trimMap(rawMcpServers)
  const allBuiltin = trimMap(rawBuiltin)
  const functionsMap = trimMap(functions, { keepEmpty: false })
  const registered = options?.builtinNamespaces === undefined
    ? null
    : (options.builtinNamespaces instanceof Set
      ? options.builtinNamespaces
      : new Set(options.builtinNamespaces))
  const builtinToolNamespaces = {}
  for (const [namespace, prefix] of Object.entries(allBuiltin)) {
    if (registered !== null && !registered.has(namespace)) continue
    if (Object.prototype.hasOwnProperty.call(namespaces, namespace)
      && namespaces[namespace] !== prefix) {
      throw prefixConflict(namespace, `namespaces.${namespace}`, `builtin_tool_namespaces.${namespace}`)
    }
    builtinToolNamespaces[namespace] = prefix
  }
  return { namespaces, mcpServers, builtinToolNamespaces, functions: functionsMap }
}

export function resolveNamespaceDescriptions(config = {}) {
  const raw = config?.namespaceDescriptions ?? config?.namespace_descriptions ?? {}
  const out = {}
  for (const [namespace, description] of Object.entries(stringRecord(raw))) {
    if (typeof description === 'string' && description.trim().length > 0) out[namespace] = description
  }
  return out
}

export function namespaceForCodeModeName(name) {
  if (typeof name !== 'string' || name.length === 0) return { namespace: 'functions' }
  if (isMcpToolName(name)) {
    const parsed = parseMcpToolName(name)
    if (parsed !== undefined) return { namespace: parsed.namespace, server: parsed.server }
  }
  const separators = name.indexOf('__')
  if (separators > 0) return { namespace: name.slice(0, separators) }
  return { namespace: 'functions' }
}

function resolveHeaderPrefix({ namespace, server, prefixes }) {
  const fromNamespace = prefixes.namespaces[namespace]
  const fromServer = server === undefined ? undefined : prefixes.mcpServers[server]
  if (fromNamespace !== undefined && fromServer !== undefined && fromNamespace !== fromServer) {
    throw prefixConflict(namespace, `namespaces.${namespace}`, `mcp_servers.${server}`)
  }
  const resolvedPrefix = fromNamespace ?? fromServer
  const builtinPrefix = prefixes.builtinToolNamespaces[namespace]
  if (resolvedPrefix !== undefined && builtinPrefix !== undefined && resolvedPrefix !== builtinPrefix) {
    const firstSource = fromNamespace !== undefined
      ? `namespaces.${namespace}`
      : `mcp_servers.${server}`
    throw prefixConflict(namespace, firstSource, `builtin_tool_namespaces.${namespace}`)
  }
  return resolvedPrefix ?? builtinPrefix ?? ''
}

export function resolveIndirectPrefixesForTool({ name, namespace, server, config, prefixes, builtinNamespaces }) {
  const resolved = prefixes ?? resolveDescriptionPrefixes(config, { builtinNamespaces })
  const fromNamespace = resolved.namespaces[namespace]
  const fromServer = server === undefined ? undefined : resolved.mcpServers[server]
  if (fromNamespace !== undefined && fromServer !== undefined && fromNamespace !== fromServer) {
    throw prefixConflict(namespace, `namespaces.${namespace}`, `mcp_servers.${server}`)
  }
  const resolvedPrefix = fromNamespace ?? fromServer
  const resolvedSource = fromNamespace !== undefined
    ? `namespaces.${namespace}`
    : (fromServer !== undefined ? `mcp_servers.${server}` : undefined)
  const builtinPrefix = resolved.builtinToolNamespaces[namespace]
  if (resolvedPrefix !== undefined && builtinPrefix !== undefined && resolvedPrefix !== builtinPrefix) {
    throw prefixConflict(namespace, resolvedSource, `builtin_tool_namespaces.${namespace}`)
  }
  const headerPrefix = resolvedPrefix ?? builtinPrefix ?? ''
  // builtin_tool_namespaces annotates exec namespace headers only; flat
  // ALL_TOOLS entries receive only namespaces/mcp_servers prefixes.
  const namespacePrefix = resolvedPrefix ?? ''
  const functionPrefix = namespace === 'functions'
    ? (resolved.functions[name] ?? '')
    : ''
  return { namespacePrefix, headerPrefix, functionPrefix }
}

function defaultNamespaceDescription(namespace, config) {
  const configured = resolveNamespaceDescriptions(config)[namespace]
  if (configured !== undefined) return configured
  if (namespace === 'functions') return ''
  if (namespace === 'skills') return 'Tools in the skills namespace.'
  if (namespace === 'goals') return 'Tools in the goals namespace.'
  if (namespace === 'message_user') return 'Ask the user questions.'
  return `Tools in the ${namespace} namespace.`
}

export function mcpOutputSchemaOf(tool) {
  if (tool?.codexMcpOutputSchema !== null && typeof tool?.codexMcpOutputSchema === 'object') {
    return tool.codexMcpOutputSchema
  }
  const schema = tool?.output?.schema
  if (schema === null || typeof schema !== 'object') return undefined
  if (!Array.isArray(schema.required) || !schema.required.includes('structuredContent')) return undefined
  const structured = schema.properties?.structuredContent
  if (structured === null || typeof structured !== 'object' || Array.isArray(structured)) return undefined
  return structured
}

export function resolveCodeModeToolMeta({
  dshName,
  description,
  tool,
  config = {},
  prefixes,
  builtinNamespaces,
}) {
  const isMcp = isMcpToolName(dshName)
  const exposedName = CODEX_NESTED_TOOL_NAME_MAP.get(dshName)
    ?? (isMcp ? (mcpModelToolName(dshName) ?? dshName) : dshName)
  const rawDescription = String(description ?? '')
  const mcpParsed = isMcp ? parseMcpToolName(dshName) : undefined
  const { namespace, server } = mcpParsed !== undefined
    ? { namespace: mcpParsed.namespace, server: mcpParsed.server }
    : namespaceForCodeModeName(exposedName)
  const { namespacePrefix, headerPrefix, functionPrefix } = resolveIndirectPrefixesForTool({
    name: dshName,
    namespace,
    server,
    config,
    prefixes,
    builtinNamespaces,
  })
  let metadata
  const official = OFFICIAL_NESTED_TOOL_METADATA[dshName]
    ?? OFFICIAL_SKILLS_CODE_MODE_METADATA[dshName]
  if (official !== undefined) {
    metadata = { ...official }
  } else if (NESTED_SUFFIX_METADATA.has(dshName)) {
    metadata = { description: rawDescription, ...NESTED_SUFFIX_METADATA.get(dshName) }
  } else if (isMcpResourceToolName(dshName)) {
    metadata = resourceCodeModeMetadata(dshName) ?? { description: rawDescription }
  } else if (isMcp) {
    const parsed = mcpParsed
    metadata = mcpCodeModeMetadata({
      name: dshName,
      description: rawDescription,
      server: parsed?.server,
      instructions: getMcpServerInstructions(parsed?.server),
      inputSchema: tool?.parameters,
      outputSchema: mcpOutputSchemaOf(tool),
    })
  } else {
    let namespaceDescription = defaultNamespaceDescription(namespace, config)
    if (typeof tool?.codexNamespaceDescription === 'string' && tool.codexNamespaceDescription.trim().length > 0) {
      namespaceDescription = tool.codexNamespaceDescription
    } else if (typeof tool?.namespaceDescription === 'string' && tool.namespaceDescription.trim().length > 0) {
      namespaceDescription = tool.namespaceDescription
    }
    metadata = {
      description: rawDescription,
      namespaceDescription,
      signature: renderCodeModeSignature(exposedName, {
        inputSchema: tool?.parameters,
        outputSchema: tool?.output?.schema,
      }),
    }
  }
  if (typeof metadata.namespaceDescription === 'string') {
    const configured = resolveNamespaceDescriptions(config)[namespace]
    if (configured !== undefined) metadata.namespaceDescription = configured
  }
  if (namespacePrefix.length > 0) metadata.prefix = namespacePrefix
  if (functionPrefix.length > 0) metadata.functionPrefix = functionPrefix
  return { exposedName, namespace, server, metadata, headerPrefix, functionPrefix }
}


function prependText(prefix, text) {
  if (typeof prefix !== 'string' || prefix.length === 0) return text
  return text.length === 0 ? prefix : `${prefix}\n\n${text}`
}

export function renderCodeModeExecToolSection({ exposedName, metadata }) {
  const base = prependText(metadata.functionPrefix ?? '', String(metadata.description ?? ''))
  return `### \`${exposedName}\`\n${base}\n\nexec tool declaration:\n\`\`\`ts\ndeclare const tools: { ${metadata.signature} };\n\`\`\``
}

// Merge extra tool definitions into the static official clean exec prompt.
// Existing baseline tool sections are kept verbatim except for configured
// function prefixes; namespace headers, prefixes and ordering mirror official
// codex-code-mode-protocol description assembly.
export function augmentCodeModeExecDescription(description, entries, config = {}, prefixes, options = {}) {
  if (typeof description !== 'string' || !Array.isArray(entries) || entries.length === 0) return description
  const builtinNamespaces = options.builtinNamespaces === undefined
    ? undefined
    : new Set(options.builtinNamespaces)
  const resolvedPrefixes = prefixes ?? resolveDescriptionPrefixes(config, { builtinNamespaces })
  const configuredDescriptions = resolveNamespaceDescriptions(config)
  const lines = description.split('\n')
  let firstHeading = -1
  for (let i = 0; i < lines.length; i += 1) {
    if (/^#{2,3} /.test(lines[i])) { firstHeading = i; break }
  }
  if (firstHeading === -1) return description
  const prefix = lines.slice(0, firstHeading).join('\n').replace(/\n+$/, '')
  const sectionText = lines.slice(firstHeading).join('\n')
  const chunks = []
  let current = []
  for (const line of sectionText.split('\n')) {
    if (/^#{2,3} /.test(line)) {
      if (current.length > 0) chunks.push(current.join('\n'))
      current = [line]
    } else {
      current.push(line)
    }
  }
  if (current.length > 0) chunks.push(current.join('\n'))
  const toolBodies = new Map()
  const groups = new Map()
  const ensureGroup = (namespace) => {
    let group = groups.get(namespace)
    if (group === undefined) {
      group = { namespace, header: null, toolNames: [], server: undefined }
      groups.set(namespace, group)
    }
    return group
  }
  let currentGroup = ensureGroup('functions')
  for (const raw of chunks) {
    const chunk = raw.replace(/\n+$/, '')
    const nsMatch = /^## ([^\n]+)\n?([\s\S]*)$/.exec(chunk)
    if (nsMatch !== null) {
      const namespace = nsMatch[1]
      const body = nsMatch[2].trimEnd()
      const group = ensureGroup(namespace)
      group.header = body
      currentGroup = group
      continue
    }
    const toolMatch = /^### `([^`]+)`\n?([\s\S]*)$/.exec(chunk)
    if (toolMatch !== null) {
      const name = toolMatch[1]
      const body = toolMatch[2].replace(/\n+$/, '')
      toolBodies.set(name, body)
      if (!currentGroup.toolNames.includes(name)) currentGroup.toolNames.push(name)
    }
  }
  // Apply configured functions.* prefixes to baseline function tools.
  for (const [name, body] of toolBodies) {
    const info = namespaceForCodeModeName(name)
    if (info.namespace !== 'functions') continue
    const functionPrefix = resolvedPrefixes.functions[name] ?? ''
    if (functionPrefix.length > 0) toolBodies.set(name, prependText(functionPrefix, body))
  }
  // Update existing namespace headers with indirect prefixes/config overrides.
  for (const group of groups.values()) {
    if (group.toolNames.length === 0) continue
    const base = configuredDescriptions[group.namespace] !== undefined
      ? configuredDescriptions[group.namespace]
      : (group.header ?? '')
    const headerPrefix = resolveHeaderPrefix({
      namespace: group.namespace,
      server: group.server,
      prefixes: resolvedPrefixes,
    })
    if (group.namespace === 'functions') {
      group.header = base.length > 0 || headerPrefix.length > 0 ? prependText(headerPrefix, base) : null
    } else if (group.header !== null || base.length > 0 || headerPrefix.length > 0) {
      group.header = prependText(headerPrefix, base)
    }
  }
  for (const entry of entries) {
    const name = entry.exposedName
    if (typeof name !== 'string' || name.length === 0) continue
    const namespace = entry.namespace ?? namespaceForCodeModeName(name).namespace
    const server = entry.server
    const group = ensureGroup(namespace)
    if (group.server === undefined && server !== undefined) group.server = server
    if (toolBodies.has(name)) {
      if (!group.toolNames.includes(name)) group.toolNames.push(name)
      continue
    }
    const metadata = entry.metadata
    if (group.header === null) {
      const baseDescription = typeof metadata.namespaceDescription === 'string'
        ? metadata.namespaceDescription.trim()
        : ''
      const headerPrefix = typeof entry.headerPrefix === 'string'
        ? entry.headerPrefix
        : resolveHeaderPrefix({ namespace, server, prefixes: resolvedPrefixes })
      if (namespace === 'functions' && baseDescription.length === 0 && headerPrefix.length === 0) {
        group.header = null
      } else {
        group.header = prependText(headerPrefix, baseDescription)
      }
    }
    if (!group.toolNames.includes(name)) group.toolNames.push(name)
    toolBodies.set(name, renderCodeModeExecToolSection({ exposedName: name, metadata }).replace(/^### `[^`]+`\n/, ''))
  }
  const renderGroupSections = (group) => {
    const names = [...new Set(group.toolNames)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    const sections = names.map((name) => `### \`${name}\`\n${toolBodies.get(name) ?? ''}`)
    if (group.namespace === 'functions' && (group.header === null || group.header.trim().length === 0)) {
      return sections
    }
    if (group.header !== null && group.header.trim().length > 0) {
      return [`## ${group.namespace}\n${group.header}`, ...sections]
    }
    return sections
  }
  const out = [prefix]
  const functionsGroup = groups.get('functions')
  const functionsHasHeader = functionsGroup !== undefined
    && functionsGroup.header !== null
    && functionsGroup.header.trim().length > 0
  if (functionsGroup !== undefined && functionsGroup.toolNames.length > 0 && !functionsHasHeader) {
    out.push(...renderGroupSections(functionsGroup))
  }
  const namedGroups = [...groups.values()]
    .filter((group) => group.toolNames.length > 0
      && !(group.namespace === 'functions' && !functionsHasHeader))
    .sort((a, b) => (a.namespace < b.namespace ? -1 : a.namespace > b.namespace ? 1 : 0))
  for (const group of namedGroups) out.push(...renderGroupSections(group))
  return out.join('\n\n')
}

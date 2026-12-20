// Official Codex 0.179.0 Code Mode ALL_TOOLS metadata helpers.
//
// Mirrors codex-rs/code-mode-protocol/src/description.rs and
// json_schema_types.rs: each nested tool entry carries its base description,
// optional namespace description, and either a rendered `exec tool declaration`
// block (legacy catalog) or a separate `signature` property (structured catalog).

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const DEFAULT_INPUT_SCHEMA_MAX_BYTES = 16_000
export const EXEC_TOOL_DECLARATION_HEADER =
  'exec tool declaration:\n```ts\ndeclare const tools: { '
export const EXEC_TOOL_DECLARATION_SUFFIX = ' };\n```'
export const EXEC_TOOL_DECLARATION_MARKER = `\n\n${EXEC_TOOL_DECLARATION_HEADER}`

export function codeModeAllToolsSchemaEnabled(config = {}) {
  return config?.codeModeAllToolsSchema === true
    || config?.features?.code_mode_all_tools_schema === true
}

export function normalizeCodeModeIdentifier(toolKey) {
  let identifier = ''
  for (const ch of String(toolKey ?? '')) {
    const code = ch.codePointAt(0)
    const asciiAlpha = (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
    const asciiDigit = code >= 48 && code <= 57
    const valid = identifier.length === 0
      ? (ch === '_' || ch === '$' || asciiAlpha)
      : (ch === '_' || ch === '$' || asciiAlpha || asciiDigit)
    identifier += valid ? ch : '_'
  }
  return identifier.length === 0 ? '_' : identifier
}

class TypeExpression {
  constructor(kind, value) {
    this.kind = kind
    this.value = value
  }

  static atom(source) {
    return new TypeExpression('atom', String(source))
  }

  static unknown() {
    return TypeExpression.atom('unknown')
  }

  static union(terms) {
    return terms.length === 1 ? terms[0] : new TypeExpression('union', terms)
  }

  static intersection(terms) {
    return terms.length === 1 ? terms[0] : new TypeExpression('intersection', terms)
  }

  isUnknown() {
    return this.kind === 'atom' && this.value === 'unknown'
  }

  toString() {
    if (this.kind === 'atom') return this.value
    const operator = this.kind === 'union' ? ' | ' : ' & '
    return this.value.map((term) => {
      const text = term.toString()
      return this.kind === 'intersection' && term.kind === 'union' ? `(${text})` : text
    }).join(operator)
  }
}

function compareUtf8(left, right) {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function consumeWork(state, bytes) {
  if (state.exhausted) return false
  if (bytes > state.remainingWork) {
    state.exhausted = true
    return false
  }
  state.remainingWork -= bytes
  return true
}

function finishRender(state, expression) {
  if (state.exhausted) return TypeExpression.unknown()
  return consumeWork(state, expression.toString().length) ? expression : TypeExpression.unknown()
}

function pushLine(state, lines, line) {
  if (!consumeWork(state, line.length)) return false
  lines.push(line)
  return true
}

function hasPropertyDescription(value) {
  return isPlainObject(value)
    && typeof value.description === 'string'
    && value.description.length > 0
}

function renderPropertyName(name) {
  if (normalizeCodeModeIdentifier(name) === name) return name
  try {
    return JSON.stringify(name)
  } catch {
    return `"${String(name).replace(/"/g, '\\"')}"`
  }
}

function renderLiteral(value) {
  try {
    const rendered = JSON.stringify(value)
    return typeof rendered === 'string' ? rendered : 'unknown'
  } catch {
    return 'unknown'
  }
}

function legacyAllOf(parts) {
  const rendered = parts.map((part) => {
    const source = part.toString()
    return source.includes(' | ') ? `(${source})` : source
  })
  return TypeExpression.atom(rendered.join(' & '))
}

function localJsonPointer(reference) {
  if (typeof reference !== 'string' || !reference.startsWith('#')) return undefined
  const fragment = reference.slice(1)
  let pointer
  try {
    pointer = decodeURIComponent(fragment)
  } catch {
    return undefined
  }
  return pointer === '' || pointer.startsWith('/') ? pointer : undefined
}

function resolveJsonPointer(root, pointer) {
  if (pointer === '') return root
  let cursor = root
  for (const rawSegment of pointer.slice(1).split('/')) {
    const segment = rawSegment.replace(/~1/g, '/').replace(/~0/g, '~')
    if (Array.isArray(cursor)) {
      if (!/^(0|[1-9][0-9]*)$/.test(segment)) return undefined
      cursor = cursor[Number(segment)]
    } else if (isPlainObject(cursor)) {
      if (!Object.prototype.hasOwnProperty.call(cursor, segment)) return undefined
      cursor = cursor[segment]
    } else {
      return undefined
    }
  }
  return cursor
}

function hasRenderableSchemaKeywords(map) {
  return [
    'const', 'enum', 'anyOf', 'oneOf', 'allOf', 'type',
    'properties', 'additionalProperties', 'required', 'items', 'prefixItems',
  ].some((key) => Object.prototype.hasOwnProperty.call(map, key))
}

function createRenderState(schema, maxBytes) {
  return {
    root: schema,
    maxBytes,
    remainingWork: maxBytes * 4,
    exhausted: false,
    depth: 0,
    nestedResourceDepth: 0,
    activeRefs: new Map(),
    remainingRefs: 32,
  }
}

function renderInContext(schema, context, state) {
  if (state.exhausted || state.depth > 256) return TypeExpression.unknown()
  if (schema === true) return TypeExpression.unknown()
  if (schema === false) return TypeExpression.atom('never')
  if (!isPlainObject(schema)) return TypeExpression.unknown()
  state.depth += 1
  const nestedResource = schema !== state.root && Object.prototype.hasOwnProperty.call(schema, '$id')
  if (nestedResource) state.nestedResourceDepth += 1
  let rendered
  try {
    rendered = renderMap(schema, context, state)
  } finally {
    if (nestedResource) state.nestedResourceDepth -= 1
    state.depth -= 1
  }
  return finishRender(state, rendered)
}

function renderMap(map, context, state) {
  if (state.exhausted) return TypeExpression.unknown()
  if (Object.prototype.hasOwnProperty.call(map, '$ref')) return renderRef(map, context, state)
  if (Object.prototype.hasOwnProperty.call(map, 'const')) {
    return TypeExpression.atom(renderLiteral(map.const))
  }
  if (Array.isArray(map.enum)) {
    const rendered = []
    for (const value of map.enum) {
      rendered.push(TypeExpression.atom(renderLiteral(value)))
      if (state.exhausted) return TypeExpression.unknown()
    }
    if (rendered.length > 0) return TypeExpression.union(rendered)
  }
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    if (!Array.isArray(map[key]) || map[key].length === 0) continue
    const parts = []
    for (const variant of map[key]) {
      if (state.exhausted) return TypeExpression.unknown()
      // Legacy composition renders every branch in a standalone context.
      parts.push(renderInContext(variant, 'standalone', state))
    }
    return key === 'allOf' ? legacyAllOf(parts) : TypeExpression.union(parts)
  }
  return renderBaseType(map, context, state)
}

function renderBaseType(map, context, state) {
  if (Object.prototype.hasOwnProperty.call(map, 'type')) {
    const schemaType = map.type
    if (Array.isArray(schemaType)) {
      const rendered = []
      for (const entry of schemaType) {
        if (typeof entry !== 'string') continue
        if (state.exhausted) return TypeExpression.unknown()
        rendered.push(renderTypeKeyword(map, entry, context, state))
      }
      if (rendered.length > 0) return TypeExpression.union(rendered)
    } else if (typeof schemaType === 'string') {
      return renderTypeKeyword(map, schemaType, context, state)
    }
  }
  const object = ['properties', 'additionalProperties', 'required']
    .some((key) => Object.prototype.hasOwnProperty.call(map, key))
  const array = Object.prototype.hasOwnProperty.call(map, 'items')
    || Object.prototype.hasOwnProperty.call(map, 'prefixItems')
  if (object) return renderObject(map, context, state)
  if (array) return renderArray(map, state)
  return TypeExpression.unknown()
}

function renderRef(map, context, state) {
  let referenced = TypeExpression.unknown()
  if (state.nestedResourceDepth === 0) {
    const pointer = localJsonPointer(map.$ref)
    if (pointer !== undefined) {
      const active = state.activeRefs.get(pointer) ?? 0
      if (active < 2 && state.remainingRefs > 0) {
        const target = resolveJsonPointer(state.root, pointer)
        if (target !== undefined) {
          state.remainingRefs -= 1
          state.activeRefs.set(pointer, active + 1)
          referenced = renderInContext(target, context, state)
          if (active === 0) state.activeRefs.delete(pointer)
          else state.activeRefs.set(pointer, active)
        }
      }
    }
  }
  if (state.exhausted) return TypeExpression.unknown()
  const siblings = {}
  for (const [key, value] of Object.entries(map)) {
    if (key !== '$ref' && key !== '$defs' && key !== 'definitions') siblings[key] = value
  }
  if (!hasRenderableSchemaKeywords(siblings)) return referenced
  const sibling = renderMap(siblings, context, state)
  if (referenced.isUnknown()) return sibling
  if (sibling.isUnknown()) return referenced
  return TypeExpression.atom(`(${referenced}) & (${sibling})`)
}

function renderTypeKeyword(map, schemaType, context, state) {
  if (schemaType === 'string') return TypeExpression.atom('string')
  if (schemaType === 'number' || schemaType === 'integer') return TypeExpression.atom('number')
  if (schemaType === 'boolean') return TypeExpression.atom('boolean')
  if (schemaType === 'null') return TypeExpression.atom('null')
  if (schemaType === 'array') return renderArray(map, state)
  if (schemaType === 'object') return renderObject(map, context, state)
  return TypeExpression.unknown()
}

function renderArray(map, state) {
  if (Object.prototype.hasOwnProperty.call(map, 'items')) {
    const item = renderInContext(map.items, 'standalone', state)
    if (state.exhausted) return TypeExpression.unknown()
    return TypeExpression.atom(`Array<${item.toString()}>`)
  }
  if (Array.isArray(map.prefixItems)) {
    const itemTypes = []
    for (const item of map.prefixItems) {
      if (state.exhausted) return TypeExpression.unknown()
      itemTypes.push(renderInContext(item, 'standalone', state).toString())
    }
    if (itemTypes.length > 0) return TypeExpression.atom(`[${itemTypes.join(', ')}]`)
  }
  return TypeExpression.atom('unknown[]')
}

function appendAdditionalPropertiesLine(lines, map, properties, prefix, state) {
  if (Object.prototype.hasOwnProperty.call(map, 'additionalProperties')) {
    const additional = map.additionalProperties
    if (additional === false) return true
    const propertyType = additional === true
      ? 'unknown'
      : renderInContext(additional, 'standalone', state).toString()
    if (state.exhausted) return false
    return pushLine(state, lines, `${prefix}[key: string]: ${propertyType};`)
  }
  if (Object.keys(properties).length === 0) {
    return pushLine(state, lines, `${prefix}[key: string]: unknown;`)
  }
  return true
}

function renderObjectProperty(name, value, required, state) {
  const optional = required.includes(name) ? '' : '?'
  const propertyType = renderInContext(value, 'standalone', state)
  if (state.exhausted) return 'unknown'
  return `${renderPropertyName(name)}${optional}: ${propertyType.toString()};`
}

function renderObject(map, context, state) {
  const required = Array.isArray(map.required)
    ? map.required.filter((entry) => typeof entry === 'string')
    : []
  const properties = isPlainObject(map.properties) ? map.properties : {}
  const sorted = Object.keys(properties)
    .sort(compareUtf8)
    .map((name) => [name, properties[name]])
  if (sorted.some(([, value]) => hasPropertyDescription(value))) {
    const lines = []
    if (!pushLine(state, lines, '{')) return TypeExpression.unknown()
    for (const [name, value] of sorted) {
      if (isPlainObject(value) && typeof value.description === 'string') {
        for (const descriptionLine of value.description.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0)) {
          if (!pushLine(state, lines, `  // ${descriptionLine}`)) return TypeExpression.unknown()
        }
      }
      const property = renderObjectProperty(name, value, required, state)
      if (state.exhausted || !pushLine(state, lines, `  ${property}`)) return TypeExpression.unknown()
    }
    if (!appendAdditionalPropertiesLine(lines, map, properties, '  ', state)) {
      return TypeExpression.unknown()
    }
    if (!pushLine(state, lines, '}')) return TypeExpression.unknown()
    return TypeExpression.atom(lines.join('\n'))
  }
  const lines = []
  for (const [name, value] of sorted) {
    const property = renderObjectProperty(name, value, required, state)
    if (state.exhausted || !pushLine(state, lines, property)) return TypeExpression.unknown()
  }
  if (!appendAdditionalPropertiesLine(lines, map, properties, '', state)) {
    return TypeExpression.unknown()
  }
  if (lines.length === 0) return TypeExpression.atom('{}')
  return TypeExpression.atom(`{ ${lines.join(' ')} }`)
}

export function renderJsonSchemaToTypeScript(schema, { maxBytes = DEFAULT_INPUT_SCHEMA_MAX_BYTES } = {}) {
  const state = createRenderState(schema, maxBytes)
  const rendered = renderInContext(schema, 'standalone', state)
  const text = rendered.toString()
  return Buffer.byteLength(text, 'utf8') > maxBytes ? 'unknown' : text
}

export function renderCodeModeSignature(name, {
  kind = 'function',
  inputSchema,
  outputSchema,
  inputSchemaMaxBytes = DEFAULT_INPUT_SCHEMA_MAX_BYTES,
} = {}) {
  const inputName = kind === 'freeform' ? 'input' : 'args'
  const inputType = kind === 'freeform'
    ? 'string'
    : (inputSchema === undefined || inputSchema === null
      ? 'unknown'
      : renderJsonSchemaToTypeScript(inputSchema, { maxBytes: inputSchemaMaxBytes }))
  const outputType = outputSchema === undefined || outputSchema === null
    ? 'unknown'
    : renderJsonSchemaToTypeScript(outputSchema)
  return `${normalizeCodeModeIdentifier(name)}(${inputName}: ${inputType}): Promise<${outputType}>;`
}

export function parseNamespaceDeclarationSuffix(suffix) {
  if (typeof suffix !== 'string') return undefined
  const index = suffix.lastIndexOf(EXEC_TOOL_DECLARATION_MARKER)
  if (index === -1) return undefined
  const rest = suffix.slice(index + EXEC_TOOL_DECLARATION_MARKER.length)
  if (!rest.endsWith(EXEC_TOOL_DECLARATION_SUFFIX)) return undefined
  return {
    namespaceDescription: suffix.slice(0, index),
    signature: rest.slice(0, -EXEC_TOOL_DECLARATION_SUFFIX.length),
  }
}

function prependParagraph(prefix, text) {
  if (typeof prefix !== 'string' || prefix.length === 0) return text
  return text.length === 0 ? prefix : `${prefix}\n\n${text}`
}

export function composeCodeModeDescription(metadata = {}, catalogFormat = 'legacy') {
  let description = String(metadata.description ?? '')
  if (typeof metadata.functionPrefix === 'string' && metadata.functionPrefix.length > 0) {
    description = prependParagraph(metadata.functionPrefix, description)
  }
  const namespace = typeof metadata.namespaceDescription === 'string'
    ? metadata.namespaceDescription.trim()
    : ''
  if (namespace.length > 0) description += `\n\n${namespace}`
  if (catalogFormat === 'structured') {
    return typeof metadata.prefix === 'string' ? prependParagraph(metadata.prefix, description) : description
  }
  if (typeof metadata.signature === 'string') {
    description += `${EXEC_TOOL_DECLARATION_MARKER}${metadata.signature}${EXEC_TOOL_DECLARATION_SUFFIX}`
  }
  return typeof metadata.prefix === 'string' ? prependParagraph(metadata.prefix, description) : description
}

export function codeModeToolEntry({ name, metadata, catalogFormat = 'legacy' }) {
  const description = composeCodeModeDescription(metadata, catalogFormat)
  if (catalogFormat === 'structured' && typeof metadata?.signature === 'string') {
    return { name, description, signature: metadata.signature }
  }
  return { name, description }
}

export function parseOfficialExecDescription(description) {
  const entries = {}
  const lines = String(description ?? '').split('\n')
  let inFence = false
  let namespaceDescription = ''
  let readingNamespace = false
  let namespaceLines = []
  let current = null
  let currentLines = []
  const finishCurrent = () => {
    if (current === null) return
    const body = currentLines.join('\n').replace(/\n+$/, '')
    const markerIndex = body.lastIndexOf(EXEC_TOOL_DECLARATION_MARKER)
    if (markerIndex !== -1) {
      const rest = body.slice(markerIndex + EXEC_TOOL_DECLARATION_MARKER.length)
      if (rest.endsWith(EXEC_TOOL_DECLARATION_SUFFIX)) {
        entries[current] = {
          description: body.slice(0, markerIndex),
          namespaceDescription,
          signature: rest.slice(0, -EXEC_TOOL_DECLARATION_SUFFIX.length),
        }
      }
    }
    current = null
    currentLines = []
  }
  for (const line of lines) {
    if (line.startsWith('```')) {
      inFence = !inFence
      if (current !== null) currentLines.push(line)
      continue
    }
    if (!inFence) {
      const toolMatch = /^### `([^`]+)`(?: \(`([^`]+)`\))?$/.exec(line)
      if (toolMatch !== null) {
        finishCurrent()
        if (readingNamespace) {
          namespaceDescription = namespaceLines.join('\n').trim()
          readingNamespace = false
          namespaceLines = []
        }
        current = toolMatch[1]
        currentLines = []
        continue
      }
      const namespaceMatch = /^## ([^\n]+)$/.exec(line)
      if (namespaceMatch !== null) {
        finishCurrent()
        namespaceDescription = ''
        readingNamespace = true
        namespaceLines = []
        continue
      }
      if (readingNamespace) {
        if (line.trim().length === 0) {
          if (namespaceLines.length > 0) {
            namespaceDescription = namespaceLines.join('\n').trim()
            readingNamespace = false
            namespaceLines = []
          }
        } else {
          namespaceLines.push(line)
        }
        continue
      }
    }
    if (current !== null) currentLines.push(line)
  }
  finishCurrent()
  return entries
}

const OFFICIAL_STATIC_NESTED_TOOLS = Object.freeze({
  update_plan: Object.freeze({
    description: 'Updates the task plan.\nProvide an optional explanation and a list of plan items, each with a step and status.\nAt most one step can be in_progress at a time.\n',
    namespaceDescription: '',
    signature: 'update_plan(args: {\n  // Optional explanation for this plan update.\n  explanation?: string;\n  // The list of steps\n  plan: Array<{\n  // Step status.\n  status: "pending" | "in_progress" | "completed";\n  // Task step text.\n  step: string;\n}>;\n}): Promise<unknown>;',
  }),
})

const GPT6_ADDITIONAL_TOOLS = JSON.parse(readFileSync(
  fileURLToPath(new URL('../assets/gpt-6.3-astra/additional_tools.json', import.meta.url)),
  'utf8',
))
const GPT6_EXEC_DESCRIPTION = GPT6_ADDITIONAL_TOOLS
  .flatMap((namespace) => namespace.tools ?? [])
  .find((tool) => tool.name === 'exec')?.description ?? ''

export const OFFICIAL_NESTED_TOOL_METADATA = Object.freeze({
  ...parseOfficialExecDescription(GPT6_EXEC_DESCRIPTION),
  ...OFFICIAL_STATIC_NESTED_TOOLS,
})

const LEGACY_NESTED_TOOL_TYPES =
  '- Nested tool methods take either a string or an object as their input argument.\n'
  + '- Nested tools return either an object or a string, based on the description.'
const STRUCTURED_NESTED_TOOL_TYPES =
  '- Nested tools take a string or an object. Each tool’s signature shows its argument and return types.'
const LEGACY_ALL_TOOLS_LINE =
  '- `ALL_TOOLS`: metadata for the enabled nested tools as `{ name, description }` entries.'
const STRUCTURED_ALL_TOOLS_LINE =
  '- `ALL_TOOLS`: metadata for the enabled nested tools as `{ name, description, signature }` entries.'

export function applyStructuredExecDescription(description) {
  if (typeof description !== 'string') return description
  return description
    .replace(LEGACY_NESTED_TOOL_TYPES, STRUCTURED_NESTED_TOOL_TYPES)
    .replace(LEGACY_ALL_TOOLS_LINE, STRUCTURED_ALL_TOOLS_LINE)
}

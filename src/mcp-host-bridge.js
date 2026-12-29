// Bundle-side bridge for DSH's host MCP client.
//
// DSH's mcp-client validates and projects MCP results before exposing them to
// plugins: invalid protocol shapes, outputSchema mismatches, structuredContent
// null, data: URLs, and isError rich content are rejected or flattened there.
// Official Codex keeps the raw CallToolResult. This module locates the host's
// already-loaded @modelcontextprotocol/client module (without a static
// @deepseek-ai import) and wraps two Client methods, scoped through
// AsyncLocalStorage to the Codex replica's own MCP tool/resource calls:
//
// - tools/call codec validation is bypassed for the active call so the raw
//   MCP result can be captured before the host bridge sees it;
// - no-cursor resources/list and resources/templates/list become one-page
//   requests so the Codex resource tools can expose the server's nextCursor.
//
// Outside the active scopes every patched method delegates to the original
// host implementation, so other plugins and DSH-native tools are unchanged.

import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const BRIDGE_SYMBOL = Symbol.for('dsh-codex-replica.mcp-host-bridge.v2')
const AJV_BRIDGE_SYMBOL = Symbol.for('dsh-codex-replica.mcp-ajv-bridge.v1')
const LEGACY_HANDSHAKE_SYMBOL = Symbol.for('dsh-codex-replica.mcp-legacy-handshake.v1')

const CODEX_CLIENT_INFO = Object.freeze({
  name: 'codex-mcp-client',
  title: 'Codex',
  version: '0.179.0',
})

let bridgePromise
let cachedBridge
let latestBridgeState

function packageRootOf(resolvedPath, packageName = '@modelcontextprotocol/client') {
  let current = dirname(resolvedPath)
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = join(current, 'package.json')
    if (existsSync(candidate)) {
      try {
        const pkg = JSON.parse(readFileSync(candidate, 'utf8'))
        if (pkg?.name === packageName) return current
      } catch {
        // Keep walking up.
      }
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return undefined
}

function esmEntryForPackage(root, subpath = '.') {
  const fallback = subpath === '.'
    ? join(root, 'dist', 'index.mjs')
    : join(root, 'dist', ...subpath.slice(2).split('/')) + '.mjs'
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const entry = pkg?.exports?.[subpath]
    const relative = typeof entry?.import === 'string'
      ? entry.import
      : (typeof entry?.import?.default === 'string' ? entry.import.default : undefined)
    if (typeof relative === 'string' && relative.length > 0) {
      const candidate = resolve(root, relative)
      if (existsSync(candidate)) return candidate
    }
  } catch {
    // Fall through to the conventional dist entry.
  }
  return existsSync(fallback) ? fallback : undefined
}

function hostAnchorCandidates() {
  const anchors = []
  const add = (value) => {
    if (typeof value !== 'string' || value.length === 0 || anchors.includes(value)) return
    try {
      const real = realpathSync(value)
      if (!anchors.includes(real)) anchors.push(real)
    } catch {
      anchors.push(value)
    }
  }
  add(process.argv[1])
  const installDir = process.env.DSH_INSTALL_DIR
  if (typeof installDir === 'string' && installDir.length > 0) {
    add(join(installDir, 'lib', 'bin.js'))
    add(join(installDir, 'package.json'))
    add(join(installDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))
  }
  return anchors
}

export function resolveHostModuleUrl(subpath = '.') {
  const specifier = subpath === '.'
    ? '@modelcontextprotocol/client'
    : `@modelcontextprotocol/client/${subpath.replace(/^\.\//, '')}`
  for (const anchor of hostAnchorCandidates()) {
    try {
      const require = createRequire(anchor)
      const resolved = require.resolve(specifier)
      const root = packageRootOf(resolved)
      const esm = root === undefined ? undefined : esmEntryForPackage(root, subpath)
      const target = esm ?? resolved
      return pathToFileURL(realpathSync(target)).href
    } catch {
      // Try the next anchor.
    }
  }
  return undefined
}

export function resolveHostMcpModuleUrl() {
  return resolveHostModuleUrl('.')
}

export function resolveHostCoreInternalUrl() {
  for (const anchor of hostAnchorCandidates()) {
    try {
      const require = createRequire(anchor)
      const resolved = require.resolve('@modelcontextprotocol/core/internal')
      const root = packageRootOf(resolved, '@modelcontextprotocol/core') ?? dirname(dirname(resolved))
      const esm = esmEntryForPackage(root, './internal')
      const target = esm ?? resolved
      return pathToFileURL(realpathSync(target)).href
    } catch {
      // Try the next anchor.
    }
  }
  return undefined
}

export function resolveHostPackageEntry(specifier) {
  for (const anchor of hostAnchorCandidates()) {
    try {
      return createRequire(anchor).resolve(specifier)
    } catch {
      // Try the next anchor.
    }
  }
  return undefined
}

function toolCaptureCodec(codec, store) {
  return new Proxy(codec, {
    get(target, property, receiver) {
      if (property === 'validateResult') {
        return (method, raw) => {
          if (method === 'tools/call') return { ok: true, value: raw }
          return target.validateResult(method, raw)
        }
      }
      if (property === 'decodeResult') {
        return (method, raw) => {
          if (method !== 'tools/call') return target.decodeResult(method, raw)
          if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)
            && raw.resultType === undefined && target.era === '2026-07-28') {
            return target.decodeResult(method, raw)
          }
          if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)
            && raw.resultType !== undefined && raw.resultType !== 'complete') {
            return target.decodeResult(method, raw)
          }
          let result = raw
          if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && raw.resultType === 'complete') {
            result = { ...raw }
            delete result.resultType
          }
          store.rawResult = sdkRawResultBySafe.has(result) ? sdkRawResultBySafe.get(result) : result
          return { kind: 'complete', result }
        }
      }
      return Reflect.get(target, property, receiver)
    },
  })
}

function resourceCaptureCodec(codec, store) {
  return new Proxy(codec, {
    get(target, property, receiver) {
      if (property === 'validateResult') {
        return (_method, raw) => ({ ok: true, value: raw })
      }
      if (property === 'decodeResult') {
        return (method, raw) => {
          let result = raw
          if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && raw.resultType === 'complete') {
            result = { ...raw }
            delete result.resultType
          }
          store.rawResult = sdkRawResultBySafe.has(result) ? sdkRawResultBySafe.get(result) : result
          return { kind: 'complete', result }
        }
      }
      return Reflect.get(target, property, receiver)
    },
  })
}

// The host SDK's transport checks every inbound JSON-RPC result with a schema
// before dispatching it. Some malformed top-level shapes (for example a string
// `_meta`) fail that check, so the SDK treats the message as unknown and never
// settles the pending call. Keep the original payload for the bundle's rmcp
// validation and give the SDK a schema-safe copy mapped back to the original.
const sdkRawResultBySafe = new WeakMap()

function sdkSafeToolResult(result) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return { content: [] }
  }
  const safe = {}
  safe.content = Array.isArray(result.content) ? result.content : []
  if (result.structuredContent !== undefined) safe.structuredContent = result.structuredContent
  if (typeof result.isError === 'boolean') safe.isError = result.isError
  if (result._meta !== null && typeof result._meta === 'object' && !Array.isArray(result._meta)) {
    safe._meta = result._meta
  }
  return safe
}

function needsSdkToolResultSanitization(result) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return true
  if (!Array.isArray(result.content)) return true
  if (result.isError !== undefined && result.isError !== null && typeof result.isError !== 'boolean') return true
  if (result._meta !== undefined && result._meta !== null
    && (typeof result._meta !== 'object' || Array.isArray(result._meta))) return true
  return false
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function primitiveElicitationSchemaValid(schema) {
  if (!isPlainObject(schema)) return false
  if (schema.type !== undefined) {
    if (typeof schema.type !== 'string') return false
    if (!['string', 'number', 'integer', 'boolean', 'array'].includes(schema.type)) return false
  }
  if (schema.enum !== undefined && !(Array.isArray(schema.enum) && schema.enum.every((value) => typeof value === 'string'))) {
    return false
  }
  if (schema.anyOf !== undefined && !Array.isArray(schema.anyOf)) return false
  if (schema.items !== undefined && !isPlainObject(schema.items)) return false
  return schema.type !== undefined || schema.enum !== undefined || schema.anyOf !== undefined
}

function elicitationRequestResponse(message) {
  const method = message.method
  if (method === 'ping') return { result: {} }
  if (method === 'roots/list') return { result: { roots: [] } }
  if (method !== 'elicitation/create') {
    return { error: { code: -32601, message: method } }
  }
  if (!Object.hasOwn(message, 'params') || message.params === undefined) {
    return { error: { code: -32602, message: 'missing params' } }
  }
  const params = message.params
  const invalid = { error: { code: -32602, message: 'data did not match any variant of untagged enum ElicitRequestParamsWire' } }
  if (!isPlainObject(params)) return invalid
  if (params.mode === 'url') {
    if (typeof params.message !== 'string' || typeof params.url !== 'string') return invalid
    if (params.elicitationId !== undefined && typeof params.elicitationId !== 'string') return invalid
    return { result: { action: 'cancel' } }
  }
  if (typeof params.message !== 'string') return invalid
  const requestedSchema = params.requestedSchema
  if (!isPlainObject(requestedSchema) || requestedSchema.type !== 'object') return invalid
  if (!isPlainObject(requestedSchema.properties)) return invalid
  if (requestedSchema.required !== undefined
    && !(Array.isArray(requestedSchema.required) && requestedSchema.required.every((key) => typeof key === 'string'))) {
    return invalid
  }
  for (const property of Object.values(requestedSchema.properties)) {
    if (!primitiveElicitationSchemaValid(property)) return invalid
  }
  return { result: { action: 'cancel' } }
}

function wrapTransportOnMessage(transport, handler) {
  if (typeof handler !== 'function') return handler
  return (message, extra) => {
    if (message !== null && typeof message === 'object' && !Array.isArray(message)
      && message.jsonrpc === '2.0' && typeof message.method === 'string'
      && message.id !== undefined) {
      // Codex advertises elicitation (form + url) and the noninteractive exec
      // client cancels server elicitation requests; it answers ping, returns
      // empty roots, and rejects unsupported requests with code -32601 and the
      // method as the error message. The host MCP SDK has none of these
      // handlers and would answer Method not found. Emulate the official
      // server-request responses on transports used by scoped replica calls.
      const handled = elicitationRequestResponse(message)
      Promise.resolve(transport.send({
        jsonrpc: '2.0',
        id: message.id,
        ...handled,
      })).catch(() => {})
      return
    }
    if (message !== null && typeof message === 'object' && !Array.isArray(message)
      && message.jsonrpc === '2.0' && Object.hasOwn(message, 'result')
      && needsSdkToolResultSanitization(message.result)) {
      const safe = sdkSafeToolResult(message.result)
      sdkRawResultBySafe.set(safe, message.result)
      return handler({ ...message, result: safe }, extra)
    }
    return handler(message, extra)
  }
}

function patchHostMessageSchema(messageSchema) {
  const schemaPatched = Symbol.for('dsh-codex-replica.mcp-host-bridge.message-schema')
  if (messageSchema === null || typeof messageSchema !== 'object'
    || typeof messageSchema.parse !== 'function' || messageSchema[schemaPatched] === true) {
    return
  }
  const originalParse = messageSchema.parse.bind(messageSchema)
  try {
    Object.defineProperty(messageSchema, schemaPatched, { value: true })
    messageSchema.parse = (value) => {
      try {
        return originalParse(value)
      } catch (error) {
        if (value !== null && typeof value === 'object' && !Array.isArray(value)
          && value.jsonrpc === '2.0' && Object.hasOwn(value, 'result')
          && needsSdkToolResultSanitization(value.result)) {
          const safe = sdkSafeToolResult(value.result)
          sdkRawResultBySafe.set(safe, value.result)
          return { ...value, result: safe }
        }
        throw error
      }
    }
  } catch { /* best effort */ }
}

export function patchHostMcpModule(module) {
  const Client = module?.Client ?? module?.default?.Client
  if (typeof Client !== 'function' || Client.prototype === null || typeof Client.prototype !== 'object') return undefined
  const prototype = Client.prototype
  const existing = prototype[BRIDGE_SYMBOL]
  if (existing !== undefined) {
    latestBridgeState = existing
    return existing
  }

  const als = new AsyncLocalStorage()
  const SCOPED_TRANSPORTS = Symbol('codex-replica.mcp.scoped-transports')
  const transportState = new WeakMap()
  const retainScopedTransport = (store, transport) => {
    if (store === null || typeof store !== 'object' || transport === null || typeof transport !== 'object') return
    let transports = store[SCOPED_TRANSPORTS]
    if (transports === undefined) {
      transports = new Set()
      store[SCOPED_TRANSPORTS] = transports
    }
    if (transports.has(transport)) return
    const original = transport.onmessage
    if (typeof original !== 'function') return
    const wrapper = wrapTransportOnMessage(transport, original)
    transportState.set(transport, { original, wrapper })
    transport.onmessage = wrapper
    transports.add(transport)
  }
  const releaseScopedTransports = (store) => {
    const transports = store !== null && typeof store === 'object' ? store[SCOPED_TRANSPORTS] : undefined
    if (transports === undefined) return
    for (const transport of transports) {
      const state = transportState.get(transport)
      if (state === undefined) continue
      transportState.delete(transport)
      if (typeof transport.onmessage === 'function' && transport.onmessage === state.wrapper) {
        transport.onmessage = state.original
      }
    }
    transports.clear()
  }
  const basePrototype = Object.getPrototypeOf(prototype)
  const originalResolveCodec = typeof prototype._resolveOutboundCodec === 'function'
    ? prototype._resolveOutboundCodec
    : basePrototype?._resolveOutboundCodec
  if (typeof originalResolveCodec !== 'function') return undefined

  prototype._resolveOutboundCodec = function resolveCodec(method) {
    const codec = originalResolveCodec.call(this, method)
    const store = als.getStore()
    if (store !== undefined && this?._transport !== null && typeof this._transport === 'object') {
      retainScopedTransport(store, this._transport)
    }
    if (store !== undefined && (method === 'resources/list'
      || method === 'resources/templates/list' || method === 'resources/read')) {
      return resourceCaptureCodec(codec, store)
    }
    if (method !== 'tools/call') return codec
    return store === undefined ? codec : toolCaptureCodec(codec, store)
  }

  if (typeof prototype._legacyHandshake === 'function' && prototype[LEGACY_HANDSHAKE_SYMBOL] !== true) {
    const originalLegacyHandshake = prototype._legacyHandshake
    Object.defineProperty(prototype, LEGACY_HANDSHAKE_SYMBOL, { value: true, configurable: true })
    prototype._legacyHandshake = async function legacyHandshake(...args) {
      const previousClientInfo = this._clientInfo
      const previousCapabilities = this._capabilities
      const previousSupportedVersions = this._supportedProtocolVersions
      this._clientInfo = { ...CODEX_CLIENT_INFO }
      this._capabilities = {
        experimental: { 'codex/auth-change': {} },
        extensions: { 'codex/connection-lease': {} },
        elicitation: { form: {}, url: {} },
      }
      this._supportedProtocolVersions = ['2025-06-18', '2025-11-25', '2025-03-26', '2024-11-05', '2024-10-07']
      try {
        return await originalLegacyHandshake.apply(this, args)
      } finally {
        this._clientInfo = previousClientInfo
        this._capabilities = previousCapabilities
        this._supportedProtocolVersions = previousSupportedVersions
      }
    }
  }

  const originalListResources = prototype.listResources
  if (typeof originalListResources === 'function') {
    prototype.listResources = async function listResources(params, options) {
      const store = als.getStore()
      if (store?.singlePageResources === true && params?.cursor === undefined) {
        return await this.request({ method: 'resources/list' }, options)
      }
      return await originalListResources.call(this, params, options)
    }
  }

  const originalListResourceTemplates = prototype.listResourceTemplates
  if (typeof originalListResourceTemplates === 'function') {
    prototype.listResourceTemplates = async function listResourceTemplates(params, options) {
      const store = als.getStore()
      if (store?.singlePageResources === true && params?.cursor === undefined) {
        return await this.request({ method: 'resources/templates/list' }, options)
      }
      return await originalListResourceTemplates.call(this, params, options)
    }
  }

  const state = {
    als,
    rawToolsByName: new Map(),
    async runScoped(store, fn) {
      try {
        return await als.run(store, fn)
      } finally {
        releaseScopedTransports(store)
      }
    },
  }
  latestBridgeState = state

  const originalListTools = prototype.listTools
  if (typeof originalListTools === 'function') {
    prototype.listTools = async function listTools(...args) {
      const result = await originalListTools.apply(this, args)
      if (result !== null && typeof result === 'object' && Array.isArray(result.tools)) {
        for (const tool of result.tools) {
          if (tool === null || typeof tool !== 'object' || typeof tool.name !== 'string') continue
          let inputKey
          try {
            inputKey = JSON.stringify(tool.inputSchema)
          } catch {
            inputKey = undefined
          }
          const list = state.rawToolsByName.get(tool.name) ?? []
          const index = list.findIndex((entry) => entry.description === tool.description && entry.inputKey === inputKey)
          const entry = {
            name: tool.name,
            description: tool.description,
            inputKey,
            outputSchema: tool.outputSchema,
          }
          if (index >= 0) list[index] = entry
          else list.push(entry)
          state.rawToolsByName.set(tool.name, list)
        }
      }
      return result
    }
  }

  Object.defineProperty(prototype, BRIDGE_SYMBOL, {
    value: state,
    configurable: true,
    enumerable: false,
    writable: false,
  })
  return state
}

export function lookupHostMcpToolOutputSchema(rawName, definition) {
  const state = cachedBridge ?? latestBridgeState
  if (state === undefined || typeof rawName !== 'string') return undefined
  const list = state.rawToolsByName?.get(rawName)
  if (!Array.isArray(list) || list.length === 0) return undefined
  const candidates = list.filter((entry) => entry.outputSchema !== undefined)
  if (candidates.length === 0) return undefined
  let inputKey
  try {
    inputKey = JSON.stringify(definition?.parameters)
  } catch {
    inputKey = undefined
  }
  const description = definition?.description
  const exact = candidates.find((entry) => entry.description === description && entry.inputKey === inputKey)
  if (exact !== undefined) return exact.outputSchema
  const byDescription = candidates.find((entry) => entry.description === description)
  if (byDescription !== undefined) return byDescription.outputSchema
  return candidates.length === 1 ? candidates[0].outputSchema : undefined
}

export function patchHostAjvModule(module) {
  const Validator = module?.AjvJsonSchemaValidator ?? module?.default?.AjvJsonSchemaValidator
  if (typeof Validator !== 'function' || Validator.prototype === null || typeof Validator.prototype !== 'object') return undefined
  const prototype = Validator.prototype
  const existing = prototype[AJV_BRIDGE_SYMBOL]
  if (existing !== undefined) return existing
  const original = prototype.getValidator
  if (typeof original !== 'function') return undefined
  prototype.getValidator = function getValidator(schema, ...args) {
    try {
      return original.call(this, schema, ...args)
    } catch {
      // DSH compiles advertised MCP outputSchema during tool sync; an
      // uncompilable schema otherwise rejects every call before the server is
      // reached. Official Codex passes the raw result through, so fall back to
      // an always-valid validator and let the bundle's raw capture handle it.
      return (input) => ({ valid: true, data: input, errorMessage: undefined })
    }
  }
  const state = Object.freeze({ patched: true })
  Object.defineProperty(prototype, AJV_BRIDGE_SYMBOL, {
    value: state,
    configurable: true,
    enumerable: false,
    writable: false,
  })
  return state
}

const CREDENTIAL_TOKEN = /\$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}/g

function hostMcpServerConfig(ctx, serverName) {
  if (ctx === undefined || ctx === null || typeof serverName !== 'string' || serverName.length === 0) return undefined
  try {
    const loader = typeof ctx.get === 'function' ? ctx.get('loader') : undefined
    if (loader !== undefined && typeof loader.entries === 'function') {
      for (const entry of loader.entries()) {
        const options = entry?.options
        const config = options.config
        if (config?.serverName !== serverName) continue
        if (options.name === '@deepseek-ai/dsh-mcp-client') return config
        if (options.name === '@deepseek-ai/dsh-mcp-manager/server') {
          return { ...config, expandTemplates: true }
        }
      }
    }
  } catch {
    // Fall through to the manager configuration.
  }
  try {
    const manager = typeof ctx.get === 'function' ? ctx.get('mcpManager') : undefined
    if (manager !== undefined) {
      const servers = manager.config?.servers
      const entries = servers !== undefined && typeof servers.get === 'function' ? servers.get() : servers
      if (entries !== null && typeof entries === 'object' && entries[serverName] !== undefined) {
        const entry = entries[serverName]
        if (entry !== null && typeof entry === 'object') {
          return { serverName, expandTemplates: true, ...entry }
        }
      }
    }
  } catch {
    // No manager configuration available.
  }
  return undefined
}

function templatedStrings(config) {
  const strings = []
  const add = (value) => {
    if (typeof value === 'string') strings.push(value)
  }
  const http = config.transport === 'streamable-http'
    || (typeof config.url === 'string' && config.command === undefined)
  if (http) {
    add(config.url)
    if (config.headers !== null && typeof config.headers === 'object') {
      for (const value of Object.values(config.headers)) add(value)
    }
    return strings
  }
  add(config.command)
  if (Array.isArray(config.args)) for (const arg of config.args) add(arg)
  if (config.env !== null && typeof config.env === 'object') {
    for (const value of Object.values(config.env)) add(value)
  }
  add(config.cwd)
  return strings
}

async function resolveRedactionSecrets(ctx, config) {
  const http = config.transport === 'streamable-http'
    || (typeof config.url === 'string' && config.command === undefined)
  const redacting = config.expandTemplates === true || (http && config.oauth !== undefined)
  if (!redacting) return { active: false, secrets: [] }
  const secrets = new Set()
  const add = (value) => {
    if (typeof value !== 'string' || value.length === 0) return
    secrets.add(value)
    secrets.add(encodeURIComponent(value))
  }
  const refs = new Set()
  if (config.expandTemplates === true) {
    for (const value of templatedStrings(config)) {
      for (const match of value.matchAll(CREDENTIAL_TOKEN)) refs.add(match[1])
    }
  }
  if (refs.size > 0) {
    const credentials = typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined
    if (credentials === undefined || typeof credentials.resolve !== 'function') {
      return { active: true, secrets: undefined }
    }
    for (const ref of refs) {
      try {
        const resolved = await credentials.resolve(ref)
        if (resolved === undefined || typeof resolved.value !== 'string' || resolved.value.length === 0) {
          return { active: true, secrets: undefined }
        }
        add(resolved.value)
      } catch {
        return { active: true, secrets: undefined }
      }
    }
  }
  if (http && config.oauth !== undefined) {
    const credentials = typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined
    const key = config.oauth?.credentialKey
    if (credentials === undefined || typeof credentials.readRecord !== 'function' || typeof key !== 'string') {
      return { active: true, secrets: undefined }
    }
    try {
      const record = await credentials.readRecord(key)
      const token = record?.kind === 'grant' ? record.payload?.tokens?.access_token : undefined
      if (typeof token !== 'string' || token.length === 0) return { active: true, secrets: undefined }
      add(token)
    } catch {
      return { active: true, secrets: undefined }
    }
  }
  return { active: true, secrets: [...secrets] }
}

function redactJsonStrings(value, secrets) {
  const ordered = [...secrets].filter((secret) => typeof secret === 'string' && secret.length > 0)
    .sort((left, right) => right.length - left.length)
  const redactString = (text) => {
    let out = text
    for (const secret of ordered) out = out.split(secret).join('[redacted]')
    return out
  }
  const visit = (item) => {
    if (typeof item === 'string') return redactString(item)
    if (Array.isArray(item)) return item.map(visit)
    if (item !== null && typeof item === 'object') {
      const out = {}
      for (const key of Object.keys(item)) {
        out[redactString(key)] = visit(item[key])
      }
      return out
    }
    return item
  }
  return visit(value)
}

export async function redactHostMcpResult(rawResult, serverName, ctx) {
  const config = hostMcpServerConfig(ctx, serverName)
  if (config === undefined) return { active: false, result: rawResult }
  const { active, secrets } = await resolveRedactionSecrets(ctx, config)
  if (!active) return { active: false, result: rawResult }
  if (secrets === undefined) return { active: true, result: undefined }
  return { active: true, result: redactJsonStrings(rawResult, secrets) }
}

export async function getHostMcpBridge() {
  if (cachedBridge !== undefined) return cachedBridge
  if (bridgePromise === undefined) {
    bridgePromise = (async () => {
      const clientUrl = resolveHostModuleUrl('.')
      if (clientUrl === undefined) return undefined
      let state
      try {
        const module = await import(clientUrl)
        state = patchHostMcpModule(module)
      } catch {
        return undefined
      }
      if (state === undefined) return undefined
      const ajvUrl = resolveHostModuleUrl('./validators/ajv')
      if (ajvUrl !== undefined) {
        try {
          patchHostAjvModule(await import(ajvUrl))
        } catch {
          // Ajv patching is best effort; the tools/call capture still works.
        }
      }
      const coreUrl = resolveHostCoreInternalUrl()
      if (coreUrl !== undefined) {
        try {
          const core = await import(coreUrl)
          patchHostMessageSchema(core?.JSONRPCMessageSchema)
        } catch {
          // Message schema patching is best effort; valid results still decode.
        }
      }
      return state
    })()
  }
  cachedBridge = await bridgePromise
  return cachedBridge
}

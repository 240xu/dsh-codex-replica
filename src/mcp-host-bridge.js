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

const BRIDGE_SYMBOL = Symbol.for('dsh-codex-replica.mcp-host-bridge.v1')

let bridgePromise
let cachedBridge

function packageRootOf(resolvedPath) {
  let current = dirname(resolvedPath)
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = join(current, 'package.json')
    if (existsSync(candidate)) {
      try {
        const pkg = JSON.parse(readFileSync(candidate, 'utf8'))
        if (pkg?.name === '@modelcontextprotocol/client') return current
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

function esmEntryForPackage(root) {
  const fallback = join(root, 'dist', 'index.mjs')
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const entry = pkg?.exports?.['.']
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

export function resolveHostMcpModuleUrl() {
  for (const anchor of hostAnchorCandidates()) {
    try {
      const require = createRequire(anchor)
      const resolved = require.resolve('@modelcontextprotocol/client')
      const root = packageRootOf(resolved)
      const esm = root === undefined ? undefined : esmEntryForPackage(root)
      const target = esm ?? resolved
      return pathToFileURL(realpathSync(target)).href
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
          store.rawResult = result
          return { kind: 'complete', result }
        }
      }
      return Reflect.get(target, property, receiver)
    },
  })
}

export function patchHostMcpModule(module) {
  const Client = module?.Client ?? module?.default?.Client
  if (typeof Client !== 'function' || Client.prototype === null || typeof Client.prototype !== 'object') return undefined
  const prototype = Client.prototype
  const existing = prototype[BRIDGE_SYMBOL]
  if (existing !== undefined) return existing

  const als = new AsyncLocalStorage()
  const basePrototype = Object.getPrototypeOf(prototype)
  const originalResolveCodec = typeof prototype._resolveOutboundCodec === 'function'
    ? prototype._resolveOutboundCodec
    : basePrototype?._resolveOutboundCodec
  if (typeof originalResolveCodec !== 'function') return undefined

  prototype._resolveOutboundCodec = function resolveCodec(method) {
    const codec = originalResolveCodec.call(this, method)
    if (method !== 'tools/call') return codec
    const store = als.getStore()
    return store === undefined ? codec : toolCaptureCodec(codec, store)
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

  const state = Object.freeze({ als })
  Object.defineProperty(prototype, BRIDGE_SYMBOL, {
    value: state,
    configurable: true,
    enumerable: false,
    writable: false,
  })
  return state
}

export async function getHostMcpBridge() {
  if (cachedBridge !== undefined) return cachedBridge
  if (bridgePromise === undefined) {
    bridgePromise = (async () => {
      const url = resolveHostMcpModuleUrl()
      if (url === undefined) return undefined
      try {
        const module = await import(url)
        return patchHostMcpModule(module)
      } catch {
        return undefined
      }
    })()
  }
  cachedBridge = await bridgePromise
  return cachedBridge
}

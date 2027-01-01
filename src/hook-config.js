// Minimal TOML reader and plugin helpers for Codex-compatible hook discovery.
//
// The replica intentionally stays dependency-free, so this module implements
// only the TOML subset Codex uses for hook declarations, managed hook
// requirements, and plugin enablement:
//   - `[[hooks.<Event>]]` matcher groups and `[[hooks.<Event>.hooks]]` handlers
//   - inline arrays/tables (`hooks = [{...}]`)
//   - `[hooks]` `managed_dir` / `windows_managed_dir`
//   - top-level `allow_managed_hooks_only`
//   - `[plugins."<id>"] enabled = true|false`
// It also implements Codex's plugin bundle content fingerprint and legacy
// `.hook-trust` baseline path.

import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

function stripComment(line) {
  let quote = null
  let escaped = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quote !== null) {
      if (escaped) escaped = false
      else if (char === '\\' && quote === '"') escaped = true
      else if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '#') return line.slice(0, index)
  }
  return line
}

function quoteState(text) {
  let quote = null
  let escaped = false
  let square = 0
  let curly = 0
  for (const char of text) {
    if (quote !== null) {
      if (escaped) escaped = false
      else if (char === '\\' && quote === '"') escaped = true
      else if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") { quote = char; continue }
    if (char === '[') square += 1
    else if (char === ']') square -= 1
    else if (char === '{') curly += 1
    else if (char === '}') curly -= 1
  }
  return { quote, depth: square + curly }
}

function splitTopLevel(text, separator = ',') {
  const parts = []
  let current = ''
  let quote = null
  let escaped = false
  let square = 0
  let curly = 0
  for (const char of text) {
    if (quote !== null) {
      current += char
      if (escaped) escaped = false
      else if (char === '\\' && quote === '"') escaped = true
      else if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current += char
      continue
    }
    if (char === '[') square += 1
    else if (char === ']') square -= 1
    else if (char === '{') curly += 1
    else if (char === '}') curly -= 1
    if (char === separator && square === 0 && curly === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += char
  }
  if (quote !== null || square !== 0 || curly !== 0) return undefined
  parts.push(current)
  return parts
}

const UNSAFE_TOML_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isUnsafeTomlKey(key) {
  return typeof key === 'string' && UNSAFE_TOML_KEYS.has(key)
}

function parseKey(raw) {
  const text = String(raw ?? '').trim()
  if (text.length === 0) return undefined
  if (text.startsWith('"') && text.endsWith('"')) {
    try {
      const parsed = JSON.parse(text)
      return typeof parsed === 'string' && !isUnsafeTomlKey(parsed) ? parsed : undefined
    } catch {
      return undefined
    }
  }
  if (text.startsWith("'") && text.endsWith("'")) {
    const value = text.slice(1, -1)
    return isUnsafeTomlKey(value) ? undefined : value
  }
  return isUnsafeTomlKey(text) ? undefined : text
}

function parsePath(raw) {
  const parts = []
  let current = ''
  let quote = null
  let escaped = false
  for (const char of String(raw ?? '')) {
    if (quote !== null) {
      current += char
      if (escaped) escaped = false
      else if (char === '\\' && quote === '"') escaped = true
      else if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") { quote = char; current += char; continue }
    if (char === '.') {
      const key = parseKey(current)
      if (key === undefined) return undefined
      parts.push(key)
      current = ''
      continue
    }
    current += char
  }
  if (quote !== null) return undefined
  const key = parseKey(current)
  if (key === undefined) return undefined
  parts.push(key)
  if (parts.some(isUnsafeTomlKey)) return undefined
  return parts
}

function parseValue(raw) {
  const text = String(raw ?? '').trim()
  if (text.length === 0) return { ok: false }
  if (text === 'true') return { ok: true, value: true }
  if (text === 'false') return { ok: true, value: false }
  if (text.startsWith('"') && text.endsWith('"')) {
    try {
      const parsed = JSON.parse(text)
      return typeof parsed === 'string' ? { ok: true, value: parsed } : { ok: false }
    } catch {
      return { ok: false }
    }
  }
  if (text.startsWith("'") && text.endsWith("'")) return { ok: true, value: text.slice(1, -1) }
  if (/^[+-]?(?:\d+\.\d+|\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    const number = Number(text)
    return Number.isFinite(number) ? { ok: true, value: number } : { ok: false }
  }
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1)
    if (inner.trim().length === 0) return { ok: true, value: [] }
    const parts = splitTopLevel(inner)
    if (parts === undefined) return { ok: false }
    const value = []
    for (const part of parts) {
      if (part.trim().length === 0) continue
      const parsed = parseValue(part)
      if (!parsed.ok) return { ok: false }
      value.push(parsed.value)
    }
    return { ok: true, value }
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const inner = text.slice(1, -1)
    const object = {}
    if (inner.trim().length === 0) return { ok: true, value: object }
    const parts = splitTopLevel(inner)
    if (parts === undefined) return { ok: false }
    for (const part of parts) {
      if (part.trim().length === 0) continue
      const assignment = parseAssignmentText(part)
      if (assignment === undefined) return { ok: false }
      const key = parseKey(assignment.key)
      if (key === undefined) return { ok: false }
      const parsed = parseValue(assignment.value)
      if (!parsed.ok) return { ok: false }
      object[key] = parsed.value
    }
    return { ok: true, value: object }
  }
  return { ok: false }
}

function parseAssignmentText(text) {
  let quote = null
  let escaped = false
  let square = 0
  let curly = 0
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quote !== null) {
      if (escaped) escaped = false
      else if (char === '\\' && quote === '"') escaped = true
      else if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") { quote = char; continue }
    if (char === '[') square += 1
    else if (char === ']') square -= 1
    else if (char === '{') curly += 1
    else if (char === '}') curly -= 1
    if (char === '=' && square === 0 && curly === 0) {
      return { key: text.slice(0, index).trim(), value: text.slice(index + 1).trim() }
    }
  }
  return undefined
}

function parentFor(root, segments) {
  let node = root
  for (const segment of segments) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return undefined
    if (node[segment] === undefined) node[segment] = {}
    let next = node[segment]
    if (Array.isArray(next)) {
      if (next.length === 0) return undefined
      next = next[next.length - 1]
    }
    if (next === null || typeof next !== 'object') return undefined
    node = next
  }
  return node
}

function ensureArrayTable(root, path) {
  if (path.length === 0) return undefined
  const parent = parentFor(root, path.slice(0, -1))
  if (parent === undefined) return undefined
  const key = path[path.length - 1]
  if (parent[key] === undefined) parent[key] = []
  if (!Array.isArray(parent[key])) return undefined
  const entry = {}
  parent[key].push(entry)
  return entry
}

function ensureTable(root, path) {
  if (path.length === 0) return root
  const parent = parentFor(root, path.slice(0, -1))
  if (parent === undefined) return undefined
  const key = path[path.length - 1]
  if (parent[key] === undefined) parent[key] = {}
  let target = parent[key]
  if (Array.isArray(target)) target = target[target.length - 1]
  if (target === null || typeof target !== 'object' || Array.isArray(target)) return undefined
  return target
}

/**
 * Parse the hooks/plugin/managed subset of a TOML document. Unknown sections
 * and assignments are ignored; malformed hook tables are reported via
 * `hookEvents: null` so the caller can skip the layer like Codex does.
 */
export function parseHooksTomlDocument(text) {
  const result = {
    hookEvents: null,
    hookEventsValid: true,
    plugins: {},
    mcpServers: {},
    allowManagedHooksOnly: false,
    managedDir: undefined,
    windowsManagedDir: undefined,
  }
  const root = {}
  let target = root
  let targetKind = 'root'
  let targetPlugin = null
  let targetMcpServer = null
  let hookTable = null
  const lines = String(text ?? '').split('\n')
  let pending = ''
  const flushAssignment = (rawLine) => {
    const line = rawLine.trim()
    if (line.length === 0) return
    const assignment = parseAssignmentText(line)
    if (assignment === undefined) return
    const parsed = parseValue(assignment.value)
    if (!parsed.ok) {
      if (targetKind === 'hook-group' || targetKind === 'hook-handler' || targetKind === 'hooks') {
        result.hookEventsValid = false
      }
      return
    }
    const key = parseKey(assignment.key)
    if (key === undefined) return
    if (targetKind === 'hooks' && (key === 'managed_dir' || key === 'windows_managed_dir')) {
      if (typeof parsed.value === 'string') {
        if (key === 'managed_dir') result.managedDir = parsed.value
        else result.windowsManagedDir = parsed.value
      }
      return
    }
    if (targetKind === 'root' && key === 'allow_managed_hooks_only') {
      if (typeof parsed.value === 'boolean') result.allowManagedHooksOnly = parsed.value
      return
    }
    if (targetKind === 'plugin' && targetPlugin !== null && key === 'enabled') {
      if (typeof parsed.value === 'boolean') result.plugins[targetPlugin] = { enabled: parsed.value }
      return
    }
    if (targetKind === 'mcp-server' && targetMcpServer !== null) {
      if (target === null || typeof target !== 'object') return
      if (key === 'command' && typeof parsed.value === 'string') target.command = parsed.value
      else if (key === 'cwd' && typeof parsed.value === 'string') target.cwd = parsed.value
      else if (key === 'enabled' && typeof parsed.value === 'boolean') target.enabled = parsed.value
      else if (key === 'args' && Array.isArray(parsed.value)) {
        if (parsed.value.every((entry) => typeof entry === 'string')) target.args = parsed.value
      } else if (key === 'env' && parsed.value !== null && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) {
        const env = {}
        for (const [envKey, envValue] of Object.entries(parsed.value)) {
          if (!isUnsafeTomlKey(envKey) && typeof envValue === 'string') env[envKey] = envValue
        }
        target.env = { ...(target.env ?? {}), ...env }
      }
      return
    }
    if (targetKind === 'mcp-env' && targetMcpServer !== null) {
      if (target === null || typeof target !== 'object' || typeof parsed.value !== 'string') return
      target[key] = parsed.value
      return
    }
    if (targetKind === 'hook-group' || targetKind === 'hook-handler' || targetKind === 'hooks') {
      if (target === null || typeof target !== 'object') return
      target[key] = parsed.value
    }
  }
  for (const rawLine of lines) {
    const noComment = stripComment(rawLine)
    if (pending.length === 0) {
      const trimmed = noComment.trim()
      if (trimmed.length === 0) continue
      const header = /^(\[\[?)(.+?)(\]\]?)$/.exec(trimmed)
      if (header !== null && header[1].length === header[3].length) {
        const isArray = header[1] === '[['
        const path = parsePath(header[2])
        if (path === undefined) { target = null; targetKind = 'unknown'; continue }
        if (isArray && path[0] === 'hooks' && path.length >= 2) {
          if (path.length === 2) {
            const group = ensureArrayTable(root, ['hooks', path[1]])
            if (group === undefined) { target = null; targetKind = 'unknown'; hookTable = null }
            else {
              if (root.hooks === undefined) root.hooks = {}
              target = group
              targetKind = 'hook-group'
              hookTable = root.hooks
            }
            continue
          }
          if (path.length === 3 && path[2] === 'hooks') {
            const parent = parentFor(root, ['hooks', path[1]])
            if (parent === undefined) { target = null; targetKind = 'unknown' }
            else {
              if (!Array.isArray(parent.hooks)) parent.hooks = []
              const handler = {}
              parent.hooks.push(handler)
              target = handler
              targetKind = 'hook-handler'
              hookTable = root.hooks
            }
            continue
          }
        }
        if (!isArray && path.length === 1 && path[0] === 'hooks') {
          if (root.hooks === undefined) root.hooks = {}
          target = root.hooks
          targetKind = 'hooks'
          hookTable = root.hooks
          continue
        }
        if (!isArray && path[0] === 'plugins' && path.length === 2) {
          if (root.plugins === undefined) root.plugins = {}
          const plugin = {}
          root.plugins[path[1]] = plugin
          target = plugin
          targetKind = 'plugin'
          targetPlugin = path[1]
          continue
        }
        if (!isArray && path[0] === 'mcp_servers' && path.length === 2) {
          if (root.mcpServers === undefined) root.mcpServers = {}
          const server = root.mcpServers[path[1]] ?? {}
          root.mcpServers[path[1]] = server
          target = server
          targetKind = 'mcp-server'
          targetMcpServer = path[1]
          continue
        }
        if (!isArray && path[0] === 'mcp_servers' && path.length === 3 && path[2] === 'env') {
          if (root.mcpServers === undefined) root.mcpServers = {}
          const server = root.mcpServers[path[1]] ?? {}
          root.mcpServers[path[1]] = server
          if (server.env === undefined) server.env = {}
          target = server.env
          targetKind = 'mcp-env'
          targetMcpServer = path[1]
          continue
        }
        if (!isArray && path[0] === 'hooks' && path[1] === 'state') {
          target = null
          targetKind = 'unknown'
          continue
        }
        target = null
        targetKind = 'unknown'
        continue
      }
    }
    const candidate = pending.length === 0 ? noComment : `${pending}\n${noComment}`
    const state = quoteState(candidate)
    if (state.quote !== null || state.depth > 0) {
      pending = candidate
      continue
    }
    pending = ''
    flushAssignment(candidate)
  }
  if (pending.length > 0) {
    const state = quoteState(pending)
    if (state.quote === null && state.depth === 0) flushAssignment(pending)
    else if (targetKind === 'hook-group' || targetKind === 'hook-handler' || targetKind === 'hooks') {
      result.hookEventsValid = false
    }
  }
  if (root.hooks !== undefined && result.hookEventsValid) result.hookEvents = root.hooks
  if (result.managedDir === undefined && root.hooks && typeof root.hooks.managed_dir === 'string') {
    result.managedDir = root.hooks.managed_dir
  }
  if (result.windowsManagedDir === undefined && root.hooks && typeof root.hooks.windows_managed_dir === 'string') {
    result.windowsManagedDir = root.hooks.windows_managed_dir
  }
  if (root.mcpServers !== undefined) {
    for (const [name, server] of Object.entries(root.mcpServers)) {
      if (server !== null && typeof server === 'object' && typeof server.command === 'string') {
        result.mcpServers[name] = server
      }
    }
  }
  return result
}

/**
 * Official Codex plugin bundle content fingerprint
 * (`hooks/src/engine/plugin_fingerprint.rs`).
 */
export function pluginContentHash(root) {
  if (!existsSync(root)) throw new Error('plugin root does not exist')
  const rootStats = lstatSync(root)
  if (!rootStats.isDirectory()) throw new Error('plugin root is not a directory')
  const hash = createHash('sha256')
  hash.update('codex-plugin-bundle-v1')
  const skipped = (name) => name === '__pycache__' || name === '.venv'
    || name.endsWith('.pyc') || name.endsWith('.egg-info')
  const u64 = (value) => {
    const buffer = Buffer.alloc(8)
    buffer.writeBigUInt64LE(BigInt(value))
    return buffer
  }
  const pending = [root]
  while (pending.length > 0) {
    const path = pending.pop()
    const rel = relative(root, path)
    const baseName = rel.length === 0 ? '' : rel.split('/').at(-1)
    if (baseName.length > 0 && skipped(baseName)) continue
    const relBytes = Buffer.from(rel, 'utf8')
    hash.update(u64(relBytes.length))
    hash.update(relBytes)
    const stats = lstatSync(path)
    if (stats.isDirectory()) {
      hash.update('directory')
      const entries = readdirSync(path).sort()
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        pending.push(join(path, entries[index]))
      }
    } else if (stats.isFile()) {
      hash.update('file')
      hash.update(u64(stats.size))
      const contents = readFileSync(path)
      if (contents.length !== stats.size) throw new Error('plugin file changed while fingerprinting')
      hash.update(contents)
    } else {
      throw new Error(`unsupported plugin entry type: ${path}`)
    }
  }
  return `sha256:${hash.digest('hex')}`
}

/** Legacy plugin content trust baseline path used by official Codex. */
export function legacyPluginTrustPath(userConfigPath, pluginId) {
  const configPath = String(userConfigPath)
  const id = String(pluginId)
  const hash = createHash('sha256')
  const configBytes = Buffer.from(configPath, 'utf8')
  const idBytes = Buffer.from(id, 'utf8')
  const u64 = (value) => {
    const buffer = Buffer.alloc(8)
    buffer.writeBigUInt64LE(BigInt(value))
    return buffer
  }
  hash.update(u64(configBytes.length))
  hash.update(configBytes)
  hash.update(u64(idBytes.length))
  hash.update(idBytes)
  return join(dirname(configPath), '.hook-trust', hash.digest('hex'))
}

/** Read/create the legacy plugin content hash baseline (mirrors migrate_legacy_trust). */
export function migrateLegacyPluginTrust(path, currentHash) {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const directory = dirname(path)
  mkdirSync(directory, { recursive: true })
  try {
    writeFileSync(path, currentHash, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    return currentHash
  } catch (error) {
    if (error?.code === 'EEXIST') return readFileSync(path, 'utf8')
    throw error
  }
}

/**
 * Select the active plugin version from a plugin cache directory. Mirrors
 * `src/skills-discovery.js` so hook discovery and skills discovery agree on
 * semver ordering and the `local` preference.
 */
function comparePluginVersionBytes(left, right) {
  return Buffer.compare(Buffer.from(String(left), 'utf8'), Buffer.from(String(right), 'utf8'))
}

function parsePluginSemver(version) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(version)
  if (match === null) return undefined
  const prerelease = match[4] === undefined ? undefined : match[4].split('.')
  if (prerelease !== undefined) {
    for (const identifier of prerelease) {
      if (identifier.length === 0) return undefined
      if (/^\d+$/.test(identifier) && identifier.length > 1 && identifier.startsWith('0')) return undefined
    }
  }
  return {
    parts: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease,
  }
}

function comparePluginPrerelease(left, right) {
  if (left === undefined && right === undefined) return 0
  if (left === undefined) return 1
  if (right === undefined) return -1
  const length = Math.max(left.length, right.length)
  for (let i = 0; i < length; i += 1) {
    if (left[i] === undefined) return -1
    if (right[i] === undefined) return 1
    if (left[i] === right[i]) continue
    const leftNumeric = /^\d+$/.test(left[i])
    const rightNumeric = /^\d+$/.test(right[i])
    if (leftNumeric && rightNumeric) return Number(left[i]) - Number(right[i])
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1
    const cmp = comparePluginVersionBytes(left[i], right[i])
    if (cmp !== 0) return cmp
  }
  return 0
}

function comparePluginVersions(left, right) {
  const leftParsed = parsePluginSemver(left)
  const rightParsed = parsePluginSemver(right)
  if (leftParsed === undefined || rightParsed === undefined) return comparePluginVersionBytes(left, right)
  for (let i = 0; i < 3; i += 1) {
    if (leftParsed.parts[i] !== rightParsed.parts[i]) return leftParsed.parts[i] - rightParsed.parts[i]
  }
  return comparePluginPrerelease(leftParsed.prerelease, rightParsed.prerelease)
}

function activePluginVersion(pluginBaseDir) {
  let entries
  try {
    entries = readdirSync(pluginBaseDir, { withFileTypes: true })
  } catch {
    return undefined
  }
  const versions = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => name.length > 0 && name !== '.' && name !== '..'
      && /^[0-9A-Za-z._+-]+$/.test(name))
    .sort(comparePluginVersions)
  if (versions.length === 0) return undefined
  if (versions.includes('local')) return 'local'
  return versions[versions.length - 1]
}

/**
 * Discover Codex plugin hook sources from `$CODEX_HOME/plugins/cache`.
 * Only plugins enabled in the user config are returned, matching Codex's
 * enabled-plugin selection; DSH has no Codex plugin loader of its own.
 */
export function discoverPluginHookSources(codexHome, enabledPlugins, options = {}) {
  const sources = []
  const cacheRoot = options.pluginCacheDir ?? join(codexHome, 'plugins', 'cache')
  if (!existsSync(cacheRoot)) return sources
  let marketplaces = []
  try {
    marketplaces = readdirSync(cacheRoot).sort()
  } catch {
    return sources
  }
  for (const marketplace of marketplaces) {
    const marketplaceDir = join(cacheRoot, marketplace)
    let plugins = []
    try {
      if (!lstatSync(marketplaceDir).isDirectory()) continue
      plugins = readdirSync(marketplaceDir).sort()
    } catch {
      continue
    }
    for (const pluginName of plugins) {
      const pluginId = `${pluginName}@${marketplace}`
      const pluginConfig = enabledPlugins[pluginId]
      if (pluginConfig === undefined || pluginConfig.enabled !== true) continue
      const nameDir = join(marketplaceDir, pluginName)
      let versions = []
      try {
        if (!lstatSync(nameDir).isDirectory()) continue
        const activeVersion = activePluginVersion(nameDir)
        versions = activeVersion === undefined ? [] : [activeVersion]
      } catch {
        continue
      }
      for (const version of versions) {
        const root = join(nameDir, version)
        let manifestPath = join(root, '.codex-plugin', 'plugin.json')
        if (!existsSync(manifestPath)) manifestPath = join(root, 'plugin.json')
        if (!existsSync(manifestPath)) continue
        let manifest
        try {
          manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
        } catch {
          continue
        }
        if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) continue
        if (manifest.name !== pluginName) continue
        let hooks = manifest.hooks
        let hooksPath
        let sourceRelativePath
        if (hooks === undefined && manifest.extensions?.['com.openai']?.hooks !== undefined) {
          hooks = manifest.extensions['com.openai'].hooks
        }
        if (typeof hooks === 'string') {
          const resolved = join(root, hooks.replace(/^\.\//, ''))
          hooksPath = resolved
          sourceRelativePath = hooks.replace(/^\.\//, '')
          if (!existsSync(hooksPath)) continue
          try {
            const parsed = JSON.parse(readFileSync(hooksPath, 'utf8'))
            hooks = parsed?.hooks
          } catch {
            continue
          }
        } else if (hooks !== null && typeof hooks === 'object' && !Array.isArray(hooks)) {
          hooksPath = manifestPath
          sourceRelativePath = 'plugin.json#hooks[0]'
          hooks = hooks.hooks ?? hooks
        } else {
          continue
        }
        if (hooks === null || typeof hooks !== 'object' || Array.isArray(hooks)) continue
        const pluginDataRoot = options.pluginDataRoots?.[pluginId]
          ?? join(codexHome, 'plugins', 'data', `${pluginName}-${marketplace}`)
        sources.push({
          pluginId,
          pluginRoot: root,
          pluginDataRoot,
          sourcePath: hooksPath,
          sourceRelativePath,
          hooks,
          env: {
            PLUGIN_ROOT: root,
            CLAUDE_PLUGIN_ROOT: root,
            PLUGIN_DATA: pluginDataRoot,
            CLAUDE_PLUGIN_DATA: pluginDataRoot,
          },
        })
      }
    }
  }
  return sources
}

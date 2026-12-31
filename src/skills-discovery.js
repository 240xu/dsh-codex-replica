// Official Codex 0.179.0 host-skill discovery, ordering, policy, and DSH merge.
//
// Root discovery mirrors codex-rs/ext/skills: project .codex/skills layers
// (cwd -> project root), user roots, the system cache root, admin root, and
// repository .agents/skills roots (project root -> cwd). Skills are parsed from
// SKILL.md YAML frontmatter, metadata policy comes from agents/openai.yaml,
// and duplicate canonical SKILL.md paths are removed in root-discovery order.
// Prompt ordering follows CORE_COMPATIBLE: System, Admin, Repo, User; then
// name; then canonical SKILL.md path. Root aliases are allocated in root
// discovery order, matching the official skills instructions output.

import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  isYamlScalar,
  parseYamlDocument,
  parseYamlValue,
  scalarBoolean,
  scalarText,
  yamlTrim,
} from './skills-yaml.js'
import { hostReadLocator, isReservedHostReadName } from './skills-host-hash.js'

const SKILL_FILE = 'SKILL.md'
const METADATA_DIR = 'agents'
const METADATA_FILE = 'openai.yaml'
const MAX_SCAN_DEPTH = 6
const MAX_DIRECTORIES = 2000
const MAX_ENTRIES = 20000
const MAX_NAME_CHARS = 64

const SCOPE_RANK = Object.freeze({
  System: 0,
  Admin: 1,
  Repo: 2,
  User: 3,
})

const DSH_SOURCE_RANKS = Object.freeze({
  'project-dsh': 100,
  'project-agents': 200,
  custom: 300,
  'user-dsh': 400,
  'user-agents': 500,
  bundled: 600,
})

export const PACKAGE_GUIDANCE = '- Package entries: Entries marked `(package: <name>)` have no local `SKILL.md` path; call `skills.read` with that package before acting. Use `skills.list` if you need the package list.'

const UNSAFE_TOML_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const PROMPT_ENTITY_NAMES = Object.freeze({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })

function isUnsafeTomlKey(key) {
  return typeof key === 'string' && UNSAFE_TOML_KEYS.has(key)
}

function emptyRecord() {
  return Object.create(null)
}

function headerHasUnsafeKey(parts) {
  return Array.isArray(parts) && parts.some(isUnsafeTomlKey)
}

export function escapePromptText(value) {
  return String(value ?? '').replace(/[&<>`\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) => {
    if (char === '&') return '&amp;'
    if (char === '<') return '&lt;'
    if (char === '>') return '&gt;'
    return `&#${char.codePointAt(0)};`
  })
}

export function unescapePromptText(value) {
  const text = String(value ?? '')
  if (!text.includes('&')) return text
  return text.replace(/&(?:#x([0-9a-fA-F]+)|#([0-9]+)|(amp|lt|gt|quot|apos));/g, (match, hex, decimal, name) => {
    if (name !== undefined) return PROMPT_ENTITY_NAMES[name]
    const codePoint = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(decimal, 10)
    if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff
      || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return match
    return String.fromCodePoint(codePoint)
  })
}

function compareAllocationItems(left, right) {
  const kindLeft = left.kind === 'service' ? 0 : 1
  const kindRight = right.kind === 'service' ? 0 : 1
  if (kindLeft !== kindRight) return kindLeft - kindRight
  const byName = compareBytes(left.rawName, right.rawName)
  if (byName !== 0) return byName
  const byLocator = compareBytes(left.hostLocator ?? '', right.hostLocator ?? '')
  if (byLocator !== 0) return byLocator
  const bySortKey = compareBytes(left.sortKey ?? '', right.sortKey ?? '')
  if (bySortKey !== 0) return bySortKey
  return left.index - right.index
}

// Allocate deterministic, collision-free handles for skills.list, skills.read and
// the prompt catalog. Service handles keep their package name unless they collide
// with another service; host handles keep their name/locator unless they collide
// with services or another host. Both the canonical handle and its escaped
// prompt display are kept disjoint across entries so a literal entity name can
// never shadow another skill's prompt handle.
export function allocateSkillHandles(entries) {
  const items = (Array.isArray(entries) ? entries : []).map((entry, index) => ({
    entry,
    index,
    kind: entry.kind === 'host' ? 'host' : 'service',
    rawName: String(entry.rawName ?? ''),
    hostLocator: typeof entry.hostLocator === 'string' ? entry.hostLocator : undefined,
    sortKey: typeof entry.sortKey === 'string' ? entry.sortKey : '',
  }))
  const nameCounts = new Map()
  for (const item of items) nameCounts.set(item.rawName, (nameCounts.get(item.rawName) ?? 0) + 1)
  for (const item of items) {
    if (item.kind === 'host') {
      const qualified = (nameCounts.get(item.rawName) ?? 0) > 1 || isReservedHostReadName(item.rawName)
      item.base = qualified ? (item.hostLocator ?? item.rawName) : item.rawName
    } else {
      item.base = item.rawName
    }
  }
  const baseCounts = new Map()
  for (const item of items) baseCounts.set(item.base, (baseCounts.get(item.base) ?? 0) + 1)
  const ordered = [...items].sort(compareAllocationItems)
  const ownerByBase = new Map()
  for (const item of ordered) {
    if (!ownerByBase.has(item.base)) ownerByBase.set(item.base, item)
  }
  const otherBaseCount = (item, value) => (baseCounts.get(value) ?? 0) - (value === item.base ? 1 : 0)
  const used = new Set()
  const handles = new Map()
  for (const item of ordered) {
    const displayBase = escapePromptText(item.base)
    const canKeepBase = ownerByBase.get(item.base) === item
      && (displayBase === item.base || otherBaseCount(item, displayBase) === 0)
    let chosen
    for (let n = canKeepBase ? 0 : 1; ; n += 1) {
      if (n > 100000) throw new Error('failed to allocate unique skill handle')
      let candidate
      if (n === 0) candidate = item.base
      else if (item.kind === 'host') candidate = `${'host:'.repeat(n)}${item.hostLocator ?? item.rawName}`
      else candidate = `${'pkg:'.repeat(n)}${item.rawName}`
      const display = escapePromptText(candidate)
      if (used.has(candidate) || used.has(display)) continue
      if (candidate !== item.base && otherBaseCount(item, candidate) > 0) continue
      if (display !== item.base && otherBaseCount(item, display) > 0) continue
      chosen = candidate
      break
    }
    used.add(chosen)
    used.add(escapePromptText(chosen))
    handles.set(item.entry.key, chosen)
  }
  return handles
}

export function sanitizeSingleLine(raw) {
  return String(raw ?? '').split(/\p{White_Space}+/u).filter(Boolean).join(' ')
}

function rustLines(text) {
  if (text === '') return []
  const lines = String(text).split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
}

function extractFrontmatter(contents) {
  const lines = rustLines(contents)
  if (lines.length === 0) return undefined
  if (yamlTrim(lines[0]) !== '---') return undefined
  const frontmatterLines = []
  let foundClosing = false
  for (let i = 1; i < lines.length; i += 1) {
    if (yamlTrim(lines[i]) === '---') {
      foundClosing = true
      break
    }
    frontmatterLines.push(lines[i])
  }
  if (!foundClosing || frontmatterLines.length === 0) return undefined
  return frontmatterLines.join('\n')
}

function repairFrontmatterScalarFields(frontmatter) {
  let changed = false
  let blockScalarIndent
  const repairedLines = []
  for (const line of rustLines(frontmatter)) {
    const indent = line.match(/^ */)[0].length
    if (blockScalarIndent !== undefined) {
      if (line.trim() === '' || indent > blockScalarIndent) {
        repairedLines.push(line)
        continue
      }
      blockScalarIndent = undefined
    }
    const colon = line.indexOf(':')
    if (colon === -1) {
      repairedLines.push(line)
      continue
    }
    const key = line.slice(0, colon)
    const value = line.slice(colon + 1)
    if (key.trim() === '') {
      repairedLines.push(line)
      continue
    }
    if (value.length > 0 && !/^\s/u.test(value)) {
      repairedLines.push(line)
      continue
    }
    const trimmedStart = value.trimStart()
    const leadingWhitespace = value.slice(0, value.length - trimmedStart.length)
    let scalar = trimmedStart
    let comment = ''
    for (let i = 0; i < trimmedStart.length; i += 1) {
      if (trimmedStart[i] === '#'
        && (i === 0 || /\p{White_Space}/u.test(trimmedStart[i - 1]))) {
        const commentStart = trimmedStart.slice(0, i).trimEnd().length
        scalar = trimmedStart.slice(0, commentStart)
        comment = trimmedStart.slice(commentStart)
        break
      }
    }
    scalar = scalar.trimEnd()
    if (scalar.length === 0) {
      repairedLines.push(line)
      continue
    }
    const firstChar = scalar[0]
    if (firstChar === '|' || firstChar === '>') {
      blockScalarIndent = indent
      repairedLines.push(line)
      continue
    }
    if (firstChar === "'" || firstChar === '"') {
      repairedLines.push(line)
      continue
    }
    let hasColonSeparator = false
    for (let i = 0; i < scalar.length; i += 1) {
      if (scalar[i] === ':' && i + 1 < scalar.length && /\p{White_Space}/u.test(scalar[i + 1])) {
        hasColonSeparator = true
        break
      }
    }
    let invalidFlowLikeScalar = false
    if (['[', '{', '@', '`'].includes(firstChar)) {
      try {
        parseYamlValue(scalar)
      } catch {
        invalidFlowLikeScalar = true
      }
    }
    if (!hasColonSeparator && !invalidFlowLikeScalar) {
      repairedLines.push(line)
      continue
    }
    const quotedScalar = `'${scalar.replaceAll("'", "''")}'`
    repairedLines.push(`${key}:${leadingWhitespace}${quotedScalar}${comment}`)
    changed = true
  }
  return changed ? repairedLines.join('\n') : undefined
}

function parseFrontmatterDocument(frontmatter) {
  const parsed = parseYamlDocument(frontmatter)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || isYamlScalar(parsed)) {
    throw new Error('frontmatter must be a YAML mapping')
  }
  const own = (key) => Object.hasOwn(parsed, key)
  const stringField = (key) => {
    if (!own(key)) return undefined
    const value = parsed[key]
    if (!isYamlScalar(value)) throw new Error(`frontmatter field ${key} must be a scalar`)
    if (value.kind === 'null') return undefined
    return scalarText(value)
  }
  const name = stringField('name')
  const description = stringField('description')
  let shortDescription
  if (own('metadata')) {
    const metadata = parsed.metadata
    if (metadata !== undefined && !isPlainMapping(metadata)) {
      throw new Error('frontmatter metadata must be a mapping')
    }
    if (isPlainMapping(metadata) && Object.hasOwn(metadata, 'short-description')) {
      const value = metadata['short-description']
      if (!isYamlScalar(value)) throw new Error('metadata.short-description must be a scalar')
      shortDescription = value.kind === 'null' ? undefined : scalarText(value)
    }
  }
  return {
    name: name === undefined ? undefined : sanitizeSingleLine(name),
    description: description === undefined ? undefined : sanitizeSingleLine(description),
    shortDescription: shortDescription === undefined ? undefined : sanitizeSingleLine(shortDescription),
  }
}

function parseFrontmatterYaml(frontmatter) {
  try {
    return parseFrontmatterDocument(frontmatter)
  } catch (originalError) {
    const repaired = repairFrontmatterScalarFields(frontmatter)
    if (repaired === undefined) throw originalError
    try {
      return parseFrontmatterDocument(repaired)
    } catch {
      throw originalError
    }
  }
}

export function parseSkillFrontmatter(contents, defaultName) {
  const frontmatter = extractFrontmatter(contents)
  if (frontmatter === undefined) return undefined
  let parsed
  try {
    parsed = parseFrontmatterYaml(frontmatter)
  } catch {
    return undefined
  }
  const name = parsed.name && parsed.name.length > 0
    ? parsed.name
    : sanitizeSingleLine(defaultName) || 'skill'
  if ([...name].length > MAX_NAME_CHARS) return undefined
  const description = parsed.description ?? ''
  if (description.length === 0) return undefined
  return { name, description, shortDescription: parsed.shortDescription }
}

function isPlainMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !isYamlScalar(value)
}

function parseMetadataPolicy(contents) {
  let parsed
  try {
    parsed = parseYamlDocument(contents)
  } catch {
    return { valid: false }
  }
  if (!isPlainMapping(parsed)) return { valid: false }
  let allowImplicitInvocation
  let products = []
  for (const key of ['interface', 'dependencies', 'policy']) {
    if (!Object.hasOwn(parsed, key)) continue
    const value = parsed[key]
    if (value === null || (isYamlScalar(value) && value.kind === 'null')) continue
    if (!isPlainMapping(value)) return { valid: false }
  }
  if (Object.hasOwn(parsed, 'policy')) {
    const policy = parsed.policy
    if (policy !== null && !(isYamlScalar(policy) && policy.kind === 'null') && isPlainMapping(policy)) {
      if (Object.hasOwn(policy, 'allow_implicit_invocation')) {
        const result = scalarBoolean(policy.allow_implicit_invocation)
        if (!result.ok) return { valid: false }
        if (result.value !== null) allowImplicitInvocation = result.value
      }
      if (Object.hasOwn(policy, 'products')) {
        const rawProducts = policy.products
        if (!Array.isArray(rawProducts)) return { valid: false }
        for (const product of rawProducts) {
          if (!isYamlScalar(product) || product.kind !== 'string') return { valid: false }
          const normalized = scalarText(product).toLowerCase()
          if (!['codex', 'chatgpt', 'atlas'].includes(normalized)) return { valid: false }
          products.push(normalized)
        }
      }
    }
  }
  return { valid: true, allowImplicitInvocation, products }
}

function loadSkillPolicy(skillPath) {
  const metadataPath = join(dirname(skillPath), METADATA_DIR, METADATA_FILE)
  try {
    const info = statSync(metadataPath)
    if (!info.isFile()) return { hidden: false, productAllowed: true }
    const contents = readFileSync(metadataPath, 'utf8')
    const parsed = parseMetadataPolicy(contents)
    if (!parsed.valid) return { hidden: false, productAllowed: true }
    return {
      hidden: parsed.allowImplicitInvocation === false,
      productAllowed: parsed.products.length === 0 || parsed.products.includes('codex'),
    }
  } catch {
    return { hidden: false, productAllowed: true }
  }
}

function stripTomlComment(line) {
  let quote = null
  let escaped = false
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i]
    if (quote === '"') {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') quote = null
      continue
    }
    if (quote === "'") {
      if (char === "'") quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '#') return line.slice(0, i)
  }
  return line
}

function splitTomlAssignment(line) {
  let quote = null
  let escaped = false
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i]
    if (quote === '"') {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') quote = null
      continue
    }
    if (quote === "'") {
      if (char === "'") quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '=') return [line.slice(0, i).trim(), line.slice(i + 1).trim()]
  }
  return undefined
}

function parseTomlString(raw) {
  const text = raw.trim()
  if (text.length < 2) return undefined
  if (text[0] === "'" && text[text.length - 1] === "'") return text.slice(1, -1)
  if (text[0] !== '"' || text[text.length - 1] !== '"') return undefined
  let out = ''
  for (let i = 1; i < text.length - 1; i += 1) {
    const char = text[i]
    if (char !== '\\') {
      out += char
      continue
    }
    i += 1
    if (i >= text.length - 1) return undefined
    const next = text[i]
    if (next === 'n') out += '\n'
    else if (next === 'r') out += '\r'
    else if (next === 't') out += '\t'
    else if (next === 'b') out += '\b'
    else if (next === 'f') out += '\f'
    else if (next === '"') out += '"'
    else if (next === '\\') out += '\\'
    else if (next === 'u') {
      const hex = text.slice(i + 1, i + 5)
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return undefined
      out += String.fromCharCode(parseInt(hex, 16))
      i += 4
    } else return undefined
  }
  return out
}

function splitTomlTopLevel(text, delimiter = ',') {
  const parts = []
  let current = ''
  let quote = null
  let escaped = false
  let depth = 0
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]
    if (quote === '"') {
      current += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') quote = null
      continue
    }
    if (quote === "'") {
      current += char
      if (char === "'") quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current += char
      continue
    }
    if (char === '{' || char === '[') depth += 1
    else if (char === '}' || char === ']') depth = Math.max(0, depth - 1)
    if (char === delimiter && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += char
  }
  if (current.length > 0 || parts.length > 0) parts.push(current)
  return parts
}

function parseTomlKey(raw) {
  const parts = parseTomlHeaderKey(raw)
  if (parts.length <= 1) return parts[0] ?? ''
  return parts.join('.')
}

function parseTomlValue(raw) {
  const text = raw.trim()
  if (text === 'true') return true
  if (text === 'false') return false
  if (/^-?\d+$/.test(text)) return Number(text)
  if (text.startsWith('"') || text.startsWith("'")) return parseTomlString(text)
  if (text.startsWith('[') && text.endsWith(']')) {
    return splitTomlTopLevel(text.slice(1, -1)).map((part) => part.trim()).filter((part) => part.length > 0).map(parseTomlValue)
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const table = emptyRecord()
    for (const part of splitTomlTopLevel(text.slice(1, -1))) {
      const pair = splitTomlAssignment(part.trim())
      if (pair === undefined) continue
      const keyParts = parseTomlHeaderKey(pair[0])
      if (headerHasUnsafeKey(keyParts)) continue
      const value = parseTomlValue(pair[1])
      if (value !== undefined) table[parseTomlKey(pair[0])] = value
    }
    return table
  }
  return undefined
}

function parseTomlHeaderKey(raw) {
  const parts = []
  let current = ''
  let quote = null
  let escaped = false
  for (let i = 0; i < raw.length; i += 1) {
    const char = raw[i]
    if (quote === '"') {
      if (escaped) {
        current += char
        escaped = false
      } else if (char === '\\') escaped = true
      else if (char === '"') quote = null
      else current += char
      continue
    }
    if (quote === "'") {
      if (char === "'") quote = null
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '.') {
      parts.push(current.trim())
      current = ''
      continue
    }
    current += char
  }
  parts.push(current.trim())
  return parts
}

function emptySkillsConfigParsed() {
  return {
    bundledEnabled: undefined,
    bundledSpecified: false,
    configs: [],
    plugins: emptyRecord(),
    pluginDefault: { enabled: undefined, enabledSpecified: false },
    projects: emptyRecord(),
    marketplaces: emptyRecord(),
    malformed: false,
  }
}

function applyPluginEntry(parsed, key, value) {
  if (typeof key !== 'string' || key.length === 0 || isUnsafeTomlKey(key)) return
  const targetDefault = key === '_default'
  let enabled
  let enabledSpecified = false
  if (isPlainMapping(value)) {
    if (Object.hasOwn(value, 'enabled')) {
      if (typeof value.enabled !== 'boolean') {
        parsed.malformed = true
        return
      }
      enabled = value.enabled
      enabledSpecified = true
    }
  } else {
    parsed.malformed = true
    return
  }
  if (targetDefault) {
    if (enabledSpecified) {
      parsed.pluginDefault = { enabled, enabledSpecified: true }
    }
    return
  }
  if (parsed.plugins[key] === undefined) {
    parsed.plugins[key] = { enabled: true, enabledSpecified: false }
  }
  if (enabledSpecified) {
    parsed.plugins[key].enabled = enabled
    parsed.plugins[key].enabledSpecified = true
  }
}

function applyProjectTrustEntry(parsed, key, value) {
  if (typeof key !== 'string' || key.length === 0 || isUnsafeTomlKey(key)) return
  if (!isPlainMapping(value)) {
    parsed.malformed = true
    return
  }
  if (!Object.hasOwn(value, 'trust_level')) return
  if (value.trust_level === 'trusted' || value.trust_level === 'untrusted') {
    parsed.projects[key] = value.trust_level
  } else {
    parsed.malformed = true
  }
}

function applyMarketplaceEntry(parsed, name, value) {
  if (typeof name !== 'string' || name.length === 0 || isUnsafeTomlKey(name)) return
  if (!isPlainMapping(value)) {
    parsed.malformed = true
    return
  }
  const entry = parsed.marketplaces[name] ?? emptyRecord()
  if (Object.hasOwn(value, 'source_type')) {
    if (value.source_type === 'local' || value.source_type === 'git') entry.sourceType = value.source_type
    else parsed.malformed = true
  }
  if (Object.hasOwn(value, 'source')) {
    if (typeof value.source === 'string') entry.source = value.source
    else parsed.malformed = true
  }
  if (Object.hasOwn(value, 'ref')) {
    if (typeof value.ref === 'string') entry.refName = value.ref
    else parsed.malformed = true
  }
  if (Object.hasOwn(value, 'ref_name')) {
    if (typeof value.ref_name === 'string') entry.refName = value.ref_name
    else parsed.malformed = true
  }
  parsed.marketplaces[name] = entry
}

function parseSkillsConfigToml(text) {
  const parsed = emptySkillsConfigParsed()
  let section = 'root'
  let currentConfig
  let currentPluginKey
  let currentProjectKey
  let currentMarketplaceKey
  const setPluginField = (key, field, rawValue) => {
    if (field !== 'enabled' || isUnsafeTomlKey(key)) return
    const value = parseTomlValue(rawValue)
    if (typeof value !== 'boolean') {
      parsed.malformed = true
      return
    }
    if (key === '_default') parsed.pluginDefault = { enabled: value, enabledSpecified: true }
    else {
      if (parsed.plugins[key] === undefined) parsed.plugins[key] = { enabled: true, enabledSpecified: false }
      parsed.plugins[key].enabled = value
      parsed.plugins[key].enabledSpecified = true
    }
  }
  const setMarketplaceField = (name, field, rawValue) => {
    if (isUnsafeTomlKey(name)) return
    const value = parseTomlValue(rawValue)
    if (value === undefined) {
      parsed.malformed = true
      return
    }
    applyMarketplaceEntry(parsed, name, { [field]: value })
  }
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = stripTomlComment(rawLine).trim()
    if (line.length === 0) continue
    if (line.startsWith('[[') && line.endsWith(']]')) {
      const parts = parseTomlHeaderKey(line.slice(2, -2))
      currentPluginKey = undefined
      currentProjectKey = undefined
      currentMarketplaceKey = undefined
      if (headerHasUnsafeKey(parts)) {
        currentConfig = undefined
        section = 'other'
        continue
      }
      if (parts.length === 2 && parts[0] === 'skills' && parts[1] === 'config') {
        currentConfig = {}
        parsed.configs.push(currentConfig)
        section = 'skills.config'
      } else {
        currentConfig = undefined
        section = 'other'
      }
      continue
    }
    if (line.startsWith('[') && line.endsWith(']')) {
      const parts = parseTomlHeaderKey(line.slice(1, -1))
      currentConfig = undefined
      currentPluginKey = undefined
      currentProjectKey = undefined
      currentMarketplaceKey = undefined
      if (headerHasUnsafeKey(parts)) {
        section = 'other'
        continue
      }
      if (parts.length === 1 && parts[0] === 'skills') section = 'skills'
      else if (parts.length === 2 && parts[0] === 'skills' && parts[1] === 'bundled') section = 'skills.bundled'
      else if (parts.length === 1 && parts[0] === 'plugins') section = 'plugins.root'
      else if (parts.length === 2 && parts[0] === 'plugins' && parts[1].length > 0) {
        section = 'plugins.entry'
        currentPluginKey = parts[1]
        if (currentPluginKey !== '_default' && parsed.plugins[currentPluginKey] === undefined) {
          parsed.plugins[currentPluginKey] = { enabled: true, enabledSpecified: false }
        }
      } else if (parts.length === 1 && parts[0] === 'projects') section = 'projects.root'
      else if (parts.length >= 2 && parts[0] === 'projects') {
        section = 'projects.entry'
        currentProjectKey = parts.slice(1).join('.')
      } else if (parts.length === 1 && parts[0] === 'marketplaces') section = 'marketplaces.root'
      else if (parts.length === 2 && parts[0] === 'marketplaces' && parts[1].length > 0) {
        section = 'marketplaces.entry'
        currentMarketplaceKey = parts[1]
        if (parsed.marketplaces[currentMarketplaceKey] === undefined) parsed.marketplaces[currentMarketplaceKey] = {}
      } else section = 'other'
      continue
    }
    const pair = splitTomlAssignment(line)
    if (pair === undefined) continue
    const [key, rawValue] = pair
    const value = parseTomlValue(rawValue)
    if (section === 'skills.config' && currentConfig !== undefined) {
      if (key === 'path' || key === 'name' || key === 'enabled') {
        if (value === undefined) parsed.malformed = true
        else currentConfig[key] = value
      }
    } else if (section === 'skills.bundled' && key === 'enabled') {
      if (typeof value === 'boolean') {
        parsed.bundledEnabled = value
        parsed.bundledSpecified = true
      } else parsed.malformed = true
    } else if (section === 'skills' && key === 'bundled') {
      if (isPlainMapping(value) && typeof value.enabled === 'boolean') {
        parsed.bundledEnabled = value.enabled
        parsed.bundledSpecified = true
      } else if (value !== undefined) {
        parsed.malformed = true
      }
    } else if (section === 'plugins.entry' && currentPluginKey !== undefined) {
      setPluginField(currentPluginKey, key, rawValue)
    } else if (section === 'plugins.root') {
      const entryKey = parseTomlKey(key)
      if (value !== undefined && !isUnsafeTomlKey(entryKey)) applyPluginEntry(parsed, entryKey, value)
    } else if (section === 'projects.entry' && currentProjectKey !== undefined) {
      if (key === 'trust_level') {
        if (value === 'trusted' || value === 'untrusted') parsed.projects[currentProjectKey] = value
        else parsed.malformed = true
      }
    } else if (section === 'projects.root') {
      const entryKey = parseTomlKey(key)
      if (value !== undefined && !isUnsafeTomlKey(entryKey)) applyProjectTrustEntry(parsed, entryKey, value)
    } else if (section === 'marketplaces.entry' && currentMarketplaceKey !== undefined) {
      if (key === 'source_type' || key === 'source' || key === 'ref' || key === 'ref_name') {
        setMarketplaceField(currentMarketplaceKey, key, rawValue)
      }
    } else if (section === 'marketplaces.root') {
      const entryKey = parseTomlKey(key)
      if (value !== undefined && !isUnsafeTomlKey(entryKey)) applyMarketplaceEntry(parsed, entryKey, value)
    } else if (section === 'root') {
      if (key === 'projects' && isPlainMapping(value)) {
        for (const [entryKey, entryValue] of Object.entries(value)) applyProjectTrustEntry(parsed, entryKey, entryValue)
      } else if (key === 'plugins' && isPlainMapping(value)) {
        for (const [entryKey, entryValue] of Object.entries(value)) applyPluginEntry(parsed, entryKey, entryValue)
      } else if (key === 'marketplaces' && isPlainMapping(value)) {
        for (const [entryKey, entryValue] of Object.entries(value)) applyMarketplaceEntry(parsed, entryKey, entryValue)
      }
    }
  }
  return parsed
}

function parseRequirementsMarketplaceToml(text) {
  const out = { restrictSpecified: false, restrictToAllowedSources: undefined, allowedSources: emptyRecord(), malformed: false }
  let section = 'root'
  let currentSourceKey
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = stripTomlComment(rawLine).trim()
    if (line.length === 0) continue
    if (line.startsWith('[') && line.endsWith(']')) {
      const parts = parseTomlHeaderKey(line.slice(1, -1))
      currentSourceKey = undefined
      if (headerHasUnsafeKey(parts)) {
        section = 'other'
        continue
      }
      if (parts.length === 1 && parts[0] === 'marketplaces') section = 'marketplaces'
      else if (parts.length === 2 && parts[0] === 'marketplaces' && parts[1] === 'allowed_sources') section = 'allowed_sources'
      else if (parts.length === 3 && parts[0] === 'marketplaces' && parts[1] === 'allowed_sources') {
        section = 'allowed_source.entry'
        currentSourceKey = parts[2]
        if (out.allowedSources[currentSourceKey] === undefined) out.allowedSources[currentSourceKey] = emptyRecord()
      } else section = 'other'
      continue
    }
    const pair = splitTomlAssignment(line)
    if (pair === undefined) continue
    const [key, rawValue] = pair
    const value = parseTomlValue(rawValue)
    if (section === 'marketplaces' && key === 'restrict_to_allowed_sources') {
      if (typeof value === 'boolean') {
        out.restrictSpecified = true
        out.restrictToAllowedSources = value
      } else out.malformed = true
    } else if (section === 'allowed_source.entry' && currentSourceKey !== undefined && !isUnsafeTomlKey(currentSourceKey)) {
      if (['source', 'url', 'ref', 'host_pattern', 'path'].includes(key)) {
        if (typeof value === 'string') out.allowedSources[currentSourceKey][key] = value
        else out.malformed = true
      } else if (value === undefined) out.malformed = true
    } else if (section === 'allowed_sources' && value !== undefined) {
      const entryKey = parseTomlKey(key)
      if (isUnsafeTomlKey(entryKey)) continue
      if (isPlainMapping(value)) {
        const entry = out.allowedSources[entryKey] ?? emptyRecord()
        for (const [field, fieldValue] of Object.entries(value)) {
          if (['source', 'url', 'ref', 'host_pattern', 'path'].includes(field) && typeof fieldValue === 'string') entry[field] = fieldValue
          else if (['source', 'url', 'ref', 'host_pattern', 'path'].includes(field)) out.malformed = true
        }
        out.allowedSources[entryKey] = entry
      } else {
        out.malformed = true
      }
    }
  }
  return out
}

function parseConfigFile(path) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
  const parsed = parseSkillsConfigToml(text)
  return parsed.malformed ? undefined : parsed
}

function readTextFileIfPresent(path) {
  try {
    if (!statSync(path).isFile()) return undefined
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function rulesFromConfigEntries(entries) {
  const rules = []
  for (const entry of entries) {
    if (typeof entry.enabled !== 'boolean') continue
    const hasPath = typeof entry.path === 'string'
    const hasName = typeof entry.name === 'string'
    if (hasPath === hasName) continue
    if (hasPath) {
      if (!entry.path.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(entry.path)) continue
      const selector = canonicalPath(entry.path)
      const index = rules.findIndex((rule) => rule.kind === 'path' && rule.value === selector)
      if (index !== -1) rules.splice(index, 1)
      rules.push({ kind: 'path', value: selector, enabled: entry.enabled })
    } else {
      const name = entry.name.trim()
      if (name.length === 0) continue
      const index = rules.findIndex((rule) => rule.kind === 'name' && rule.value === name)
      if (index !== -1) rules.splice(index, 1)
      rules.push({ kind: 'name', value: name, enabled: entry.enabled })
    }
  }
  return rules
}

const REMOTE_PLUGIN_MARKETPLACES = new Set([
  'openai-curated-remote',
  'created-by-me-remote',
  'workspace-directory',
  'workspace-shared-with-me',
  'workspace-shared-with-me-private',
  'workspace-shared-with-me-unlisted',
])

const RESERVED_MARKETPLACE_NAMES = new Set([
  'openai-curated',
  'openai-api-curated',
  'openai-bundled',
  'openai-bundled-alpha',
  'openai-primary-runtime',
  ...REMOTE_PLUGIN_MARKETPLACES,
])

const OPENAI_PLUGINS_GIT_URL = 'https://github.com/openai/plugins.git'
const MAX_GIT_METADATA_FILE_BYTES = 64 * 1024

function normalizedTrustKey(value) {
  const text = String(value)
  return process.platform === 'win32' ? text.replace(/[A-Z]/g, (char) => char.toLowerCase()) : text
}

function normalizedProjectTrustKeys(path) {
  const original = normalizedTrustKey(resolve(String(path)))
  let canonical
  try {
    canonical = normalizedTrustKey(realpathSync(resolve(String(path))))
  } catch {
    canonical = original
  }
  return canonical === original ? [canonical] : [canonical, original]
}

function readRegularMetadataFile(path) {
  try {
    const info = lstatSync(path)
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_GIT_METADATA_FILE_BYTES) return undefined
    return readFileSync(path)
  } catch {
    return undefined
  }
}

function readGitdirFile(path) {
  const contents = readRegularMetadataFile(path)
  if (contents === undefined) return undefined
  let text
  try {
    text = contents.toString('utf8')
  } catch {
    return undefined
  }
  const match = /^\s*gitdir:\s*([\s\S]*)$/.exec(text.trim())
  if (match === null) return undefined
  const target = match[1].trim()
  if (target.length === 0) return undefined
  return resolve(dirname(path), target)
}

function resolveRepoRootForTrust(cwd) {
  const cwdAbsolute = resolve(String(cwd))
  let base = cwdAbsolute
  try {
    if (!statSync(base).isDirectory()) base = dirname(base)
  } catch {
    base = dirname(base)
  }
  let repoRoot
  for (;;) {
    let candidate
    let current = base
    for (;;) {
      try {
        lstatSync(join(current, '.git'))
        candidate = current
        break
      } catch {
        const parent = dirname(current)
        if (parent === current) break
        current = parent
      }
    }
    if (candidate === undefined) return undefined
    const dotGit = join(candidate, '.git')
    let info
    try {
      info = lstatSync(dotGit)
    } catch {
      return undefined
    }
    let hasHead = false
    if (info.isDirectory()) {
      try {
        statSync(join(dotGit, 'HEAD'))
        hasHead = true
      } catch {
        hasHead = false
      }
    }
    if (!info.isDirectory() || hasHead) {
      repoRoot = candidate
      break
    }
    const parent = dirname(candidate)
    if (parent === candidate) return undefined
    base = parent
  }
  const dotGit = join(repoRoot, '.git')
  let dotGitInfo
  try {
    dotGitInfo = lstatSync(dotGit)
  } catch {
    return undefined
  }
  if (dotGitInfo.isDirectory()) return repoRoot
  if (!dotGitInfo.isFile() || dotGitInfo.isSymbolicLink() || dotGitInfo.size > MAX_GIT_METADATA_FILE_BYTES) return undefined
  const gitDirPath = readGitdirFile(dotGit)
  if (gitDirPath === undefined) return undefined
  let gitDirInfo
  try {
    gitDirInfo = lstatSync(gitDirPath)
  } catch {
    return undefined
  }
  if (!gitDirInfo.isDirectory() || gitDirInfo.isSymbolicLink()) return undefined
  let canonicalGitDir
  try {
    canonicalGitDir = realpathSync(gitDirPath)
  } catch {
    return undefined
  }
  const worktreesDir = dirname(canonicalGitDir)
  if (basename(worktreesDir) !== 'worktrees') return undefined
  const commonDir = dirname(worktreesDir)
  const worktreeGitdirContents = readRegularMetadataFile(join(canonicalGitDir, 'gitdir'))
  if (worktreeGitdirContents === undefined) return undefined
  const worktreeGitdir = worktreeGitdirContents.toString('utf8').trim()
  if (worktreeGitdir.length === 0) return undefined
  const worktreeDotGit = resolve(canonicalGitDir, worktreeGitdir)
  if (basename(worktreeDotGit) !== '.git') return undefined
  const commondirContents = readRegularMetadataFile(join(canonicalGitDir, 'commondir'))
  if (commondirContents === undefined) return undefined
  const commondir = commondirContents.toString('utf8').trim()
  if (commondir.length === 0) return undefined
  const linkedCommonDir = resolve(canonicalGitDir, commondir)
  const registeredCheckout = dirname(worktreeDotGit)
  let registeredCanonical
  let checkoutCanonical
  let linkedCommonCanonical
  try {
    registeredCanonical = realpathSync(registeredCheckout)
    checkoutCanonical = realpathSync(repoRoot)
    linkedCommonCanonical = realpathSync(linkedCommonDir)
  } catch {
    return undefined
  }
  if (registeredCanonical !== checkoutCanonical || linkedCommonCanonical !== commonDir) return undefined
  const rawCommonDir = dirname(dirname(gitDirPath))
  const mainRoot = dirname(rawCommonDir)
  const mainDotGit = join(mainRoot, '.git')
  let mainMeta
  try {
    mainMeta = lstatSync(mainDotGit)
  } catch {
    return undefined
  }
  let mainGitDir
  if (mainMeta.isDirectory()) mainGitDir = mainDotGit
  else {
    mainGitDir = readGitdirFile(mainDotGit)
    if (mainGitDir === undefined) return undefined
  }
  let mainCanonical
  try {
    mainCanonical = realpathSync(mainGitDir)
  } catch {
    return undefined
  }
  if (mainCanonical !== commonDir) return undefined
  return mainRoot
}

function projectTrustDecision(dir, { projectRoot, repoRoot, projectsTrust }) {
  const keys = [
    ...normalizedProjectTrustKeys(dir),
    ...normalizedProjectTrustKeys(projectRoot),
    ...(repoRoot === undefined ? [] : normalizedProjectTrustKeys(repoRoot)),
  ]
  for (const key of keys) {
    if (Object.hasOwn(projectsTrust, key)) return projectsTrust[key]
    if (process.platform === 'win32') {
      const lower = key.toLowerCase()
      const matches = Object.keys(projectsTrust)
        .filter((candidate) => candidate.toLowerCase() === lower)
        .sort(compareBytes)
      if (matches.length > 0) return projectsTrust[matches[0]]
    }
  }
  return undefined
}

function readRequirementsMarketplacePolicy(options = {}) {
  const rawLayers = []
  if (Array.isArray(options.requirementsLayers)) {
    for (const layer of options.requirementsLayers) {
      if (typeof layer === 'string') rawLayers.push(layer)
      else if (layer !== null && typeof layer === 'object') {
        if (typeof layer.text === 'string') rawLayers.push(layer.text)
        else {
          const file = typeof layer.path === 'string' ? layer.path : layer.file
          if (typeof file === 'string') {
            const text = readTextFileIfPresent(file)
            if (text !== undefined) rawLayers.push(text)
          }
        }
      }
    }
  } else {
    const requirementsPath = typeof options.requirementsPath === 'string' ? options.requirementsPath : '/etc/codex/requirements.toml'
    const text = readTextFileIfPresent(requirementsPath)
    if (text !== undefined) rawLayers.push(text)
  }
  let restricted = false
  const allowed = emptyRecord()
  let malformed = false
  for (const text of rawLayers) {
    const parsed = parseRequirementsMarketplaceToml(text)
    if (parsed.malformed) malformed = true
    if (parsed.restrictSpecified) restricted = parsed.restrictToAllowedSources === true
    for (const [key, fields] of Object.entries(parsed.allowedSources)) {
      if (isUnsafeTomlKey(key)) continue
      allowed[key] = { ...(allowed[key] ?? emptyRecord()), ...fields }
    }
  }
  if (!restricted) return { restricted: false, allowedSources: [], malformed }
  const allowedSources = []
  for (const fields of Object.values(allowed)) {
    if (fields.source === 'local') {
      if (typeof fields.path !== 'string' || fields.path.length === 0 || !isAbsolute(fields.path)) {
        return { restricted: true, allowedSources: [], malformed: true }
      }
      allowedSources.push({ kind: 'local', path: fields.path })
    } else if (fields.source === 'git') {
      const url = typeof fields.url === 'string' ? fields.url.trim() : ''
      if (url.length === 0) return { restricted: true, allowedSources: [], malformed: true }
      let refName
      if (fields.ref !== undefined) {
        const ref = fields.ref.trim()
        if (ref.length === 0) return { restricted: true, allowedSources: [], malformed: true }
        refName = ref
      }
      allowedSources.push({ kind: 'git', url, refName })
    } else if (fields.source === 'host_pattern') {
      const pattern = typeof fields.host_pattern === 'string' ? fields.host_pattern.trim() : ''
      if (pattern.length === 0) return { restricted: true, allowedSources: [], malformed: true }
      try {
        allowedSources.push({ kind: 'host_pattern', regex: new RegExp(pattern) })
      } catch {
        return { restricted: true, allowedSources: [], malformed: true }
      }
    } else {
      return { restricted: true, allowedSources: [], malformed: true }
    }
  }
  return { restricted: true, allowedSources, malformed }
}

function pathsMatchAfterNormalization(left, right) {
  const normalize = (value) => {
    try {
      return realpathSync(value)
    } catch {
      return resolve(value)
    }
  }
  const leftNormalized = normalize(left)
  const rightNormalized = normalize(right)
  if (process.platform === 'win32') return leftNormalized.toLowerCase() === rightNormalized.toLowerCase()
  return leftNormalized === rightNormalized
}

function gitUrlHostname(url) {
  try {
    return new URL(url).hostname
  } catch {
    const match = /^[^@\s]+@([^:\s]+):/.exec(url)
    return match === null ? undefined : match[1]
  }
}

function gitSourceAllowed(url, refName, policy) {
  if (!policy.restricted) return true
  return policy.allowedSources.some((source) => {
    if (source.kind === 'git') {
      return source.url === url && (source.refName === undefined || source.refName === refName)
    }
    if (source.kind === 'host_pattern') {
      const host = gitUrlHostname(url)
      return host !== undefined && source.regex.test(host)
    }
    return false
  })
}

function configuredMarketplaceAllowed(marketplace, policy) {
  if (!policy.restricted) return true
  if (marketplace?.sourceType === undefined || typeof marketplace?.source !== 'string') return false
  if (marketplace.sourceType === 'local') {
    const path = marketplace.source
    if (path.length === 0) return false
    return policy.allowedSources.some((source) => source.kind === 'local'
      && pathsMatchAfterNormalization(source.path, path))
  }
  if (marketplace.sourceType === 'git') {
    return gitSourceAllowed(marketplace.source, marketplace.refName, policy)
  }
  return false
}

function codexAuthUsesBackend(codexHomePath) {
  const text = readTextFileIfPresent(join(codexHomePath, 'auth.json'))
  if (text === undefined) return false
  try {
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    if (parsed.auth_mode === 'chatgpt' || parsed.authMode === 'chatgpt') return true
    const tokens = parsed.tokens
    if (tokens === null || typeof tokens !== 'object' || Array.isArray(tokens)) return false
    return ['access_token', 'id_token', 'refresh_token'].some((field) =>
      typeof tokens[field] === 'string' && tokens[field].length > 0)
  } catch {
    return false
  }
}

function pluginMarketplaceAllowed(key, marketplaces, policy, authUsesBackend) {
  if (key === '_default') return true
  const parsedKey = parsePluginKey(key)
  if (parsedKey === undefined) return !policy.restricted
  const marketplaceName = parsedKey.marketplace
  let allowed
  if (marketplaces.has(marketplaceName)) {
    if (RESERVED_MARKETPLACE_NAMES.has(marketplaceName)) allowed = false
    else allowed = configuredMarketplaceAllowed(marketplaces.get(marketplaceName), policy)
  } else if (marketplaceName === 'openai-curated' || marketplaceName === 'openai-api-curated') {
    allowed = gitSourceAllowed(OPENAI_PLUGINS_GIT_URL, undefined, policy)
  } else {
    allowed = !policy.restricted
  }
  if (!allowed) return false
  if (authUsesBackend) return marketplaceName !== 'openai-api-curated'
  return marketplaceName !== 'openai-curated' && marketplaceName !== 'openai-curated-remote'
}

// Read effective skills-related configuration. `skills.config` rules come only
// from the user layer (matching official skill_config_rules_from_stack), while
// skills.bundled.enabled and plugin enablement/marketplace policy follow
// effective config merging: user config plus trusted project
// .codex/config.toml layers from project root down to cwd and persisted
// `[projects."<path>"] trust_level` records in CODEX_HOME/config.toml.
export function readSkillsConfig(codexHome, options = {}) {
  const codexHomePath = resolve(String(codexHome))
  const userParsed = parseConfigFile(join(codexHomePath, 'config.toml'))
  let bundledEnabled = userParsed?.bundledSpecified ? userParsed.bundledEnabled : true
  const rules = userParsed === undefined ? [] : rulesFromConfigEntries(userParsed.configs ?? [])
  const plugins = new Map()
  const marketplaces = new Map()
  let pluginDefault = { enabled: undefined, enabledSpecified: false }
  const mergePlugins = (parsed) => {
    if (parsed === undefined) return
    if (parsed.pluginDefault?.enabledSpecified) pluginDefault = { ...parsed.pluginDefault }
    for (const [key, entry] of Object.entries(parsed.plugins ?? {})) {
      const existing = plugins.get(key)
      if (existing === undefined) {
        plugins.set(key, { enabled: entry.enabledSpecified ? entry.enabled : undefined, enabledSpecified: entry.enabledSpecified })
      } else if (entry.enabledSpecified) {
        existing.enabled = entry.enabled
        existing.enabledSpecified = true
      }
    }
  }
  const mergeMarketplaces = (parsed) => {
    if (parsed === undefined) return
    for (const [name, entry] of Object.entries(parsed.marketplaces ?? {})) {
      marketplaces.set(name, { ...(marketplaces.get(name) ?? {}), ...entry })
    }
  }
  mergePlugins(userParsed)
  mergeMarketplaces(userParsed)
  if (typeof options.cwd === 'string' && options.cwd.length > 0) {
    const configProjectRoot = findProjectRootWith(options.cwd, configGitMarker)
    if (configProjectRoot !== undefined) {
      const projectRoot = configProjectRoot
      const repoRoot = resolveRepoRootForTrust(options.cwd)
      const projectsTrust = userParsed?.projects ?? {}
      const projectDirs = ancestorsInclusive(options.cwd, configProjectRoot).reverse()
      for (const dir of projectDirs) {
        const decision = projectTrustDecision(dir, { projectRoot, repoRoot, projectsTrust })
        const layerTrusted = decision === 'trusted' || (decision !== 'untrusted' && options.trustProject === true)
        if (!layerTrusted) continue
        const parsed = parseConfigFile(join(dir, '.codex', 'config.toml'))
        if (parsed === undefined) continue
        if (parsed.bundledSpecified) bundledEnabled = parsed.bundledEnabled
        mergePlugins(parsed)
        mergeMarketplaces(parsed)
      }
    }
  }
  const requirementsPolicy = readRequirementsMarketplacePolicy(options)
  const authUsesBackend = codexAuthUsesBackend(codexHomePath)
  const pluginDefaultEnabled = pluginDefault.enabledSpecified ? pluginDefault.enabled : undefined
  const enabledPlugins = []
  for (const [key, entry] of plugins.entries()) {
    if (key !== '_default' && parsePluginKey(key) === undefined) continue
    const enabled = entry.enabledSpecified
      ? entry.enabled === true
      : (pluginDefaultEnabled === undefined ? true : pluginDefaultEnabled === true)
    if (!enabled) continue
    if (!pluginMarketplaceAllowed(key, marketplaces, requirementsPolicy, authUsesBackend)) continue
    enabledPlugins.push(key)
  }
  return { bundledEnabled, rules, plugins: enabledPlugins }
}

function canonicalPath(path) {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

// host_roots.rs probes project_root_markers (default .git) for any existing
// marker entry, without the config loader's .git/HEAD validation.
function anyGitMarker(dir) {
  try {
    statSync(join(dir, '.git'))
    return true
  } catch {
    return false
  }
}

// config loader discover_project_root distinguishes a real git directory (.git
// directory with HEAD) from an unrelated/empty .git directory.
function configGitMarker(dir) {
  const marker = join(dir, '.git')
  let info
  try {
    info = statSync(marker)
  } catch {
    return false
  }
  if (info.isDirectory()) {
    try {
      statSync(join(marker, 'HEAD'))
      return true
    } catch {
      return false
    }
  }
  return true
}

function findProjectRootWith(cwd, markerTest) {
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  const start = resolve(cwd)
  let current = start
  while (true) {
    if (markerTest(current)) return current
    const parent = dirname(current)
    if (parent === current) return start
    current = parent
  }
}

export function findProjectRoot(cwd) {
  return findProjectRootWith(cwd, anyGitMarker)
}

function ancestorsInclusive(start, stop) {
  const out = []
  let current = resolve(start)
  const target = resolve(stop)
  while (true) {
    out.push(current)
    if (current === target) break
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return out
}

function samePath(a, b) {
  if (resolve(a) === resolve(b)) return true
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return false
  }
}

export function discoverSkillRoots(codexHome, cwd, home = homedir(), adminRoot = '/etc/codex/skills') {
  const roots = []
  const configProjectRoot = findProjectRootWith(cwd, configGitMarker)
  if (configProjectRoot !== undefined) {
    // Project config layers are discovered from project root to cwd, then
    // consumed highest-precedence first: cwd's .codex/skills comes first.
    const projectDirs = ancestorsInclusive(cwd, configProjectRoot)
    for (const dir of projectDirs) {
      const dotCodex = join(dir, '.codex')
      if (!isDirectory(dotCodex)) continue
      if (samePath(dotCodex, codexHome)) continue
      roots.push({ path: join(dotCodex, 'skills'), scope: 'Repo', kind: 'project-codex' })
    }
  }
  const userRoot = join(codexHome, 'skills')
  const homeAgentsRoot = join(home, '.agents', 'skills')
  const systemRoot = join(userRoot, '.system')
  roots.push({ path: userRoot, scope: 'User', kind: 'codex-home' })
  roots.push({ path: homeAgentsRoot, scope: 'User', kind: 'home-agents' })
  roots.push({ path: systemRoot, scope: 'System', kind: 'system' })
  roots.push({ path: resolve(adminRoot), scope: 'Admin', kind: 'admin' })
  // Repository .agents/skills roots use host_roots.rs's lighter marker probe
  // and are appended after user/system roots, from project root down to cwd.
  const projectRoot = findProjectRootWith(cwd, anyGitMarker)
  if (projectRoot !== undefined) {
    const projectDirs = ancestorsInclusive(cwd, projectRoot).reverse()
    for (const dir of projectDirs) {
      const agentsSkills = join(dir, '.agents', 'skills')
      if (isDirectory(agentsSkills)) roots.push({ path: agentsSkills, scope: 'Repo', kind: 'project-agents' })
    }
  }
  const deduped = []
  const seen = new Set()
  for (const root of roots) {
    if (seen.has(root.path)) continue
    seen.add(root.path)
    deduped.push(root)
  }
  return { roots: deduped, projectRoot, configProjectRoot }
}

function compareBytes(left, right) {
  return Buffer.compare(Buffer.from(String(left), 'utf8'), Buffer.from(String(right), 'utf8'))
}

function scanRootSkills(rootPath, scope, options = {}) {
  const canonicalRoot = canonicalPath(rootPath)
  if (!isDirectory(canonicalRoot)) return { root: canonicalRoot, skillFiles: [] }
  const systemLayout = scope === 'System'
  const directChildren = systemLayout || options.directChildren === true || options.layout === 'agent-plugin'
  const maxDepth = directChildren ? 1 : MAX_SCAN_DEPTH
  const followDirectorySymlinks = !systemLayout
  const skillFiles = []
  const visitedDirectories = new Set([canonicalRoot])
  const queue = [{ dir: canonicalRoot, depth: 0 }]
  let directoryCount = 1
  let entryCount = 0
  let truncated = false
  while (queue.length > 0 && !truncated) {
    const { dir, depth } = queue.shift()
    let names
    try {
      names = readdirSync(dir)
    } catch {
      continue
    }
    names.sort(compareBytes)
    for (const name of names) {
      if (entryCount >= MAX_ENTRIES) { truncated = true; break }
      entryCount += 1
      const entryPath = join(dir, name)
      let lstat
      try {
        lstat = lstatSync(entryPath)
      } catch {
        continue
      }
      const isSymlink = lstat.isSymbolicLink()
      let metadata = lstat
      if (isSymlink) {
        try {
          metadata = statSync(entryPath)
        } catch {
          continue
        }
      }
      const isDir = metadata.isDirectory() && (!isSymlink || followDirectorySymlinks)
      const isFile = metadata.isFile() && !isSymlink
      if (isDir) {
        if (name.startsWith('.')) continue
        if (depth >= maxDepth) continue
        let canonicalDir
        try {
          canonicalDir = realpathSync(entryPath)
        } catch {
          continue
        }
        if (visitedDirectories.has(canonicalDir)) continue
        if (directoryCount >= MAX_DIRECTORIES) {
          truncated = true
          break
        }
        visitedDirectories.add(canonicalDir)
        directoryCount += 1
        queue.push({ dir: entryPath, depth: depth + 1 })
        continue
      }
      if (!isFile) continue
      if (name !== SKILL_FILE) continue
      if (directChildren && dirname(dirname(entryPath)) !== canonicalRoot) continue
      skillFiles.push(entryPath)
    }
  }
  return { root: canonicalRoot, skillFiles }
}

function readHostSkill(discoveryPath, root, scope, rootOrder) {
  const canonicalSkillPath = canonicalPath(discoveryPath)
  let contents
  try {
    contents = readFileSync(canonicalSkillPath, 'utf8')
  } catch {
    return undefined
  }
  const defaultName = basename(dirname(canonicalSkillPath))
  const frontmatter = parseSkillFrontmatter(contents, defaultName)
  if (frontmatter === undefined) return undefined
  const policy = loadSkillPolicy(canonicalSkillPath)
  return {
    kind: 'host',
    name: frontmatter.name,
    description: frontmatter.description,
    scope,
    scopeRank: SCOPE_RANK[scope] ?? 4,
    canonicalPath: canonicalSkillPath,
    displayPath: discoveryPath,
    rootPath: root,
    rootOrder,
    hidden: policy.hidden,
    productAllowed: policy.productAllowed,
    enabled: true,
  }
}

function canonicalPathWithin(root, candidate) {
  return candidate === root || candidate.startsWith(`${root}${sep}`)
}

function safeRealpath(path) {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}

function applySkillConfigRules(skills, rules) {
  const disabled = new Set()
  for (const rule of rules) {
    if (rule.kind === 'path') {
      if (rule.enabled) disabled.delete(rule.value)
      else disabled.add(rule.value)
    } else {
      for (const skill of skills) {
        if (skill.name !== rule.value) continue
        if (rule.enabled) disabled.delete(skill.canonicalPath)
        else disabled.add(skill.canonicalPath)
      }
    }
  }
  for (const skill of skills) {
    skill.enabled = !disabled.has(skill.canonicalPath)
  }
}

function validPluginSegment(value, kind) {
  if (typeof value !== 'string' || value.length === 0) return false
  const allowDots = kind === 'plugin name'
  if (allowDots && (value === '.' || value === '..')) return false
  if (allowDots && (value.startsWith('.') || value.endsWith('.') || value.includes('..'))) return false
  for (const char of value) {
    const code = char.charCodeAt(0)
    const ascii = code < 128
    const allowed = ascii && (
      (code >= 48 && code <= 57)
      || (code >= 65 && code <= 90)
      || (code >= 97 && code <= 122)
      || char === '-' || char === '_' || (allowDots && char === '.')
    )
    if (!allowed) return false
  }
  return true
}

function parsePluginKey(key) {
  if (typeof key !== 'string') return undefined
  const at = key.lastIndexOf('@')
  if (at <= 0 || at === key.length - 1) return undefined
  const plugin = key.slice(0, at)
  const marketplace = key.slice(at + 1)
  if (!validPluginSegment(plugin, 'plugin name') || !validPluginSegment(marketplace, 'marketplace name')) return undefined
  return { key, plugin, marketplace }
}

function parseSemver(version) {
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

function comparePrerelease(left, right) {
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
    const cmp = compareBytes(left[i], right[i])
    if (cmp !== 0) return cmp
  }
  return 0
}

function comparePluginVersions(left, right) {
  const leftParsed = parseSemver(left)
  const rightParsed = parseSemver(right)
  if (leftParsed === undefined || rightParsed === undefined) return compareBytes(left, right)
  for (let i = 0; i < 3; i += 1) {
    if (leftParsed.parts[i] !== rightParsed.parts[i]) return leftParsed.parts[i] - rightParsed.parts[i]
  }
  return comparePrerelease(leftParsed.prerelease, rightParsed.prerelease)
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

function readRemotePluginId(pluginBaseDir) {
  const metadataPath = join(pluginBaseDir, '.codex-remote-plugin-install.json')
  try {
    const info = lstatSync(metadataPath)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 16 * 1024) return undefined
    const parsed = JSON.parse(readFileSync(metadataPath, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    if (!Number.isInteger(parsed.schema_version) || parsed.schema_version !== 1) return undefined
    const remote = typeof parsed.remote_plugin_id === 'string' ? parsed.remote_plugin_id.trim() : ''
    if (remote.length === 0 || Buffer.byteLength(remote, 'utf8') > 1024) return undefined
    return remote
  } catch {
    return undefined
  }
}

function lstatMaybe(path) {
  try {
    return { exists: true, info: lstatSync(path) }
  } catch (error) {
    return { exists: false, error }
  }
}

const AGENT_PLUGIN_SCHEMA_URI = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
const AGENT_PLUGIN_SCHEMA_PREFIX = 'https://agent-plugins.org/schemas/'
const DISCOVERABLE_PLUGIN_MANIFEST_PATHS = Object.freeze([
  '.codex-plugin/plugin.json',
  '.claude-plugin/plugin.json',
  '.cursor-plugin/plugin.json',
])

function agentPluginSchemaStatus(contents) {
  let parsed
  try {
    parsed = JSON.parse(contents)
  } catch {
    return 'unrelated'
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return 'unrelated'
  const schema = parsed.$schema
  if (typeof schema !== 'string') return 'unrelated'
  if (schema === AGENT_PLUGIN_SCHEMA_URI) return 'supported'
  if (schema.startsWith(AGENT_PLUGIN_SCHEMA_PREFIX)) return 'unsupported'
  return 'unrelated'
}

function findPluginManifest(pluginRoot) {
  const agentPath = join(pluginRoot, 'plugin.json')
  const agentMeta = lstatMaybe(agentPath)
  if (agentMeta.exists) {
    if (agentMeta.info.isSymbolicLink() || !agentMeta.info.isFile()) return undefined
    let contents
    try {
      contents = readFileSync(agentPath, 'utf8')
    } catch {
      contents = undefined
    }
    if (contents !== undefined) {
      const status = agentPluginSchemaStatus(contents)
      if (status === 'supported') return { path: agentPath, format: 'agent', contents }
      if (status === 'unsupported') return undefined
    }
  } else if (agentMeta.error?.code !== 'ENOENT') {
    return undefined
  }
  for (const relativePath of DISCOVERABLE_PLUGIN_MANIFEST_PATHS) {
    const manifestPath = join(pluginRoot, relativePath)
    const parentMeta = lstatMaybe(dirname(manifestPath))
    if (parentMeta.exists) {
      if (!parentMeta.info.isDirectory()) return undefined
    } else if (parentMeta.error?.code !== 'ENOENT') {
      return undefined
    } else continue
    const fileMeta = lstatMaybe(manifestPath)
    if (fileMeta.exists) {
      if (fileMeta.info.isFile()) return { path: manifestPath, format: 'legacy' }
      return undefined
    }
    if (fileMeta.error?.code !== 'ENOENT') return undefined
  }
  return undefined
}

function manifestSkillsPath(pluginRoot, rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) return undefined
  if (!rawPath.startsWith('./')) return undefined
  const relativePath = rawPath.slice(2)
  if (relativePath.length === 0) return undefined
  if (relativePath.split(/[\\/]+/u).some((segment) => segment === '..')) return undefined
  if (relativePath.startsWith('/') || /^[A-Za-z]:/.test(relativePath)) return undefined
  const resolved = resolve(pluginRoot, relativePath)
  const rootResolved = resolve(pluginRoot)
  if (resolved !== rootResolved && !resolved.startsWith(`${rootResolved}${sep}`)) return undefined
  return resolved
}

function resolveManifestSkillsPaths(pluginRoot, rawSkills) {
  let rawPaths = []
  if (typeof rawSkills === 'string') rawPaths = [rawSkills]
  else if (Array.isArray(rawSkills)) rawPaths = rawSkills.filter((entry) => typeof entry === 'string')
  return rawPaths.map((entry) => manifestSkillsPath(pluginRoot, entry)).filter((entry) => entry !== undefined)
}

function normalizedManifestRoots(paths) {
  const sorted = [...new Set(paths)].sort(compareBytes)
  return sorted
}

function validAgentPluginName(name) {
  if (typeof name !== 'string' || name.length === 0 || Buffer.byteLength(name, 'utf8') > 64) return false
  if (name.includes('--') || name.includes('..')) return false
  if (!/^[a-z0-9]/.test(name) || !/[a-z0-9]$/.test(name)) return false
  for (const char of name) {
    if (!/[a-z0-9.-]/.test(char)) return false
  }
  return true
}

function parseAgentPluginManifest(pluginRoot, contents) {
  let parsed
  try {
    parsed = JSON.parse(contents)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  for (const field of ['version', 'description', 'author', 'homepage', 'repository', 'license']) {
    if (Object.hasOwn(parsed, field) && parsed[field] === null) return undefined
  }
  if (Object.hasOwn(parsed, 'author') && parsed.author !== undefined) {
    if (parsed.author === null || typeof parsed.author !== 'object' || Array.isArray(parsed.author)) return undefined
    for (const field of ['name', 'email', 'url']) {
      if (Object.hasOwn(parsed.author, field) && parsed.author[field] === null) return undefined
    }
  }
  if (parsed.$schema !== AGENT_PLUGIN_SCHEMA_URI) return undefined
  if (!validAgentPluginName(parsed.name)) return undefined
  const extension = parsed.extensions !== null && typeof parsed.extensions === 'object' && !Array.isArray(parsed.extensions)
    ? parsed.extensions['com.openai']
    : undefined
  if (extension !== undefined && extension !== null) {
    if (typeof extension !== 'object' || Array.isArray(extension)) return undefined
    if (Object.hasOwn(extension, 'interface') && extension.interface !== null
      && (typeof extension.interface !== 'object' || Array.isArray(extension.interface))) return undefined
  }
  return {
    name: parsed.name,
    paths: [resolve(pluginRoot, 'skills')],
    format: 'agent',
  }
}

function parseLegacyPluginManifest(pluginRoot, contents) {
  let parsed
  try {
    parsed = JSON.parse(contents)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const fallbackName = basename(pluginRoot)
  const name = typeof parsed.name === 'string' && parsed.name.trim().length > 0
    ? parsed.name.trim()
    : fallbackName
  let paths = resolveManifestSkillsPaths(pluginRoot, parsed.skills)
  if (paths.length === 0) {
    const defaultRoot = join(pluginRoot, 'skills')
    if (isDirectory(defaultRoot)) paths = [resolve(defaultRoot)]
  }
  const migratedRoot = join(pluginRoot, '.codex-plugin', 'migrated-command-skills')
  if (isDirectory(migratedRoot)) paths.push(resolve(migratedRoot))
  return {
    name,
    paths: normalizedManifestRoots(paths),
    format: 'legacy',
  }
}

function loadPluginManifest(pluginRoot) {
  const found = findPluginManifest(pluginRoot)
  if (found === undefined) return undefined
  if (found.format === 'agent') return parseAgentPluginManifest(pluginRoot, found.contents)
  let contents
  try {
    contents = readFileSync(found.path, 'utf8')
  } catch {
    return undefined
  }
  return parseLegacyPluginManifest(pluginRoot, contents)
}

function discoverPluginSkills({ codexHome, config, boundary }) {
  if (boundary === undefined) return []
  const plugins = []
  let pluginIndex = 0
  for (const key of [...(config.plugins ?? [])].sort(compareBytes)) {
    const parsedKey = parsePluginKey(key)
    if (parsedKey === undefined) continue
    const basePath = join(codexHome, 'plugins', 'cache', parsedKey.marketplace, parsedKey.plugin)
    const realBase = safeRealpath(basePath)
    if (realBase === undefined || !canonicalPathWithin(boundary, realBase)) continue
    const version = activePluginVersion(realBase)
    if (version === undefined) continue
    const versionPath = join(realBase, version)
    const realVersion = safeRealpath(versionPath)
    if (realVersion === undefined || !canonicalPathWithin(realBase, realVersion)) continue
    const manifest = loadPluginManifest(realVersion)
    if (manifest === undefined || manifest.name.length === 0) continue
    const remotePluginId = REMOTE_PLUGIN_MARKETPLACES.has(parsedKey.marketplace)
      ? readRemotePluginId(realBase)
      : undefined
    const layout = manifest.format === 'agent' ? 'agent-plugin' : 'host'
    let rootIndex = 0
    for (const skillsPath of manifest.paths) {
      const candidateRoot = resolve(skillsPath)
      const realRoot = safeRealpath(candidateRoot)
      if (realRoot === undefined || !canonicalPathWithin(realVersion, realRoot)) continue
      if (!isDirectory(realRoot)) continue
      const scanned = scanRootSkills(realRoot, 'User', { layout })
      if (!canonicalPathWithin(realVersion, scanned.root)) continue
      for (const discoveryPath of scanned.skillFiles) {
        const base = readHostSkill(discoveryPath, scanned.root, 'User', 1000 + pluginIndex * 10 + rootIndex)
        if (base === undefined || !base.productAllowed) continue
        if (!canonicalPathWithin(realVersion, base.canonicalPath)) continue
        plugins.push({
          ...base,
          name: `${manifest.name}:${base.name}`,
          pluginId: parsedKey.key,
          remotePluginId,
          boundary,
          rootKind: 'plugin',
        })
      }
      rootIndex += 1
    }
    pluginIndex += 1
  }
  return plugins
}

function collectHostSkills({ roots, boundaryForRoot, config, extraSkills = [] }) {
  const skills = []
  const seen = new Set()
  roots.forEach((root, rootOrder) => {
    if (root.scope === 'System' && !config.bundledEnabled) return
    const boundary = boundaryForRoot(root)
    if (boundary === undefined) return
    const scanned = scanRootSkills(root.path, root.scope)
    if (!canonicalPathWithin(boundary, scanned.root)) return
    for (const discoveryPath of scanned.skillFiles) {
      const skill = readHostSkill(discoveryPath, scanned.root, root.scope, rootOrder)
      if (skill === undefined || !skill.productAllowed) continue
      if (!canonicalPathWithin(boundary, skill.canonicalPath)) continue
      if (seen.has(skill.canonicalPath)) continue
      seen.add(skill.canonicalPath)
      skills.push({ ...skill, boundary, rootKind: root.kind })
    }
  })
  for (const skill of extraSkills) {
    if (seen.has(skill.canonicalPath)) continue
    if (!canonicalPathWithin(skill.boundary, skill.canonicalPath)) continue
    seen.add(skill.canonicalPath)
    skills.push(skill)
  }
  applySkillConfigRules(skills, config.rules)
  return skills
}

// Discover official host roots (project .codex/skills, CODEX_HOME/skills,
// HOME/.agents/skills, CODEX_HOME/skills/.system, /etc/codex/skills, project
// .agents/skills) for skills.list/read fallback. Every scanned root and skill
// canonical path must stay inside its security boundary: the canonical cwd for
// project roots, canonical CODEX_HOME for user/system roots, canonical home
// directory for HOME/.agents/skills, and /etc/codex/skills for the admin root.
export function discoverHostSkills({
  codexHome,
  cwd,
  home = homedir(),
  adminRoot = '/etc/codex/skills',
  bundledEnabled,
  trustProject = false,
  requirementsLayers,
  requirementsPath,
} = {}) {
  const codexHomePath = resolve(String(codexHome))
  const config = readSkillsConfig(codexHomePath, {
    cwd,
    trustProject: trustProject === true,
    requirementsLayers,
    requirementsPath,
  })
  if (typeof bundledEnabled === 'boolean') config.bundledEnabled = bundledEnabled
  const { roots, projectRoot, configProjectRoot } = discoverSkillRoots(codexHomePath, cwd, home, adminRoot)
  const realCodexHome = safeRealpath(codexHomePath)
  const realCwd = typeof cwd === 'string' && cwd.length > 0 ? safeRealpath(resolve(cwd)) : undefined
  const realProjectRoot = configProjectRoot !== undefined ? safeRealpath(resolve(configProjectRoot)) : undefined
  const realAgentsProjectRoot = projectRoot !== undefined ? safeRealpath(resolve(projectRoot)) : undefined
  const realHome = safeRealpath(resolve(home))
  const realAdmin = safeRealpath(resolve(adminRoot))
  const boundaryForRoot = (root) => {
    switch (root.kind) {
      case 'project-codex':
        return realProjectRoot ?? realCwd
      case 'project-agents':
        return realAgentsProjectRoot ?? realCwd
      case 'codex-home':
      case 'system':
        return realCodexHome
      case 'home-agents':
        return realHome
      case 'admin':
        return realAdmin
      default:
        return realCodexHome
    }
  }
  const pluginSkills = discoverPluginSkills({
    codexHome: codexHomePath,
    config,
    boundary: realCodexHome,
  })
  return collectHostSkills({ roots, boundaryForRoot, config, extraSkills: pluginSkills })
}

// Backward-compatible CODEX_HOME-only host discovery (user + bundled system
// roots), used by tests/callers that only need the original confined surface.
export function discoverCodexHomeSkills(codexHome) {
  const home = resolve(String(codexHome))
  const config = readSkillsConfig(home)
  const realHome = safeRealpath(home)
  const roots = [
    { path: join(home, 'skills'), scope: 'User', kind: 'codex-home' },
    { path: join(home, 'skills', '.system'), scope: 'System', kind: 'system' },
  ]
  return collectHostSkills({ roots, boundaryForRoot: () => realHome, config })
}

function nodePathIsInside(parent, child) {
  if (parent === undefined || child === undefined) return false
  const parentResolved = resolve(parent)
  const childResolved = resolve(child)
  return childResolved === parentResolved || childResolved.startsWith(`${parentResolved}${sep}`)
}

function dshEntrySource(entry, projectRoot, dshHome, cwd) {
  if (typeof entry.source === 'string' && entry.source.length > 0) return entry.source
  if (typeof entry.filePath !== 'string' || entry.filePath.length === 0) return undefined
  if (projectRoot !== undefined) {
    if (nodePathIsInside(join(projectRoot, '.dsh', 'skills'), entry.filePath)) return 'project-dsh'
    if (nodePathIsInside(join(projectRoot, '.agents', 'skills'), entry.filePath)) return 'project-agents'
  }
  if (cwd !== undefined) {
    if (nodePathIsInside(join(cwd, '.dsh', 'skills'), entry.filePath)) return 'project-dsh'
    if (nodePathIsInside(join(cwd, '.agents', 'skills'), entry.filePath)) return 'project-agents'
  }
  if (nodePathIsInside(join(dshHome, 'skills'), entry.filePath)) return 'user-dsh'
  if (nodePathIsInside(join(homedir(), '.agents', 'skills'), entry.filePath)) return 'user-agents'
  return undefined
}

function dshScopeRank(source) {
  const rank = DSH_SOURCE_RANKS[source]
  if (rank === undefined) return 4
  if (rank <= 200) return 2
  return 3
}

function compareRows(left, right) {
  if (left.scopeRank !== right.scopeRank) return left.scopeRank - right.scopeRank
  const byName = compareBytes(left.name, right.name)
  if (byName !== 0) return byName
  const byPath = compareBytes(left.canonicalPath ?? '', right.canonicalPath ?? '')
  if (byPath !== 0) return byPath
  return (left.inputOrder ?? 0) - (right.inputOrder ?? 0)
}

function rootSlashTrimmed(value) {
  return String(value).replace(/\/+$/u, '')
}

function aliasForLocator(locator, aliasRoots) {
  let best
  for (const root of aliasRoots) {
    const value = rootSlashTrimmed(root.value)
    if (locator === value || locator.startsWith(`${value}/`)) {
      if (best === undefined || value.length > rootSlashTrimmed(best.value).length) best = root
    }
  }
  if (best === undefined) return undefined
  const suffix = locator.slice(rootSlashTrimmed(best.value).length)
  return { alias: `${best.name}${suffix}`, root: best }
}

export function buildSkillsCatalog(codexHome, dshSkills = [], options = {}) {
  const cwd = typeof options.cwd === 'string' && options.cwd.length > 0 ? options.cwd : undefined
  const pathlessHostSkills = options.pathlessHostSkills === true
  const home = typeof options.home === 'string' && options.home.length > 0 ? options.home : homedir()
  const config = readSkillsConfig(codexHome, {
    cwd,
    trustProject: options.trustProject === true,
    requirementsLayers: options.requirementsLayers,
    requirementsPath: options.requirementsPath,
  })
  const { roots, projectRoot, configProjectRoot } = discoverSkillRoots(codexHome, cwd, home)
  const codexHomePath = resolve(String(codexHome))
  const realCodexHome = safeRealpath(codexHomePath)
  const realCwd = typeof cwd === 'string' && cwd.length > 0 ? safeRealpath(resolve(cwd)) : undefined
  const realProjectRoot = configProjectRoot !== undefined ? safeRealpath(resolve(configProjectRoot)) : undefined
  const realAgentsProjectRoot = projectRoot !== undefined ? safeRealpath(resolve(projectRoot)) : undefined
  const realHome = safeRealpath(resolve(home))
  const realAdmin = safeRealpath(resolve('/etc/codex/skills'))
  const boundaryForRoot = (root) => {
    switch (root.kind) {
      case 'project-codex':
        return realProjectRoot ?? realCwd
      case 'project-agents':
        return realAgentsProjectRoot ?? realCwd
      case 'codex-home':
      case 'system':
        return realCodexHome
      case 'home-agents':
        return realHome
      case 'admin':
        return realAdmin
      default:
        return realCodexHome
    }
  }
  const hostSkills = []
  const seenCanonicalPaths = new Set()
  roots.forEach((root, rootOrder) => {
    if (root.scope === 'System' && (!config.bundledEnabled || options.disableBundledSkills === true)) return
    const boundary = pathlessHostSkills ? boundaryForRoot(root) : undefined
    if (pathlessHostSkills && boundary === undefined) return
    const scanned = scanRootSkills(root.path, root.scope)
    if (pathlessHostSkills && !canonicalPathWithin(boundary, scanned.root)) return
    for (const discoveryPath of scanned.skillFiles) {
      const skill = readHostSkill(discoveryPath, scanned.root, root.scope, rootOrder)
      if (skill === undefined || !skill.productAllowed) continue
      if (pathlessHostSkills && !canonicalPathWithin(boundary, skill.canonicalPath)) continue
      if (seenCanonicalPaths.has(skill.canonicalPath)) continue
      seenCanonicalPaths.add(skill.canonicalPath)
      hostSkills.push(skill)
    }
  })
  for (const skill of discoverPluginSkills({
    codexHome: codexHomePath,
    config,
    boundary: realCodexHome,
  })) {
    if (seenCanonicalPaths.has(skill.canonicalPath)) continue
    seenCanonicalPaths.add(skill.canonicalPath)
    hostSkills.push(skill)
  }
  applySkillConfigRules(hostSkills, config.rules)
  const hostCanonicalPaths = new Set(hostSkills.map((skill) => skill.canonicalPath))
  const hostVisibleRows = hostSkills
    .filter((skill) => !skill.hidden && skill.enabled)
    .map((skill) => ({ ...skill }))

  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const entries = []
  const array = Array.isArray(dshSkills) ? dshSkills : []
  array.forEach((raw, index) => {
    if (raw === null || typeof raw !== 'object') return
    if (typeof raw.name !== 'string' || raw.name.length === 0) return
    const description = typeof raw.description === 'string' ? raw.description : ''
    const filePath = typeof raw.filePath === 'string' && raw.filePath.length > 0
      ? raw.filePath
      : undefined
    const source = dshEntrySource(raw, projectRoot, dshHome, cwd)
    entries.push({
      name: raw.name,
      description,
      filePath,
      source,
      inputOrder: index,
      canonicalPath: filePath === undefined ? undefined : canonicalPath(filePath),
      scopeRank: filePath === undefined ? 5 : dshScopeRank(source),
      isProjectDsh: source === 'project-dsh',
    })
  })

  const addedDshNames = new Set()
  const dshPaths = new Set()
  const dshRows = []
  const addDshRow = (entry) => {
    addedDshNames.add(entry.name)
    if (entry.canonicalPath !== undefined) dshPaths.add(entry.canonicalPath)
    if (entry.filePath === undefined) {
      dshRows.push({
        kind: 'dsh-package',
        name: entry.name,
        description: entry.description,
        scopeRank: 5,
        canonicalPath: undefined,
        filePath: undefined,
        rootPath: undefined,
        inputOrder: entry.inputOrder,
      })
    } else {
      const mirrorRoot = join(String(codexHome), 'skills', '.dsh-skills')
      const resolvedMirrorRoot = resolve(mirrorRoot)
      const resolvedFilePath = resolve(entry.filePath)
      const rootPath = resolvedFilePath === resolvedMirrorRoot
        || resolvedFilePath.startsWith(`${resolvedMirrorRoot}${sep}`)
        ? mirrorRoot
        : dirname(entry.filePath)
      dshRows.push({
        kind: 'dsh-file',
        name: entry.name,
        description: entry.description,
        scopeRank: entry.scopeRank,
        canonicalPath: entry.canonicalPath,
        filePath: entry.filePath,
        rootPath,
        inputOrder: entry.inputOrder,
      })
    }
  }

  // project-dsh is higher priority than DSH project-agents (and official Repo
  // `.agents/skills` overlap), while official System/Admin skills still win.
  for (const entry of entries) {
    if (!entry.isProjectDsh) continue
    if (entry.canonicalPath !== undefined
      && (hostCanonicalPaths.has(entry.canonicalPath) || dshPaths.has(entry.canonicalPath))) continue
    if (addedDshNames.has(entry.name)) continue
    if (hostVisibleRows.some((row) => row.name === entry.name && row.scopeRank <= 1)) continue
    for (let i = hostVisibleRows.length - 1; i >= 0; i -= 1) {
      if (hostVisibleRows[i].name === entry.name) hostVisibleRows.splice(i, 1)
    }
    addDshRow(entry)
  }

  for (const entry of entries) {
    if (entry.isProjectDsh) continue
    if (entry.canonicalPath !== undefined
      && (hostCanonicalPaths.has(entry.canonicalPath) || dshPaths.has(entry.canonicalPath))) continue
    if (addedDshNames.has(entry.name)) continue
    if (hostVisibleRows.some((row) => row.name === entry.name)) continue
    addDshRow(entry)
  }

  const fileRows = [...hostVisibleRows, ...dshRows.filter((row) => row.kind === 'dsh-file')]
  fileRows.sort(compareRows)
  const packageRows = dshRows
    .filter((row) => row.kind === 'dsh-package')
    .sort((left, right) => left.inputOrder - right.inputOrder)
  const disabledSkillNames = new Set(
    Array.isArray(options.disabledSkillNames)
      ? options.disabledSkillNames.filter((name) => typeof name === 'string' && name.length > 0)
      : [],
  )
  if (disabledSkillNames.size > 0) {
    for (let i = fileRows.length - 1; i >= 0; i -= 1) {
      if (disabledSkillNames.has(fileRows[i].name)) fileRows.splice(i, 1)
    }
    for (let i = packageRows.length - 1; i >= 0; i -= 1) {
      if (disabledSkillNames.has(packageRows[i].name)) packageRows.splice(i, 1)
    }
  }
  const disabledSkillPaths = new Set(
    (Array.isArray(options.disabledSkillPaths) ? options.disabledSkillPaths : [])
      .filter((path) => typeof path === 'string' && path.length > 0)
      .flatMap((path) => [path, canonicalPath(path)]),
  )
  if (disabledSkillPaths.size > 0) {
    for (let i = fileRows.length - 1; i >= 0; i -= 1) {
      const row = fileRows[i]
      if (row.canonicalPath !== undefined
        && (disabledSkillPaths.has(row.canonicalPath) || disabledSkillPaths.has(canonicalPath(row.canonicalPath)))) {
        fileRows.splice(i, 1)
      }
    }
  }

  const rootPlan = []
  const rootByKey = new Map()
  const addAliasRoot = (value, preferredOrder = Number.MAX_SAFE_INTEGER) => {
    const key = rootSlashTrimmed(value)
    const canonical = canonicalPath(value)
    const existing = rootByKey.get(key) ?? rootByKey.get(canonical)
    if (existing !== undefined) return existing
    const entry = { value, name: undefined, order: preferredOrder, seq: rootPlan.length }
    rootPlan.push(entry)
    rootByKey.set(key, entry)
    rootByKey.set(canonical, entry)
    return entry
  }
  const hostRootsByOrder = new Map()
  for (const row of fileRows) {
    if (row.kind !== 'host' || pathlessHostSkills) continue
    if (!hostRootsByOrder.has(row.rootPath) || hostRootsByOrder.get(row.rootPath) > row.rootOrder) {
      hostRootsByOrder.set(row.rootPath, row.rootOrder)
    }
  }
  const orderedHostRoots = [...hostRootsByOrder.entries()]
    .sort((left, right) => left[1] - right[1])
  for (const [rootPath, order] of orderedHostRoots) {
    addAliasRoot(rootPath, order)
  }
  for (const row of fileRows) {
    if (row.kind === 'dsh-file') addAliasRoot(row.rootPath, Number.MAX_SAFE_INTEGER)
  }
  rootPlan.sort((left, right) => (left.order - right.order) || (left.seq - right.seq))
  rootPlan.forEach((root, index) => { root.name = `r${index}` })

  const lines = []
  const usedRoots = new Set()
  const handleEntries = [...fileRows, ...packageRows].map((row) => ({
    key: row,
    kind: row.kind === 'host' ? 'host' : 'service',
    rawName: row.name,
    hostLocator: row.kind === 'host' ? hostReadLocator(row) : undefined,
    sortKey: row.canonicalPath ?? row.filePath ?? row.rootPath ?? '',
  }))
  const handles = allocateSkillHandles(handleEntries)
  let promptEscaped = false
  const renderPromptText = (value) => {
    const raw = String(value ?? '')
    const escaped = escapePromptText(raw)
    if (escaped !== raw) promptEscaped = true
    return escaped
  }
  for (const row of fileRows) {
    if (row.kind === 'host' && pathlessHostSkills) {
      const handle = handles.get(row)
      lines.push(`- ${renderPromptText(handle)}`)
      continue
    }
    let locator
    if (row.kind === 'host') {
      const alias = aliasForLocator(row.displayPath, rootPlan)
      locator = alias?.alias ?? row.displayPath
      if (alias !== undefined) usedRoots.add(alias.root.name)
    } else {
      const root = rootByKey.get(rootSlashTrimmed(row.rootPath))
        ?? rootByKey.get(canonicalPath(row.rootPath))
      let file = basename(row.filePath) || SKILL_FILE
      if (row.kind === 'dsh-file' && typeof row.rootPath === 'string' && row.rootPath.length > 0) {
        const rel = relative(row.rootPath, row.filePath).replaceAll('\\', '/')
        if (rel.length > 0 && !rel.startsWith('../')) file = rel
      }
      locator = `${root.name}/${file}`
      usedRoots.add(root.name)
    }
    const displayName = pathlessHostSkills && row.kind === 'dsh-file' ? handles.get(row) : row.name
    lines.push(`- ${renderPromptText(displayName)}: (file: ${renderPromptText(locator)})`)
  }
  for (const row of packageRows) {
    const nameText = renderPromptText(handles.get(row))
    lines.push(`- ${nameText}: (package: ${nameText})`)
  }

  let rootLines = rootPlan
    .filter((root) => usedRoots.has(root.name))
    .map((root) => `- \`${root.name}\` = \`${renderPromptText(root.value)}\``)
  if (rootLines.length === 0 && !pathlessHostSkills) {
    const systemRoot = join(codexHome, 'skills', '.system')
    rootLines = [`- \`r0\` = \`${renderPromptText(systemRoot)}\``]
  }
  let available = lines.length > 0 ? lines.join('\n') : '- (no skills installed)'
  if (promptEscaped) {
    available += '\n(Escaped entries above use XML character references; decode &lt;, &gt;, &amp;, &#96; and numeric references before using a path. skills.read also accepts escaped package names.)'
  }
  const hasPackages = packageRows.length > 0
  return { rootLines, available, hasPackages }
}

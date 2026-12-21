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
import { basename, dirname, join, resolve, sep } from 'node:path'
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

function parseTomlValue(raw) {
  const text = raw.trim()
  if (text === 'true') return true
  if (text === 'false') return false
  if (text.startsWith('"') || text.startsWith("'")) return parseTomlString(text)
  if (text.startsWith('{') && text.endsWith('}')) {
    const table = {}
    for (const part of text.slice(1, -1).split(',')) {
      const pair = splitTomlAssignment(part.trim())
      if (pair === undefined) continue
      const value = parseTomlValue(pair[1])
      if (value !== undefined) table[pair[0]] = value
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

function parseSkillsConfigToml(text) {
  const parsed = { bundledEnabled: undefined, bundledSpecified: false, configs: [], plugins: {}, malformed: false }
  let section = 'root'
  let currentConfig
  let currentPlugin
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = stripTomlComment(rawLine).trim()
    if (line.length === 0) continue
    if (line.startsWith('[[') && line.endsWith(']]')) {
      const parts = parseTomlHeaderKey(line.slice(2, -2))
      if (parts.length === 2 && parts[0] === 'skills' && parts[1] === 'config') {
        currentConfig = {}
        parsed.configs.push(currentConfig)
        section = 'skills.config'
      } else {
        currentConfig = undefined
        section = 'other'
      }
      currentPlugin = undefined
      continue
    }
    if (line.startsWith('[') && line.endsWith(']')) {
      const parts = parseTomlHeaderKey(line.slice(1, -1))
      currentConfig = undefined
      currentPlugin = undefined
      if (parts.length === 1 && parts[0] === 'skills') section = 'skills'
      else if (parts.length === 2 && parts[0] === 'skills' && parts[1] === 'bundled') section = 'skills.bundled'
      else if (parts.length === 2 && parts[0] === 'plugins' && parts[1].length > 0) {
        section = 'plugins'
        currentPlugin = parts[1]
        if (parsed.plugins[currentPlugin] === undefined) {
          parsed.plugins[currentPlugin] = { enabled: true, enabledSpecified: false }
        }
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
    } else if (section === 'plugins' && currentPlugin !== undefined && key === 'enabled') {
      if (typeof value === 'boolean') {
        parsed.plugins[currentPlugin].enabled = value
        parsed.plugins[currentPlugin].enabledSpecified = true
      } else {
        parsed.malformed = true
      }
    }
  }
  return parsed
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

// Read effective skills-related configuration. `skills.config` rules come only
// from the user layer (matching official skill_config_rules_from_stack), while
// `skills.bundled.enabled` and enabled plugins follow effective config merging:
// user config plus trusted project `.codex/config.toml` layers from project
// root down to cwd (nearest/deepest layer has highest precedence).
export function readSkillsConfig(codexHome, options = {}) {
  const codexHomePath = resolve(String(codexHome))
  const userParsed = parseConfigFile(join(codexHomePath, 'config.toml'))
  let bundledEnabled = userParsed?.bundledSpecified ? userParsed.bundledEnabled : true
  const rules = userParsed === undefined ? [] : rulesFromConfigEntries(userParsed.configs ?? [])
  const plugins = new Map()
  if (userParsed !== undefined) {
    for (const [key, entry] of Object.entries(userParsed.plugins ?? {})) {
      plugins.set(key, { enabled: entry.enabledSpecified ? entry.enabled : true })
    }
  }
  if (options.trustProject === true && typeof options.cwd === 'string' && options.cwd.length > 0) {
    const configProjectRoot = findProjectRootWith(options.cwd, configGitMarker)
    if (configProjectRoot !== undefined) {
      const projectDirs = ancestorsInclusive(options.cwd, configProjectRoot).reverse()
      for (const dir of projectDirs) {
        const parsed = parseConfigFile(join(dir, '.codex', 'config.toml'))
        if (parsed === undefined) continue
        if (parsed.bundledSpecified) bundledEnabled = parsed.bundledEnabled
        for (const [key, entry] of Object.entries(parsed.plugins ?? {})) {
          const existing = plugins.get(key)
          if (existing === undefined) {
            plugins.set(key, { enabled: entry.enabledSpecified ? entry.enabled : true })
          } else if (entry.enabledSpecified) {
            existing.enabled = entry.enabled
          }
        }
      }
    }
  }
  const enabledPlugins = [...plugins.entries()]
    .filter(([, entry]) => entry.enabled === true)
    .map(([key]) => key)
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

function scanRootSkills(rootPath, scope) {
  const canonicalRoot = canonicalPath(rootPath)
  if (!isDirectory(canonicalRoot)) return { root: canonicalRoot, skillFiles: [] }
  const systemLayout = scope === 'System'
  const maxDepth = systemLayout ? 1 : MAX_SCAN_DEPTH
  const directChildren = systemLayout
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

function validPluginSegment(value) {
  return typeof value === 'string' && value.length > 0
    && value !== '.' && value !== '..'
    && !/[\\/\u0000]/u.test(value) && !/\p{Cc}/u.test(value)
}

function parsePluginKey(key) {
  if (typeof key !== 'string') return undefined
  const at = key.lastIndexOf('@')
  if (at <= 0 || at === key.length - 1) return undefined
  const plugin = key.slice(0, at)
  const marketplace = key.slice(at + 1)
  if (!validPluginSegment(plugin) || !validPluginSegment(marketplace)) return undefined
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
  if (versions.includes('1.0.0')) return '1.0.0'
  return versions[versions.length - 1]
}

function readRemotePluginId(pluginBaseDir) {
  const metadataPath = join(pluginBaseDir, '.codex-remote-plugin-install.json')
  try {
    const info = lstatSync(metadataPath)
    if (!info.isFile() || info.isSymbolicLink()) return undefined
    const parsed = JSON.parse(readFileSync(metadataPath, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || parsed.schema_version !== 1) return undefined
    const remote = typeof parsed.remote_plugin_id === 'string' ? parsed.remote_plugin_id.trim() : ''
    return remote.length > 0 ? remote : undefined
  } catch {
    return undefined
  }
}

function loadPluginManifest(pluginRoot, fallbackName) {
  const manifestPath = join(pluginRoot, '.codex-plugin', 'plugin.json')
  let contents
  try {
    const info = lstatSync(manifestPath)
    if (!info.isFile() || info.isSymbolicLink()) return undefined
    contents = readFileSync(manifestPath, 'utf8')
  } catch {
    return undefined
  }
  let parsed
  try {
    parsed = JSON.parse(contents)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const name = typeof parsed.name === 'string' && parsed.name.trim().length > 0
    ? parsed.name.trim()
    : fallbackName
  let rawSkills = parsed.skills
  if (rawSkills === undefined && parsed.paths !== null && typeof parsed.paths === 'object' && !Array.isArray(parsed.paths)) {
    rawSkills = parsed.paths.skills
  }
  let paths = []
  if (typeof rawSkills === 'string') paths = [rawSkills]
  else if (Array.isArray(rawSkills)) paths = rawSkills.filter((entry) => typeof entry === 'string')
  else if (rawSkills !== null && typeof rawSkills === 'object' && Array.isArray(rawSkills.paths)) {
    paths = rawSkills.paths.filter((entry) => typeof entry === 'string')
  }
  if (paths.length === 0 && isDirectory(join(pluginRoot, 'skills'))) paths = ['./skills']
  return { name, paths }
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
    const manifest = loadPluginManifest(realVersion, parsedKey.plugin)
    if (manifest === undefined || manifest.name.length === 0) continue
    const remotePluginId = readRemotePluginId(realBase)
    let rootIndex = 0
    for (const skillsPath of manifest.paths) {
      if (skillsPath.length === 0 || skillsPath.startsWith('/') || /^[A-Za-z]:/.test(skillsPath)) continue
      if (skillsPath.split(/[\\/]+/u).some((segment) => segment === '..')) continue
      const candidateRoot = resolve(realVersion, skillsPath)
      const realRoot = safeRealpath(candidateRoot)
      if (realRoot === undefined || !canonicalPathWithin(realVersion, realRoot)) continue
      if (!isDirectory(realRoot)) continue
      const scanned = scanRootSkills(realRoot, 'User')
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
} = {}) {
  const codexHomePath = resolve(String(codexHome))
  const config = readSkillsConfig(codexHomePath, { cwd, trustProject: trustProject === true })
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
  const config = readSkillsConfig(codexHome, { cwd, trustProject: options.trustProject === true })
  const { roots, projectRoot } = discoverSkillRoots(codexHome, cwd, home)
  const hostSkills = []
  const seenCanonicalPaths = new Set()
  roots.forEach((root, rootOrder) => {
    if (root.scope === 'System' && !config.bundledEnabled) return
    const scanned = scanRootSkills(root.path, root.scope)
    for (const discoveryPath of scanned.skillFiles) {
      const skill = readHostSkill(discoveryPath, scanned.root, root.scope, rootOrder)
      if (skill === undefined || !skill.productAllowed) continue
      if (seenCanonicalPaths.has(skill.canonicalPath)) continue
      seenCanonicalPaths.add(skill.canonicalPath)
      hostSkills.push(skill)
    }
  })
  const realCodexHome = safeRealpath(resolve(String(codexHome)))
  for (const skill of discoverPluginSkills({
    codexHome: resolve(String(codexHome)),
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
      dshRows.push({
        kind: 'dsh-file',
        name: entry.name,
        description: entry.description,
        scopeRank: entry.scopeRank,
        canonicalPath: entry.canonicalPath,
        filePath: entry.filePath,
        rootPath: dirname(entry.filePath),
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
  const visibleNameCounts = new Map()
  for (const row of [...fileRows, ...packageRows]) {
    visibleNameCounts.set(row.name, (visibleNameCounts.get(row.name) ?? 0) + 1)
  }
  for (const row of fileRows) {
    if (row.kind === 'host' && pathlessHostSkills) {
      const qualified = (visibleNameCounts.get(row.name) ?? 0) > 1 || isReservedHostReadName(row.name)
      lines.push(`- ${qualified ? hostReadLocator(row) : row.name}`)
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
      const file = basename(row.filePath) || SKILL_FILE
      locator = `${root.name}/${file}`
      usedRoots.add(root.name)
    }
    lines.push(`- ${row.name}: (file: ${locator})`)
  }
  for (const row of packageRows) {
    lines.push(`- ${row.name}: (package: ${row.name})`)
  }

  let rootLines = rootPlan
    .filter((root) => usedRoots.has(root.name))
    .map((root) => `- \`${root.name}\` = \`${root.value}\``)
  if (rootLines.length === 0 && !pathlessHostSkills) {
    const systemRoot = join(codexHome, 'skills', '.system')
    rootLines = [`- \`r0\` = \`${systemRoot}\``]
  }
  const available = lines.length > 0 ? lines.join('\n') : '- (no skills installed)'
  const hasPackages = packageRows.length > 0
  return { rootLines, available, hasPackages }
}

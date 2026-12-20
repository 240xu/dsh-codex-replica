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
        const products = policy.products
        if (!Array.isArray(products)) return { valid: false }
        for (const product of products) {
          if (!isYamlScalar(product) || product.kind !== 'string') return { valid: false }
        }
      }
    }
  }
  return { valid: true, allowImplicitInvocation }
}

function skillAllowsImplicitInvocation(skillPath) {
  const metadataPath = join(dirname(skillPath), METADATA_DIR, METADATA_FILE)
  try {
    const info = statSync(metadataPath)
    if (!info.isFile()) return true
    const contents = readFileSync(metadataPath, 'utf8')
    const parsed = parseMetadataPolicy(contents)
    if (!parsed.valid) return true
    return parsed.allowImplicitInvocation !== false
  } catch {
    return true
  }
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

export function discoverSkillRoots(codexHome, cwd) {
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
      roots.push({ path: join(dotCodex, 'skills'), scope: 'Repo' })
    }
  }
  const userRoot = join(codexHome, 'skills')
  const homeAgentsRoot = join(homedir(), '.agents', 'skills')
  const systemRoot = join(userRoot, '.system')
  roots.push({ path: userRoot, scope: 'User' })
  roots.push({ path: homeAgentsRoot, scope: 'User' })
  roots.push({ path: systemRoot, scope: 'System' })
  roots.push({ path: '/etc/codex/skills', scope: 'Admin' })
  // Repository .agents/skills roots use host_roots.rs's lighter marker probe
  // and are appended after user/system roots, from project root down to cwd.
  const projectRoot = findProjectRootWith(cwd, anyGitMarker)
  if (projectRoot !== undefined) {
    const projectDirs = ancestorsInclusive(cwd, projectRoot).reverse()
    for (const dir of projectDirs) {
      const agentsSkills = join(dir, '.agents', 'skills')
      if (isDirectory(agentsSkills)) roots.push({ path: agentsSkills, scope: 'Repo' })
    }
  }
  const deduped = []
  const seen = new Set()
  for (const root of roots) {
    if (seen.has(root.path)) continue
    seen.add(root.path)
    deduped.push(root)
  }
  return { roots: deduped, projectRoot }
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
    hidden: !skillAllowsImplicitInvocation(canonicalSkillPath),
  }
}

function canonicalPathWithin(root, candidate) {
  return candidate === root || candidate.startsWith(`${root}${sep}`)
}

// Discover host skills whose canonical files live under CODEX_HOME/skills
// (user + bundled system roots) in official host-list order. This is the
// read-only fallback surface for skills__list / skills__read when DSH's own
// ctx.skills providers do not contain CODEX_HOME host skills. Paths escaping
// the canonical CODEX_HOME are rejected.
export function discoverCodexHomeSkills(codexHome) {
  const home = resolve(String(codexHome))
  let realHome
  try {
    realHome = realpathSync(home)
  } catch {
    return []
  }
  const roots = [
    { path: join(home, 'skills'), scope: 'User' },
    { path: join(home, 'skills', '.system'), scope: 'System' },
  ]
  const skills = []
  const seen = new Set()
  roots.forEach((root, rootOrder) => {
    const scanned = scanRootSkills(root.path, root.scope)
    for (const discoveryPath of scanned.skillFiles) {
      const skill = readHostSkill(discoveryPath, scanned.root, root.scope, rootOrder)
      if (skill === undefined) continue
      if (!canonicalPathWithin(realHome, skill.canonicalPath)) continue
      if (seen.has(skill.canonicalPath)) continue
      seen.add(skill.canonicalPath)
      skills.push(skill)
    }
  })
  return skills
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
  const { roots, projectRoot } = discoverSkillRoots(codexHome, cwd)
  const hostSkills = []
  const seenCanonicalPaths = new Set()
  roots.forEach((root, rootOrder) => {
    const scanned = scanRootSkills(root.path, root.scope)
    for (const discoveryPath of scanned.skillFiles) {
      const skill = readHostSkill(discoveryPath, scanned.root, root.scope, rootOrder)
      if (skill === undefined) continue
      if (seenCanonicalPaths.has(skill.canonicalPath)) continue
      seenCanonicalPaths.add(skill.canonicalPath)
      hostSkills.push(skill)
    }
  })
  const hostCanonicalPaths = new Set(hostSkills.map((skill) => skill.canonicalPath))
  const hostVisibleRows = hostSkills
    .filter((skill) => !skill.hidden)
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
  for (const row of fileRows) {
    if (row.kind === 'host' && pathlessHostSkills) {
      lines.push(`- ${row.name}`)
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

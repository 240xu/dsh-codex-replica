// Materialize DSH skills into a Codex-owned skills mirror directory.
//
// The model must only ever see Codex-style skill roots (`$CODEX_HOME/skills/...`)
// and must read skill bodies with ordinary file tools. Directory-backed DSH
// skills are linked as whole skill directories (so relative references stay
// readable); package skills without a path are exported as a SKILL.md file.
// Only `$CODEX_HOME/skills/.dsh-skills` is owned and cleaned by this module.

import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

export const DSH_SKILLS_MIRROR_DIR = '.dsh-skills'
export const DSH_SKILLS_MIRROR_TEMP_PREFIX = '.dsh-skills-tmp-'
export const DSH_SKILLS_CLEANUP_GRACE_MS = 30_000
const STALE_TEMP_FILE = /^\.SKILL\.md\.\d+\.\d+\.tmp$/

export function dshSkillsMirrorRoot(codexHome) {
  return join(codexHome, 'skills', DSH_SKILLS_MIRROR_DIR)
}

export function safeSkillMirrorName(name) {
  const sanitized = String(name ?? '').replace(/[^A-Za-z0-9_.-]/g, '_')
  if (sanitized.length === 0 || sanitized === '.' || sanitized === '..') return '_'
  return sanitized
}

function realSourceDir(path) {
  const resolved = resolve(path)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

// Skills are namespaced by kind and source identity so same-named file-backed
// skills from different projects, same-named content-only skills with different
// bodies, and file/content name collisions never overwrite each other's mirror.
export function mirroredSkillDirName(entry) {
  const safeName = safeSkillMirrorName(entry?.name)
  if (typeof entry?.filePath === 'string' && entry.filePath.length > 0) {
    const realDir = realSourceDir(dirname(entry.filePath))
    const shortHash = createHash('sha256').update(realDir).digest('hex').slice(0, 8)
    return `file-${safeName}-${shortHash}`
  }
  if (typeof entry?.content === 'string') {
    const shortHash = createHash('sha256').update(entry.content).digest('hex').slice(0, 8)
    return `content-${safeName}-${shortHash}`
  }
  return `package-${safeName}`
}

function lstatIfExists(path) {
  try {
    return lstatSync(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

function removeEntry(path) {
  let info
  try {
    info = lstatSync(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  if (info.isSymbolicLink() || info.isFile()) unlinkSync(path)
  else rmSync(path, { recursive: true, force: true })
}

function linkPointsTo(target, realDir) {
  try {
    const link = readlinkSync(target)
    return resolve(dirname(target), link) === resolve(realDir)
  } catch {
    return false
  }
}

function linkMatchesTargets(target, dirs) {
  let link
  try {
    link = readlinkSync(target)
  } catch {
    return false
  }
  const resolved = resolve(dirname(target), link)
  for (const dir of dirs) {
    if (resolved === resolve(dir)) return true
    try {
      if (realpathSync(resolved) === realpathSync(dir)) return true
    } catch {
      // Target missing or unreadable; keep checking other spellings.
    }
  }
  return false
}

function tightenMirrorMode(path, expected, mode) {
  try {
    const info = lstatSync(path)
    if (info.isSymbolicLink()) return
    if (expected === 'dir' ? !info.isDirectory() : !info.isFile()) return
    if ((info.mode & 0o077) !== 0) chmodSync(path, mode)
  } catch {
    // Best effort: tightening permissions must not fail a valid mirror.
  }
}

function randomSuffix() {
  return `${process.pid}-${Date.now().toString(36)}-${randomBytes(6).toString('hex')}`
}

function unmirroredEntries(entries) {
  return (Array.isArray(entries) ? entries : []).map((entry) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry
    const mapped = { ...entry, unmirrored: true }
    delete mapped.filePath
    return mapped
  })
}

function mirroredContentMatches(dir, content) {
  const file = join(dir, 'SKILL.md')
  try {
    // Never read FIFOs/devices or follow a swapped-in non-regular entry:
    // statSync follows symlinks to regular files (accepted) but reports a
    // FIFO target as non-file, which returns false without blocking.
    if (!statSync(file).isFile()) return false
    return readFileSync(file, 'utf8') === content
  } catch {
    return false
  }
}

function reuseMatchingContentDir(dir, content) {
  if (!mirroredContentMatches(dir, content)) return false
  tightenMirrorMode(dir, 'dir', 0o700)
  tightenMirrorMode(join(dir, 'SKILL.md'), 'file', 0o600)
  return true
}

function publishContentDir(root, targetDir, content) {
  const existing = lstatIfExists(targetDir)
  if (existing !== undefined) {
    if (existing.isDirectory() && !existing.isSymbolicLink() && reuseMatchingContentDir(targetDir, content)) {
      return
    }
    removeEntry(targetDir)
  }
  const temporary = join(root, `${DSH_SKILLS_MIRROR_TEMP_PREFIX}content-${randomSuffix()}`)
  let temporaryExists = false
  try {
    mkdirSync(temporary, { mode: 0o700 })
    temporaryExists = true
    writeFileSync(join(temporary, 'SKILL.md'), content, { mode: 0o600 })
    try {
      renameSync(temporary, targetDir)
      temporaryExists = false
      return
    } catch (error) {
      const code = error?.code
      if (code !== 'EEXIST' && code !== 'ENOTEMPTY' && code !== 'EISDIR') throw error
    }
    // Another session published the same hashed target (or state changed)
    // between our lstat and rename. Reuse it when the body matches; otherwise
    // replace it once and retry.
    const current = lstatIfExists(targetDir)
    if (current !== undefined) {
      if (current.isDirectory() && !current.isSymbolicLink() && reuseMatchingContentDir(targetDir, content)) {
        return
      }
      removeEntry(targetDir)
    }
    renameSync(temporary, targetDir)
    temporaryExists = false
  } finally {
    if (temporaryExists) {
      try { removeEntry(temporary) } catch { /* best effort */ }
    }
  }
}

function ensureDirectorySymlink(root, target, realDir) {
  const existing = lstatIfExists(target)
  if (existing !== undefined) {
    if (existing.isSymbolicLink()) {
      if (linkPointsTo(target, realDir)) return
      removeEntry(target)
    } else if (existing.isDirectory()) {
      // Never delete another session's valid directory entry to make room for
      // a symlink; namespaced names make this a genuine collision.
      if (existsSync(join(target, 'SKILL.md'))) {
        throw new Error(`skills mirror target collides with an existing directory: ${target}`)
      }
      removeEntry(target)
    } else {
      removeEntry(target)
    }
  }
  const temporary = join(root, `${DSH_SKILLS_MIRROR_TEMP_PREFIX}symlink-${randomSuffix()}`)
  let temporaryExists = false
  let published = false
  try {
    symlinkSync(realDir, temporary, 'dir')
    temporaryExists = true
    try {
      renameSync(temporary, target)
      temporaryExists = false
      published = true
    } catch (error) {
      const code = error?.code
      if (code !== 'EEXIST' && code !== 'ENOTEMPTY' && code !== 'EISDIR' && code !== 'EPERM') {
        throw error
      }
      const current = lstatIfExists(target)
      if (current === undefined) {
        renameSync(temporary, target)
        temporaryExists = false
        published = true
      } else if (current.isSymbolicLink() && linkPointsTo(target, realDir)) {
        // Another session published the same link; treat as success.
        published = true
      } else if (current.isDirectory() && existsSync(join(target, 'SKILL.md'))) {
        throw new Error(`skills mirror target collides with an existing directory: ${target}`)
      } else if (!current.isDirectory()) {
        removeEntry(target)
        renameSync(temporary, target)
        temporaryExists = false
        published = true
      }
    }
    if (!published) {
      throw new Error(`could not publish skills mirror symlink: ${target}`)
    }
  } finally {
    if (temporaryExists) {
      try { unlinkSync(temporary) } catch { /* best effort */ }
    }
  }
}

function cleanStaleTempFiles(dir, cutoff) {
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    if (!STALE_TEMP_FILE.test(name)) continue
    const path = join(dir, name)
    try {
      const info = lstatSync(path)
      if (!info.isFile() || info.isSymbolicLink()) continue
      if (info.mtimeMs <= cutoff) removeEntry(path)
    } catch {
      // Best effort: keep entries whose state cannot be inspected safely.
    }
  }
}

function containsNestedSkill(dir, depth = 0) {
  if (depth > 8) return false
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return false
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    if (entry.isFile() && entry.name === 'SKILL.md') return true
    if (entry.isDirectory() && containsNestedSkill(join(dir, entry.name), depth + 1)) return true
  }
  return false
}

/**
 * Mirror DSH skill entries into `$CODEX_HOME/skills/.dsh-skills`.
 * Returns new entries with `filePath` rewritten to the mirror; entries that
 * cannot be mirrored keep their pathless fallback and are marked
 * `unmirrored: true`.
 */
export function mirrorDshSkills(codexHome, entries = []) {
  const input = Array.isArray(entries) ? entries : []
  if (typeof codexHome !== 'string' || codexHome.length === 0) {
    return unmirroredEntries(input)
  }
  const root = dshSkillsMirrorRoot(codexHome)
  const rootResolved = resolve(root)
  // The mirror root is plugin-owned. If it is a symlink (or another non-dir),
  // never traverse it — cleanup could otherwise delete data outside CODEX_HOME.
  try {
    const rootInfo = lstatSync(root)
    if (rootInfo.isSymbolicLink()) unlinkSync(root)
    else if (!rootInfo.isDirectory()) throw new Error(`skills mirror root is not a directory: ${root}`)
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      // Fail closed to package fallback rather than touching an unsafe root or
      // exposing an unmirrored host path.
      return unmirroredEntries(input)
    }
  }
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 })
  } catch {
    return unmirroredEntries(input)
  }
  tightenMirrorMode(root, 'dir', 0o700)
  const rootReal = realSourceDir(root)
  const desired = new Set()
  const protectedNames = new Set()
  const mapped = []
  const legacyFileAliases = []
  const legacyContentAliases = []
  for (const entry of input) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      mapped.push(entry)
      continue
    }
    if (typeof entry.name !== 'string' || entry.name.length === 0) {
      const mappedEntry = { ...entry, unmirrored: true }
      delete mappedEntry.filePath
      mapped.push(mappedEntry)
      continue
    }
    const mappedEntry = { ...entry }
    const rawPath = typeof entry.filePath === 'string' && entry.filePath.length > 0
      ? entry.filePath
      : undefined
    const sourceDir = rawPath === undefined ? undefined : realSourceDir(resolve(dirname(rawPath)))
    let insideBase
    if (sourceDir !== undefined) {
      if (sourceDir === rootResolved || sourceDir === rootReal) insideBase = sourceDir
      else if (sourceDir.startsWith(`${rootReal}${sep}`)) insideBase = rootReal
      else if (sourceDir.startsWith(`${rootResolved}${sep}`)) insideBase = rootResolved
    }
    const isSelfSource = sourceDir !== undefined && (sourceDir === rootResolved || sourceDir === rootReal)
    const isDirectChildSource = insideBase !== undefined && !isSelfSource && dirname(sourceDir) === insideBase
    const safeName = isDirectChildSource ? basename(sourceDir) : mirroredSkillDirName(entry)
    const targetDir = join(root, safeName)
    try {
      if (rawPath !== undefined) {
        const sourceFile = join(sourceDir, basename(rawPath) || 'SKILL.md')
        if (!existsSync(sourceFile)) {
          delete mappedEntry.filePath
          mappedEntry.unmirrored = true
        } else if (insideBase !== undefined) {
          if (isDirectChildSource && realSourceDir(targetDir) === sourceDir) {
            mappedEntry.filePath = join(targetDir, basename(rawPath) || 'SKILL.md')
            desired.add(safeName)
          } else {
            // Never create a self symlink or map nested sources inside the
            // mirror. Protect nested source directories from this call's
            // cleanup so rejecting the entry does not delete its files.
            if (!isSelfSource) {
              for (const base of new Set([rootResolved, rootReal])) {
                if (sourceDir === base || !sourceDir.startsWith(`${base}${sep}`)) continue
                const top = relative(base, sourceDir).split(sep)[0]
                if (top.length > 0) protectedNames.add(top)
              }
            }
            delete mappedEntry.filePath
            mappedEntry.unmirrored = true
          }
        } else {
          ensureDirectorySymlink(root, targetDir, sourceDir)
          mappedEntry.filePath = join(targetDir, basename(rawPath) || 'SKILL.md')
          desired.add(safeName)
          const legacyName = safeSkillMirrorName(entry.name)
          if (legacyName !== safeName) {
            // Pre-0.2.15 used sha256(resolve(dirname(filePath))) for the alias
            // name and linked to the resolved (possibly symlinked) path;
            // 0.2.15+ used realpath. Match both spellings and targets.
            const legacySourceDirs = [...new Set([resolve(dirname(rawPath)), sourceDir])]
            const legacyNames = new Set([legacyName])
            for (const legacySourceDir of legacySourceDirs) {
              const sourceHash = createHash('sha256').update(legacySourceDir).digest('hex').slice(0, 8)
              legacyNames.add(`${legacyName}-${sourceHash}`)
            }
            for (const name of legacyNames) legacyFileAliases.push({ name, sourceDirs: legacySourceDirs })
          }
        }
      } else if (typeof entry.content === 'string') {
        publishContentDir(root, targetDir, entry.content)
        mappedEntry.filePath = join(targetDir, 'SKILL.md')
        desired.add(safeName)
        const legacyName = safeSkillMirrorName(entry.name)
        if (legacyName !== safeName) legacyContentAliases.push({ name: legacyName, content: entry.content })
      } else {
        mappedEntry.unmirrored = true
      }
    } catch {
      // Fail open to the skills-tool fallback rather than exposing an
      // unmirrored host path that may be unreadable.
      delete mappedEntry.filePath
      mappedEntry.unmirrored = true
    }
    mapped.push(mappedEntry)
  }
  try {
    if (existsSync(root)) {
      const cutoff = Date.now() - DSH_SKILLS_CLEANUP_GRACE_MS
      for (const name of readdirSync(root)) {
        if (desired.has(name)) {
          const target = join(root, name)
          try {
            const info = lstatSync(target)
            if (info.isDirectory() && !info.isSymbolicLink()) cleanStaleTempFiles(target, cutoff)
          } catch {
            // Keep entries whose state cannot be inspected safely.
          }
          continue
        }
        if (protectedNames.has(name)) continue
        const target = join(root, name)
        try {
          const info = lstatSync(target)
          if (info.isFile() && STALE_TEMP_FILE.test(name)) {
            if (info.mtimeMs <= cutoff) removeEntry(target)
            continue
          }
          if (name.startsWith(DSH_SKILLS_MIRROR_TEMP_PREFIX)) {
            // Temporary/uncommitted entries are skipped while fresh so a
            // concurrent creator is never raced; stale leftovers are reaped.
            if (info.mtimeMs <= cutoff) removeEntry(target)
            continue
          }
          // Sessions sharing one CODEX_HOME may have different skill sets.
          // Keep valid entries that this snapshot does not know about; only
          // prune entries that are clearly broken (dangling links or mirror
          // directories without a SKILL.md) and respect the grace window for
          // real directories that may still be under construction.
          if (info.isSymbolicLink()) {
            if (!existsSync(target) || !existsSync(join(target, 'SKILL.md'))) removeEntry(target)
          } else if (info.isDirectory()) {
            if (existsSync(join(target, 'SKILL.md'))) {
              cleanStaleTempFiles(target, cutoff)
            } else if (containsNestedSkill(target)) {
              // Keep nested skill sources/directories owned by another session.
            } else if (info.mtimeMs <= cutoff) {
              removeEntry(target)
            }
          }
        } catch {
          // Keep entries whose state cannot be inspected safely.
        }
      }
    }
  } catch {
    // Cleanup is best effort and limited to the plugin-owned mirror dir.
  }
  // Migrate provable legacy generation aliases (pre-hashed bare names and
  // `<name>-<hash>` symlinks) after their hashed replacement is published.
  // Only remove entries whose target/body exactly matches the mirrored skill,
  // and never touch names still desired or protected by this snapshot.
  try {
    for (const alias of legacyFileAliases) {
      if (desired.has(alias.name) || protectedNames.has(alias.name)) continue
      const candidate = join(root, alias.name)
      try {
        const info = lstatSync(candidate)
        if (info.isSymbolicLink() && linkMatchesTargets(candidate, alias.sourceDirs)) removeEntry(candidate)
      } catch {
        // Keep aliases whose state cannot be inspected safely.
      }
    }
    for (const alias of legacyContentAliases) {
      if (desired.has(alias.name) || protectedNames.has(alias.name)) continue
      const candidate = join(root, alias.name)
      try {
        const info = lstatSync(candidate)
        if (info.isSymbolicLink() || !info.isDirectory()) continue
        const names = readdirSync(candidate)
        if (names.length !== 1 || names[0] !== 'SKILL.md') continue
        const skillInfo = lstatSync(join(candidate, 'SKILL.md'))
        if (skillInfo.isSymbolicLink() || !skillInfo.isFile()) continue
        if (mirroredContentMatches(candidate, alias.content)) removeEntry(candidate)
      } catch {
        // Keep aliases whose state cannot be inspected safely.
      }
    }
  } catch {
    // Legacy migration is best effort and limited to the plugin-owned mirror dir.
  }
  return mapped
}

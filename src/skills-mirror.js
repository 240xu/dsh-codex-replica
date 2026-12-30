// Materialize DSH skills into a Codex-owned skills mirror directory.
//
// The model must only ever see Codex-style skill roots (`$CODEX_HOME/skills/...`)
// and must read skill bodies with ordinary file tools. Directory-backed DSH
// skills are linked as whole skill directories (so relative references stay
// readable); package skills without a path are exported as a SKILL.md file.
// Only `$CODEX_HOME/skills/.dsh-skills` is owned and cleaned by this module.

import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'

export const DSH_SKILLS_MIRROR_DIR = '.dsh-skills'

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

function ensureDirectorySymlink(target, realDir) {
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  let info
  try {
    info = lstatSync(target)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  if (info !== undefined) {
    if (info.isSymbolicLink() && linkPointsTo(target, realDir)) return
    removeEntry(target)
  }
  symlinkSync(realDir, target, 'dir')
}

function ensureMirrorDirectory(target) {
  let info
  try {
    info = lstatSync(target)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  if (info !== undefined && (info.isSymbolicLink() || !info.isDirectory())) {
    removeEntry(target)
    info = undefined
  }
  if (info === undefined) mkdirSync(target, { recursive: true, mode: 0o700 })
}

function writeMirroredFileAtomic(target, content) {
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  try {
    if (readFileSync(target, 'utf8') === content) return
  } catch {
    // Missing or unreadable existing entry is replaced below.
  }
  const temporary = join(dirname(target), `.${basename(target)}.${process.pid}.${Date.now()}.tmp`)
  try {
    writeFileSync(temporary, content, { mode: 0o600 })
    renameSync(temporary, target)
  } catch (error) {
    try { unlinkSync(temporary) } catch { /* ignore */ }
    throw error
  }
}

/**
 * Mirror DSH skill entries into `$CODEX_HOME/skills/.dsh-skills`.
 * Returns new entries with `filePath` rewritten to the mirror; entries that
 * cannot be mirrored keep their pathless fallback and are marked
 * `unmirrored: true`.
 */
export function mirrorDshSkills(codexHome, entries = []) {
  if (typeof codexHome !== 'string' || codexHome.length === 0) {
    return (Array.isArray(entries) ? entries : []).map((entry) => (
      entry && typeof entry === 'object' && (entry.filePath === undefined) ? { ...entry, unmirrored: true } : entry
    ))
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
      // Fail closed to package fallback rather than touching an unsafe root.
      return (Array.isArray(entries) ? entries : []).map((entry) => (
        entry && typeof entry === 'object' ? { ...entry, unmirrored: true } : entry
      ))
    }
  }
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 })
  } catch {
    return (Array.isArray(entries) ? entries : []).map((entry) => (
      entry && typeof entry === 'object' ? { ...entry, unmirrored: true } : entry
    ))
  }
  const desired = new Set()
  const mapped = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry === null || typeof entry !== 'object' || typeof entry.name !== 'string' || entry.name.length === 0) {
      mapped.push(entry)
      continue
    }
    const rawSourceDir = typeof entry.filePath === 'string' && entry.filePath.length > 0
      ? resolve(dirname(entry.filePath))
      : undefined
    const sourceDir = rawSourceDir === undefined ? undefined : realSourceDir(rawSourceDir)
    const sourceInsideRoot = sourceDir !== undefined
      && (sourceDir === rootResolved || sourceDir.startsWith(`${rootResolved}${sep}`))
    const safeName = sourceInsideRoot ? basename(sourceDir) : mirroredSkillDirName(entry)
    const targetDir = join(root, safeName)
    const mappedEntry = { ...entry }
    try {
      if (typeof entry.filePath === 'string' && entry.filePath.length > 0) {
        const realDir = realSourceDir(dirname(entry.filePath))
        const sourceFile = join(realDir, basename(entry.filePath) || 'SKILL.md')
        if (existsSync(sourceFile)) {
          if (realDir === resolve(targetDir)) {
            mappedEntry.filePath = join(targetDir, basename(entry.filePath) || 'SKILL.md')
            desired.add(safeName)
          } else if (!realDir.startsWith(`${rootResolved}${sep}`)) {
            ensureDirectorySymlink(targetDir, realDir)
            mappedEntry.filePath = join(targetDir, basename(entry.filePath) || 'SKILL.md')
            desired.add(safeName)
          }
        } else {
          delete mappedEntry.filePath
          mappedEntry.unmirrored = true
        }
      } else if (typeof entry.content === 'string') {
        ensureMirrorDirectory(targetDir)
        const targetFile = join(targetDir, 'SKILL.md')
        writeMirroredFileAtomic(targetFile, entry.content)
        mappedEntry.filePath = targetFile
        desired.add(safeName)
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
      for (const name of readdirSync(root)) {
        if (desired.has(name)) continue
        const target = join(root, name)
        try {
          const info = lstatSync(target)
          if (info.isFile() && /^\.SKILL\.md\.\d+\.\d+\.tmp$/.test(name)) {
            removeEntry(target)
            continue
          }
          // Sessions sharing one CODEX_HOME may have different skill sets.
          // Keep valid entries that this snapshot does not know about; only
          // prune entries that are clearly broken (dangling links or mirror
          // directories without a SKILL.md).
          if (info.isSymbolicLink()) {
            if (!existsSync(target) || !existsSync(join(target, 'SKILL.md'))) removeEntry(target)
          } else if (info.isDirectory() && !existsSync(join(target, 'SKILL.md'))) {
            removeEntry(target)
          }
        } catch {
          // Keep entries whose state cannot be inspected safely.
        }
      }
    }
  } catch {
    // Cleanup is best effort and limited to the plugin-owned mirror dir.
  }
  return mapped
}

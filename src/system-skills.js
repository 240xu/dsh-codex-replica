// Official Codex 0.179.0 installs its bundled system skills into
// $CODEX_HOME/skills/.system on startup. This module replicates the minimal
// marker-gated installer behavior so DSH starts with the same model-visible
// skill catalog even when CODEX_HOME is clean.

import { randomBytes } from 'node:crypto'
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SYSTEM_SKILLS_MARKER = '1c4a52356a7ca1c0'
export const SYSTEM_SKILLS_MARKER_FILE = '.codex-system-skills.marker'
const DEFAULT_ASSET_ROOT = fileURLToPath(new URL('../assets/codex-system-skills', import.meta.url))
const LOCK_FILE = '.codex-system-skills.lock'
const STAGE_PREFIX = '.codex-system-skills.stage.'
const STAGE_PATTERN = /^\.codex-system-skills\.stage\.\d+\.[0-9a-f]+\.tmp$/
const LOCK_TIMEOUT_MS = 15_000
const LOCK_STALE_MS = 60_000
const WAIT_SIGNAL = new Int32Array(new SharedArrayBuffer(4))

export function resolveCodexHome(config = {}) {
  if (typeof config?.codexHome === 'string' && config.codexHome.length > 0) return config.codexHome
  if (typeof process.env.CODEX_HOME === 'string' && process.env.CODEX_HOME.length > 0) return process.env.CODEX_HOME
  return join(homedir(), '.codex')
}

function readMarker(markerPath) {
  try {
    return readFileSync(markerPath, 'utf8').trim()
  } catch {
    return undefined
  }
}

function readRegularMarker(markerPath) {
  let info
  try {
    info = lstatSync(markerPath)
  } catch {
    return undefined
  }
  if (info.isSymbolicLink() || !info.isFile()) return undefined
  return readMarker(markerPath)
}

function assertSystemDirSafe(systemDir) {
  let info
  try {
    info = lstatSync(systemDir)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`existing system skills path is not a directory: ${systemDir}`)
  }
  return info
}

function sleepSync(ms) {
  try {
    Atomics.wait(WAIT_SIGNAL, 0, 0, ms)
  } catch {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {}
  }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function tryClearStaleLock(lockPath) {
  let info
  let raw = ''
  try {
    info = statSync(lockPath)
    raw = readFileSync(lockPath, 'utf8')
  } catch {
    return
  }
  const age = Date.now() - info.mtimeMs
  if (age < 1000) return
  let pid
  try {
    pid = JSON.parse(raw)?.pid
  } catch {
    pid = Number(raw.trim())
  }
  if (Number.isInteger(pid) && pid > 0) {
    if (processAlive(pid) && age < LOCK_STALE_MS) return
  } else if (age < LOCK_STALE_MS) {
    return
  }
  try { unlinkSync(lockPath) } catch { /* another waiter may have cleared it */ }
}

function acquireLock(lockPath) {
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  for (;;) {
    let fd
    try {
      fd = openSync(lockPath, 'wx', 0o600)
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      tryClearStaleLock(lockPath)
      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for system skills lock: ${lockPath}`)
      }
      sleepSync(10)
      continue
    }
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }))
    } finally {
      closeSync(fd)
    }
    return
  }
}

function cleanupStaleStages(skillsDir) {
  let names
  try {
    names = readdirSync(skillsDir)
  } catch {
    return
  }
  for (const name of names) {
    if (!STAGE_PATTERN.test(name)) continue
    try {
      rmSync(join(skillsDir, name), { recursive: true, force: true })
    } catch {
      // Best effort; stale stages are private and harmless once not published.
    }
  }
}

function copyAssetTree(sourceDir, targetDir, skipRootMarker = false) {
  mkdirSync(targetDir, { recursive: true })
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    if (skipRootMarker && entry.name === SYSTEM_SKILLS_MARKER_FILE) continue
    const source = join(sourceDir, entry.name)
    const target = join(targetDir, entry.name)
    const info = lstatSync(source)
    if (info.isSymbolicLink()) {
      throw new Error(`unexpected symlink in system skills asset: ${source}`)
    }
    if (info.isDirectory()) {
      copyAssetTree(source, target)
    } else if (info.isFile()) {
      // Match official fs::write permissions (0666 & ~umask) while preserving
      // executable bits if a bundled asset ever carries them.
      const executable = (info.mode & 0o111) !== 0
      const mode = executable ? (info.mode & 0o777) : 0o666
      writeFileSync(target, readFileSync(source), { mode })
    } else {
      throw new Error(`unsupported entry in system skills asset: ${source}`)
    }
  }
}

function installUnderLock(assetRoot, skillsDir, systemDir, markerPath, lockPath) {
  acquireLock(lockPath)
  try {
    // Another installer may have completed while this process waited.
    const existing = assertSystemDirSafe(systemDir)
    if (existing !== undefined && readRegularMarker(markerPath) === SYSTEM_SKILLS_MARKER) {
      return { skipped: true }
    }
    cleanupStaleStages(skillsDir)
    const stageDir = join(
      skillsDir,
      `${STAGE_PREFIX}${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
    )
    let published = false
    try {
      copyAssetTree(assetRoot, stageDir, true)
      writeFileSync(
        join(stageDir, SYSTEM_SKILLS_MARKER_FILE),
        `${SYSTEM_SKILLS_MARKER}\n`,
        { mode: 0o666 },
      )
      const current = (() => {
        try {
          return lstatSync(systemDir)
        } catch (error) {
          if (error?.code === 'ENOENT') return undefined
          throw error
        }
      })()
      if (current !== undefined) {
        if (current.isSymbolicLink() || !current.isDirectory()) {
          throw new Error(`existing system skills path is not a directory: ${systemDir}`)
        }
        rmSync(systemDir, { recursive: true, force: true })
      }
      try {
        renameSync(stageDir, systemDir)
      } catch (error) {
        if (error?.code !== 'EEXIST' && error?.code !== 'ENOTEMPTY') throw error
        // A non-cooperating installer recreated `.system`; never publish atop
        // an unsafe path, otherwise replace the real directory once.
        const retryInfo = lstatSync(systemDir)
        if (retryInfo.isSymbolicLink() || !retryInfo.isDirectory()) {
          throw new Error(`existing system skills path is not a directory: ${systemDir}`)
        }
        rmSync(systemDir, { recursive: true, force: true })
        renameSync(stageDir, systemDir)
      }
      published = true
      return { installed: true }
    } finally {
      if (!published) {
        try {
          rmSync(stageDir, { recursive: true, force: true })
        } catch {
          // Best effort cleanup of the private staging directory.
        }
      }
    }
  } finally {
    try { unlinkSync(lockPath) } catch { /* best effort release */ }
  }
}

/**
 * Install the bundled Codex system skills into `$CODEX_HOME/skills/.system`.
 *
 * Mirrors official Codex 0.179.0 behavior:
 * - If `.codex-system-skills.marker` trims to the bundled marker, skip
 *   entirely (official does not repair or overwrite files in that case).
 * - Otherwise remove the existing `.system` directory and copy the bundled
 *   tree, writing the marker last.
 * - Fail open: never throw, and leave user skills outside `.system` alone.
 *
 * Installs are serialized with an exclusive lock and built in a sibling
 * staging directory, so concurrent sessions never observe a partially copied
 * tree under a matching marker.
 */
export function ensureCodexSystemSkills(options = {}) {
  let codexHome
  let systemDir
  let markerPath
  try {
    if (typeof options === 'string') options = { codexHome: options }
    codexHome = resolveCodexHome(options)
    systemDir = join(codexHome, 'skills', '.system')
    markerPath = join(systemDir, SYSTEM_SKILLS_MARKER_FILE)
    // Reject symlinked/non-directory `.system` and symlinked markers before
    // accepting the marker gate. A symlinked marker is replaced by a fresh
    // install; a symlinked `.system` is never traversed or deleted.
    const existing = assertSystemDirSafe(systemDir)
    if (existing !== undefined && readRegularMarker(markerPath) === SYSTEM_SKILLS_MARKER) {
      return { ok: true, installed: false, skipped: true, codexHome, systemDir, markerPath }
    }
    const assetRoot = typeof options.assetRoot === 'string' && options.assetRoot.length > 0
      ? options.assetRoot
      : DEFAULT_ASSET_ROOT
    const assetInfo = statSync(assetRoot)
    if (!assetInfo.isDirectory()) {
      throw new Error(`system skills asset is not a directory: ${assetRoot}`)
    }
    const skillsDir = join(codexHome, 'skills')
    mkdirSync(skillsDir, { recursive: true })
    const lockPath = join(skillsDir, LOCK_FILE)
    const outcome = installUnderLock(assetRoot, skillsDir, systemDir, markerPath, lockPath)
    return {
      ok: true,
      installed: outcome.installed === true,
      skipped: outcome.skipped === true,
      codexHome,
      systemDir,
      markerPath,
    }
  } catch (error) {
    return {
      ok: false,
      installed: false,
      skipped: false,
      codexHome,
      systemDir,
      markerPath,
      error: error instanceof Error ? error : new Error(String(error)),
    }
  }
}

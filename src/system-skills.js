// Official Codex 0.179.0 installs its bundled system skills into
// $CODEX_HOME/skills/.system on startup. This module replicates the minimal
// marker-gated installer behavior so DSH starts with the same model-visible
// skill catalog even when CODEX_HOME is clean.

import { randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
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
const STAGE_PATTERN = /^\.codex-system-skills\.stage\.(\d+)\.[0-9a-f]+\.tmp$/
const LOCK_TIMEOUT_MS = 15_000
const LOCK_CORRUPT_GRACE_MS = 1000
const LOCK_READ_LIMIT = 4096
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

// Read a bounded prefix of a regular lock file without following symlinks or
// blocking on FIFOs/devices that may replace the path after lstat.
function readLockPrefix(lockPath) {
  let fd
  try {
    fd = openSync(lockPath, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0))
    const info = fstatSync(fd)
    if (!info.isFile()) return undefined
    const buffer = Buffer.allocUnsafe(LOCK_READ_LIMIT)
    let total = 0
    while (total < LOCK_READ_LIMIT) {
      const count = readSync(fd, buffer, total, LOCK_READ_LIMIT - total, total)
      if (count <= 0) break
      total += count
    }
    return buffer.subarray(0, total).toString('utf8')
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

function parseLockPid(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    parsed = undefined
  }
  if (typeof parsed === 'number' && Number.isInteger(parsed) && parsed > 0) return parsed
  const candidate = parsed?.pid
  if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate > 0) return candidate
  // Oversized/truncated JSON or plain numeric text: inspect the prefix.
  const match = /"pid"\s*:\s*"?(\d+)"?/.exec(raw) ?? /^\s*(\d+)\s*$/.exec(raw)
  if (match !== null) {
    const value = Number(match[1])
    if (Number.isInteger(value) && value > 0) return value
  }
  return undefined
}

function directoryIsRemovableLock(lockPath) {
  let names
  try {
    names = readdirSync(lockPath)
  } catch {
    return false
  }
  return names.length === 0 || names.every((name) => STAGE_PATTERN.test(name))
}

function tryClearStaleLock(lockPath) {
  let info
  try {
    info = lstatSync(lockPath)
  } catch {
    return
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    // Never follow or read a non-regular lock path: opening a FIFO blocks
    // forever, and symlinks/devices/directories are not locks we own. Remove
    // the entry itself (unlink never follows symlinks). A real directory is
    // only removed when it is empty or contains only known stale stage
    // entries; never recursively delete user data.
    if (info.isDirectory()) {
      if (!directoryIsRemovableLock(lockPath)) {
        throw new Error(`existing system skills lock path is a non-empty directory: ${lockPath}`)
      }
      try {
        rmSync(lockPath, { recursive: true, force: true })
      } catch {
        // Another waiter may have cleared or replaced it.
      }
      return
    }
    try {
      unlinkSync(lockPath)
    } catch {
      // Another waiter may have cleared it.
    }
    return
  }
  const raw = readLockPrefix(lockPath)
  const age = Date.now() - info.mtimeMs
  const pid = raw === undefined ? undefined : parseLockPid(raw)
  if (Number.isInteger(pid) && pid > 0) {
    // Never steal a lock whose owner is still alive, regardless of age.
    if (processAlive(pid)) return
  } else if (age >= 0 && age < LOCK_CORRUPT_GRACE_MS) {
    // Empty/corrupt/unreadable lock: allow a short grace for the open->write
    // window of a live creator, well below LOCK_TIMEOUT_MS so callers recover.
    return
  }
  try {
    const current = lstatSync(lockPath)
    if (current.isSymbolicLink() || !current.isFile()
      || current.dev !== info.dev || current.ino !== info.ino) return
    unlinkSync(lockPath)
  } catch {
    // Another waiter may have cleared or replaced it.
  }
}

function releaseLock(lockPath, lock) {
  try {
    const info = lstatSync(lockPath)
    if (info.isSymbolicLink() || !info.isFile()) return
    if (lock !== undefined && (info.dev !== lock.dev || info.ino !== lock.ino)) return
    const raw = readLockPrefix(lockPath) ?? ''
    let token
    try {
      token = JSON.parse(raw)?.token
    } catch {
      token = undefined
    }
    if (lock === undefined || token !== lock.token) return
    unlinkSync(lockPath)
  } catch {
    // Best effort release: never unlink a lock we cannot prove is ours.
  }
}

function acquireLock(lockPath) {
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  const token = randomBytes(8).toString('hex')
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
      const identity = fstatSync(fd)
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token }))
      return { token, dev: identity.dev, ino: identity.ino }
    } catch (error) {
      try { unlinkSync(lockPath) } catch { /* best effort rollback */ }
      throw error
    } finally {
      closeSync(fd)
    }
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
    const match = STAGE_PATTERN.exec(name)
    if (match === null) continue
    // Never delete a stage still owned by a live installer process.
    if (processAlive(Number(match[1]))) continue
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
  const lock = acquireLock(lockPath)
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
    releaseLock(lockPath, lock)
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
      cleanupStaleStages(join(codexHome, 'skills'))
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

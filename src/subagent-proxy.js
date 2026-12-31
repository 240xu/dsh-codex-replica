// Track per-subagent proxy assignment across spawn_agent aliases and process
// restarts. Main sessions use candidate 0; each child gets the next candidate
// index (rotating over the account's configured proxy candidates).

import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dshHomeDir } from './account-proxy.js'

const assignments = new Map()
const nextByRoot = new Map()
let loadedFromDisk = false
let diskStamp
const LOCK_WAIT_MS = 300
const LOCK_STALE_MS = 5000
const LOCK_RETRY_MS = 5
const LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4))
const MAX_ASSIGNMENTS = 4096
const MAX_ROOTS = 1024

export function subagentProxyStatePath(env = process.env) {
  return join(dshHomeDir(env), 'state', 'codex-replica', 'subagent-proxies.json')
}

function stateFileStamp(file) {
  try {
    const stats = statSync(file)
    return `${stats.ino}:${stats.size}:${stats.mtimeMs}`
  } catch {
    return 'absent'
  }
}

function loadFromDisk(force = false) {
  const path = subagentProxyStatePath()
  const stamp = stateFileStamp(path)
  if (!force && loadedFromDisk && stamp === diskStamp) return
  loadedFromDisk = true
  diskStamp = stamp
  assignments.clear()
  nextByRoot.clear()
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.version === 1) {
      if (parsed.assignments && typeof parsed.assignments === 'object' && !Array.isArray(parsed.assignments)) {
        for (const [id, index] of Object.entries(parsed.assignments)) {
          if (Number.isInteger(index) && index >= 0) assignments.set(id, index)
        }
      }
      if (parsed.nextByRoot && typeof parsed.nextByRoot === 'object' && !Array.isArray(parsed.nextByRoot)) {
        for (const [root, next] of Object.entries(parsed.nextByRoot)) {
          if (Number.isInteger(next) && next >= 1) nextByRoot.set(root, next)
        }
      }
      while (assignments.size > MAX_ASSIGNMENTS) assignments.delete(assignments.keys().next().value)
      while (nextByRoot.size > MAX_ROOTS) nextByRoot.delete(nextByRoot.keys().next().value)
    }
  } catch {
    // No persisted assignments yet.
  }
}

function reloadFromDisk() {
  loadFromDisk(true)
}

function tryStealStaleLock(lock) {
  const guard = `${lock}.steal`
  let guardFd
  try {
    guardFd = openSync(guard, 'wx', 0o600)
    writeSync(guardFd, JSON.stringify({ token: randomUUID(), pid: process.pid, createdAt: Date.now() }), null, 'utf8')
  } catch (error) {
    if (error?.code === 'EEXIST') {
      try {
        if (Date.now() - statSync(guard).mtimeMs > LOCK_STALE_MS) {
          const staleGuard = `${guard}.stale.${process.pid}.${randomUUID()}`
          try {
            renameSync(guard, staleGuard)
            unlinkSync(staleGuard)
          } catch {
            /* Another waiter cleaned the stale guard. */
          }
        }
      } catch {
        /* Guard disappeared. */
      }
    }
    return false
  }
  try {
    let lockStats
    try {
      lockStats = statSync(lock)
    } catch (error) {
      return error?.code === 'ENOENT'
    }
    if (Date.now() - lockStats.mtimeMs <= LOCK_STALE_MS) return false
    try {
      const owner = JSON.parse(readFileSync(lock, 'utf8'))
      if (typeof owner?.createdAt === 'number' && Date.now() - owner.createdAt <= LOCK_STALE_MS) return false
    } catch {
      /* Partial/legacy lock content: rely on mtime. */
    }
    const stale = `${lock}.stale.${process.pid}.${randomUUID()}`
    try {
      renameSync(lock, stale)
      unlinkSync(stale)
      return true
    } catch (error) {
      return error?.code === 'ENOENT'
    }
  } finally {
    try { closeSync(guardFd) } catch { /* ignore */ }
    try { unlinkSync(guard) } catch { /* ignore */ }
  }
}

function acquireStateLock() {
  const file = subagentProxyStatePath()
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  } catch {
    return null
  }
  const lock = `${file}.lock`
  const deadline = Date.now() + LOCK_WAIT_MS
  const payload = JSON.stringify({ token: randomUUID(), pid: process.pid, createdAt: Date.now() })
  while (true) {
    try {
      const fd = openSync(lock, 'wx', 0o600)
      let stats
      try {
        writeSync(fd, payload, null, 'utf8')
        stats = fstatSync(fd)
      } finally {
        try { closeSync(fd) } catch { /* ignore */ }
      }
      let released = false
      return () => {
        if (released) return
        released = true
        try {
          const current = statSync(lock)
          if (current.ino !== stats.ino || current.dev !== stats.dev) return
          if (readFileSync(lock, 'utf8') !== payload) return
          unlinkSync(lock)
        } catch {
          /* Lock already replaced or removed. */
        }
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') return null
      if (tryStealStaleLock(lock)) continue
      if (Date.now() >= deadline) return null
      Atomics.wait(LOCK_SLEEP, 0, 0, LOCK_RETRY_MS)
    }
  }
}

function saveToDisk() {
  const file = subagentProxyStatePath()
  const temp = `${file}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(temp, JSON.stringify({
      version: 1,
      nextByRoot: Object.fromEntries(nextByRoot),
      assignments: Object.fromEntries(assignments),
    }), { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, file)
    diskStamp = stateFileStamp(file)
  } catch {
    try { unlinkSync(temp) } catch { /* ignore */ }
    // Assignment persistence is best effort.
  }
}

export function beginSubagentProxyAssignment(sessionId, { rootId } = {}) {
  const release = acquireStateLock()
  if (release === null) return undefined
  try {
    reloadFromDisk()
    const key = String(sessionId)
    const existing = assignments.get(key)
    if (existing !== undefined) return existing
    const root = String(rootId ?? 'root')
    const next = nextByRoot.get(root) ?? 1
    assignments.set(key, next)
    nextByRoot.set(root, next + 1)
    while (assignments.size > MAX_ASSIGNMENTS) {
      const oldest = assignments.keys().next().value
      if (oldest === key) break
      assignments.delete(oldest)
    }
    while (nextByRoot.size > MAX_ROOTS) {
      const oldest = nextByRoot.keys().next().value
      if (oldest === root) break
      nextByRoot.delete(oldest)
    }
    saveToDisk()
    return next
  } finally {
    release()
  }
}

export function aliasSubagentProxyAssignment(aliases, primaryId) {
  const release = acquireStateLock()
  if (release === null) return
  try {
    reloadFromDisk()
    const index = assignments.get(String(primaryId))
    if (index === undefined) return
    let changed = false
    for (const alias of aliases) {
      if (alias === undefined || alias === null) continue
      const key = String(alias)
      if (assignments.get(key) === index) continue
      assignments.set(key, index)
      changed = true
    }
    if (changed) saveToDisk()
  } finally {
    release()
  }
}

export function subagentProxyIndexForSession(sessionId) {
  if (sessionId === undefined || sessionId === null) return undefined
  loadFromDisk()
  return assignments.get(String(sessionId))
}

export function inferredSubagentProxyIndex(sessionId) {
  const digest = createHash('sha256').update(String(sessionId ?? '')).digest()
  return 1 + (digest.readUInt32BE(0) % 4093)
}

export function resetSubagentProxyAssignmentsForTest() {
  assignments.clear()
  nextByRoot.clear()
  loadedFromDisk = true
  diskStamp = null
}

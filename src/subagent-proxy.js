// Track per-subagent proxy assignment across spawn_agent aliases and process
// restarts. Main sessions use candidate 0; each child gets the next candidate
// index (rotating over the account's configured proxy candidates).

import { createHash } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dshHomeDir } from './account-proxy.js'

const assignments = new Map()
const nextByRoot = new Map()
let loadedFromDisk = false
const LOCK_WAIT_MS = 2000
const LOCK_STALE_MS = 5000
const LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4))
const MAX_ASSIGNMENTS = 4096
const MAX_ROOTS = 1024

export function subagentProxyStatePath(env = process.env) {
  return join(dshHomeDir(env), 'state', 'codex-replica', 'subagent-proxies.json')
}

function loadFromDisk() {
  if (loadedFromDisk) return
  loadedFromDisk = true
  try {
    const parsed = JSON.parse(readFileSync(subagentProxyStatePath(), 'utf8'))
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
  assignments.clear()
  nextByRoot.clear()
  loadedFromDisk = false
  loadFromDisk()
}

function acquireStateLock() {
  const file = subagentProxyStatePath()
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  } catch {
    return () => {}
  }
  const lock = `${file}.lock`
  const deadline = Date.now() + LOCK_WAIT_MS
  while (true) {
    try {
      const fd = openSync(lock, 'wx', 0o600)
      return () => {
        try { closeSync(fd) } catch { /* ignore */ }
        try { unlinkSync(lock) } catch { /* ignore */ }
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') return () => {}
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lock)
          continue
        }
      } catch {
        // Lock disappeared between open and stat; retry.
        continue
      }
      if (Date.now() >= deadline) return () => {}
      Atomics.wait(LOCK_SLEEP, 0, 0, 10)
    }
  }
}

function saveToDisk() {
  try {
    const file = subagentProxyStatePath()
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(temp, JSON.stringify({
      version: 1,
      nextByRoot: Object.fromEntries(nextByRoot),
      assignments: Object.fromEntries(assignments),
    }), { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, file)
  } catch {
    // Assignment persistence is best effort.
  }
}

export function beginSubagentProxyAssignment(sessionId, { rootId } = {}) {
  const release = acquireStateLock()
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
}

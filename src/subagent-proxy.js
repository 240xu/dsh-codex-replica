// Track per-subagent proxy assignment across spawn_agent aliases and process
// restarts. Main sessions use candidate 0; each child gets the next candidate
// index (rotating over the account's configured proxy candidates).

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dshHomeDir } from './account-proxy.js'

const assignments = new Map()
const nextByRoot = new Map()
let loadedFromDisk = false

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
    }
  } catch {
    // No persisted assignments yet.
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
  loadFromDisk()
  const key = String(sessionId)
  const existing = assignments.get(key)
  if (existing !== undefined) return existing
  const root = String(rootId ?? 'root')
  const next = nextByRoot.get(root) ?? 1
  assignments.set(key, next)
  nextByRoot.set(root, next + 1)
  saveToDisk()
  return next
}

export function aliasSubagentProxyAssignment(aliases, primaryId) {
  loadFromDisk()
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

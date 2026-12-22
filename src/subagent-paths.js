// Shared canonical MultiAgentV2 task-path registry.
//
// The Codex transport renders V2 inter-agent messages with `/root/...` task
// paths, while DSH messages only carry session ids and DSH agent names. The
// spawn tool records the mapping here; the transport resolves it in the same
// process and reloads it from disk after a cold resume.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dshHomeDir } from './account-proxy.js'

const paths = new Map()
const explicitlyResumed = new Set()
let diskLoaded = false

function stateFile() {
  return join(dshHomeDir(process.env), 'state', 'codex-replica', 'subagent-paths.json')
}

function loadDiskPaths() {
  if (diskLoaded) return
  diskLoaded = true
  try {
    const parsed = JSON.parse(readFileSync(stateFile(), 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [id, info] of Object.entries(parsed)) {
        if (info !== null && typeof info === 'object' && !paths.has(id)) {
          paths.set(id, {
            taskName: info.taskName,
            taskPath: info.taskPath,
            parentPath: info.parentPath,
            rootId: info.rootId === undefined ? undefined : String(info.rootId),
            name: info.name,
            nickname: info.nickname,
            reference: info.reference,
            environmentIds: Array.isArray(info.environmentIds) ? [...info.environmentIds] : undefined,
          })
        }
      }
    }
  } catch {
    // Missing or malformed state falls back to in-memory mappings.
  }
}

function persistPaths() {
  try {
    const file = stateFile()
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(temp, JSON.stringify(Object.fromEntries(paths)), { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, file)
  } catch {
    // Persistence is best-effort; in-memory mappings remain authoritative.
  }
}

export function rememberSubagentPath(id, info) {
  if (id === undefined || id === null) return
  const key = String(id)
  if (key.length === 0) return
  loadDiskPaths()
  paths.set(key, {
    taskName: info?.taskName,
    taskPath: info?.taskPath,
    parentPath: info?.parentPath,
    rootId: info?.rootId === undefined ? undefined : String(info.rootId),
    name: info?.name,
    nickname: info?.nickname,
    reference: info?.reference,
    environmentIds: Array.isArray(info?.environmentIds) ? [...info.environmentIds] : undefined,
  })
  persistPaths()
}

export function lookupSubagentPath(id) {
  if (id === undefined || id === null) return undefined
  loadDiskPaths()
  return paths.get(String(id))
}

export function findSubagentPathByName(name, rootId = undefined) {
  if (typeof name !== 'string' || name.length === 0) return undefined
  loadDiskPaths()
  for (const info of paths.values()) {
    if (rootId !== undefined && info.rootId !== undefined && info.rootId !== String(rootId)) continue
    if (info.name === name || info.taskName === name) return info
  }
  return undefined
}

export function listSubagentPaths() {
  loadDiskPaths()
  return [...paths.entries()].map(([id, info]) => ({ id, ...info }))
}

export function forgetSubagentPath(id) {
  if (id === undefined || id === null) return
  loadDiskPaths()
  paths.delete(String(id))
  persistPaths()
}

export function clearSubagentPathsForRoot(rootId, { persist = true } = {}) {
  if (rootId === undefined || rootId === null) return
  loadDiskPaths()
  const key = String(rootId)
  for (const [id, info] of [...paths]) {
    if (id === key || info.rootId === key) paths.delete(id)
  }
  if (persist) persistPaths()
}

export function rememberExplicitResume(id) {
  if (id === undefined || id === null) return
  const key = String(id)
  if (key.length > 0) explicitlyResumed.add(key)
}

export function isExplicitlyResumed(id) {
  if (id === undefined || id === null) return false
  return explicitlyResumed.has(String(id))
}

export function resetSubagentPaths() {
  paths.clear()
  explicitlyResumed.clear()
  diskLoaded = true
  try {
    rmSync(stateFile(), { force: true })
  } catch {
    // Best-effort cleanup for tests.
  }
}

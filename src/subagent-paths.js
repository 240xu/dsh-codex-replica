// Shared canonical MultiAgentV2 task-path registry.
//
// The Codex transport renders V2 inter-agent messages with `/root/...` task
// paths, while DSH messages only carry session ids and DSH agent names. The
// spawn tool records the mapping here; the transport resolves it in the same
// process and reloads it from disk after a cold resume.

import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { dshHomeDir } from './account-proxy.js'

const paths = new Map()
const explicitlyResumed = new Set()
const pendingSets = new Map()
const pendingDeletes = new Set()
let diskLoaded = false
let diskStamp
let rehydrateGeneration = 0
const LOCK_WAIT_MS = 300
const LOCK_STALE_MS = 5000
const LOCK_RETRY_MS = 5
const LOCK_READ_LIMIT = 4096
const LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4))

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

// Read only a bounded prefix of a regular lock file without following
// symlinks and without blocking on FIFOs/devices swapped in after lstat.
function readLockPayload(lock) {
  let fd
  try {
    fd = openSync(lock, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0))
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

function parseLockMetadata(raw) {
  let pid
  let createdAt
  if (typeof raw !== 'string' || raw.length === 0) return { pid, createdAt }
  try {
    const parsed = JSON.parse(raw)
    if (typeof parsed === 'number') pid = parsed
    else {
      pid = parsed?.pid
      if (typeof parsed?.createdAt === 'number') createdAt = parsed.createdAt
    }
  } catch {
    // Truncated/oversized lock: recover pid/createdAt from the bounded prefix.
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    const match = /"pid"\s*:\s*"?(\d+)"?/.exec(raw) ?? /^\s*(\d+)\s*$/.exec(raw)
    if (match !== null) {
      const value = Number(match[1])
      if (Number.isInteger(value) && value > 0) pid = value
    }
  }
  if (createdAt === undefined) {
    const match = /"createdAt"\s*:\s*(\d+)/.exec(raw)
    if (match !== null) {
      const value = Number(match[1])
      if (Number.isFinite(value)) createdAt = value
    }
  }
  return { pid, createdAt }
}

function stateFile() {
  return join(dshHomeDir(process.env), 'state', 'codex-replica', 'subagent-paths.json')
}

function stateFileStamp(file) {
  try {
    const stats = statSync(file)
    return `${stats.ino}:${stats.size}:${stats.mtimeMs}`
  } catch {
    return 'absent'
  }
}

function normalizeEntry(info) {
  return {
    taskName: info.taskName,
    taskPath: info.taskPath,
    parentPath: info.parentPath,
    rootId: info.rootId === undefined ? undefined : String(info.rootId),
    name: info.name,
    nickname: info.nickname,
    reference: info.reference,
    environmentIds: Array.isArray(info.environmentIds) ? [...info.environmentIds] : undefined,
  }
}

function readDiskPaths() {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(stateFile(), 'utf8'))
  } catch (error) {
    return { ok: error?.code === 'ENOENT', map: new Map() }
  }
  const map = new Map()
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    for (const [id, info] of Object.entries(parsed)) {
      if (info !== null && typeof info === 'object') map.set(id, normalizeEntry(info))
    }
  } else {
    return { ok: false, map }
  }
  return { ok: true, map }
}

function memoryView(diskMap) {
  const merged = diskMap === null ? new Map(paths) : new Map(diskMap)
  for (const id of pendingDeletes) merged.delete(id)
  for (const [id, info] of pendingSets) merged.set(id, info)
  return merged
}

function replaceMemory(merged) {
  paths.clear()
  for (const [id, info] of merged) paths.set(id, info)
}

function loadDiskPaths({ force = false } = {}) {
  const file = stateFile()
  const stamp = stateFileStamp(file)
  if (!force && diskLoaded && stamp === diskStamp) return
  const disk = readDiskPaths()
  if (!disk.ok && diskLoaded) return
  diskLoaded = true
  diskStamp = stamp
  replaceMemory(memoryView(disk.map))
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
      lockStats = lstatSync(lock)
    } catch (error) {
      return error?.code === 'ENOENT'
    }
    if (lockStats.isSymbolicLink() || !lockStats.isFile()) {
      // Never open/read symlinks, FIFOs, devices or real directories. Remove
      // link/FIFO-style entries (never following them); an empty directory is
      // removable, a non-empty one is left intact for the owner.
      try {
        if (lockStats.isDirectory()) rmdirSync(lock)
        else unlinkSync(lock)
        return true
      } catch {
        return false
      }
    }
    if (Date.now() - lockStats.mtimeMs <= LOCK_STALE_MS) return false
    const raw = readLockPayload(lock)
    if (raw !== undefined) {
      const owner = parseLockMetadata(raw)
      if (Number.isInteger(owner.pid) && owner.pid > 0 && processAlive(owner.pid)) return false
      if (typeof owner.createdAt === 'number' && Date.now() - owner.createdAt <= LOCK_STALE_MS) return false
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

function acquirePathsLock() {
  const file = stateFile()
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  } catch {
    return null
  }
  const lock = `${file}.lock`
  const deadline = Date.now() + LOCK_WAIT_MS
  const payload = JSON.stringify({ token: randomUUID(), pid: process.pid, createdAt: Date.now() })
  while (true) {
    let fd
    try {
      fd = openSync(lock, 'wx', 0o600)
    } catch (error) {
      if (error?.code !== 'EEXIST') return null
      if (tryStealStaleLock(lock)) continue
      if (Date.now() >= deadline) return null
      Atomics.wait(LOCK_SLEEP, 0, 0, LOCK_RETRY_MS)
      continue
    }
    let stats
    try {
      stats = fstatSync(fd)
      writeSync(fd, payload, null, 'utf8')
    } catch {
      try { unlinkSync(lock) } catch { /* ignore */ }
      try { closeSync(fd) } catch { /* ignore */ }
      return null
    }
    try { closeSync(fd) } catch { /* ignore */ }
    let released = false
    return () => {
      if (released) return
      released = true
      try {
        const current = lstatSync(lock)
        if (current.isSymbolicLink() || !current.isFile()) return
        if (current.ino !== stats.ino || current.dev !== stats.dev) return
        if (readLockPayload(lock) !== payload) return
        unlinkSync(lock)
      } catch {
        /* Lock already replaced or removed. */
      }
    }
  }
}

function flushPaths() {
  if (pendingSets.size === 0 && pendingDeletes.size === 0) return true
  const file = stateFile()
  const release = acquirePathsLock()
  if (release === null) return false
  const temp = `${file}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
  try {
    const disk = readDiskPaths()
    const merged = disk.ok ? disk.map : new Map(paths)
    for (const id of pendingDeletes) merged.delete(id)
    for (const [id, info] of pendingSets) merged.set(id, info)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(temp, JSON.stringify(Object.fromEntries(merged)), { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, file)
    pendingSets.clear()
    pendingDeletes.clear()
    replaceMemory(merged)
    diskLoaded = true
    diskStamp = stateFileStamp(file)
    return true
  } catch {
    try { unlinkSync(temp) } catch { /* ignore */ }
    // Persistence is best-effort; pending changes remain for the next locked write.
    return false
  } finally {
    release()
  }
}

export function rememberSubagentPath(id, info) {
  if (id === undefined || id === null) return
  const key = String(id)
  if (key.length === 0) return
  loadDiskPaths()
  const entry = normalizeEntry({
    taskName: info?.taskName,
    taskPath: info?.taskPath,
    parentPath: info?.parentPath,
    rootId: info?.rootId,
    name: info?.name,
    nickname: info?.nickname,
    reference: info?.reference,
    environmentIds: info?.environmentIds,
  })
  paths.set(key, entry)
  pendingSets.set(key, entry)
  pendingDeletes.delete(key)
  flushPaths()
}

export function lookupSubagentPath(id) {
  if (id === undefined || id === null) return undefined
  loadDiskPaths()
  return paths.get(String(id))
}

function rootEntryAliasesFor(id, aliases) {
  const info = paths.get(id)
  if (info === undefined) return
  if (info.rootId !== undefined) aliases.add(String(info.rootId))
  if (typeof info.taskPath === 'string' && info.taskPath === '/root') aliases.add(id)
}

/**
 * Resolve every id that names one subagent tree root. A root can be stored
 * under its agent id and/or session id, and its rootId may be either alias.
 * @param {Iterable<unknown>} ids
 * @returns {Set<string>}
 */
export function rootAliasesFor(ids) {
  loadDiskPaths()
  const aliases = new Set()
  for (const raw of ids ?? []) {
    if (raw === undefined || raw === null) continue
    const id = String(raw)
    if (id.length === 0) continue
    aliases.add(id)
    rootEntryAliasesFor(id, aliases)
  }
  let changed = true
  while (changed) {
    changed = false
    for (const [id, info] of paths) {
      if (info.taskPath !== '/root') continue
      const rootId = info.rootId === undefined ? id : String(info.rootId)
      if (!aliases.has(id) && !aliases.has(rootId)) continue
      if (!aliases.has(id)) {
        aliases.add(id)
        changed = true
      }
      if (!aliases.has(rootId)) {
        aliases.add(rootId)
        changed = true
      }
    }
  }
  return aliases
}

function entryBelongsToRoot(entry, aliases) {
  if (entry === undefined || entry === null) return false
  const id = entry.id === undefined ? undefined : String(entry.id)
  if (entry.rootId !== undefined && entry.rootId !== null) {
    const rootId = String(entry.rootId)
    if (aliases.has(rootId)) return true
    return id !== undefined && aliases.has(id) && typeof entry.taskPath === 'string' && entry.taskPath === '/root'
  }
  // Legacy entries without rootId only belong to themselves (root entries
  // whose id is one of the current root's aliases), never to another tree.
  return id !== undefined && aliases.has(id)
}

export function findSubagentPathByName(name, rootId = undefined) {
  if (typeof name !== 'string' || name.length === 0) return undefined
  loadDiskPaths()
  const aliases = rootId === undefined
    ? undefined
    : rootAliasesFor(Array.isArray(rootId) || rootId instanceof Set ? [...rootId] : [rootId])
  for (const [id, info] of paths.entries()) {
    if (aliases !== undefined && !entryBelongsToRoot({ id, ...info }, aliases)) continue
    if (info.name === name || info.taskName === name) return { id, ...info }
  }
  return undefined
}

export function listSubagentPaths(rootId = undefined) {
  loadDiskPaths()
  const entries = [...paths.entries()].map(([id, info]) => ({ id, ...info }))
  if (rootId === undefined) return entries
  const aliases = rootAliasesFor(Array.isArray(rootId) || rootId instanceof Set ? [...rootId] : [rootId])
  return entries.filter((entry) => entryBelongsToRoot(entry, aliases))
}

export function forgetSubagentPath(id) {
  if (id === undefined || id === null) return
  loadDiskPaths()
  const key = String(id)
  paths.delete(key)
  pendingSets.delete(key)
  pendingDeletes.add(key)
  flushPaths()
}

export function clearSubagentPathsForRoot(rootId, { persist = true } = {}) {
  if (rootId === undefined || rootId === null) return
  loadDiskPaths()
  const key = String(rootId)
  const aliases = rootAliasesFor([key])
  const removed = []
  for (const [id, info] of [...paths]) {
    if (aliases.has(id) || entryBelongsToRoot({ id, ...info }, aliases)) {
      paths.delete(id)
      removed.push(id)
    }
  }
  if (persist) {
    for (const id of removed) {
      pendingSets.delete(id)
      pendingDeletes.add(id)
    }
    flushPaths()
  } else {
    scheduleRehydrate()
  }
}

const MAX_SESSION_CLEANUP_IDS = 4096

function sessionIdKeys(ids) {
  const wanted = new Set()
  for (const raw of Array.isArray(ids) ? ids : [ids]) {
    if (typeof raw !== 'string' && typeof raw !== 'number') continue
    const key = String(raw)
    if (key.length === 0 || key.length > 1024) continue
    wanted.add(key)
    if (wanted.size >= MAX_SESSION_CLEANUP_IDS) break
  }
  return wanted
}

function pathEntryBelongsToSessionSet(id, info, wanted) {
  if (wanted.has(id)) return true
  return info?.rootId !== undefined
    && info?.rootId !== null
    && wanted.has(String(info.rootId))
}

/**
 * Resolve every path-registry alias (reserved, agent, and session ids) that
 * belongs to the deleted session trees. Read-only; used to widen sidecar
 * cleanup for aliases that are not session ids themselves.
 * @param {Iterable<unknown>} ids
 * @returns {string[]}
 */
export function subagentPathAliasesForSessions(ids) {
  const wanted = sessionIdKeys(ids)
  if (wanted.size === 0) return []
  loadDiskPaths()
  const aliases = new Set()
  for (const [id, info] of paths) {
    if (!pathEntryBelongsToSessionSet(id, info, wanted)) continue
    if (aliases.size >= MAX_SESSION_CLEANUP_IDS) break
    aliases.add(id)
    const rootId = info?.rootId === undefined || info?.rootId === null ? undefined : String(info.rootId)
    // Only widen to rootId when this entry identifies the root itself (or
    // rootId is already being deleted). A deleted child under a surviving
    // root must not pull the surviving root and its siblings into cleanup.
    const identifiesRoot = rootId !== undefined
      && (wanted.has(rootId) || info?.taskPath === '/root' || id === rootId)
    if (identifiesRoot && aliases.size < MAX_SESSION_CLEANUP_IDS) {
      aliases.add(rootId)
    }
    if (typeof info?.reference === 'string' && info.reference.length > 0 && aliases.size < MAX_SESSION_CLEANUP_IDS) {
      aliases.add(info.reference)
    }
  }
  return [...aliases]
}

/**
 * Permanently remove every path-registry entry owned by the deleted sessions
 * (and by their deleted descendant trees) from memory and the durable file.
 * Entries belonging to other roots are untouched.
 * @param {Iterable<unknown>} ids
 */
export function clearSubagentPathsForSessions(ids) {
  const wanted = sessionIdKeys(ids)
  if (wanted.size === 0) return
  loadDiskPaths()
  const removed = []
  for (const [id, info] of [...paths]) {
    if (!pathEntryBelongsToSessionSet(id, info, wanted)) continue
    paths.delete(id)
    removed.push(id)
  }
  for (const id of wanted) explicitlyResumed.delete(id)
  for (const id of removed) {
    explicitlyResumed.delete(id)
    pendingSets.delete(id)
    pendingDeletes.add(id)
  }
  if (removed.length > 0) flushPaths()
}

function scheduleRehydrate() {
  const generation = rehydrateGeneration
  queueMicrotask(() => {
    if (generation !== rehydrateGeneration) return
    loadDiskPaths({ force: true })
  })
}

function xmlAttribute(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function xmlText(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

/**
 * Render the Codex environment-context subagent roster for one tree root.
 * Entries are isolated by rootId/alias and never leak across concurrent or
 * stale roots. V2 models render direct children as `<agent name="/root/..." />`;
 * V1 models render legacy thread references with nicknames.
 * @param {Array<unknown>} ids agent and/or session ids identifying the caller
 * @param {{ multiAgentVersion?: string }} [options]
 * @returns {string | undefined}
 */
export function subagentRosterLines(ids, options = {}) {
  loadDiskPaths()
  const idList = []
  for (const raw of Array.isArray(ids) ? ids : [ids]) {
    if (raw === undefined || raw === null) continue
    const id = String(raw)
    if (id.length === 0 || idList.includes(id)) continue
    idList.push(id)
  }
  if (idList.length === 0) return undefined
  const selfIds = new Set(idList)
  let parentInfo
  for (const id of idList) {
    parentInfo = lookupSubagentPath(id)
    if (parentInfo !== undefined) break
  }
  const aliases = rootAliasesFor([...idList, parentInfo?.rootId])
  const parentPath = typeof parentInfo?.taskPath === 'string' && parentInfo.taskPath.length > 0
    ? parentInfo.taskPath
    : '/root'
  const entries = listSubagentPaths([...aliases])
  const version = options.multiAgentVersion === 'v2' ? 'v2' : 'v1'
  if (version === 'v2') {
    const children = new Map()
    for (const entry of entries) {
      if (typeof entry.taskPath !== 'string' || typeof entry.parentPath !== 'string') continue
      if (selfIds.has(String(entry.id)) || (entry.reference !== undefined && selfIds.has(String(entry.reference)))) continue
      if (entry.parentPath !== parentPath) continue
      const prefix = parentPath === '/' ? '/' : `${parentPath}/`
      if (!entry.taskPath.startsWith(prefix)) continue
      const rest = entry.taskPath.slice(prefix.length)
      if (rest.length === 0 || rest.includes('/')) continue
      if (!children.has(entry.taskPath)) children.set(entry.taskPath, entry)
    }
    const childPaths = [...children.keys()].sort()
    if (childPaths.length === 0) return undefined
    const maxAgents = 8
    const maxBytes = 1024
    let renderedBytes = '  <subagents>\n  </subagents>\n'.length
    const lines = []
    for (const path of childPaths) {
      if (lines.length === maxAgents) break
      const line = `<agent name="${xmlAttribute(path)}" />`
      const lineBytes = '    \n'.length + line.length
      if (renderedBytes + lineBytes > maxBytes) break
      renderedBytes += lineBytes
      lines.push(line)
    }
    return lines.length > 0 ? lines.join('\n') : undefined
  }
  // V1 thread-spawn children cannot spawn further children (agent_max_depth=1),
  // so a non-root child never has a legacy subagent list of its own.
  if (parentInfo?.parentPath !== undefined) return undefined
  const children = new Map()
  for (const entry of entries) {
    if (entry.taskPath !== undefined) continue
    if (selfIds.has(String(entry.id)) || (entry.reference !== undefined && selfIds.has(String(entry.reference)))) continue
    if (entry.parentPath !== parentPath) continue
    const reference = typeof entry.reference === 'string' && entry.reference.length > 0
      ? entry.reference
      : (typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : entry.id)
    if (reference === undefined || reference === null) continue
    const key = String(reference)
    const nickname = typeof entry.nickname === 'string' && entry.nickname.length > 0
      ? entry.nickname
      : undefined
    const existing = children.get(key)
    if (existing === undefined || (existing.nickname === undefined && nickname !== undefined)) {
      children.set(key, { reference: key, nickname })
    }
  }
  if (children.size === 0) return undefined
  return [...children.values()]
    .sort((left, right) => left.reference < right.reference ? -1 : left.reference > right.reference ? 1 : 0)
    .map(({ reference, nickname }) => nickname === undefined
      ? `- ${xmlText(reference)}`
      : `- ${xmlText(reference)}: ${xmlText(nickname)}`)
    .join('\n')
}

export function rememberExplicitResume(id) {
  if (id === undefined || id === null) return
  const key = String(id)
  if (key.length === 0) return
  explicitlyResumed.delete(key)
  explicitlyResumed.add(key)
  while (explicitlyResumed.size > 4096) explicitlyResumed.delete(explicitlyResumed.values().next().value)
}

export function isExplicitlyResumed(id) {
  if (id === undefined || id === null) return false
  return explicitlyResumed.has(String(id))
}

export function resetSubagentPaths() {
  rehydrateGeneration += 1
  paths.clear()
  explicitlyResumed.clear()
  pendingSets.clear()
  pendingDeletes.clear()
  diskLoaded = true
  diskStamp = 'absent'
  try {
    rmSync(stateFile(), { force: true })
  } catch {
    // Best-effort cleanup for tests.
  }
}

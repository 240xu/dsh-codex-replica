// Per-child runtime settings resolved at spawn_agent time (role overrides and
// service tier). Keyed by reserved child id and all DSH activation aliases.
// Settings are also persisted per child/root under DSH_HOME so a follow-up,
// explicit resume, or cold resume in a new process restores the role limits.

import { randomUUID } from 'node:crypto'
import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { dshHomeDir } from './account-proxy.js'

const sessions = new Map()
const metadata = new Map()
let diskEntries = new Map()
let diskLoaded = false
const dirtyKeys = new Set()
const deletedKeys = new Set()
// Cap by child group (one spawn = one group of aliases), not by alias key:
// a spawn stores ~6-7 aliases, so an alias cap of 256 would only retain ~36
// children. MAX_ALIASES_PER_GROUP guards against a single oversized alias list.
const MAX_SETTINGS_GROUPS = 256
const MAX_ALIASES_PER_GROUP = 32
const MAX_SETTINGS_AGE_MS = 14 * 24 * 60 * 60 * 1000
const LOCK_WAIT_MS = 300
const LOCK_STALE_MS = 5000
const LOCK_RETRY_MS = 5
const LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4))

function settingsFile() {
  return join(dshHomeDir(process.env), 'state', 'codex-replica', 'subagent-settings.json')
}

function normalizeSpawnedSettings(settings) {
  const normalized = {
    multiAgentVersion: typeof settings?.multiAgentVersion === 'string' && settings.multiAgentVersion.length > 0
      ? settings.multiAgentVersion
      : undefined,
    forked: typeof settings?.forked === 'boolean' ? settings.forked : undefined,
    serviceTier: typeof settings?.serviceTier === 'string' && settings.serviceTier.length > 0
      ? settings.serviceTier
      : undefined,
    roleName: typeof settings?.roleName === 'string' ? settings.roleName : undefined,
    developerInstructions: typeof settings?.developerInstructions === 'string' && settings.developerInstructions.length > 0
      ? settings.developerInstructions
      : undefined,
    features: settings?.features !== null && typeof settings?.features === 'object' && !Array.isArray(settings.features)
      ? Object.fromEntries(Object.entries(settings.features).filter((entry) => typeof entry[1] === 'boolean'))
      : undefined,
    skills: settings?.skills !== null && typeof settings?.skills === 'object' && !Array.isArray(settings.skills)
      ? {
        includeInstructions: typeof settings.skills.includeInstructions === 'boolean' ? settings.skills.includeInstructions : undefined,
        bundledEnabled: typeof settings.skills.bundledEnabled === 'boolean' ? settings.skills.bundledEnabled : undefined,
        disabledNames: Array.isArray(settings.skills.disabledNames)
          ? settings.skills.disabledNames.filter((name) => typeof name === 'string' && name.length > 0)
          : undefined,
        disabledPaths: Array.isArray(settings.skills.disabledPaths)
          ? settings.skills.disabledPaths.filter((path) => typeof path === 'string' && path.length > 0)
          : undefined,
      }
      : undefined,
    environmentIds: Array.isArray(settings?.environmentIds)
      ? settings.environmentIds.filter((id) => typeof id === 'string')
      : undefined,
  }
  if (normalized.features !== undefined && Object.keys(normalized.features).length === 0) normalized.features = undefined
  if (normalized.skills !== undefined
    && normalized.skills.includeInstructions === undefined
    && normalized.skills.bundledEnabled === undefined
    && normalized.skills.disabledNames === undefined
    && normalized.skills.disabledPaths === undefined) normalized.skills = undefined
  return normalized
}

function isEmptySettings(normalized) {
  return normalized.multiAgentVersion === undefined
    && normalized.forked === undefined
    && normalized.serviceTier === undefined
    && normalized.roleName === undefined
    && normalized.developerInstructions === undefined
    && normalized.features === undefined
    && normalized.skills === undefined
    && normalized.environmentIds === undefined
}

function normalizeDiskRecord(record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return undefined
  const settings = normalizeSpawnedSettings(record.settings)
  if (isEmptySettings(settings)) return undefined
  return {
    groupId: typeof record.groupId === 'string' && record.groupId.length > 0 ? record.groupId : randomUUID(),
    rootId: typeof record.rootId === 'string' && record.rootId.length > 0 ? record.rootId : undefined,
    updatedAt: Number.isFinite(record.updatedAt) ? record.updatedAt : Date.now(),
    settings,
  }
}

function groupEntries(entries) {
  const groups = new Map()
  for (const [key, entry] of entries) {
    const groupId = entry?.groupId ?? key
    let group = groups.get(groupId)
    if (group === undefined) {
      group = { groupId, updatedAt: entry?.updatedAt, keys: [] }
      groups.set(groupId, group)
    }
    group.keys.push(key)
    if (Number.isFinite(entry?.updatedAt) && (!Number.isFinite(group.updatedAt) || entry.updatedAt > group.updatedAt)) {
      group.updatedAt = entry.updatedAt
    }
  }
  return groups
}

function pruneEntries(entries, now = Date.now()) {
  const cutoff = now - MAX_SETTINGS_AGE_MS
  const groups = groupEntries(entries)
  for (const [groupId, group] of [...groups]) {
    if (!Number.isFinite(group.updatedAt) || group.updatedAt < cutoff) {
      for (const key of group.keys) entries.delete(key)
      groups.delete(groupId)
    }
  }
  if (groups.size > MAX_SETTINGS_GROUPS) {
    const newest = [...groups.values()]
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, MAX_SETTINGS_GROUPS)
    const keep = new Set(newest.map((group) => group.groupId))
    for (const [groupId, group] of groups) {
      if (keep.has(groupId)) continue
      for (const key of group.keys) entries.delete(key)
    }
  }
  // Bound aliases within a single group as well (normal spawn has <=7).
  for (const group of groupEntries(entries).values()) {
    for (const key of group.keys.slice(MAX_ALIASES_PER_GROUP)) entries.delete(key)
  }
}

function pruneMemoryToEntries(entries) {
  const allowedGroups = new Set()
  for (const entry of entries.values()) {
    if (entry?.groupId !== undefined) allowedGroups.add(entry.groupId)
  }
  for (const [key, meta] of [...metadata]) {
    if (meta?.groupId === undefined || !allowedGroups.has(meta.groupId)) {
      sessions.delete(key)
      metadata.delete(key)
    }
  }
  for (const [key, settings] of [...sessions]) {
    if (!metadata.has(key)) {
      // Preserve entries remembered without metadata (legacy/test shapes).
      let kept = false
      for (const entry of entries.values()) {
        if (entry.settings === settings) { kept = true; break }
      }
      if (!kept) sessions.delete(key)
    }
  }
}

function readDiskEntries() {
  try {
    const parsed = JSON.parse(readFileSync(settingsFile(), 'utf8'))
    const entries = new Map()
    if (parsed !== null && typeof parsed === 'object' && parsed.entries !== null && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)) {
      for (const [key, record] of Object.entries(parsed.entries)) {
        const normalized = normalizeDiskRecord(record)
        if (normalized !== undefined) entries.set(key, normalized)
      }
    }
    pruneEntries(entries)
    return entries
  } catch {
    return new Map()
  }
}

function loadDiskSettings() {
  if (diskLoaded) return
  diskLoaded = true
  diskEntries = readDiskEntries()
  for (const [key, entry] of diskEntries) {
    if (!sessions.has(key)) sessions.set(key, entry.settings)
    if (!metadata.has(key)) metadata.set(key, { groupId: entry.groupId, rootId: entry.rootId, updatedAt: entry.updatedAt })
  }
}

function acquireSettingsLock(file) {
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
    } else if (error?.code === 'ENOENT') {
      try { mkdirSync(dirname(lock), { recursive: true, mode: 0o700 }) } catch { /* ignore */ }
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

function saveDiskSettings() {
  if (dirtyKeys.size === 0 && deletedKeys.size === 0) return
  const file = settingsFile()
  const temp = `${file}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
  let release
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    release = acquireSettingsLock(file)
    if (release === null) return
    const latest = readDiskEntries()
    for (const key of dirtyKeys) {
      const entry = diskEntries.get(key)
      if (entry !== undefined) latest.set(key, entry)
    }
    for (const key of deletedKeys) latest.delete(key)
    pruneEntries(latest)
    pruneMemoryToEntries(latest)
    writeFileSync(temp, JSON.stringify({
      version: 1,
      entries: Object.fromEntries(latest),
    }), { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, file)
    diskEntries = latest
    dirtyKeys.clear()
    deletedKeys.clear()
  } catch {
    try { unlinkSync(temp) } catch { /* ignore */ }
  } finally {
    if (release !== undefined) release()
  }
}

export function rememberSpawnedAgentSettings(ids, settings, options = {}) {
  loadDiskSettings()
  const normalized = normalizeSpawnedSettings(settings)
  const rootId = typeof options?.rootId === 'string' && options.rootId.length > 0 ? options.rootId : undefined
  const empty = isEmptySettings(normalized)
  const groupId = randomUUID()
  const updatedAt = Date.now()
  let changed = false
  const idList = []
  for (const id of Array.isArray(ids) ? ids : [ids]) {
    if (id === undefined || id === null) continue
    const key = String(id)
    if (key.length === 0 || idList.includes(key)) continue
    idList.push(key)
    if (idList.length >= MAX_ALIASES_PER_GROUP) break
  }
  for (const key of idList) {
    changed = true
    if (empty) {
      sessions.delete(key)
      metadata.delete(key)
      if (diskEntries.delete(key)) {
        dirtyKeys.delete(key)
        deletedKeys.add(key)
      }
    } else {
      sessions.set(key, normalized)
      metadata.set(key, { groupId, rootId, updatedAt })
      diskEntries.set(key, { groupId, rootId, updatedAt, settings: normalized })
      dirtyKeys.add(key)
      deletedKeys.delete(key)
    }
  }
  if (changed) saveDiskSettings()
}

export function spawnedAgentSettings(sessionId) {
  if (sessionId === undefined || sessionId === null) return undefined
  loadDiskSettings()
  return sessions.get(String(sessionId))
}

/**
 * Restore persisted settings for any alias of a resumed child (agent id,
 * session id, reserved child id). Returns the first matching settings object.
 */
export function restoreSpawnedAgentSettings(ids) {
  loadDiskSettings()
  let restored
  for (const id of Array.isArray(ids) ? ids : [ids]) {
    if (id === undefined || id === null) continue
    const key = String(id)
    const diskEntry = diskEntries.get(key)
    const settings = sessions.get(key) ?? diskEntry?.settings
    if (settings === undefined) continue
    const groupId = metadata.get(key)?.groupId ?? diskEntry?.groupId
    if (groupId !== undefined) {
      for (const [candidate, entry] of diskEntries) {
        if (entry.groupId !== groupId) continue
        if (!sessions.has(candidate)) sessions.set(candidate, entry.settings)
        if (!metadata.has(candidate)) metadata.set(candidate, { groupId: entry.groupId, rootId: entry.rootId, updatedAt: entry.updatedAt })
      }
      if (!sessions.has(key)) sessions.set(key, settings)
      if (!metadata.has(key) && diskEntry !== undefined) {
        metadata.set(key, { groupId: diskEntry.groupId, rootId: diskEntry.rootId, updatedAt: diskEntry.updatedAt })
      }
    } else if (!sessions.has(key)) {
      sessions.set(key, settings)
    }
    if (restored === undefined) restored = settings
  }
  return restored
}

/**
 * Drop spawned-agent settings for disposed agents/sessions. Every alias id
 * registered for a spawn shares the same settings object/group, so deleting
 * one alias removes the whole child group from memory and disk.
 */
export function forgetSpawnedAgentSettings(ids, options = {}) {
  loadDiskSettings()
  const keepDescendantDisk = options?.keepDescendantDisk === true
  const keys = new Set()
  for (const id of Array.isArray(ids) ? ids : [ids]) {
    if (id === undefined || id === null) continue
    const key = String(id)
    if (key.length > 0) keys.add(key)
  }
  if (keys.size === 0) return
  const exactGroups = new Set()
  const descendantGroups = new Set()
  for (const key of keys) {
    const meta = metadata.get(key)
    if (meta?.groupId !== undefined) exactGroups.add(meta.groupId)
    const diskEntry = diskEntries.get(key)
    if (diskEntry?.groupId !== undefined) exactGroups.add(diskEntry.groupId)
  }
  const isDescendantRoot = (rootId) => rootId !== undefined && keys.has(String(rootId))
  for (const meta of metadata.values()) {
    if (meta?.groupId !== undefined && isDescendantRoot(meta.rootId)) descendantGroups.add(meta.groupId)
  }
  for (const entry of diskEntries.values()) {
    if (entry?.groupId !== undefined && isDescendantRoot(entry.rootId)) descendantGroups.add(entry.groupId)
  }
  for (const groupId of exactGroups) descendantGroups.delete(groupId)
  for (const [candidate, meta] of [...metadata]) {
    const groupId = meta?.groupId
    if (groupId !== undefined && (exactGroups.has(groupId) || descendantGroups.has(groupId))) {
      sessions.delete(candidate)
      metadata.delete(candidate)
    }
  }
  for (const [candidate, settings] of [...sessions]) {
    const groupId = metadata.get(candidate)?.groupId
    if (groupId !== undefined && (exactGroups.has(groupId) || descendantGroups.has(groupId))) {
      sessions.delete(candidate)
      metadata.delete(candidate)
    }
  }
  for (const key of keys) {
    if (sessions.has(key)) sessions.delete(key)
    if (metadata.has(key)) metadata.delete(key)
  }
  for (const [candidate, entry] of [...diskEntries]) {
    const groupId = entry?.groupId
    const dropExact = keys.has(candidate) || (groupId !== undefined && exactGroups.has(groupId))
    const dropDescendant = groupId !== undefined && descendantGroups.has(groupId)
    if (dropExact || (dropDescendant && !keepDescendantDisk)) {
      diskEntries.delete(candidate)
      dirtyKeys.delete(candidate)
      deletedKeys.add(candidate)
    }
  }
  saveDiskSettings()
}

export function clearSpawnedAgentSettingsMemoryForTest() {
  sessions.clear()
  metadata.clear()
  diskEntries = new Map()
  diskLoaded = false
  dirtyKeys.clear()
  deletedKeys.clear()
}

export function resetSpawnedAgentSettingsForTest() {
  clearSpawnedAgentSettingsMemoryForTest()
  try { rmSync(settingsFile(), { force: true }) } catch { /* ignore */ }
}

export function serviceTierForSession(sessionId) {
  return spawnedAgentSettings(sessionId)?.serviceTier
}

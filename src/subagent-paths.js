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
  paths.delete(String(id))
  persistPaths()
}

export function clearSubagentPathsForRoot(rootId, { persist = true } = {}) {
  if (rootId === undefined || rootId === null) return
  loadDiskPaths()
  const key = String(rootId)
  const aliases = rootAliasesFor([key])
  for (const [id, info] of [...paths]) {
    if (aliases.has(id) || entryBelongsToRoot({ id, ...info }, aliases)) paths.delete(id)
  }
  if (persist) persistPaths()
}

function xmlAttribute(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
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
    .map(({ reference, nickname }) => nickname === undefined ? `- ${reference}` : `- ${reference}: ${nickname}`)
    .join('\n')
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

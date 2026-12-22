// Shared canonical MultiAgentV2 task-path registry.
//
// The Codex transport renders V2 inter-agent messages with `/root/...` task
// paths, while DSH messages only carry session ids and DSH agent names. The
// spawn tool records the mapping here; the transport resolves it in the same
// process and falls back to session ids after a resume.

const paths = new Map()
const explicitlyResumed = new Set()

export function rememberSubagentPath(id, info) {
  if (id === undefined || id === null) return
  const key = String(id)
  if (key.length === 0) return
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
}

export function lookupSubagentPath(id) {
  if (id === undefined || id === null) return undefined
  return paths.get(String(id))
}

export function findSubagentPathByName(name, rootId = undefined) {
  if (typeof name !== 'string' || name.length === 0) return undefined
  for (const info of paths.values()) {
    if (rootId !== undefined && info.rootId !== undefined && info.rootId !== String(rootId)) continue
    if (info.name === name || info.taskName === name) return info
  }
  return undefined
}

export function listSubagentPaths() {
  return [...paths.entries()].map(([id, info]) => ({ id, ...info }))
}

export function forgetSubagentPath(id) {
  if (id === undefined || id === null) return
  paths.delete(String(id))
}

export function clearSubagentPathsForRoot(rootId) {
  if (rootId === undefined || rootId === null) return
  const key = String(rootId)
  for (const [id, info] of [...paths]) {
    if (id === key || info.rootId === key) paths.delete(id)
  }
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
}

// Process-local snapshots used to reproduce Codex MultiAgentV2 full-history
// forks. DSH's in-process fork backend seeds only completed parent turns, but
// Codex forks a child while the parent's spawn_agent tool call is still in
// flight, so the child request contains the parent's current request prefix
// plus the spawn call with an "aborted" output. The Responses transport records
// each non-auxiliary request input and the latest response tool items; spawn_agent
// captures the pair at delegation time for the child session.

import { isPlaintextToolCall } from './multiagent-v2-messages.js'

const MAX_ENTRIES = 64
const requestInputs = new Map()
const responseToolItems = new Map()
const childForks = new Map()

function trimMap(map) {
  while (map.size > MAX_ENTRIES) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function cloneJson(value) {
  if (value === undefined) return undefined
  try { return JSON.parse(JSON.stringify(value)) } catch { return undefined }
}

export function rememberRequestInput(sessionId, input) {
  if (sessionId === undefined || sessionId === null) return
  const key = String(sessionId)
  if (key.length === 0 || !Array.isArray(input)) return
  requestInputs.delete(key)
  requestInputs.set(key, cloneJson(input))
  trimMap(requestInputs)
}

export function rememberResponseToolItems(sessionId, items) {
  if (sessionId === undefined || sessionId === null) return
  const key = String(sessionId)
  if (key.length === 0 || !Array.isArray(items)) return
  const byCallId = new Map()
  for (const item of items) {
    if (item === null || typeof item !== 'object') continue
    if (typeof item.call_id !== 'string' || item.call_id.length === 0) continue
    byCallId.set(item.call_id, cloneJson(item))
  }
  responseToolItems.delete(key)
  responseToolItems.set(key, byCallId)
  trimMap(responseToolItems)
}

export function lookupResponseToolItem(sessionId, callId) {
  if (sessionId === undefined || sessionId === null) return undefined
  if (callId === undefined || callId === null) return undefined
  const byCallId = responseToolItems.get(String(sessionId))
  return byCallId?.get(String(callId))
}

export function captureChildForkSnapshot({
  childId,
  parentSessionId,
  callId,
  taskName,
  taskPath,
  message,
  authorPath,
  fork,
  messageFormat,
}) {
  if (childId === undefined || childId === null) return
  const key = String(childId)
  if (key.length === 0) return
  const parentKey = parentSessionId === undefined || parentSessionId === null ? undefined : String(parentSessionId)
  const parentInput = parentKey === undefined ? undefined : requestInputs.get(parentKey)
  const toolItems = parentKey === undefined ? undefined : responseToolItems.get(parentKey)
  const toolItem = toolItems?.get(String(callId ?? ''))
  const format = messageFormat === 'plaintext' || messageFormat === 'encrypted'
    ? messageFormat
    : (isPlaintextToolCall(toolItem) ? 'plaintext' : 'encrypted')
  childForks.delete(key)
  childForks.set(key, {
    parentSessionId: parentKey,
    callId: callId === undefined || callId === null ? undefined : String(callId),
    taskName,
    taskPath,
    message,
    authorPath,
    fork: fork === true,
    messageFormat: format,
    parentInput: cloneJson(parentInput),
    toolItem: cloneJson(toolItem),
  })
  trimMap(childForks)
}

export function aliasChildFork(aliasId, childId) {
  if (aliasId === undefined || aliasId === null) return
  const alias = String(aliasId)
  if (alias.length === 0 || alias === String(childId)) return
  const snapshot = childForks.get(String(childId))
  if (snapshot === undefined) return
  childForks.set(alias, snapshot)
  trimMap(childForks)
}

export function lookupChildFork(childSessionId) {
  if (childSessionId === undefined || childSessionId === null) return undefined
  return childForks.get(String(childSessionId))
}

export function resetForkHistoryForTests() {
  requestInputs.clear()
  responseToolItems.clear()
  childForks.clear()
}

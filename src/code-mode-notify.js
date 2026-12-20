// Side channel for Code Mode notify() outputs. The JS runtime returns notify
// values as extra custom_tool_call_output history items rather than folding
// them into the main exec output; DSH tool messages cannot carry that extra
// item, so the tool host records it by session/call id and the Responses
// transport replays it after the main output. A sidecar under the DSH home
// preserves the notifications across process restarts when DSH_HOME is set.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'

const memory = new Map()
const objectiveMemory = new Map()

function cacheKey(sessionId, callId) {
  return `${String(sessionId ?? '')}\u0000${String(callId ?? '')}`
}

function sidecarFile(sessionId, callId) {
  const base = process.env.DSH_HOME || process.env.CODEX_HOME
  if (typeof base !== 'string' || base.length === 0) return undefined
  const name = createHash('sha256').update(cacheKey(sessionId, callId)).digest('hex')
  return join(base, 'cache', 'codex-replica-code-mode-notify', `${name}.json`)
}

export function rememberCodeModeNotification(sessionId, callId, text, displayCallId = callId) {
  if (typeof callId !== 'string' || callId.length === 0) return
  if (typeof text !== 'string' || text.length === 0) return
  const key = cacheKey(sessionId, callId)
  const list = memory.get(key) ?? []
  list.push({
    output: text,
    callId: typeof displayCallId === 'string' && displayCallId.length > 0 ? displayCallId : callId,
  })
  memory.set(key, list)
  const file = sidecarFile(sessionId, callId)
  if (file === undefined) return
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(list), { mode: 0o600 })
    try { chmodSync(file, 0o600) } catch { /* best effort */ }
  } catch {
    // Keep the in-memory notifications when the sidecar is unavailable.
  }
}

function recallCodeModeNotificationRecords(sessionId, callId) {
  if (typeof callId !== 'string' || callId.length === 0) return []
  const key = cacheKey(sessionId, callId)
  let list = memory.get(key)
  if (list === undefined) {
    const file = sidecarFile(sessionId, callId)
    if (file !== undefined && existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'))
        if (Array.isArray(parsed) && parsed.every((value) => typeof value === 'string'
          || (value !== null && typeof value === 'object' && typeof value.output === 'string'))) {
          list = parsed.map((value) => typeof value === 'string'
            ? { output: value, callId }
            : {
                output: value.output,
                callId: typeof value.callId === 'string' && value.callId.length > 0 ? value.callId : callId,
              })
          memory.set(key, list)
        }
      } catch {
        // Ignore an unreadable sidecar and behave as if there were no notifications.
      }
    }
  }
  if (!Array.isArray(list)) return []
  return list.map((value) => typeof value === 'string'
    ? { output: value, callId }
    : { output: value.output, callId: value.callId })
}

export function recallCodeModeNotifications(sessionId, callId) {
  return recallCodeModeNotificationRecords(sessionId, callId).map((record) => record.output)
}

export function recallCodeModeNotificationRecordsForHistory(sessionId, callId) {
  return recallCodeModeNotificationRecords(sessionId, callId)
}

function objectiveSidecarFile(sessionId, callId) {
  const base = process.env.DSH_HOME || process.env.CODEX_HOME
  if (typeof base !== 'string' || base.length === 0) return undefined
  const name = createHash('sha256').update(cacheKey(sessionId, callId)).digest('hex')
  return join(base, 'cache', 'codex-replica-code-mode-goal', `${name}.json`)
}

export function rememberCodeModeGoalObjective(sessionId, callId, objective) {
  if (typeof callId !== 'string' || callId.length === 0) return
  if (typeof objective !== 'string' || objective.length === 0) return
  const key = cacheKey(sessionId, callId)
  objectiveMemory.set(key, objective)
  const file = objectiveSidecarFile(sessionId, callId)
  if (file === undefined) return
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(objective), { mode: 0o600 })
    try { chmodSync(file, 0o600) } catch { /* best effort */ }
  } catch {
    // Keep the in-memory objective when the sidecar is unavailable.
  }
}

export function recallCodeModeGoalObjective(sessionId, callId) {
  if (typeof callId !== 'string' || callId.length === 0) return undefined
  const key = cacheKey(sessionId, callId)
  let objective = objectiveMemory.get(key)
  if (objective === undefined) {
    const file = objectiveSidecarFile(sessionId, callId)
    if (file !== undefined && existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'))
        if (typeof parsed === 'string' && parsed.length > 0) {
          objective = parsed
          objectiveMemory.set(key, objective)
        }
      } catch {
        // Ignore an unreadable sidecar.
      }
    }
  }
  return objective
}

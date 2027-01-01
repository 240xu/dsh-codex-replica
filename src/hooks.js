// Codex hooks.json support (command hooks on the Codex interception points).
//
// Codex loads hooks from `$CODEX_HOME/hooks.json` and the project's
// `.codex/hooks.json`, matches PreToolUse/PostToolUse by regex on the tool
// name, and feeds command hooks snake_case JSON on stdin (no trailing newline).
// Hook additionalContext is a developer-role fragment in the model request.
// This module implements the subset of Codex's hook protocol that maps onto
// DSH's interception seams: SessionStart, UserPromptSubmit, PreToolUse,
// PostToolUse, and Stop.

import { spawn } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readdirSync, rmdirSync, statSync, unlinkSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { hookChildEnv } from './env.js'
import { redactSecrets } from './redaction.js'
import {
  discoverPluginHookSources,
  legacyPluginTrustPath,
  migrateLegacyPluginTrust,
  parseHooksTomlDocument,
  pluginContentHash,
} from './hook-config.js'
import { callMcpServerTool } from './mcp-hook-client.js'
import { takeCompletedExecOrigin } from './exec-sessions.js'
import { resolvePolicy } from './policy.js'
import { spawnedAgentSettings } from './multi-agent-runtime.js'
import {
  effectiveCatalogOptions,
  getBridgeCatalogOptions,
  getPresetTransportConfig,
  resolveAgentProvider,
  shadowRequirementsForConfig,
} from './preset-config.js'
import { snapshotModelCatalog } from './model-catalog.js'
import {
  bindHookTurnId,
  clearCompactionResponseIds,
  clearHookTurnOverrides,
  disposeShadowTranscripts,
  ensureShadowTranscript,
  forgetShadowTranscript,
  hookTurnIdForSession,
  noteHookTurnTimes,
  removeShadowTranscriptFile,
} from './hook-rollout.js'
import { resolveShadowEnvironmentTimezone } from './shadow-context.js'
import { toolBatchCoordinatorFor } from './tool-batch-state.js'

const DEFAULT_TIMEOUT_MS = 600_000
const MAX_CAPTURE_BYTES = 1_000_000

const CODEX_TO_HOOK_TOOL = new Map([
  ['exec_command', 'Bash'],
  ['write_stdin', 'Bash'],
  ['apply_patch', 'apply_patch'],
  ['spawn_agent', 'spawn_agent'],
  ['wait_agent', 'multi_agent_v1wait_agent'],
])

const HOOK_TOOL_ALIASES = new Map([
  ['apply_patch', ['Write', 'Edit']],
  ['spawn_agent', ['Agent']],
])

const BLOCKING_EXIT2_EVENTS = new Set([
  'PreToolUse', 'PermissionRequest', 'PostToolUse', 'UserPromptSubmit', 'Stop', 'SubagentStop',
])

const SESSION_START_SOURCES = new Set(['startup', 'resume', 'clear', 'compact', 'fork'])
const MAX_SESSION_OWNERS = 1000
const MAX_ASYNC_HOOKS_PER_KEY = 8
const MAX_COMPACTION_HOOK_IDS = 1024
const MAX_COMPLETED_COMPACTION_HOOK_IDS = 1024
const COMPLETED_COMPACTION_HOOK_TTL_MS = 60 * 1000
const PLUGIN_HASH_CACHE_LIMIT = 64
const PLUGIN_HASH_CACHE_TTL_MS = 5 * 60 * 1000
const DEFAULT_HOOK_OUTPUT_TTL_MS = 7 * 24 * 60 * 60 * 1000
const DEFAULT_HOOK_OUTPUT_QUOTA_BYTES = 512 * 1024 * 1024

const pluginHashCache = new Map()
const sessionPresetCache = new WeakMap()

const UNSAFE_HOOK_STATE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isUnsafeHookStateKey(key) {
  return typeof key === 'string' && UNSAFE_HOOK_STATE_KEYS.has(key)
}

function sessionAgentPreset(session) {
  if (session === null || typeof session !== 'object') return undefined
  let cache = sessionPresetCache.get(session)
  if (cache === undefined) {
    cache = { scannedLength: 0, lastEvent: undefined, preset: undefined, valid: false }
    sessionPresetCache.set(session, cache)
  }
  if (typeof session.snapshotEvents === 'function') {
    let events
    try {
      events = session.snapshotEvents?.() ?? []
    } catch {
      events = undefined
    }
    if (events !== undefined) {
      if (!Array.isArray(events)) events = []
      const length = events.length
      const prefixValid = cache.valid
        && length >= cache.scannedLength
        && (cache.scannedLength === 0 || events[cache.scannedLength - 1] === cache.lastEvent)
      if (!prefixValid) {
        cache.scannedLength = 0
        cache.lastEvent = undefined
        cache.preset = undefined
        cache.valid = true
      }
      // Only scan events appended since the last observed snapshot; the newest
      // durable `agent-preset/selected` event still wins over the header.
      for (let index = length - 1; index >= cache.scannedLength; index -= 1) {
        const event = events[index]
        if (event?.type === 'agent-preset/selected' && typeof event.data?.agentPreset === 'string') {
          cache.preset = event.data.agentPreset
          break
        }
      }
      cache.scannedLength = length
      cache.lastEvent = length > 0 ? events[length - 1] : undefined
      if (cache.preset !== undefined) return cache.preset
    }
  }
  const header = session.header
  return typeof header?.agentPreset === 'string' ? header.agentPreset : undefined
}

// Codex hooks only apply to sessions running the Codex preset. The durable
// `agent-preset/selected` event wins over the header (a session can switch
// presets after creation, and imported/legacy sessions may have no header
// preset). Sessions with neither source keep the legacy allow behavior.
function isNonCodexPresetAgent(agent, session = agent?.session) {
  const primary = sessionAgentPreset(session)
  if (primary !== undefined) return primary !== 'codex'
  const fallback = sessionAgentPreset(agent?.session)
  return fallback !== undefined && fallback !== 'codex'
}

// Every registerHooks() call owns one runtime state object. Event listeners
// close over their own runtime; context-free exports route to the runtime that
// last observed the session (or the most recently registered live runtime).
const hookRuntimes = new Set()
const hookRuntimeByCtx = new WeakMap()
const hookSessionOwners = new Map()
const pendingHookSessionClaims = new Set()
const completedCompactionHookIds = new Map()
let standaloneHookRuntime

function createHookRuntimeState(ownerCtx = null) {
  const runtime = {
    ctx: ownerCtx,
    env: null,
    disposed: false,
    activeProcesses: new Set(),
    asyncHookRunningByKey: new Map(),
    asyncHookQueue: [],
    pendingAsyncHookResults: new Map(),
    subagentStartContexts: new Map(),
    subagentStartBlocked: new Map(),
    pendingSessionStartSources: new Map(),
    directCompactionHookIds: new Set(),
    directCompactionSessionSkips: new Map(),
    hookInputRewrites: new Map(),
    shadowTranscripts: new Map(),
    spillFiles: new Map(),
    queueAsyncHookResult(threadId, parsed) {
      if (runtime.disposed) return
      if (runtime === standaloneHookRuntime && hookRuntimes.size > 0) {
        primaryHookRuntime().queueAsyncHookResult(threadId, parsed)
        return
      }
      if (threadId === undefined || threadId === null) return
      const key = String(threadId)
      if (key.length === 0) return
      const texts = []
      if (typeof parsed.additionalContext === 'string' && parsed.additionalContext.length > 0) texts.push(parsed.additionalContext)
      if (texts.length === 0) return
      let entry = runtime.pendingAsyncHookResults.get(key)
      if (entry === undefined) {
        entry = []
        runtime.pendingAsyncHookResults.set(key, entry)
      }
      entry.push(...texts)
    },
    drainAsyncHookResults(threadId) {
      const key = String(threadId ?? '')
      const entry = runtime.pendingAsyncHookResults.get(key)
      if (entry === undefined) return []
      runtime.pendingAsyncHookResults.delete(key)
      return entry
    },
    scheduleAsyncHook(task, key = 'global') {
      if (runtime.disposed) return
      runtime.asyncHookQueue.push({ key: String(key ?? 'global'), task })
      runtime.drainAsyncHookQueue()
    },
    drainAsyncHookQueue() {
      if (runtime.disposed) {
        runtime.asyncHookQueue.length = 0
        runtime.asyncHookRunningByKey.clear()
        return
      }
      for (let index = 0; index < runtime.asyncHookQueue.length; index += 1) {
        const entry = runtime.asyncHookQueue[index]
        const running = runtime.asyncHookRunningByKey.get(entry.key) ?? 0
        if (running >= MAX_ASYNC_HOOKS_PER_KEY) continue
        runtime.asyncHookQueue.splice(index, 1)
        runtime.asyncHookRunningByKey.set(entry.key, running + 1)
        Promise.resolve().then(entry.task).catch(() => {}).finally(() => {
          if (runtime.disposed) return
          const next = (runtime.asyncHookRunningByKey.get(entry.key) ?? 1) - 1
          if (next <= 0) runtime.asyncHookRunningByKey.delete(entry.key)
          else runtime.asyncHookRunningByKey.set(entry.key, next)
          runtime.drainAsyncHookQueue()
        })
        return
      }
    },
    queueSessionStartSource(sessionId, source) {
      const id = String(sessionId ?? '')
      const resolved = SESSION_START_SOURCES.has(source) ? source : 'startup'
      if (id.length === 0) return
      const list = runtime.pendingSessionStartSources.get(id) ?? []
      if (list.at(-1) === resolved) return
      list.push(resolved)
      runtime.pendingSessionStartSources.set(id, list)
    },
    takePendingSessionStartSources(sessionId) {
      const id = String(sessionId ?? '')
      const list = runtime.pendingSessionStartSources.get(id)
      if (list === undefined) return []
      runtime.pendingSessionStartSources.delete(id)
      return [...list]
    },
    recordHookInputRewrite(callId, rewrite, sessionId) {
      pruneRuntimeHookInputRewrites(runtime)
      const key = `${sessionId ?? ''}:${String(callId)}`
      runtime.hookInputRewrites.set(key, { rewrite, expiresAt: Date.now() + HOOK_REWRITE_TTL_MS })
    },
    consumeHookInputRewrite(callId, sessionId) {
      return consumeRuntimeHookInputRewrite(runtime, callId, sessionId)
    },
    recordShadowTranscript(sessionId, root, transcriptPath) {
      if (runtime.disposed) return
      const id = String(sessionId ?? '')
      if (id.length === 0 || typeof transcriptPath !== 'string' || transcriptPath.length === 0) return
      const resolvedRoot = typeof root === 'string' && root.length > 0 ? root : DEFAULT_HOOK_OUTPUT_DIR
      const key = `${resolvedRoot}\u0000${id}`
      let entry = runtime.shadowTranscripts.get(key)
      if (entry === undefined) {
        entry = { root: resolvedRoot, sessionId: id, paths: new Set() }
        runtime.shadowTranscripts.set(key, entry)
      }
      entry.paths.add(transcriptPath)
    },
    recordSpillFile(sessionId, path) {
      if (runtime.disposed) return
      const id = String(sessionId ?? '')
      if (id.length === 0 || typeof path !== 'string' || path.length === 0) return
      let paths = runtime.spillFiles.get(id)
      if (paths === undefined) {
        paths = new Set()
        runtime.spillFiles.set(id, paths)
      }
      paths.add(path)
    },
    takeSpillFiles(sessionId) {
      const id = String(sessionId ?? '')
      const paths = runtime.spillFiles.get(id)
      if (paths === undefined) return []
      runtime.spillFiles.delete(id)
      return [...paths]
    },
    dispose() {
      if (runtime.disposed) return false
      runtime.disposed = true
      runtime.env = null
      handOffDisposedRuntimeState(runtime)
      cleanupRuntimeShadowTranscripts(runtime)
      for (const child of runtime.activeProcesses) {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
          else child.kill('SIGKILL')
        } catch {
          try { child.kill('SIGKILL') } catch { /* already gone */ }
        }
      }
      runtime.activeProcesses.clear()
      runtime.asyncHookQueue.length = 0
      runtime.asyncHookRunningByKey.clear()
      runtime.directCompactionHookIds.clear()
      return true
    },
  }
  return runtime
}

function latestHookRuntime() {
  let latest
  for (const runtime of hookRuntimes) latest = runtime
  return latest
}

function standaloneRuntime() {
  if (standaloneHookRuntime === undefined) standaloneHookRuntime = createHookRuntimeState(null)
  return standaloneHookRuntime
}

function primaryHookRuntime() {
  return latestHookRuntime() ?? standaloneRuntime()
}

function hookRuntimeForCtx(ctx) {
  if (ctx === null || ctx === undefined) return undefined
  if (typeof ctx !== 'object' && typeof ctx !== 'function') return undefined
  return hookRuntimeByCtx.get(ctx)
}

function hookRuntimeForSession(sessionId) {
  const id = sessionId === undefined || sessionId === null ? '' : String(sessionId)
  if (id.length === 0) return undefined
  const owner = hookSessionOwners.get(id)
  if (owner !== undefined && !owner.disposed) return owner
  return undefined
}

function rememberHookSessionOwner(runtime, sessionId) {
  const id = sessionId === undefined || sessionId === null ? '' : String(sessionId)
  if (id.length === 0 || runtime === null || runtime === undefined) return
  if (!hookRuntimes.has(runtime) || runtime.disposed) return
  if (hookSessionOwners.get(id) === runtime) return
  hookSessionOwners.delete(id)
  hookSessionOwners.set(id, runtime)
  while (hookSessionOwners.size > MAX_SESSION_OWNERS) {
    const oldest = hookSessionOwners.keys().next().value
    if (oldest === undefined) break
    hookSessionOwners.delete(oldest)
  }
}

function resolveHookRuntime({ ctx, sessionId, runtime } = {}) {
  if (runtime !== undefined && runtime !== null) return runtime
  const byCtx = hookRuntimeForCtx(ctx)
  if (byCtx !== undefined) return byCtx
  const bySession = hookRuntimeForSession(sessionId)
  if (bySession !== undefined) return bySession
  return primaryHookRuntime()
}

function runtimeForSessionOrPrimary(sessionId) {
  return hookRuntimeForSession(sessionId) ?? primaryHookRuntime()
}

function appendMapList(target, key, values) {
  if (values.length === 0) return
  const existing = target.get(key)
  if (existing === undefined) target.set(key, [...values])
  else existing.push(...values)
}

function addDirectCompactionHookIdToRuntime(runtime, compactionId) {
  if (runtime === null || runtime === undefined || runtime.disposed) return
  const ids = runtime.directCompactionHookIds
  ids.delete(compactionId)
  ids.add(compactionId)
  while (ids.size > MAX_COMPACTION_HOOK_IDS) {
    const oldest = ids.values().next().value
    if (oldest === undefined) break
    ids.delete(oldest)
  }
}

function rememberDirectCompactionHookId(compactionId) {
  if (typeof compactionId !== 'string' || compactionId.length === 0) return
  for (const runtime of hookRuntimes) addDirectCompactionHookIdToRuntime(runtime, compactionId)
  addDirectCompactionHookIdToRuntime(standaloneRuntime(), compactionId)
}

function forgetDirectCompactionHookId(compactionId) {
  for (const runtime of hookRuntimes) runtime.directCompactionHookIds.delete(compactionId)
  standaloneHookRuntime?.directCompactionHookIds.delete(compactionId)
}

function pruneCompletedCompactionHookIds() {
  const now = Date.now()
  for (const [compactionId, expiresAt] of completedCompactionHookIds) {
    if (expiresAt <= now) completedCompactionHookIds.delete(compactionId)
  }
  while (completedCompactionHookIds.size > MAX_COMPLETED_COMPACTION_HOOK_IDS) {
    const oldest = completedCompactionHookIds.keys().next().value
    if (oldest === undefined) break
    completedCompactionHookIds.delete(oldest)
  }
}

function compactionHookHandled(runtime, compactionId) {
  if (runtime.directCompactionHookIds.has(compactionId)) return true
  pruneCompletedCompactionHookIds()
  return completedCompactionHookIds.has(compactionId)
}

function completeHandledCompactionHookId(compactionId) {
  forgetDirectCompactionHookId(compactionId)
  pruneCompletedCompactionHookIds()
  completedCompactionHookIds.delete(compactionId)
  completedCompactionHookIds.set(compactionId, Date.now() + COMPLETED_COMPACTION_HOOK_TTL_MS)
  while (completedCompactionHookIds.size > MAX_COMPLETED_COMPACTION_HOOK_IDS) {
    const oldest = completedCompactionHookIds.keys().next().value
    if (oldest === undefined) break
    completedCompactionHookIds.delete(oldest)
  }
}

function compactionSessionSkipCandidates(preferredRuntime) {
  const ordered = []
  const seen = new Set()
  const push = (runtime) => {
    if (runtime === null || runtime === undefined || runtime.disposed || seen.has(runtime)) return
    seen.add(runtime)
    ordered.push(runtime)
  }
  push(preferredRuntime)
  for (const runtime of [...hookRuntimes].reverse()) push(runtime)
  if (standaloneHookRuntime !== undefined) push(standaloneHookRuntime)
  return ordered
}

function consumeCompactionHookSessionSkip(sessionId, preferredRuntime) {
  const id = String(sessionId ?? '')
  if (id.length === 0) return false
  for (const runtime of compactionSessionSkipCandidates(preferredRuntime)) {
    const pending = runtime.directCompactionSessionSkips.get(id) ?? 0
    if (pending <= 0) continue
    if (pending === 1) runtime.directCompactionSessionSkips.delete(id)
    else runtime.directCompactionSessionSkips.set(id, pending - 1)
    return true
  }
  return false
}

function clearCompactionHookSessionSkips(sessionId) {
  const id = String(sessionId ?? '')
  for (const runtime of hookRuntimes) runtime.directCompactionSessionSkips.delete(id)
  standaloneHookRuntime?.directCompactionSessionSkips.delete(id)
}

function activeSuccessorRuntime(exclude) {
  let latest
  for (const candidate of hookRuntimes) {
    if (candidate === exclude || candidate.disposed) continue
    latest = candidate
  }
  return latest
}

function handoffTargetForSession(sessionId, exclude, successor) {
  const id = sessionId === undefined || sessionId === null ? '' : String(sessionId)
  if (id.length > 0) {
    const owner = hookSessionOwners.get(id)
    if (owner !== undefined && owner !== exclude && !owner.disposed && hookRuntimes.has(owner)) return owner
  }
  return successor ?? standaloneRuntime()
}

function noteHandoffOwner(target, sessionId) {
  const id = sessionId === undefined || sessionId === null ? '' : String(sessionId)
  if (id.length === 0) return
  if (target !== null && target !== undefined && hookRuntimes.has(target) && !target.disposed) {
    rememberHookSessionOwner(target, id)
  } else {
    claimPendingHookSession(id)
  }
}

function claimPendingHookSession(sessionId) {
  const id = String(sessionId ?? '')
  if (id.length === 0) return
  pendingHookSessionClaims.delete(id)
  pendingHookSessionClaims.add(id)
  while (pendingHookSessionClaims.size > MAX_SESSION_OWNERS) {
    const oldest = pendingHookSessionClaims.values().next().value
    if (oldest === undefined) break
    pendingHookSessionClaims.delete(oldest)
  }
}

// Disposal must not lose queued per-session work: hand it to the active owner
// (or the newest live runtime), or park it in the standalone handoff pool
// until the next registerHooks() call absorbs it.
function handOffDisposedRuntimeState(runtime) {
  const successor = activeSuccessorRuntime(runtime)

  for (const [sessionId, texts] of runtime.pendingAsyncHookResults) {
    const key = String(sessionId)
    const target = handoffTargetForSession(sessionId, runtime, successor)
    appendMapList(target.pendingAsyncHookResults, key, texts)
    noteHandoffOwner(target, key)
  }
  runtime.pendingAsyncHookResults.clear()

  for (const [sessionId, sources] of runtime.pendingSessionStartSources) {
    const key = String(sessionId)
    const target = handoffTargetForSession(sessionId, runtime, successor)
    for (const source of sources) target.queueSessionStartSource(key, source)
    noteHandoffOwner(target, key)
  }
  runtime.pendingSessionStartSources.clear()

  for (const [childId, contexts] of runtime.subagentStartContexts) {
    const key = String(childId)
    const target = handoffTargetForSession(childId, runtime, successor)
    appendMapList(target.subagentStartContexts, key, contexts)
    noteHandoffOwner(target, key)
  }
  runtime.subagentStartContexts.clear()

  for (const [childId, reason] of runtime.subagentStartBlocked) {
    const key = String(childId)
    const target = handoffTargetForSession(childId, runtime, successor)
    if (!target.subagentStartBlocked.has(key)) target.subagentStartBlocked.set(key, reason)
  }
  runtime.subagentStartBlocked.clear()

  for (const [sessionId, count] of runtime.directCompactionSessionSkips) {
    const key = String(sessionId)
    const target = handoffTargetForSession(sessionId, runtime, successor)
    target.directCompactionSessionSkips.set(key, (target.directCompactionSessionSkips.get(key) ?? 0) + count)
    noteHandoffOwner(target, key)
  }
  runtime.directCompactionSessionSkips.clear()

  for (const compactionId of runtime.directCompactionHookIds) {
    addDirectCompactionHookIdToRuntime(successor ?? standaloneRuntime(), compactionId)
  }
  runtime.directCompactionHookIds.clear()

  for (const [key, entry] of runtime.hookInputRewrites) {
    const split = key.lastIndexOf(':')
    const sessionPart = split >= 0 ? key.slice(0, split) : ''
    const target = handoffTargetForSession(sessionPart, runtime, successor)
    if (!target.hookInputRewrites.has(key)) target.hookInputRewrites.set(key, entry)
    noteHandoffOwner(target, sessionPart)
  }
  runtime.hookInputRewrites.clear()

  for (const [sessionId, paths] of runtime.spillFiles) {
    const key = String(sessionId)
    const target = handoffTargetForSession(key, runtime, successor)
    let existing = target.spillFiles.get(key)
    if (existing === undefined) {
      existing = new Set()
      target.spillFiles.set(key, existing)
    }
    for (const path of paths) existing.add(path)
    noteHandoffOwner(target, key)
  }
  runtime.spillFiles.clear()

  const ownedSessions = []
  for (const [sessionId, owner] of hookSessionOwners) {
    if (owner === runtime) ownedSessions.push(sessionId)
  }
  for (const sessionId of ownedSessions) {
    if (successor !== undefined) {
      rememberHookSessionOwner(successor, sessionId)
    } else {
      hookSessionOwners.delete(sessionId)
      claimPendingHookSession(sessionId)
    }
  }
}

function absorbStandaloneRuntimeState(target) {
  const source = standaloneHookRuntime
  if (source === undefined || source === target) {
    for (const sessionId of pendingHookSessionClaims) rememberHookSessionOwner(target, sessionId)
    pendingHookSessionClaims.clear()
    return
  }
  const claimedSessions = new Set(pendingHookSessionClaims)
  for (const [sessionId, texts] of source.pendingAsyncHookResults) {
    const key = String(sessionId)
    appendMapList(target.pendingAsyncHookResults, key, texts)
    claimedSessions.add(key)
  }
  source.pendingAsyncHookResults.clear()
  for (const [sessionId, sources] of source.pendingSessionStartSources) {
    const key = String(sessionId)
    for (const sourceType of sources) target.queueSessionStartSource(key, sourceType)
    claimedSessions.add(key)
  }
  source.pendingSessionStartSources.clear()
  for (const [childId, contexts] of source.subagentStartContexts) {
    const key = String(childId)
    appendMapList(target.subagentStartContexts, key, contexts)
    claimedSessions.add(key)
  }
  source.subagentStartContexts.clear()
  for (const [childId, reason] of source.subagentStartBlocked) {
    const key = String(childId)
    if (!target.subagentStartBlocked.has(key)) target.subagentStartBlocked.set(key, reason)
  }
  source.subagentStartBlocked.clear()
  for (const [sessionId, count] of source.directCompactionSessionSkips) {
    const key = String(sessionId)
    target.directCompactionSessionSkips.set(key, (target.directCompactionSessionSkips.get(key) ?? 0) + count)
    claimedSessions.add(key)
  }
  source.directCompactionSessionSkips.clear()
  for (const compactionId of source.directCompactionHookIds) addDirectCompactionHookIdToRuntime(target, compactionId)
  source.directCompactionHookIds.clear()
  for (const [key, entry] of source.hookInputRewrites) {
    if (!target.hookInputRewrites.has(key)) target.hookInputRewrites.set(key, entry)
    const split = key.lastIndexOf(':')
    if (split >= 0) claimedSessions.add(key.slice(0, split))
  }
  source.hookInputRewrites.clear()
  for (const [sessionId, paths] of source.spillFiles) {
    const key = String(sessionId)
    let existing = target.spillFiles.get(key)
    if (existing === undefined) {
      existing = new Set()
      target.spillFiles.set(key, existing)
    }
    for (const path of paths) existing.add(path)
    claimedSessions.add(key)
  }
  source.spillFiles.clear()
  for (const sessionId of claimedSessions) rememberHookSessionOwner(target, sessionId)
  pendingHookSessionClaims.clear()
}

function unlinkRecordedFile(path) {
  if (typeof path !== 'string' || path.length === 0) return false
  try {
    const stats = lstatSync(path)
    if (stats.isSymbolicLink() || !stats.isFile()) return false
    unlinkSync(path)
    return true
  } catch {
    return false
  }
}

function isRealDirectory(path) {
  try {
    const stats = lstatSync(path)
    return stats.isDirectory() && !stats.isSymbolicLink()
  } catch {
    return false
  }
}

// Remove empty directories inside a session root without ever following a
// symlinked component. rmdirSync is non-recursive, so non-empty directories
// (including any untracked external file) are left untouched.
function removeEmptyDirectoriesUpTo(filePath, sessionRoot) {
  if (!isRealDirectory(sessionRoot)) return
  const startDir = dirname(filePath)
  const rel = relative(sessionRoot, startDir)
  if (rel.startsWith('..') || isAbsolute(rel)) return
  const chain = [sessionRoot]
  if (rel !== '') {
    let current = sessionRoot
    for (const part of rel.split(sep)) {
      if (part === '' || part === '.') continue
      current = join(current, part)
      if (!isRealDirectory(current)) return
      chain.push(current)
    }
  }
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    try {
      rmdirSync(chain[index])
    } catch {
      break
    }
  }
}

function cleanupRuntimeShadowTranscripts(runtime) {
  for (const [key, entry] of runtime.shadowTranscripts) {
    let shared = false
    for (const candidate of hookRuntimes) {
      if (candidate === runtime || candidate.disposed) continue
      if (candidate.shadowTranscripts.has(key)) {
        shared = true
        break
      }
    }
    if (shared) continue
    const sessionRoot = join(entry.root, safeThreadComponent(entry.sessionId))
    for (const transcriptPath of entry.paths) {
      unlinkRecordedFile(transcriptPath)
      removeEmptyDirectoriesUpTo(transcriptPath, sessionRoot)
    }
    try {
      forgetShadowTranscript(entry.sessionId, { hookOutputDir: entry.root })
    } catch {
      // Best effort cleanup of the global shadow state entry for this root.
    }
  }
  runtime.shadowTranscripts.clear()
}

function cleanupRuntimeSpillFiles(runtime) {
  if (runtime === undefined || runtime === null) return
  for (const paths of runtime.spillFiles.values()) {
    for (const path of paths) {
      unlinkRecordedFile(path)
      removeEmptyDirectoriesUpTo(path, dirname(path))
    }
  }
  runtime.spillFiles.clear()
}

function activeHookOutputIds() {
  const active = new Set()
  const add = (id) => {
    if (typeof id !== 'string' || id.length === 0) return
    active.add(id)
    active.add(safeThreadComponent(id))
  }
  const addRuntime = (runtime) => {
    if (runtime === undefined || runtime === null) return
    for (const entry of runtime.shadowTranscripts.values()) add(entry.sessionId)
    for (const key of runtime.spillFiles.keys()) add(key)
    for (const key of runtime.pendingSessionStartSources?.keys?.() ?? []) add(key)
  }
  for (const runtime of hookRuntimes) addRuntime(runtime)
  addRuntime(standaloneHookRuntime)
  for (const [sessionId, owner] of hookSessionOwners) {
    if (owner?.disposed === true) continue
    add(sessionId)
  }
  return active
}

// Conservative cleanup for stale hook_outputs state: remove old files inside
// inactive session directories, then apply a byte quota to the oldest
// remaining inactive files. Active sessions and symlinks are never followed or
// removed, `.state` sidecars only expire by TTL, and only regular files are
// unlinked before empty directories are removed bottom-up.
function pruneHookOutputDir(root, options = {}) {
  if (typeof root !== 'string' || root.length === 0) return
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return
  }
  const active = activeHookOutputIds()
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs >= 0
    ? options.ttlMs
    : DEFAULT_HOOK_OUTPUT_TTL_MS
  const quotaBytes = Number.isFinite(options.quotaBytes) && options.quotaBytes >= 0
    ? options.quotaBytes
    : DEFAULT_HOOK_OUTPUT_QUOTA_BYTES
  const cutoff = Date.now() - ttlMs
  const files = []
  const dirs = []
  const collect = (dirPath, depth) => {
    let dirEntries
    try {
      dirEntries = readdirSync(dirPath, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of dirEntries) {
      const path = join(dirPath, entry.name)
      let stats
      try {
        stats = lstatSync(path)
      } catch {
        continue
      }
      if (stats.isSymbolicLink()) continue
      if (stats.isDirectory()) {
        dirs.push({ path, depth })
        collect(path, depth + 1)
      } else if (stats.isFile()) {
        files.push({ path, size: stats.size, mtimeMs: stats.mtimeMs })
      }
    }
  }
  for (const entry of entries) {
    if (entry.name === '.state') continue
    const path = join(root, entry.name)
    let stats
    try {
      stats = lstatSync(path)
    } catch {
      continue
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) continue
    if (active.has(entry.name)) continue
    dirs.push({ path, depth: 0 })
    collect(path, 1)
  }
  const sidecarDir = join(root, '.state', 'compaction-response-ids')
  try {
    for (const entry of readdirSync(sidecarDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const path = join(sidecarDir, entry.name)
      let stats
      try {
        stats = lstatSync(path)
      } catch {
        continue
      }
      if (!stats.isFile() || stats.mtimeMs >= cutoff) continue
      const id = entry.name.replace(/\.json$/, '')
      if (active.has(id) || active.has(safeThreadComponent(id))) continue
      unlinkRecordedFile(path)
    }
  } catch {
    // Missing sidecar directory is normal.
  }
  let total = files.reduce((sum, file) => sum + file.size, 0)
  files.sort((a, b) => a.mtimeMs - b.mtimeMs)
  const removed = new Set()
  for (const file of files) {
    if (file.mtimeMs >= cutoff) continue
    if (unlinkRecordedFile(file.path)) {
      removed.add(file.path)
      total -= file.size
    }
  }
  if (total > quotaBytes) {
    for (const file of files) {
      if (removed.has(file.path)) continue
      if (total <= quotaBytes) break
      if (unlinkRecordedFile(file.path)) {
        removed.add(file.path)
        total -= file.size
      }
    }
  }
  if (removed.size > 0) {
    dirs.sort((a, b) => b.depth - a.depth)
    for (const { path } of dirs) {
      try {
        rmdirSync(path)
      } catch {
        // Directory is non-empty or already gone.
      }
    }
  }
}

/**
 * Queue a pending SessionStart source for a session's next turn boundary.
 * Duplicate consecutive sources (for example automatic compaction markers and
 * direct token-budget resets) collapse into one hook run.
 */
export function queueSessionStartSource(sessionId, source) {
  runtimeForSessionOrPrimary(sessionId).queueSessionStartSource(sessionId, source)
}

export function takePendingSessionStartSources(sessionId) {
  return runtimeForSessionOrPrimary(sessionId).takePendingSessionStartSources(sessionId)
}

/** Remove one queued SessionStart source after a failed/stopped compaction path. */
export function discardQueuedSessionStartSource(sessionId, source = 'compact') {
  const id = String(sessionId ?? '')
  if (id.length === 0) return false
  const runtime = runtimeForSessionOrPrimary(id)
  if (runtime === undefined || runtime === null) return false
  const list = runtime.pendingSessionStartSources.get(id)
  if (!Array.isArray(list)) return false
  const resolved = SESSION_START_SOURCES.has(source) ? source : 'compact'
  const index = list.lastIndexOf(resolved)
  if (index < 0) return false
  list.splice(index, 1)
  if (list.length === 0) runtime.pendingSessionStartSources.delete(id)
  return true
}

const compactSessionStartStops = new Map()
const MAX_COMPACT_SESSION_START_STOPS = 1024
const COMPACT_SESSION_START_STOP_TTL_MS = 15_000
const MAX_COMPACTION_END_KEYS_PER_SESSION = 512
const handledCompactionEndBySession = new WeakMap()

function compactionEndDedupKey(event) {
  const compactionId = event?.data?.compactionId
  if (typeof compactionId === 'string' && compactionId.length > 0) return `compaction:${compactionId}`
  return `seq:${String(event?.seq ?? event?.data?.seq ?? event?.time ?? '')}`
}

function rememberQueuedCompactSessionEvent(session, event) {
  if (session === null || typeof session !== 'object') return true
  const key = compactionEndDedupKey(event)
  let keys = handledCompactionEndBySession.get(session)
  if (keys === undefined) {
    keys = new Set()
    handledCompactionEndBySession.set(session, keys)
  }
  if (keys.has(key)) return false
  keys.add(key)
  while (keys.size > MAX_COMPACTION_END_KEYS_PER_SESSION) {
    const oldest = keys.values().next().value
    if (oldest === undefined) break
    keys.delete(oldest)
  }
  return true
}

function forgetQueuedCompactSessionEvents(session) {
  if (session !== null && typeof session === 'object') {
    handledCompactionEndBySession.delete(session)
  }
}

function takePendingSessionStartCompactSource(sessionId) {
  const id = String(sessionId ?? '')
  if (id.length === 0) return false
  // Consume the compact source from every runtime instance so a second
  // registerHooks() instance that observed the same global compaction event
  // cannot rerun SessionStart(compact) on a later pre-step.
  const runtimes = new Set(hookRuntimes)
  const owner = hookRuntimeForSession(id)
  if (owner !== undefined) runtimes.add(owner)
  if (standaloneHookRuntime !== undefined) runtimes.add(standaloneHookRuntime)
  let found = false
  for (const runtime of runtimes) {
    if (runtime === undefined || runtime === null) continue
    const list = runtime.pendingSessionStartSources.get(id)
    if (!Array.isArray(list)) continue
    const remaining = list.filter((source) => source !== 'compact')
    if (remaining.length === list.length) continue
    found = true
    if (remaining.length === 0) runtime.pendingSessionStartSources.delete(id)
    else runtime.pendingSessionStartSources.set(id, remaining)
  }
  return found
}

function rememberCompactSessionStartStop(sessionId, reason) {
  const id = String(sessionId ?? '')
  if (id.length === 0) return
  compactSessionStartStops.delete(id)
  compactSessionStartStops.set(id, {
    reason,
    expiresAt: Date.now() + COMPACT_SESSION_START_STOP_TTL_MS,
  })
  while (compactSessionStartStops.size > MAX_COMPACT_SESSION_START_STOPS) {
    const oldest = compactSessionStartStops.keys().next().value
    if (oldest === undefined) break
    compactSessionStartStops.delete(oldest)
  }
}

function takeCompactSessionStartStop(sessionId) {
  const id = String(sessionId ?? '')
  const entry = compactSessionStartStops.get(id)
  if (entry === undefined) return undefined
  compactSessionStartStops.delete(id)
  if (entry === null || typeof entry !== 'object') return undefined
  if (typeof entry.expiresAt === 'number' && Date.now() > entry.expiresAt) return undefined
  return typeof entry.reason === 'string' ? entry.reason : undefined
}

export function resetPendingSessionStartSourcesForTest() {
  for (const runtime of hookRuntimes) runtime.pendingSessionStartSources.clear()
  standaloneHookRuntime?.pendingSessionStartSources.clear()
  compactSessionStartStops.clear()
}

/**
 * Record that the caller already ran PreCompact/PostCompact hooks directly
 * for this compaction lifecycle. The automatic session-event listener skips
 * the matching markers so hooks never run twice in a real composition.
 * @param {string} compactionId
 */
export function markCompactionHooksHandled(compactionId) {
  rememberDirectCompactionHookId(compactionId)
}

/** Skip the automatic marker hook for the next compaction of this session. */
export function markCompactionHooksHandledForSession(sessionId) {
  const id = String(sessionId ?? '')
  if (id.length === 0) return
  const runtime = runtimeForSessionOrPrimary(id)
  runtime.directCompactionSessionSkips.set(id, (runtime.directCompactionSessionSkips.get(id) ?? 0) + 1)
}

export function clearCompactionHooksHandledForSession(sessionId) {
  clearCompactionHookSessionSkips(sessionId)
}

export function drainAsyncHookResults(threadId) {
  return runtimeForSessionOrPrimary(threadId).drainAsyncHookResults(threadId)
}

export function hookToolName(name) {
  return CODEX_TO_HOOK_TOOL.get(name) ?? name
}

export function hookMatcherMatches(pattern, input) {
  if (pattern === undefined || pattern === '' || pattern === '*') return true
  if (input === undefined || input === null) return false
  if (/^[A-Za-z0-9_|]+$/.test(pattern)) {
    return pattern.split('|').some((candidate) => candidate === input)
  }
  try {
    return new RegExp(pattern).test(input)
  } catch {
    return false
  }
}

export function hookInputForTool(name, args) {
  if (name === 'exec_command') {
    return { command: typeof args?.cmd === 'string' ? args.cmd : '' }
  }
  if (name === 'apply_patch') {
    const patch = typeof args?.input === 'string' ? args.input : ''
    return { command: patch }
  }
  return args ?? {}
}

export function codexPermissionMode(approvalPolicy) {
  // Codex maps approval_policy=never to bypassPermissions and every other
  // policy (on-request / unless-trusted / granular) to default.
  return approvalPolicy === 'never' ? 'bypassPermissions' : 'default'
}

function findProjectRoot(cwd) {
  let current = cwd
  while (true) {
    if (existsSync(join(current, '.git'))) return current
    const parent = dirname(current)
    if (parent === current) return cwd
    current = parent
  }
}

export function discoverHookFiles(cwd, options = {}) {
  const home = process.env.CODEX_HOME || join(homedir(), '.codex')
  const files = []
  const userFile = join(home, 'hooks.json')
  if (existsSync(userFile)) files.push(userFile)
  const trustProject = options.trustProject === true
    || process.env.CODEX_REPLICA_TRUST_PROJECT_HOOKS === '1'
  if (trustProject) {
    const projectFile = join(findProjectRoot(cwd), '.codex', 'hooks.json')
    if (existsSync(projectFile) && projectFile !== userFile) files.push(projectFile)
  }
  return files
}

const SUPPORTED_EVENTS = [
  'PreModelRequest',
  'PostModelRequest',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'PreCompact',
  'PostCompact',
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'SubagentStart',
  'SubagentStop',
  'Stop',
  'Interrupt',
]

const EVENT_RUN_ID_LABELS = {
  PreToolUse: 'pre-tool-use',
  PermissionRequest: 'permission-request',
  PostToolUse: 'post-tool-use',
  PreCompact: 'pre-compact',
  PostCompact: 'post-compact',
  PreModelRequest: 'pre-model-request',
  PostModelRequest: 'post-model-request',
  SessionStart: 'session-start',
  SessionEnd: 'session-end',
  UserPromptSubmit: 'user-prompt-submit',
  SubagentStart: 'subagent-start',
  SubagentStop: 'subagent-stop',
  Stop: 'stop',
  Interrupt: 'interrupt',
}

const EVENT_KEY_LABELS = {
  PreToolUse: 'pre_tool_use',
  PermissionRequest: 'permission_request',
  PostToolUse: 'post_tool_use',
  PreCompact: 'pre_compact',
  PostCompact: 'post_compact',
  PreModelRequest: 'pre_model_request',
  PostModelRequest: 'post_model_request',
  SessionStart: 'session_start',
  SessionEnd: 'session_end',
  UserPromptSubmit: 'user_prompt_submit',
  SubagentStart: 'subagent_start',
  SubagentStop: 'subagent_stop',
  Stop: 'stop',
  Interrupt: 'interrupt',
}

const CONTEXT_LIMIT_EVENTS = new Set([
  'PreToolUse', 'PostToolUse', 'SessionStart', 'UserPromptSubmit', 'SubagentStart',
])
const MAX_MCP_HOOK_CONTEXT_TOKENS = 10_000

function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = sortDeep(value[key])
    return out
  }
  return value
}

function normalizedHookTimeoutSec(event, timeoutSec) {
  const raw = timeoutSec === undefined || timeoutSec === null || !Number.isFinite(Number(timeoutSec))
    ? undefined
    : Math.trunc(Number(timeoutSec))
  if (event === 'SessionEnd' || event === 'Interrupt') {
    return Math.max(1, Math.min(3, raw ?? 1))
  }
  return Math.max(1, raw ?? 600)
}

function normalizedAdditionalContextLimit(event, hook) {
  if (hook.additionalContextLimit === undefined || hook.additionalContextLimit === null) return undefined
  if (!CONTEXT_LIMIT_EVENTS.has(event)) return undefined
  const raw = Math.trunc(Number(hook.additionalContextLimit))
  if (!Number.isFinite(raw)) return undefined
  let limit = raw
  if (hook.type === 'mcp_tool' && (limit < 1 || limit > MAX_MCP_HOOK_CONTEXT_TOKENS)) {
    limit = MAX_MCP_HOOK_CONTEXT_TOKENS
  }
  if (limit === DEFAULT_HOOK_OUTPUT_TOKEN_LIMIT) return undefined
  return limit
}

function officialHookIdentity(event, matcher, hook) {
  const timeout = normalizedHookTimeoutSec(event, hook.timeoutSec)
  const limit = normalizedAdditionalContextLimit(event, hook)
  let handler
  if (hook.type === 'mcp_tool') {
    handler = {
      type: 'mcp_tool',
      server: hook.server,
      tool: hook.tool,
      input: hook.input ?? {},
      timeout,
    }
  } else {
    handler = {
      type: 'command',
      command: hook.command,
      timeout,
      async: hook.async === true,
    }
  }
  if (hook.statusMessage !== undefined) handler.statusMessage = hook.statusMessage
  if (hook.onFailureSet === true) {
    handler.onFailure = hook.onFailure === 'block' ? 'block' : 'continue'
  }
  if (hook.includeWorkspaceRoots === true) handler.includeWorkspaceRoots = true
  if (limit !== undefined) handler.additionalContextLimit = limit
  const identity = { event_name: EVENT_KEY_LABELS[event] }
  if (matcher !== undefined && matcher !== null) identity.matcher = matcher
  identity.hooks = [handler]
  return identity
}

function hookContentHash(event, matcher, hook) {
  return `sha256:${createHash('sha256').update(JSON.stringify(sortDeep(officialHookIdentity(event, matcher, hook)))).digest('hex')}`
}

function legacyHookContentHash(event, matcher, hook) {
  if (hook.type === 'mcp_tool') {
    const identity = {
      event,
      matcher: matcher ?? null,
      type: 'mcp_tool',
      server: hook.server,
      tool: hook.tool,
      input: hook.input ?? {},
      timeoutSec: hook.timeoutSec ?? null,
      onFailure: hook.onFailure ?? 'continue',
      includeWorkspaceRoots: hook.includeWorkspaceRoots === true,
      additionalContextLimit: hook.additionalContextLimit ?? null,
      statusMessage: hook.statusMessage ?? null,
    }
    return `sha256:${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`
  }
  const identity = {
    event,
    matcher: matcher ?? null,
    command: hook.command,
    timeoutSec: hook.timeoutSec ?? null,
    async: hook.async === true,
    onFailure: hook.onFailure ?? 'continue',
    includeWorkspaceRoots: hook.includeWorkspaceRoots === true,
    additionalContextLimit: hook.additionalContextLimit ?? null,
    statusMessage: hook.statusMessage ?? null,
  }
  return `sha256:${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`
}

export function parseHooksConfig(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const rootKeys = Object.keys(raw)
  if (rootKeys.some((key) => key !== 'hooks' && key !== 'description')) return {}
  if (raw.description !== undefined && typeof raw.description !== 'string') return {}
  const events = raw.hooks
  if (events === null || typeof events !== 'object' || Array.isArray(events)) return {}
  const config = {}
  for (const event of SUPPORTED_EVENTS) {
    const groups = events?.[event]
    if (groups === undefined) continue
    if (!Array.isArray(groups)) return {}
    const parsed = []
    for (const group of groups) {
      if (group === null || typeof group !== 'object' || Array.isArray(group)) return {}
      if (Object.keys(group).some((key) => key !== 'matcher' && key !== 'hooks')) return {}
      if (!Array.isArray(group.hooks)) return {}
      if (group.matcher !== undefined && typeof group.matcher !== 'string') return {}
      const hooks = []
      for (const hook of group.hooks) {
        if (hook === null || typeof hook !== 'object' || Array.isArray(hook)) return {}
        if (hook.type === 'prompt' || hook.type === 'agent') continue
        if (hook.type === 'mcp_tool') {
          if (event === 'SessionEnd') continue
          const allowedMcp = new Set([
            'type', 'server', 'tool', 'input', 'timeout', 'timeoutSec', 'onFailure',
            'includeWorkspaceRoots', 'additionalContextLimit', 'statusMessage',
          ])
          if (Object.keys(hook).some((key) => !allowedMcp.has(key))) return {}
          if (typeof hook.server !== 'string' || hook.server.length === 0) return {}
          if (typeof hook.tool !== 'string' || hook.tool.length === 0) return {}
          const input = hook.input === undefined ? {} : hook.input
          if (input === null || typeof input !== 'object' || Array.isArray(input)) return {}
          if (hook.timeout !== undefined && (typeof hook.timeout !== 'number' || !Number.isFinite(hook.timeout) || hook.timeout < 0)) return {}
          if (hook.timeoutSec !== undefined && (typeof hook.timeoutSec !== 'number' || !Number.isFinite(hook.timeoutSec) || hook.timeoutSec < 0)) return {}
          if (hook.onFailure !== undefined && hook.onFailure !== 'continue' && hook.onFailure !== 'block') return {}
          if (hook.includeWorkspaceRoots !== undefined && typeof hook.includeWorkspaceRoots !== 'boolean') return {}
          if (hook.additionalContextLimit !== undefined && (typeof hook.additionalContextLimit !== 'number' || !Number.isFinite(hook.additionalContextLimit) || hook.additionalContextLimit < 0)) return {}
          if (hook.statusMessage !== undefined && typeof hook.statusMessage !== 'string') return {}
          const timeout = typeof hook.timeout === 'number'
            ? hook.timeout
            : typeof hook.timeoutSec === 'number' ? hook.timeoutSec : undefined
          hooks.push({
            type: 'mcp_tool',
            server: hook.server,
            tool: hook.tool,
            input,
            timeoutSec: timeout,
            async: false,
            onFailure: hook.onFailure === 'block' ? 'block' : 'continue',
            onFailureSet: hook.onFailure !== undefined,
            includeWorkspaceRoots: hook.includeWorkspaceRoots === true,
            additionalContextLimit: typeof hook.additionalContextLimit === 'number'
              ? hook.additionalContextLimit
              : undefined,
            statusMessage: hook.statusMessage,
          })
          continue
        }
        const allowed = new Set([
          'type', 'command', 'commandWindows', 'timeout', 'timeoutSec', 'async', 'onFailure',
          'includeWorkspaceRoots', 'additionalContextLimit', 'statusMessage',
        ])
        if (Object.keys(hook).some((key) => !allowed.has(key))) return {}
        if (hook.type !== 'command' || typeof hook.command !== 'string' || hook.command.length === 0) return {}
        if (hook.timeout !== undefined && (typeof hook.timeout !== 'number' || !Number.isFinite(hook.timeout) || hook.timeout < 0)) return {}
        if (hook.timeoutSec !== undefined && (typeof hook.timeoutSec !== 'number' || !Number.isFinite(hook.timeoutSec) || hook.timeoutSec < 0)) return {}
        if (hook.async !== undefined && typeof hook.async !== 'boolean') return {}
        if (hook.onFailure !== undefined && hook.onFailure !== 'continue' && hook.onFailure !== 'block') return {}
        if (hook.includeWorkspaceRoots !== undefined && typeof hook.includeWorkspaceRoots !== 'boolean') return {}
        if (hook.additionalContextLimit !== undefined && (typeof hook.additionalContextLimit !== 'number' || !Number.isFinite(hook.additionalContextLimit) || hook.additionalContextLimit < 0)) return {}
        if (hook.statusMessage !== undefined && typeof hook.statusMessage !== 'string') return {}
        const timeout = typeof hook.timeout === 'number'
          ? hook.timeout
          : typeof hook.timeoutSec === 'number' ? hook.timeoutSec : undefined
        hooks.push({
          command: hook.command,
          timeoutSec: timeout,
          async: hook.async === true,
          onFailure: hook.onFailure === 'block' ? 'block' : 'continue',
          onFailureSet: hook.onFailure !== undefined,
          includeWorkspaceRoots: hook.includeWorkspaceRoots === true,
          additionalContextLimit: typeof hook.additionalContextLimit === 'number'
            ? hook.additionalContextLimit
            : undefined,
          statusMessage: hook.statusMessage,
        })
      }
      if (hooks.length === 0) continue
      const matcher = event === 'UserPromptSubmit' || event === 'Stop'
        || event === 'PreModelRequest' || event === 'PostModelRequest' || event === 'Interrupt'
        ? undefined
        : group.matcher
      parsed.push({ matcher, hooks })
    }
    if (parsed.length > 0) config[event] = parsed
  }
  return config
}

function stripTomlComment(line) {
  let quote = null
  let escaped = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quote !== null) {
      if (escaped) escaped = false
      else if (char === '\\' && quote === '"') escaped = true
      else if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '#') return line.slice(0, index)
  }
  return line
}

function parseTomlKeyText(raw) {
  const text = String(raw ?? '').trim()
  if (text.startsWith('"') && text.endsWith('"')) {
    try {
      const parsed = JSON.parse(text)
      return typeof parsed === 'string' ? parsed : text.slice(1, -1)
    } catch {
      return text.slice(1, -1)
    }
  }
  if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1)
  return text
}

function parseTomlScalar(raw) {
  const text = String(raw ?? '').trim()
  if (text === 'true') return { ok: true, value: true }
  if (text === 'false') return { ok: true, value: false }
  if (text.startsWith('"') && text.endsWith('"')) {
    try {
      const parsed = JSON.parse(text)
      return typeof parsed === 'string' ? { ok: true, value: parsed } : { ok: false }
    } catch {
      return { ok: false }
    }
  }
  if (text.startsWith("'") && text.endsWith("'")) return { ok: true, value: text.slice(1, -1) }
  return { ok: false }
}

function parseInlineHookState(body) {
  const state = {}
  const parts = []
  let current = ''
  let quote = null
  let escaped = false
  for (const char of String(body ?? '')) {
    if (quote !== null) {
      current += char
      if (escaped) escaped = false
      else if (char === '\\' && quote === '"') escaped = true
      else if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current += char
      continue
    }
    if (char === ',') {
      parts.push(current)
      current = ''
      continue
    }
    current += char
  }
  if (quote !== null) return undefined
  parts.push(current)
  for (const part of parts) {
    if (part.trim().length === 0) continue
    const parsed = parseTomlAssignment(part, state)
    if (!parsed) return undefined
  }
  return state
}

function parseTomlAssignment(rawLine, state) {
  const line = String(rawLine ?? '').trim()
  if (line.length === 0) return true
  const eq = line.indexOf('=')
  if (eq === -1) return false
  const key = line.slice(0, eq).trim()
  const rawValue = line.slice(eq + 1).trim()
  if (key === 'enabled' || key === 'trusted_hash' || key === 'trusted_content_hash') {
    const scalar = parseTomlScalar(rawValue)
    if (!scalar.ok) return false
    if (key === 'enabled') {
      if (typeof scalar.value !== 'boolean') return false
      state.enabled = scalar.value
    } else if (key === 'trusted_hash') {
      if (typeof scalar.value !== 'string') return false
      state.trustedHash = scalar.value
    } else if (key === 'trusted_content_hash') {
      if (typeof scalar.value !== 'string') return false
      state.trustedContentHash = scalar.value
    }
    return true
  }
  return false
}

/**
 * Minimal TOML reader for the user config's `[hooks.state."<key>"]` tables
 * (and `[hooks.state]` inline tables). Malformed leftover state entries are
 * ignored like official Codex's hook_states_from_stack.
 */
export function parseOfficialHookStatesToml(text) {
  const states = {}
  let section = null
  let currentKey = null
  let current = null
  let currentValid = true
  const flush = () => {
    if (currentKey !== null && currentValid && current !== null && !isUnsafeHookStateKey(currentKey)) {
      states[currentKey] = { ...current, ...(states[currentKey] ?? {}) }
    }
    currentKey = null
    current = null
    currentValid = true
  }
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = stripTomlComment(rawLine).trim()
    if (line.length === 0) continue
    const header = /^\[(.+)\]$/.exec(line)
    if (header !== null) {
      flush()
      const path = header[1].trim()
      const stateMatch = /^hooks\.state\.(.+)$/.exec(path)
      if (stateMatch !== null) {
        const stateKey = parseTomlKeyText(stateMatch[1])
        if (isUnsafeHookStateKey(stateKey)) {
          section = null
          currentKey = null
          current = null
          currentValid = false
        } else {
          section = 'state'
          currentKey = stateKey
          current = {}
          currentValid = true
        }
      } else if (path === 'hooks.state') {
        section = 'state'
        currentKey = null
        current = null
      } else if (path === 'hooks') {
        section = 'hooks'
        currentKey = null
        current = null
      } else {
        section = null
        currentKey = null
        current = null
      }
      continue
    }
    if (currentKey !== null && current !== null) {
      if (!parseTomlAssignment(line, current)) currentValid = false
      continue
    }
    if (section === 'state') {
      const inline = /^("(?:[^"\\]|\\.)*"|'[^']*'|[^=]+?)\s*=\s*\{(.*)\}$/.exec(line)
      if (inline === null) continue
      const key = parseTomlKeyText(inline[1])
      const parsed = parseInlineHookState(inline[2])
      if (typeof key === 'string' && key.length > 0 && !isUnsafeHookStateKey(key) && parsed !== undefined) {
        states[key] = { ...parsed, ...(states[key] ?? {}) }
      }
      continue
    }
    if (section === 'hooks') {
      const dotted = /^state\.("(?:[^"\\]|\\.)*"|'[^']*'|[^=]+?)\s*=\s*\{(.*)\}$/.exec(line)
      if (dotted === null) continue
      const key = parseTomlKeyText(dotted[1])
      const parsed = parseInlineHookState(dotted[2])
      if (typeof key === 'string' && key.length > 0 && !isUnsafeHookStateKey(key) && parsed !== undefined) {
        states[key] = { ...parsed, ...(states[key] ?? {}) }
      }
    }
  }
  flush()
  return states
}

function activeConfigProfile(options = {}) {
  const value = options.userConfigProfile ?? options.codexProfile ?? options.hookProfile
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function profileConfigPath(home, profile) {
  return join(home, `${profile}.config.toml`)
}

function sessionFlagsConfigPath() {
  return resolve('/', '<session-flags>', 'config.toml')
}

function readHookStateFile(path, cachedText) {
  try {
    const text = cachedText ?? (existsSync(path) ? readFileSync(path, 'utf8') : undefined)
    if (text === undefined) return {}
    return parseOfficialHookStatesToml(text)
  } catch {
    return {}
  }
}

function officialHookStateSources(options = {}, userText, profileText) {
  const home = codexHomeForOptions(options)
  const sources = []
  const userStates = readHookStateFile(join(home, 'config.toml'), userText)
  if (Object.keys(userStates).length > 0) sources.push({ label: 'user', states: userStates })
  const profile = activeConfigProfile(options)
  if (profile !== undefined) {
    const profileStates = readHookStateFile(profileConfigPath(home, profile), profileText)
    if (Object.keys(profileStates).length > 0) sources.push({ label: 'user-profile', states: profileStates })
  }
  if (typeof options.sessionFlagsToml === 'string') {
    const sessionStates = parseOfficialHookStatesToml(options.sessionFlagsToml)
    if (Object.keys(sessionStates).length > 0) sources.push({ label: 'session-flags', states: sessionStates })
  }
  if (options.hookStates !== null && typeof options.hookStates === 'object') {
    sources.push({ label: 'session-overrides', states: options.hookStates })
  }
  return sources
}

function normalizeHookState(state) {
  if (typeof state === 'string') return { trustedHash: state }
  if (state === null || typeof state !== 'object' || Array.isArray(state)) return {}
  const normalized = {}
  if (typeof state.enabled === 'boolean') normalized.enabled = state.enabled
  const trustedHash = state.trustedHash ?? state.trusted_hash
  if (typeof trustedHash === 'string') normalized.trustedHash = trustedHash
  const trustedContentHash = state.trustedContentHash ?? state.trusted_content_hash
  if (typeof trustedContentHash === 'string') normalized.trustedContentHash = trustedContentHash
  return normalized
}

function resolveHookStates(stateSources, hook) {
  const state = {}
  const origins = {}
  for (const source of stateSources) {
    if (source?.states === null || typeof source?.states !== 'object') continue
    for (const key of [hook.officialKey, hook.key]) {
      if (source.states[key] === undefined) continue
      const normalized = normalizeHookState(source.states[key])
      if (normalized.enabled !== undefined) {
        state.enabled = normalized.enabled
        origins.enabled = source.label
      }
      if (normalized.trustedHash !== undefined) {
        state.trustedHash = normalized.trustedHash
        origins.trustedHash = source.label
      }
      if (normalized.trustedContentHash !== undefined) {
        state.trustedContentHash = normalized.trustedContentHash
        origins.trustedContentHash = source.label
      }
    }
  }
  return { state, origins }
}

export function loadHooksConfig(cwd, options = {}) {
  const discovered = discoverHooks(cwd, {
    ...options,
    migrateLegacyTrust: options.migrateLegacyTrust !== false,
  })
  const merged = {}
  const groups = new Map()
  for (const entry of discovered.hooks) {
    if (!entry.allowed) continue
    const event = entry.eventName
    const groupKey = `${event}\0${entry.layerId}\0${entry.sourcePath}\0${entry.groupIndex}`
    let group = groups.get(groupKey)
    if (group === undefined) {
      group = { ...(entry.groupMatcher === undefined ? {} : { matcher: entry.groupMatcher }), hooks: [] }
      groups.set(groupKey, group)
      merged[event] = [...(merged[event] ?? []), group]
    }
    group.hooks.push(entry.hook)
  }
  return merged
}

function codexHomeForOptions(options = {}) {
  return options.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), '.codex')
}

function hookConfigDiscoveryOptions(options = {}) {
  const out = {}
  for (const key of [
    'trustProject', 'bypassHookTrust', 'hookStates', 'codexHome', 'systemConfigPath',
    'requirementsPath', 'legacyManagedConfigPath', 'allowManagedHooksOnly',
    'pluginCacheDir', 'pluginDataRoots', 'sessionFlagsToml', 'sessionFlags',
    'userConfigProfile', 'codexProfile', 'hookProfile', 'requirementsLayers',
  ]) {
    if (options[key] !== undefined) out[key] = options[key]
  }
  return out
}

function readTextFileIfPresent(path) {
  try {
    if (!existsSync(path) || !statSync(path).isFile()) return undefined
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function hookEventsHaveHandlers(events) {
  if (events === null || typeof events !== 'object' || Array.isArray(events)) return false
  for (const event of SUPPORTED_EVENTS) {
    if (Array.isArray(events[event]) && events[event].length > 0) return true
  }
  return false
}

function readHookLayerDocument(path, cachedText) {
  const text = cachedText ?? readTextFileIfPresent(path)
  if (text === undefined) return { exists: false, text: undefined, doc: undefined }
  let doc
  try {
    doc = parseHooksTomlDocument(text)
  } catch {
    doc = { hookEvents: null, hookEventsValid: false, plugins: {}, allowManagedHooksOnly: false }
  }
  return { exists: true, text, doc }
}

function hookSourceForRequirementSource(source) {
  switch (source) {
    case 'system':
    case 'system_requirements_toml':
      return 'system'
    case 'legacy_managed_config_file':
      return 'legacy_managed_config_file'
    case 'legacy_managed_config_mdm':
      return 'legacy_managed_config_mdm'
    case 'mdm':
    case 'mdm_managed_preferences':
      return 'mdm'
    case 'cloud':
    case 'enterprise_managed':
      return 'cloud_requirements'
    default:
      return 'unknown'
  }
}

function requirementsLayerDescriptor(raw, home) {
  if (raw === null || typeof raw !== 'object') return undefined
  let doc = undefined
  let text = undefined
  const file = typeof raw.path === 'string' && raw.path.length > 0
    ? raw.path
    : (typeof raw.file === 'string' && raw.file.length > 0 ? raw.file : undefined)
  if (file !== undefined) {
    const layer = readHookLayerDocument(file, raw.text)
    text = layer.text
    if (layer.exists) doc = layer.doc
  } else if (typeof raw.text === 'string') {
    text = raw.text
    try {
      doc = parseHooksTomlDocument(raw.text)
    } catch {
      doc = undefined
    }
  }
  const source = typeof raw.source === 'string' && raw.source.length > 0 ? raw.source : 'system'
  const hooks = raw.hooks !== undefined ? raw.hooks : (raw.hookEvents !== undefined ? raw.hookEvents : doc?.hookEvents)
  const managedDir = raw.managedDir ?? raw.managed_dir ?? doc?.managedDir
  const windowsManagedDir = raw.windowsManagedDir ?? raw.windows_managed_dir ?? doc?.windowsManagedDir
  const allowManagedHooksOnly = raw.allowManagedHooksOnly ?? raw.allow_managed_hooks_only ?? doc?.allowManagedHooksOnly
  const hookEventsValid = raw.hooks !== undefined || raw.hookEvents !== undefined
    ? true
    : doc?.hookEventsValid !== false
  return {
    source,
    file: file ?? '<requirements>',
    text,
    managedDir: typeof managedDir === 'string' ? managedDir : undefined,
    windowsManagedDir: typeof windowsManagedDir === 'string' ? windowsManagedDir : undefined,
    allowManagedHooksOnly: typeof allowManagedHooksOnly === 'boolean' ? allowManagedHooksOnly : undefined,
    hooks: hookEventsValid ? hooks : null,
  }
}

function composeRequirementLayers(rawLayers) {
  const descriptors = rawLayers.map((layer) => requirementsLayerDescriptor(layer)).filter(Boolean)
  const activeDirs = new Set()
  for (const layer of descriptors) {
    const active = process.platform === 'win32'
      ? (layer.windowsManagedDir ?? layer.managedDir)
      : layer.managedDir
    if (typeof active === 'string' && active.length > 0) activeDirs.add(active)
  }
  const managedDirConflict = activeDirs.size > 1
  const mergedEvents = {}
  let primary = null
  for (const layer of [...descriptors].reverse()) {
    if (!hookEventsHaveHandlers(layer.hooks)) continue
    if (primary === null) primary = layer
    for (const event of SUPPORTED_EVENTS) {
      const groups = layer.hooks?.[event]
      if (!Array.isArray(groups) || groups.length === 0) continue
      mergedEvents[event] = [...(mergedEvents[event] ?? []), ...groups]
    }
  }
  let allowManagedHooksOnly = false
  for (const layer of descriptors) {
    if (typeof layer.allowManagedHooksOnly === 'boolean') {
      allowManagedHooksOnly = layer.allowManagedHooksOnly
    }
  }
  return {
    descriptors,
    primary,
    mergedEvents,
    managedDirConflict,
    activeManagedDir: managedDirConflict ? undefined : [...activeDirs][0],
    allowManagedHooksOnly,
    hasHooks: primary !== null,
  }
}

function hookLayerSources(cwd, options = {}) {
  const home = codexHomeForOptions(options)
  const userConfigPath = join(home, 'config.toml')
  const userText = readTextFileIfPresent(userConfigPath)
  const userLayer = readHookLayerDocument(userConfigPath, userText)
  const profile = activeConfigProfile(options)
  const profilePath = profile === undefined ? undefined : profileConfigPath(home, profile)
  const profileText = profilePath === undefined ? undefined : readTextFileIfPresent(profilePath)
  const profileLayer = profilePath === undefined
    ? { exists: false, text: undefined, doc: undefined }
    : readHookLayerDocument(profilePath, profileText)
  const projectRoot = findProjectRoot(cwd)
  const trustProject = options.trustProject === true
    || process.env.CODEX_REPLICA_TRUST_PROJECT_HOOKS === '1'
  const projectFolder = join(projectRoot, '.codex')
  const systemConfigPath = options.systemConfigPath ?? '/etc/codex/config.toml'
  const legacyManagedConfigPath = options.legacyManagedConfigPath ?? '/etc/codex/managed_config.toml'
  const requirementsPath = options.requirementsPath ?? '/etc/codex/requirements.toml'
  const legacyManagedLayer = readHookLayerDocument(legacyManagedConfigPath)
  const sources = []
  const layers = []
  const warnings = []
  const addLayer = (record) => {
    const entry = { order: layers.length, ...record }
    layers.push(entry)
    return entry
  }
  const orderFor = (layerId) => layers.find((layer) => layer.layerId === layerId)?.order ?? layers.length

  // Requirements layers: system /etc/codex/requirements.toml by default, or an
  // explicit low-to-high stack for callers/tests. Hook events append
  // high-priority first; conflicting active managed_dir fails closed.
  let requirementStack
  if (Array.isArray(options.requirementsLayers)) {
    requirementStack = options.requirementsLayers
  } else {
    const requirementLayer = readHookLayerDocument(requirementsPath)
    requirementStack = requirementLayer.exists
      ? [{ source: 'system', path: requirementsPath, text: requirementLayer.text }]
      : []
  }
  const requirements = composeRequirementLayers(requirementStack)
  let allowManagedHooksOnly = requirements.allowManagedHooksOnly
  if (legacyManagedLayer.doc?.allowManagedHooksOnly === true) allowManagedHooksOnly = true
  if (options.allowManagedHooksOnly !== undefined) allowManagedHooksOnly = options.allowManagedHooksOnly === true
  if (requirements.managedDirConflict) {
    warnings.push('conflicting requirements hooks.managed_dir across requirements layers')
  }
  if (!requirements.managedDirConflict && requirements.hasHooks) {
    const primary = requirements.primary
    const sourcePath = typeof requirements.activeManagedDir === 'string' && isAbsolute(requirements.activeManagedDir)
      ? requirements.activeManagedDir
      : primary.file
    const hookSource = hookSourceForRequirementSource(primary.source)
    const reqOrder = addLayer({
      layerId: 'managed-requirements',
      configPath: primary.file,
      sourcePath,
      hookSource,
      source: hookSource,
      isManaged: true,
      origin: 'requirements',
      enabled: true,
      requirementSource: primary.source,
    })
    sources.push({
      kind: 'managed',
      layerId: 'managed-requirements',
      order: reqOrder.order,
      sourcePath,
      keySource: sourcePath,
      hookEvents: requirements.mergedEvents,
      hookSource,
      isManaged: true,
      origin: 'requirements',
      requirementSource: primary.source,
    })
  } else {
    addLayer({
      layerId: 'managed-requirements',
      configPath: requirements.primary?.file ?? requirementsPath,
      hookSource: 'system',
      source: 'system',
      isManaged: true,
      origin: 'requirements',
      enabled: false,
      disabledReason: requirements.managedDirConflict ? 'managed_dir_conflict' : 'no_managed_hooks',
    })
  }

  const layerSpecs = [
    {
      id: 'system',
      configPath: systemConfigPath,
      folder: dirname(systemConfigPath),
      hookSource: 'system',
      isManaged: true,
      origin: 'config-system',
      cachedText: readTextFileIfPresent(systemConfigPath),
    },
    {
      id: 'user',
      configPath: userConfigPath,
      folder: home,
      hookSource: 'user',
      isManaged: false,
      origin: 'config-user',
      cachedText: userText,
    },
  ]
  if (profileLayer.exists) {
    layerSpecs.push({
      id: 'user-profile',
      configPath: profilePath,
      folder: home,
      hookSource: 'user',
      isManaged: false,
      origin: 'config-user-profile',
      cachedText: profileText,
    })
  }
  if (trustProject) {
    layerSpecs.push({
      id: 'project',
      configPath: join(projectFolder, 'config.toml'),
      folder: projectFolder,
      hookSource: 'project',
      isManaged: false,
      origin: 'config-project',
    })
  } else {
    const projectConfigPath = join(projectFolder, 'config.toml')
    const projectHooksPath = join(projectFolder, 'hooks.json')
    if (existsSync(projectConfigPath) || existsSync(projectHooksPath)) {
      addLayer({
        layerId: 'project',
        configPath: projectConfigPath,
        hookSource: 'project',
        source: 'project',
        isManaged: false,
        origin: 'config-project',
        enabled: false,
        disabledReason: 'project_not_trusted',
      })
    }
  }
  let sessionFlagsDoc = null
  if (typeof options.sessionFlagsToml === 'string') {
    try {
      sessionFlagsDoc = parseHooksTomlDocument(options.sessionFlagsToml)
    } catch {
      sessionFlagsDoc = { hookEvents: null, hookEventsValid: false, plugins: {}, mcpServers: {} }
    }
  }
  const sessionFlagsEvents = sessionFlagsDoc?.hookEventsValid !== false && hookEventsHaveHandlers(sessionFlagsDoc?.hookEvents)
    ? sessionFlagsDoc.hookEvents
    : (options.sessionFlags !== null && typeof options.sessionFlags === 'object' ? options.sessionFlags : null)
  if (sessionFlagsEvents !== null || options.sessionFlagsToml !== undefined || options.sessionFlags !== undefined) {
    const sessionOrder = addLayer({
      layerId: 'session-flags',
      configPath: sessionFlagsConfigPath(),
      hookSource: 'session_flags',
      source: 'session_flags',
      isManaged: false,
      origin: 'session-flags',
      enabled: hookEventsHaveHandlers(sessionFlagsEvents),
      ...(hookEventsHaveHandlers(sessionFlagsEvents) ? {} : { disabledReason: 'no_hooks' }),
    })
    if (hookEventsHaveHandlers(sessionFlagsEvents)) {
      sources.push({
        kind: 'toml',
        layerId: 'session-flags',
        order: sessionOrder.order,
        sourcePath: sessionFlagsConfigPath(),
        keySource: sessionFlagsConfigPath(),
        hookEvents: sessionFlagsEvents,
        hookSource: 'session_flags',
        isManaged: false,
        origin: 'session-flags',
      })
    }
  }
  layerSpecs.push({
    id: 'legacy-managed',
    configPath: legacyManagedConfigPath,
    folder: dirname(legacyManagedConfigPath),
    hookSource: 'legacy_managed_config_file',
    isManaged: true,
    origin: 'config-legacy-managed',
    cachedText: legacyManagedLayer.text,
  })

  // Present but unselected profile config files are surfaced for origin
  // tracking without being loaded (matching Codex's --profile selection).
  if (profile === undefined) {
    try {
      const names = readdirSync(home).filter((name) => name.endsWith('.config.toml') && name !== 'config.toml').sort()
      for (const name of names) {
        addLayer({
          layerId: 'user-profile',
          configPath: join(home, name),
          hookSource: 'user',
          source: 'user',
          isManaged: false,
          origin: 'config-user-profile',
          enabled: false,
          disabledReason: 'profile_not_selected',
        })
      }
    } catch {
      // home may not exist
    }
  } else if (!profileLayer.exists) {
    addLayer({
      layerId: 'user-profile',
      configPath: profilePath,
      hookSource: 'user',
      source: 'user',
      isManaged: false,
      origin: 'config-user-profile',
      enabled: false,
      disabledReason: 'missing_profile_config',
    })
  }

  const visitedJsonFolders = new Set()
  const mcpServers = {}
  for (const spec of layerSpecs) {
    const layer = readHookLayerDocument(spec.configPath, spec.cachedText)
    if (layer.doc?.mcpServers !== undefined) Object.assign(mcpServers, layer.doc.mcpServers)
    const jsonPath = join(spec.folder, 'hooks.json')
    const hasJson = existsSync(jsonPath)
    if (allowManagedHooksOnly && !spec.isManaged) {
      addLayer({
        layerId: spec.id,
        configPath: spec.configPath,
        hookSource: spec.hookSource,
        source: spec.hookSource,
        isManaged: spec.isManaged,
        origin: spec.origin,
        enabled: false,
        disabledReason: 'disabled_by_allow_managed_hooks_only',
      })
      continue
    }
    if (!layer.exists && !hasJson && spec.id !== 'user') {
      if (spec.id === 'system' || spec.id === 'legacy-managed') continue
      continue
    }
    const specOrder = addLayer({
      layerId: spec.id,
      configPath: spec.configPath,
      hookSource: spec.hookSource,
      source: spec.hookSource,
      isManaged: spec.isManaged,
      origin: spec.origin,
      enabled: layer.exists || hasJson,
      ...(layer.exists || hasJson ? {} : { disabledReason: 'missing_config' }),
    })
    if (!visitedJsonFolders.has(spec.folder) && hasJson) {
      visitedJsonFolders.add(spec.folder)
      sources.push({
        kind: 'json',
        layerId: spec.id,
        order: specOrder.order,
        sourcePath: jsonPath,
        keySource: jsonPath,
        hookSource: spec.hookSource,
        isManaged: spec.isManaged,
        origin: spec.origin,
      })
    }
    if (layer.doc?.hookEventsValid !== false && hookEventsHaveHandlers(layer.doc?.hookEvents)) {
      sources.push({
        kind: 'toml',
        layerId: spec.id,
        order: specOrder.order,
        sourcePath: spec.configPath,
        keySource: spec.configPath,
        hookEvents: layer.doc.hookEvents,
        hookSource: spec.hookSource,
        isManaged: spec.isManaged,
        origin: spec.origin,
      })
    }
  }
  if (sessionFlagsDoc?.mcpServers !== undefined) Object.assign(mcpServers, sessionFlagsDoc.mcpServers)

  const pluginLayer = addLayer({
    layerId: 'plugin',
    hookSource: 'plugin',
    source: 'plugin',
    isManaged: false,
    origin: 'plugin',
    enabled: !allowManagedHooksOnly,
    ...(allowManagedHooksOnly ? { disabledReason: 'disabled_by_allow_managed_hooks_only' } : {}),
  })
  if (!allowManagedHooksOnly) {
    const plugins = {
      ...(userLayer.doc?.plugins ?? {}),
      ...(profileLayer.doc?.plugins ?? {}),
    }
    for (const plugin of discoverPluginHookSources(home, plugins, options)) {
      sources.push({
        kind: 'plugin',
        layerId: 'plugin',
        order: pluginLayer.order,
        sourcePath: plugin.sourcePath,
        keySource: `${plugin.pluginId}:${plugin.sourceRelativePath}`,
        hookEvents: plugin.hooks,
        hookSource: 'plugin',
        isManaged: false,
        origin: 'plugin',
        pluginId: plugin.pluginId,
        pluginRoot: plugin.pluginRoot,
        pluginDataRoot: plugin.pluginDataRoot,
        env: plugin.env,
      })
    }
  }
  return {
    home,
    userConfigPath,
    userLayer,
    profilePath,
    profileLayer,
    sources,
    layers,
    warnings,
    allowManagedHooksOnly,
    mcpServers,
  }
}

function legacyTrustBaseline(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

// Lightweight stat-only fingerprint of a plugin tree. `pluginContentHash`
// reads every file and hashes its contents; caching by this signature avoids
// re-reading unchanged plugin assets on every hook event while still
// invalidating trust/content hashes on edits, additions, removals, and
// replacements. A TTL bounds staleness if metadata is spoofed or preserved.
function pluginTreeStatSignature(root) {
  const skipped = (name) => name === '__pycache__' || name === '.venv'
    || name.endsWith('.pyc') || name.endsWith('.egg-info')
  const pending = [root]
  const lines = []
  while (pending.length > 0) {
    const path = pending.pop()
    const rel = relative(root, path)
    const baseName = rel.length === 0 ? '' : rel.split('/').at(-1)
    if (baseName.length > 0 && skipped(baseName)) continue
    const stats = lstatSync(path)
    const kind = stats.isDirectory() ? 'd' : (stats.isFile() ? 'f' : 'o')
    lines.push(`${rel}\u0000${kind}\u0000${stats.size}\u0000${stats.mtimeMs}\u0000${stats.ctimeMs}\u0000${stats.ino}\u0000${stats.mode}`)
    if (stats.isDirectory()) {
      const entries = readdirSync(path).sort()
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        pending.push(join(path, entries[index]))
      }
    }
  }
  lines.sort()
  return lines.join('\n')
}

function cachedPluginContentHash(root) {
  const signature = pluginTreeStatSignature(root)
  const cached = pluginHashCache.get(root)
  if (cached !== undefined
    && cached.signature === signature
    && Date.now() - cached.checkedAt < PLUGIN_HASH_CACHE_TTL_MS) {
    pluginHashCache.delete(root)
    pluginHashCache.set(root, cached)
    return cached.hash
  }
  let hash
  try {
    hash = pluginContentHash(root)
  } catch (error) {
    pluginHashCache.delete(root)
    throw error
  }
  pluginHashCache.delete(root)
  pluginHashCache.set(root, { signature, hash, checkedAt: Date.now() })
  while (pluginHashCache.size > PLUGIN_HASH_CACHE_LIMIT) {
    const oldest = pluginHashCache.keys().next().value
    if (oldest === undefined) break
    pluginHashCache.delete(oldest)
  }
  return hash
}

/**
 * Discover all configured hook handlers with Codex-compatible source/layer
 * metadata, enabled/trust status, and origin tracking. Disabled/untrusted
 * handlers are returned for inspection; loadHooksConfig only keeps `allowed`.
 */
export function discoverHooks(cwd, options = {}) {
  // Several hooks can share one plugin; compute/cache its content hash once
  // per discovery instead of once per hook declaration.
  const discoveryPluginHashes = new Map()
  const pluginHashForDiscovery = (root) => {
    if (discoveryPluginHashes.has(root)) return discoveryPluginHashes.get(root)
    const hash = cachedPluginContentHash(root)
    discoveryPluginHashes.set(root, hash)
    return hash
  }
  const layers = hookLayerSources(cwd, options)
  const bypassHookTrust = options.bypassHookTrust === true
    || process.env.CODEX_REPLICA_BYPASS_HOOK_TRUST === '1'
  const stateSources = officialHookStateSources(
    options,
    layers.userLayer?.text,
    layers.profileLayer?.text,
  )
  const entries = []
  let displayOrder = 0
  for (const source of layers.sources) {
    let parsed
    try {
      if (source.kind === 'json') {
        parsed = parseHooksConfig(JSON.parse(readFileSync(source.sourcePath, 'utf8')))
      } else {
        parsed = parseHooksConfig({ hooks: source.hookEvents })
      }
    } catch {
      layers.warnings.push(`failed to load hooks config ${source.sourcePath}`)
      continue
    }
    for (const event of SUPPORTED_EVENTS) {
      const groups = parsed[event]
      if (groups === undefined) continue
      for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
        const group = groups[groupIndex]
        for (let handlerIndex = 0; handlerIndex < group.hooks.length; handlerIndex += 1) {
          const hook = group.hooks[handlerIndex]
          // Codex discovery rejects onFailure:block on these lifecycle events
          // and on async handlers (recording a load warning and skipping it).
          if (hook.onFailure === 'block'
            && (hook.async === true
              || event === 'SessionEnd'
              || event === 'PreModelRequest'
              || event === 'PostModelRequest')) {
            continue
          }
          hook.eventName = event
          hook.sourcePath = source.sourcePath
          hook.keySource = source.keySource
          hook.hookSource = source.hookSource
          hook.isManaged = source.isManaged === true
          hook.origin = {
            layer: source.layerId,
            source: source.hookSource,
            sourcePath: source.sourcePath,
            isManaged: hook.isManaged,
            ...(source.pluginId === undefined ? {} : { pluginId: source.pluginId }),
          }
          hook.layerOrder = source.order ?? 0
          hook.displayOrder = displayOrder
          hook.runId = `${EVENT_RUN_ID_LABELS[event]}:${displayOrder}:${source.sourcePath}`
          hook.key = `file:${source.sourcePath}:${EVENT_KEY_LABELS[event]}:${groupIndex}:${handlerIndex}`
          hook.officialKey = `${source.keySource}:${EVENT_KEY_LABELS[event]}:${groupIndex}:${handlerIndex}`
          hook.hash = hookContentHash(event, group.matcher, hook)
          hook.legacyHash = legacyHookContentHash(event, group.matcher, hook)
          if (source.pluginId !== undefined) {
            hook.pluginId = source.pluginId
            hook.pluginRoot = source.pluginRoot
            hook.pluginDataRoot = source.pluginDataRoot
            hook.env = source.env
            if (hook.type === 'mcp_tool') {
              hook.mcpServerConfig = layers.mcpServers?.[hook.server]
            }
            // Official discovery expands plugin env placeholders in command
            // strings after computing the declaration hash.
            if (typeof hook.command === 'string') {
              let expanded = hook.command
              for (const [key, value] of Object.entries(source.env ?? {})) {
                expanded = expanded.replaceAll(`\${${key}}`, String(value))
              }
              hook.command = expanded
            }
          }
          displayOrder += 1
          const { state, origins: stateOrigins } = resolveHookStates(stateSources, hook)
          hook.state = state
          hook.stateOrigins = stateOrigins
          const enabled = hook.isManaged || state.enabled !== false
          let trustStatus
          let contentHash
          if (hook.isManaged) {
            trustStatus = 'managed'
          } else if (source.pluginId !== undefined) {
            try {
              contentHash = pluginHashForDiscovery(source.pluginRoot)
            } catch {
              contentHash = undefined
            }
            const declarationTrusted = typeof state.trustedHash === 'string'
              && (state.trustedHash === hook.hash || state.trustedHash === hook.legacyHash)
            if (!declarationTrusted) {
              trustStatus = state.trustedHash === undefined ? 'untrusted' : 'modified'
            } else if (contentHash === undefined) {
              trustStatus = 'untrusted'
            } else if (typeof state.trustedContentHash === 'string') {
              trustStatus = state.trustedContentHash === contentHash ? 'trusted' : 'modified'
              if (trustStatus === 'trusted') {
                try {
                  const legacyPath = legacyPluginTrustPath(layers.userConfigPath, source.pluginId)
                  if (!existsSync(legacyPath) && options.migrateLegacyTrust === true) {
                    migrateLegacyPluginTrust(legacyPath, contentHash)
                  }
                } catch {
                  // Baseline migration is best effort for modern approvals.
                }
              }
            } else {
              const legacyPath = legacyPluginTrustPath(layers.userConfigPath, source.pluginId)
              let baseline = legacyTrustBaseline(legacyPath)
              if (baseline === undefined && options.migrateLegacyTrust === true) {
                try {
                  baseline = migrateLegacyPluginTrust(legacyPath, contentHash)
                } catch {
                  baseline = undefined
                }
              }
              trustStatus = baseline === contentHash ? 'trusted' : (baseline === undefined ? 'untrusted' : 'modified')
            }
          } else {
            const trustedHash = state.trustedHash
            if (typeof trustedHash === 'string'
              && (trustedHash === hook.hash || trustedHash === hook.legacyHash)) {
              trustStatus = 'trusted'
            } else {
              trustStatus = trustedHash === undefined ? 'untrusted' : 'modified'
            }
          }
          const allowed = enabled
            && (hook.isManaged || bypassHookTrust || trustStatus === 'trusted')
          hook.enabled = enabled
          hook.trustStatus = trustStatus
          hook.allowed = allowed
          if (contentHash !== undefined) {
            hook.contentHash = contentHash
            hook.currentHash = `${hook.hash}/${contentHash}`
          } else {
            hook.currentHash = hook.hash
          }
          entries.push({
            hook,
            eventName: event,
            groupIndex,
            groupMatcher: group.matcher,
            layerId: source.layerId,
            sourcePath: source.sourcePath,
            enabled,
            trustStatus,
            allowed,
          })
        }
      }
    }
  }
  return {
    hooks: entries,
    sources: layers.sources.map((source) => ({
      kind: source.kind,
      layerId: source.layerId,
      sourcePath: source.sourcePath,
      keySource: source.keySource,
      hookSource: source.hookSource,
      origin: source.origin,
      isManaged: source.isManaged,
      ...(source.pluginId === undefined ? {} : { pluginId: source.pluginId }),
    })),
    warnings: layers.warnings,
    allowManagedHooksOnly: layers.allowManagedHooksOnly,
    userConfigPath: layers.userConfigPath,
    profilePath: layers.profilePath,
    activeProfile: activeConfigProfile(options),
    layers: layers.layers,
    codexHome: layers.home,
  }
}

export function matchingHookGroups(config, event, matcherInput) {
  const groups = config?.[event] ?? []
  const matched = []
  for (const group of groups) {
    if (group.matcher !== undefined) {
      const inputs = Array.isArray(matcherInput) ? matcherInput : [matcherInput]
      if (!inputs.some((input) => hookMatcherMatches(group.matcher, input))) continue
    }
    for (const hook of group.hooks) matched.push(hook)
  }
  return matched
}

function trimmedReason(text) {
  if (typeof text !== 'string') return undefined
  const trimmed = text.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

// Validate a PreToolUse hook's structured output like Codex's output_parser:
// unsupported fields are a hook failure, not a block.
function validatePreToolUse(specific, wire) {
  if (wire?.continue === false) return 'PreToolUse hook returned unsupported continue:false'
  if (wire?.stopReason !== undefined) return 'PreToolUse hook returned unsupported stopReason'
  if (wire?.suppressOutput === true) return 'PreToolUse hook returned unsupported suppressOutput'
  const decision = specific.permissionDecision
  if (specific.updatedInput !== undefined && decision !== 'allow') {
    return 'PreToolUse hook returned updatedInput without permissionDecision:allow'
  }
  if (decision === 'allow') {
    if (specific.updatedInput === undefined) {
      return 'PreToolUse hook returned unsupported permissionDecision:allow'
    }
    return undefined
  }
  if (decision === 'ask') {
    return 'PreToolUse hook returned unsupported permissionDecision:ask'
  }
  if (decision === 'deny') {
    if (trimmedReason(specific.permissionDecisionReason) === undefined) {
      return 'PreToolUse hook returned permissionDecision:deny without a non-empty permissionDecisionReason'
    }
    return undefined
  }
  if (specific.permissionDecisionReason !== undefined) {
    return 'PreToolUse hook returned permissionDecisionReason without permissionDecision'
  }
  // Legacy universal decision/reason fields.
  if (wire?.decision === 'approve') {
    return 'PreToolUse hook returned unsupported decision:approve'
  }
  if (wire?.decision === 'block') {
    if (trimmedReason(wire.reason) === undefined) {
      return 'PreToolUse hook returned decision:block without a non-empty reason'
    }
    return undefined
  }
  if (wire?.reason !== undefined) {
    return 'PreToolUse hook returned reason without decision'
  }
  return undefined
}

function validatePostToolUse(specific, wire) {
  if (wire?.suppressOutput === true) return 'PostToolUse hook returned unsupported suppressOutput'
  if (specific.updatedMCPToolOutput !== undefined) {
    return 'PostToolUse hook returned unsupported updatedMCPToolOutput'
  }
  if (wire?.continue === false) return undefined
  if (wire?.decision === 'block' && trimmedReason(wire.reason) === undefined) {
    return 'PostToolUse hook returned decision:block without a non-empty reason'
  }
  if (wire?.decision !== 'block' && wire?.reason !== undefined) {
    return 'PostToolUse hook returned reason without decision'
  }
  return undefined
}

function hooksOptedIntoWorkspaceRoots(config, event, matcherInput) {
  const hooks = matchingHookGroups(config, event, matcherInput)
  return hooks.some((hook) => hook.includeWorkspaceRoots === true)
}

const HOOK_COMMON_FIELDS = ['continue', 'stopReason', 'suppressOutput', 'systemMessage']
const HOOK_EVENT_FIELDS = {
  PreToolUse: new Set([...HOOK_COMMON_FIELDS, 'decision', 'reason', 'hookSpecificOutput']),
  PermissionRequest: new Set([...HOOK_COMMON_FIELDS, 'hookSpecificOutput']),
  PostToolUse: new Set([...HOOK_COMMON_FIELDS, 'decision', 'reason', 'hookSpecificOutput']),
  UserPromptSubmit: new Set([...HOOK_COMMON_FIELDS, 'decision', 'reason', 'hookSpecificOutput']),
  Stop: new Set([...HOOK_COMMON_FIELDS, 'decision', 'reason']),
  SubagentStop: new Set([...HOOK_COMMON_FIELDS, 'decision', 'reason']),
  SessionStart: new Set([...HOOK_COMMON_FIELDS, 'hookSpecificOutput']),
  SubagentStart: new Set([...HOOK_COMMON_FIELDS, 'hookSpecificOutput']),
  PreCompact: new Set(HOOK_COMMON_FIELDS),
  PostCompact: new Set(HOOK_COMMON_FIELDS),
  SessionEnd: new Set(HOOK_COMMON_FIELDS),
  Interrupt: new Set(['systemMessage']),
}
const HOOK_SPECIFIC_EVENTS = new Set([
  'PreToolUse', 'PermissionRequest', 'PostToolUse', 'UserPromptSubmit', 'SessionStart', 'SubagentStart',
])

function validateHookWire(wire, event) {
  const fields = HOOK_EVENT_FIELDS[event] ?? new Set(HOOK_COMMON_FIELDS)
  for (const key of Object.keys(wire)) {
    if (!fields.has(key)) return `hook returned unsupported field: ${key}`
  }
  if (wire.continue !== undefined && typeof wire.continue !== 'boolean') return 'hook returned non-boolean continue'
  if (wire.suppressOutput !== undefined && typeof wire.suppressOutput !== 'boolean') return 'hook returned non-boolean suppressOutput'
  if (wire.stopReason !== undefined && typeof wire.stopReason !== 'string') return 'hook returned non-string stopReason'
  if (wire.systemMessage !== undefined && typeof wire.systemMessage !== 'string') return 'hook returned non-string systemMessage'
  if (wire.reason !== undefined && typeof wire.reason !== 'string') return 'hook returned non-string reason'
  if (wire.decision !== undefined && wire.decision !== 'block' && wire.decision !== 'approve') {
    return `${event} hook returned unsupported decision: ${String(wire.decision)}`
  }
  if (wire.decision === 'approve' && event !== 'PreToolUse') {
    return `${event} hook returned unsupported decision:approve`
  }
  if (wire.decision === 'block' && !['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop', 'SubagentStop'].includes(event)) {
    return `${event} hook returned unsupported decision:block`
  }
  if (wire.hookSpecificOutput !== undefined) {
    if (!HOOK_SPECIFIC_EVENTS.has(event)) return `${event} hook returned unsupported hookSpecificOutput`
    const specific = wire.hookSpecificOutput
    if (specific === null || typeof specific !== 'object' || Array.isArray(specific)) {
      return `${event} hook returned non-object hookSpecificOutput`
    }
    const allowed = event === 'PreToolUse'
      ? new Set(['hookEventName', 'permissionDecision', 'permissionDecisionReason', 'updatedInput', 'additionalContext'])
      : event === 'PermissionRequest'
        ? new Set(['hookEventName', 'decision'])
      : event === 'PostToolUse'
        ? new Set(['hookEventName', 'additionalContext', 'updatedMCPToolOutput'])
        : new Set(['hookEventName', 'additionalContext'])
    for (const key of Object.keys(specific)) {
      if (!allowed.has(key)) return `${event} hook returned unsupported hookSpecificOutput field: ${key}`
    }
    if (typeof specific.hookEventName !== 'string' || specific.hookEventName.length === 0) {
      return `${event} hook returned hookSpecificOutput without hookEventName`
    }
    if (specific.hookEventName !== event) {
      return `${event} hook returned mismatched hookEventName: ${String(specific.hookEventName)}`
    }
    if (specific.additionalContext !== undefined && typeof specific.additionalContext !== 'string') {
      return `${event} hook returned non-string additionalContext`
    }
    if (specific.permissionDecisionReason !== undefined && typeof specific.permissionDecisionReason !== 'string') {
      return `${event} hook returned non-string permissionDecisionReason`
    }
    if (event === 'PreToolUse' && specific.permissionDecision !== undefined
      && !['allow', 'ask', 'deny'].includes(specific.permissionDecision)) {
      return `PreToolUse hook returned unsupported permissionDecision: ${String(specific.permissionDecision)}`
    }
    if (event === 'PermissionRequest' && specific.decision !== undefined) {
      const decision = specific.decision
      if (decision === null || typeof decision !== 'object' || Array.isArray(decision)) {
        return 'PermissionRequest hook returned non-object decision'
      }
      const allowedDecision = new Set(['behavior', 'updatedInput', 'updatedPermissions', 'message', 'interrupt'])
      for (const key of Object.keys(decision)) {
        if (!allowedDecision.has(key)) return `PermissionRequest hook returned unsupported decision field: ${key}`
      }
      if (decision.updatedInput !== undefined && decision.updatedInput !== null) {
        return 'PermissionRequest hook returned unsupported updatedInput'
      }
      if (decision.updatedPermissions !== undefined && decision.updatedPermissions !== null) {
        return 'PermissionRequest hook returned unsupported updatedPermissions'
      }
      if (decision.interrupt === true) return 'PermissionRequest hook returned unsupported interrupt:true'
      if (decision.interrupt !== undefined && typeof decision.interrupt !== 'boolean') {
        return 'PermissionRequest hook returned non-boolean interrupt'
      }
      if (decision.behavior !== 'allow' && decision.behavior !== 'deny') {
        return 'PermissionRequest hook returned unsupported behavior'
      }
      if (decision.message !== undefined && decision.message !== null && typeof decision.message !== 'string') {
        return 'PermissionRequest hook returned non-string message'
      }
    }
  }
  return undefined
}

async function parseHookOutput(exitCode, stdout, stderr, event, hookLimit, options = {}) {
  const trimmed = stdout.trim()
  let wire
  let invalidReason
  if (exitCode === 0 && trimmed.length > 0) {
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      let parsed
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        invalidReason = 'hook returned invalid JSON output'
      }
      if (invalidReason === undefined) {
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          invalidReason = 'hook returned a non-object JSON value'
        } else {
          wire = parsed
        }
      }
    } else {
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) wire = parsed
      } catch {
        // Plain stdout is handled per event below.
      }
    }
  }
  if (options.error !== undefined) {
    invalidReason = String(options.error)
  } else if (exitCode !== 0 && exitCode !== 2) {
    invalidReason = options.timedOut === true
      ? 'hook timed out'
      : options.aborted === true
        ? 'hook aborted'
        : exitCode === undefined
          ? 'hook exited without a status'
          : `hook exited with code ${exitCode}`
  }
  if (wire !== undefined && invalidReason === undefined) {
    invalidReason = validateHookWire(wire, event)
  }
  if (wire !== undefined && invalidReason === undefined && event === 'PermissionRequest') {
    if (wire.continue === false) invalidReason = 'PermissionRequest hook returned unsupported continue:false'
    else if (wire.stopReason !== undefined && wire.stopReason !== null) invalidReason = 'PermissionRequest hook returned unsupported stopReason'
    else if (wire.suppressOutput === true) invalidReason = 'PermissionRequest hook returned unsupported suppressOutput'
  }
  if (event === 'Interrupt' && exitCode === 0 && invalidReason === undefined && trimmed.length > 0 && wire === undefined) {
    invalidReason = trimmed.startsWith('{') || trimmed.startsWith('[')
      ? 'hook returned invalid interrupt hook JSON output'
      : 'Interrupt hook returned non-JSON stdout'
  }
  const specific = wire?.hookSpecificOutput ?? {}
  const additionalContext = typeof specific.additionalContext === 'string'
    ? specific.additionalContext
    : undefined
  let decision = undefined
  let reason = typeof wire?.reason === 'string' ? wire.reason : undefined
  let stop = false
  let context = exitCode === 0 && invalidReason === undefined ? additionalContext : undefined
  if (exitCode === 0 && wire !== undefined && invalidReason === undefined) {
    if (event === 'PreToolUse') {
      invalidReason = validatePreToolUse(specific, wire)
      if (invalidReason === undefined) {
        if (specific.permissionDecision === 'deny') {
          decision = 'deny'
          reason = trimmedReason(specific.permissionDecisionReason) ?? reason
        } else if (wire.decision === 'block') {
          decision = 'deny'
          reason = trimmedReason(wire.reason) ?? reason
        }
      }
    } else if (event === 'PostToolUse') {
      invalidReason = validatePostToolUse(specific, wire)
      if (invalidReason === undefined) {
        if (wire.continue === false) {
          stop = true
          const trimmed = trimmedReason(wire.reason)
          reason = trimmed
            ?? (typeof wire.stopReason === 'string' ? wire.stopReason : 'PostToolUse hook stopped execution')
        } else if (wire.decision === 'block') {
          decision = 'deny'
          reason = typeof wire.reason === 'string' ? wire.reason : (trimmedReason(wire.reason) ?? reason)
        }
      }
    } else if (event === 'PermissionRequest') {
      const permissionDecision = specific.decision
      if (permissionDecision?.behavior === 'allow') {
        decision = 'allow'
      } else if (permissionDecision?.behavior === 'deny') {
        decision = 'deny'
        reason = trimmedReason(permissionDecision.message) ?? 'PermissionRequest hook denied approval'
      }
    } else if (event === 'UserPromptSubmit' || event === 'Stop' || event === 'SubagentStop') {
      if (wire.continue === false) {
        stop = true
        reason = wire.stopReason ?? reason
      } else if (wire.decision === 'block') {
        if (trimmedReason(wire.reason) === undefined) {
          invalidReason = `${event} hook returned decision:block without a non-empty reason`
        } else {
          decision = 'deny'
          reason = trimmedReason(wire.reason)
        }
      }
    } else if (wire.continue === false
      && (event === 'SessionStart' || event === 'PreCompact' || event === 'PostCompact')) {
      // Codex honors continue:false for SessionStart and compaction hooks.
      // SubagentStart is context-injection-only and SessionEnd ignores output.
      stop = true
      reason = wire.stopReason ?? reason
    }
  }
  if (exitCode === 2) {
    const blockText = stderr.trim()
    if (BLOCKING_EXIT2_EVENTS.has(event)) {
      if (blockText.length > 0) {
        decision = 'deny'
        reason = blockText
        invalidReason = undefined
        stop = false
      } else {
        // Codex treats exit 2 without the required stderr text as a failed hook,
        // not a block, with an event-specific diagnostic.
        const messages = {
          PreToolUse: 'PreToolUse hook exited with code 2 but did not write a blocking reason to stderr',
          PermissionRequest: 'PermissionRequest hook exited with code 2 but did not write a denial reason to stderr',
          UserPromptSubmit: 'UserPromptSubmit hook exited with code 2 but did not write a blocking reason to stderr',
          PostToolUse: 'PostToolUse hook exited with code 2 but did not write feedback to stderr',
          Stop: 'Stop hook exited with code 2 but did not write a continuation prompt to stderr',
          SubagentStop: 'SubagentStop hook exited with code 2 but did not write a continuation prompt to stderr',
        }
        invalidReason = messages[event] ?? `hook exited with code ${exitCode}`
      }
    } else {
      invalidReason = `${event} hook failed with exit code 2${blockText.length > 0 ? `: ${blockText}` : ''}`
    }
  }
  if (invalidReason !== undefined) {
    decision = undefined
    reason = undefined
    stop = false
    context = undefined
  }
  if (context === undefined && invalidReason === undefined && exitCode === 0 && wire === undefined
    && (event === 'SessionStart' || event === 'UserPromptSubmit'
      || event === 'SubagentStart') && trimmed.length > 0) {
    context = trimmed
  }
  // Codex's default additional-context token limit is 2,500; the hook's
  // additionalContextLimit overrides it. Plain stdout contexts are subject to
  // the same limit.
  if (context !== undefined) {
    context = await spillHookText(context, hookLimit, {
      threadId: options?.threadId,
      ownerIds: options?.ownerIds,
      hookOutputDir: options?.hookOutputDir,
      runtime: options?.runtime,
    })
  }
  // PreToolUse updatedInput is honored only with permissionDecision:allow;
  // the last hook's rewrite wins in Codex.
  const updatedInput = invalidReason === undefined && event === 'PreToolUse'
    && specific.permissionDecision === 'allow'
    && specific.updatedInput !== undefined
    ? specific.updatedInput
    : undefined
  return {
    decision,
    reason,
    additionalContext: context,
    updatedInput,
    stop,
    invalidReason,
    systemMessage: typeof wire?.systemMessage === 'string' ? wire.systemMessage : undefined,
  }
}

function effectiveHookTimeoutMs(hook, event) {
  const configured = hook?.timeoutSec
  const hasConfigured = configured !== undefined && Number.isFinite(Number(configured))
  const shortTimeout = event === 'SessionEnd' || event === 'Interrupt'
  let ms = hasConfigured ? Number(configured) * 1000 : (shortTimeout ? 1000 : DEFAULT_TIMEOUT_MS)
  ms = Math.max(1000, Math.trunc(ms))
  if (shortTimeout) ms = Math.min(3000, ms)
  return ms
}

function runHookProcess(hook, payload, cwd, signal, event, envOptions = {}) {
  return new Promise((resolve) => {
    const ownerRuntime = envOptions.runtime ?? null
    const timeoutMs = effectiveHookTimeoutMs(hook, event)
    const envSnapshot = envOptions.envSnapshot ?? ownerRuntime?.env?.snapshot
    const envMode = envOptions.envMode ?? ownerRuntime?.env?.mode ?? 'scrubbed'
    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')
    let stdout = ''
    let stderr = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    let terminating = false
    let timedOut = false
    let aborted = false
    let killTimer
    let hardTimer
    let child
    try {
      child = spawn(hook.command, {
        shell: true,
        cwd,
        env: hookChildEnv({ snapshot: envSnapshot, mode: envMode, extra: hook.env }),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
        windowsHide: true,
      })
    } catch (error) {
      resolve({ exitCode: undefined, stdout: '', stderr: String(error?.message ?? error) })
      return
    }
    ownerRuntime?.activeProcesses.add(child)
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      clearTimeout(hardTimer)
      signal?.removeEventListener('abort', onAbort)
      ownerRuntime?.activeProcesses.delete(child)
      resolve(result)
    }
    const sendSignal = (name) => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, name)
        else child.kill(name)
      } catch {
        try {
          child.kill(name)
        } catch {
          // process already gone
        }
      }
    }
    const terminate = (reason) => {
      if (terminating || settled) return
      terminating = true
      if (reason === 'timeout') timedOut = true
      if (reason === 'abort') aborted = true
      sendSignal('SIGTERM')
      killTimer = setTimeout(() => sendSignal('SIGKILL'), 500)
      hardTimer = setTimeout(() => {
        finish({ exitCode: undefined, stdout, stderr, timedOut, aborted })
      }, 2500)
    }
    const onAbort = () => terminate('abort')
    const timer = setTimeout(() => terminate('timeout'), timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) terminate('abort')
    child.stdout?.on('data', (chunk) => {
      const remaining = MAX_CAPTURE_BYTES - stdoutBytes
      if (remaining <= 0) return
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
      stdout += stdoutDecoder.write(slice)
      stdoutBytes += slice.length
    })
    child.stderr?.on('data', (chunk) => {
      const remaining = MAX_CAPTURE_BYTES - stderrBytes
      if (remaining <= 0) return
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
      stderr += stderrDecoder.write(slice)
      stderrBytes += slice.length
    })
    child.on('error', (error) => {
      finish({ exitCode: undefined, stdout, stderr: stderr || String(error?.message ?? error) })
    })
    child.on('close', (code) => {
      stdout += stdoutDecoder.end()
      stderr += stderrDecoder.end()
      finish({ exitCode: code ?? undefined, stdout, stderr, timedOut, aborted })
    })
    child.stdin?.on('error', () => {})
    child.stdin?.end(JSON.stringify(payload))
  })
}

function resolveMcpHookPath(payload, path) {
  let current = payload
  for (const field of path.split('.')) {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, field)) return undefined
    current = current[field]
  }
  return current
}

function expandMcpHookTemplate(value, payload) {
  if (typeof value === 'string') {
    const full = /^\$\{([^{}]+)\}$/.exec(value)
    if (full !== null) {
      const path = full[1].trim()
      const resolved = resolveMcpHookPath(payload, path)
      if (resolved === undefined) throw new Error(`hook input placeholder \`\${${path}}\` was not found`)
      return JSON.parse(JSON.stringify(resolved))
    }
    return value.replace(/\$\{([^{}]+)\}/g, (_match, rawPath) => {
      const path = rawPath.trim()
      const resolved = resolveMcpHookPath(payload, path)
      if (resolved === undefined) throw new Error(`hook input placeholder \`\${${path}}\` was not found`)
      return typeof resolved === 'string' ? resolved : JSON.stringify(resolved)
    })
  }
  if (Array.isArray(value)) return value.map((item) => expandMcpHookTemplate(item, payload))
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = expandMcpHookTemplate(item, payload)
    return out
  }
  return value
}

async function runMcpHookProcess(hook, payload, options, event, runtime = null) {
  let input
  try {
    input = expandMcpHookTemplate(hook.input ?? {}, payload)
  } catch (error) {
    return {
      exitCode: undefined,
      stdout: '',
      stderr: '',
      error: String(error?.message ?? error),
      structuredContent: undefined,
    }
  }
  const toolName = `mcp__${hook.server}__${hook.tool}`
  if (hook.pluginId !== undefined && hook.env !== undefined
    && typeof hook.mcpServerConfig?.command === 'string' && hook.mcpServerConfig.command.length > 0) {
    const envSnapshot = options?.envSnapshot ?? runtime?.env?.snapshot
    const envMode = options?.envMode ?? runtime?.env?.mode ?? 'scrubbed'
    const baseEnv = hookChildEnv({ snapshot: envSnapshot, mode: envMode })
    const result = await callMcpServerTool({
      config: hook.mcpServerConfig,
      server: hook.server,
      tool: hook.tool,
      input,
      baseEnv,
      pluginEnv: hook.env,
      envMode,
      cwd: options?.cwd,
      timeoutMs: effectiveHookTimeoutMs(hook, event),
      signal: options?.signal,
    })
    return { ...result, timedOut: false, aborted: false }
  }
  let definition
  try {
    const tools = options?.ctx?.tools ?? options?.ctx?.get?.('tools')
    definition = tools?.get?.(toolName, options?.agent)
  } catch {
    definition = undefined
  }
  if (definition === undefined || typeof definition.execute !== 'function') {
    return {
      exitCode: undefined,
      stdout: '',
      stderr: '',
      error: `MCP hook tool "${hook.server}/${hook.tool}" is unavailable`,
      structuredContent: undefined,
    }
  }
  const timeoutMs = effectiveHookTimeoutMs(hook, event)
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error('hook timed out'))
  }, timeoutMs)
  const outer = options?.signal
  const onAbort = () => controller.abort(outer?.reason ?? new Error('hook aborted'))
  if (outer !== undefined) {
    if (outer.aborted) controller.abort(outer.reason ?? new Error('hook aborted'))
    else outer.addEventListener('abort', onAbort, { once: true })
  }
  try {
    const result = await definition.execute(input, {
      agent: options?.agent,
      signal: controller.signal,
      callId: `hook-mcp-${randomUUID()}`,
      ...(hook.env === undefined ? {} : { env: hook.env }),
    })
    if (controller.signal.aborted) {
      return {
        exitCode: undefined,
        stdout: '',
        stderr: '',
        error: timedOut ? `hook timed out after ${timeoutMs / 1000}s` : 'hook aborted',
        timedOut,
        aborted: outer?.aborted === true,
        structuredContent: undefined,
      }
    }
    let content
    let structuredContent
    let isError = false
    if (result !== null && typeof result === 'object'
      && (Array.isArray(result.content) || result.isError !== undefined || result.structuredContent !== undefined)) {
      content = Array.isArray(result.content) ? result.content : []
      structuredContent = result.structuredContent
      isError = result.isError === true
    } else if (typeof result === 'string') {
      content = [{ type: 'text', text: result }]
    } else if (result !== null && typeof result === 'object') {
      content = [{ type: 'text', text: JSON.stringify(result) }]
    } else {
      content = []
    }
    const stdout = content
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
    if (isError) {
      return {
        exitCode: undefined,
        stdout: '',
        stderr: '',
        error: `MCP tool returned an error: ${stdout}`,
        structuredContent,
      }
    }
    return { exitCode: 0, stdout, stderr: '', error: undefined, structuredContent }
  } catch (error) {
    if (controller.signal.aborted) {
      return {
        exitCode: undefined,
        stdout: '',
        stderr: '',
        error: timedOut ? `hook timed out after ${timeoutMs / 1000}s` : 'hook aborted',
        timedOut,
        aborted: outer?.aborted === true,
        structuredContent: undefined,
      }
    }
    return {
      exitCode: undefined,
      stdout: '',
      stderr: '',
      error: `MCP tool failed: ${error?.message ?? String(error)}`,
      structuredContent: undefined,
    }
  } finally {
    clearTimeout(timer)
    if (outer !== undefined) outer.removeEventListener('abort', onAbort)
  }
}

function parseModelRequestHookOutput(result) {
  const failed = result?.error !== undefined
    || result?.exitCode === undefined
    || result.exitCode !== 0
  let invalidReason
  if (failed) {
    invalidReason = result?.error !== undefined
      ? String(result.error)
      : result?.timedOut === true
        ? 'hook timed out'
        : result?.aborted === true
          ? 'hook aborted'
          : result?.exitCode === undefined
            ? 'hook exited without a status'
            : `hook exited with code ${result.exitCode}`
  }
  return {
    decision: undefined,
    reason: undefined,
    additionalContext: undefined,
    updatedInput: undefined,
    stop: false,
    invalidReason,
    systemMessage: undefined,
  }
}

function recordHookSessionEvent(options, type, data) {
  try {
    if (typeof options?.session?.append === 'function') options.session.append(type, data)
  } catch {
    // Hook audit records are diagnostic only.
  }
}

export async function runHookEvent(config, event, payload, options) {
  const sessionId = options?.threadId ?? payload?.session_id ?? options?.session?.id
  const spillOwnerIds = []
  for (const candidate of [
    ...(Array.isArray(options?.ownerIds) ? options.ownerIds : []),
    options?.threadId,
    options?.agent?.session?.id,
    options?.agent?.id,
    options?.session?.id,
    payload?.session_id,
  ]) {
    if (typeof candidate === 'string' && candidate.length > 0 && !spillOwnerIds.includes(candidate)) {
      spillOwnerIds.push(candidate)
    }
  }
  const runtime = resolveHookRuntime({
    ctx: options?.ctx,
    sessionId,
    runtime: options?.hookRuntime ?? options?.runtime,
  })
  if (event !== 'SessionEnd') rememberHookSessionOwner(runtime, sessionId)
  const groups = matchingHookGroups(config, event, options?.matcherInput)
  let decision
  let reason
  let stop = false
  let updatedInput
  let systemMessage
  let statusMessage
  const contexts = []
  const results = []
  const hookTurn = typeof options?.turn === 'number' && Number.isSafeInteger(options.turn) && options.turn >= 0
    ? options.turn
    : 0
  const redactHookText = (value, hook) => {
    let text = String(value ?? '')
    for (const [key, secret] of Object.entries(hook?.env ?? {})) {
      if (typeof secret !== 'string' || secret.length < 4) continue
      if (!/(?:TOKEN|KEY|SECRET|PASS|AUTH|CREDENTIAL)/i.test(key)) continue
      text = text.replaceAll(secret, '[REDACTED]')
    }
    return redactSecrets(text)
  }
  const handlerIdFor = (hook) => redactHookText(
    hook.type === 'mcp_tool' ? `${hook.server}/${hook.tool}` : hook.command,
    hook,
  )
  const recordInvoked = (hook) => recordHookSessionEvent(options, 'hook/invoked', {
    turn: hookTurn,
    point: event,
    dialect: 'codex',
    handlerId: handlerIdFor(hook),
  })
  const recordResult = (hook, parsed, result, durationMs) => {
    const data = {
      turn: hookTurn,
      point: event,
      handlerId: handlerIdFor(hook),
      decision: parsed.decision
        ?? (parsed.stop ? 'stop' : parsed.invalidReason !== undefined ? 'failed' : 'continue'),
      durationMs: Math.max(0, Math.round(durationMs)),
    }
    if (typeof result.exitCode === 'number') data.exitCode = result.exitCode
    const stderr = redactHookText(String(result.stderr ?? '').trim(), hook)
    if (stderr.length > 0) data.stderrSummary = stderr.slice(0, 500)
    if (typeof parsed.systemMessage === 'string' && parsed.systemMessage.length > 0) {
      data.warning = redactHookText(parsed.systemMessage, hook)
    }
    recordHookSessionEvent(options, 'hook/result', data)
  }
  const blockReasons = []
  const continuationFragments = []
  const hookRunIdFor = (hook) => {
    if (typeof hook?.runId === 'string' && hook.runId.length > 0) return hook.runId
    const label = EVENT_RUN_ID_LABELS[event] ?? event.toLowerCase()
    return `${label}:${hook?.displayOrder ?? 0}:${hook?.sourcePath ?? ''}`
  }
  for (const hook of groups) {
    const payloadForHook = payload
    recordInvoked(hook)
    if (hook.async === true) {
      // Codex starts async hooks without waiting for their result; they do not
      // affect the current operation.
      const asyncKey = String(options?.threadId ?? payload?.session_id ?? options?.session?.id ?? 'global')
      runtime.scheduleAsyncHook(async () => {
        const startedAt = Date.now()
        const result = await runHookProcess(hook, payloadForHook, options.cwd, options.signal, event, {
          runtime,
          envSnapshot: options?.envSnapshot,
          envMode: options?.envMode,
        })
        const parsed = event === 'PreModelRequest' || event === 'PostModelRequest'
          ? parseModelRequestHookOutput(result)
          : await parseHookOutput(
            result.exitCode,
            result.stdout,
            result.stderr,
            event,
            hook.additionalContextLimit,
            {
              threadId: options?.threadId ?? payload?.session_id,
              ownerIds: spillOwnerIds,
              hookOutputDir: options?.hookOutputDir,
              runtime,
              timedOut: result.timedOut === true,
              aborted: result.aborted === true,
            },
          )
        recordResult(hook, parsed, result, Date.now() - startedAt)
        if (parsed.invalidReason === undefined && parsed.decision !== 'deny' && !parsed.stop) {
          runtime.queueAsyncHookResult(options?.threadId ?? payload?.session_id ?? options?.session?.id, parsed)
        }
      }, asyncKey)
      continue
    }
    const startedAt = Date.now()
    const result = hook.type === 'mcp_tool'
      ? await runMcpHookProcess(hook, payloadForHook, options, event, runtime)
      : await runHookProcess(hook, payloadForHook, options.cwd, options.signal, event, {
        runtime,
        envSnapshot: options?.envSnapshot,
        envMode: options?.envMode,
      })
    const parsed = event === 'PreModelRequest' || event === 'PostModelRequest'
      ? parseModelRequestHookOutput(result)
      : await parseHookOutput(
        result.exitCode,
        result.stdout,
        result.stderr,
        event,
        hook.additionalContextLimit,
        {
          threadId: options?.threadId ?? payload?.session_id,
          ownerIds: spillOwnerIds,
          hookOutputDir: options?.hookOutputDir,
          runtime,
          timedOut: result.timedOut === true,
          aborted: result.aborted === true,
          ...(result.error !== undefined ? { error: result.error } : {}),
        },
      )
    recordResult(hook, parsed, result, Date.now() - startedAt)
    results.push({ hook, parsed, result })
    if (parsed.stop) {
      stop = true
      if (reason === undefined && parsed.reason !== undefined) reason = parsed.reason
    }
    if (parsed.systemMessage !== undefined) systemMessage = parsed.systemMessage
    if (parsed.statusMessage !== undefined) statusMessage = parsed.statusMessage
    if (parsed.invalidReason === undefined && parsed.decision === 'allow'
      && event === 'PermissionRequest' && decision !== 'deny') {
      decision = 'allow'
      reason = undefined
    }
    if (parsed.invalidReason === undefined && parsed.decision === 'deny' && decision !== 'deny') {
      decision = 'deny'
      reason = parsed.reason
    }
    if (parsed.invalidReason === undefined && parsed.decision === 'deny') {
      if (typeof parsed.reason === 'string' && parsed.reason.length > 0) {
        blockReasons.push(parsed.reason)
        if (event === 'Stop' || event === 'SubagentStop') {
          continuationFragments.push({ prompt: parsed.reason, hookRunId: hookRunIdFor(hook) })
        }
      }
    }
    if (parsed.additionalContext !== undefined) contexts.push(parsed.additionalContext)
    if (parsed.updatedInput !== undefined) updatedInput = parsed.updatedInput
    // Codex marks a hook Failed on non-zero exit, timeout, spawn error, or
    // invalid JSON output. `onFailure: "block"` turns that failure into a
    // block with Codex's exact wording; SessionEnd never blocks.
    const failed = parsed.invalidReason !== undefined
      || result.exitCode === undefined
      || (result.exitCode !== 0 && result.exitCode !== 2)
    if (failed && hook.onFailure === 'block'
      && event !== 'SessionEnd' && event !== 'PreModelRequest' && event !== 'PostModelRequest') {
      const failureReason = `${event} hook failed. This hook is configured to block continuation on failure.`
      decision = 'deny'
      reason = failureReason
      blockReasons.push(failureReason)
      if (event === 'Stop' || event === 'SubagentStop') {
        continuationFragments.push({ prompt: failureReason, hookRunId: hookRunIdFor(hook) })
      }
    }
  }
  if (decision === 'deny' && blockReasons.length > 1
    && (event === 'Stop' || event === 'SubagentStop' || event === 'PostToolUse')) {
    reason = blockReasons.join('\n\n')
  }
  return {
    decision,
    reason,
    additionalContexts: contexts,
    updatedInput,
    stop,
    results,
    ...(continuationFragments.length > 0 ? { continuationFragments } : {}),
    ...(systemMessage !== undefined ? { systemMessage } : {}),
    ...(statusMessage !== undefined ? { statusMessage } : {}),
  }
}

// Codex PreToolUse `updatedInput` rewrites a tool's arguments for this call.
// DSH freezes the parsed ToolExecution arguments before policy, so the hook
// bridge records the rewrite keyed by callId and the tool body consumes it.
const HOOK_REWRITE_TTL_MS = 5 * 60 * 1000
const MAX_HOOK_REWRITES = 1000

function pruneRuntimeHookInputRewrites(runtime) {
  const now = Date.now()
  for (const [key, entry] of runtime.hookInputRewrites) {
    if (entry.expiresAt <= now) runtime.hookInputRewrites.delete(key)
  }
  while (runtime.hookInputRewrites.size >= MAX_HOOK_REWRITES) {
    const oldest = runtime.hookInputRewrites.keys().next().value
    if (oldest === undefined) break
    runtime.hookInputRewrites.delete(oldest)
  }
}

function consumeRuntimeHookInputRewrite(runtime, callId, sessionId) {
  pruneRuntimeHookInputRewrites(runtime)
  const rewrites = runtime.hookInputRewrites
  if (sessionId !== undefined) {
    const key = `${sessionId}:${String(callId)}`
    const entry = rewrites.get(key)
    rewrites.delete(key)
    return entry?.rewrite
  }
  const exact = rewrites.get(`:${String(callId)}`)
  if (exact !== undefined) {
    rewrites.delete(`:${String(callId)}`)
    return exact.rewrite
  }
  const suffix = `:${String(callId)}`
  for (const [key, entry] of rewrites) {
    if (!key.endsWith(suffix)) continue
    rewrites.delete(key)
    return entry.rewrite
  }
  return undefined
}

function hookRewriteRuntimes(sessionId) {
  const ordered = []
  const seen = new Set()
  const push = (runtime) => {
    if (runtime === null || runtime === undefined || seen.has(runtime)) return
    seen.add(runtime)
    ordered.push(runtime)
  }
  if (sessionId !== undefined) push(hookRuntimeForSession(sessionId))
  push(primaryHookRuntime())
  for (const runtime of [...hookRuntimes].reverse()) push(runtime)
  if (standaloneHookRuntime !== undefined) push(standaloneHookRuntime)
  return ordered
}

export function recordHookInputRewrite(callId, rewrite, sessionId) {
  const runtime = sessionId !== undefined ? runtimeForSessionOrPrimary(sessionId) : primaryHookRuntime()
  runtime.recordHookInputRewrite(callId, rewrite, sessionId)
}

export function consumeHookInputRewrite(callId, sessionId) {
  for (const runtime of hookRewriteRuntimes(sessionId)) {
    const rewrite = runtime.consumeHookInputRewrite(callId, sessionId)
    if (rewrite !== undefined) return rewrite
  }
  return undefined
}

export function hookInputRewriteFor(toolName, updatedInput, originalArgs) {
  if (updatedInput === null || typeof updatedInput !== 'object' || Array.isArray(updatedInput)) {
    throw new Error('hook returned updatedInput that is not an object')
  }
  if (toolName === 'exec_command') {
    if (typeof updatedInput.command !== 'string') {
      throw new Error('hook returned updatedInput without string field `command`')
    }
    return { cmd: updatedInput.command }
  }
  if (toolName === 'apply_patch') {
    if (typeof updatedInput.command !== 'string') {
      throw new Error('hook returned updatedInput without string field `command`')
    }
    return { input: updatedInput.command }
  }
  const rewrite = { ...updatedInput }
  if (originalArgs !== null && typeof originalArgs === 'object' && !Array.isArray(originalArgs)) {
    for (const field of ['environment_id', 'environmentId']) {
      const original = Object.hasOwn(originalArgs, field) ? originalArgs[field] : undefined
      if (Object.hasOwn(rewrite, field)) {
        const provided = rewrite[field]
        const unchanged = provided === original || (original === undefined && provided === null)
        if (!unchanged) {
          throw new Error(`PreToolUse hook cannot change the tool environment (${field})`)
        }
      }
      if (original !== undefined) rewrite[field] = original
    }
  }
  return rewrite
}

export function applyHookInputRewrite(toolName, args, rewrite) {
  if (rewrite === undefined) return args
  if (toolName === 'exec_command' || toolName === 'apply_patch') {
    return { ...args, ...rewrite }
  }
  return { ...rewrite }
}

// Codex keeps hook additional context within a 2,500-token model-visible
// budget (DEFAULT_HOOK_OUTPUT_TOKEN_LIMIT, overridable per hook with
// additionalContextLimit). Oversized text is written in full to
// `<temp_dir>/hook_outputs/<thread_id>/<uuid>.txt` and replaced with
// formatted_truncate_text's head/tail preview plus a recovery-path footer.
const DEFAULT_HOOK_OUTPUT_TOKEN_LIMIT = 2500
const APPROX_BYTES_PER_TOKEN = 4

function approxTokenCount(text) {
  const bytes = Buffer.byteLength(text, 'utf8')
  return Math.ceil(bytes / APPROX_BYTES_PER_TOKEN)
}

function floorUtf8Boundary(buffer, index) {
  let cursor = Math.min(index, buffer.length)
  while (cursor > 0 && cursor < buffer.length && (buffer[cursor] & 0xc0) === 0x80) cursor -= 1
  return cursor
}

function ceilUtf8Boundary(buffer, index) {
  let cursor = Math.min(index, buffer.length)
  while (cursor < buffer.length && (buffer[cursor] & 0xc0) === 0x80) cursor += 1
  return cursor
}

function formattedTruncateText(text, tokenLimit) {
  const maxBytes = tokenLimit * APPROX_BYTES_PER_TOKEN
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= maxBytes) return text
  const leftBudget = Math.floor(maxBytes / 2)
  const rightBudget = maxBytes - leftBudget
  const leftEnd = floorUtf8Boundary(buffer, leftBudget)
  const rightStart = ceilUtf8Boundary(buffer, buffer.length - rightBudget)
  const removedTokens = Math.ceil((buffer.length - maxBytes) / APPROX_BYTES_PER_TOKEN)
  const marker = `…${removedTokens} tokens truncated…`
  const originalTokens = approxTokenCount(text)
  // Rust's str::lines(): split on \n, strip a trailing \r, and a trailing
  // newline does not start a new line.
  const lines = text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
  const totalLines = text.length === 0 ? 0 : (text.endsWith('\n') ? lines.length - 1 : lines.length)
  const header = `Warning: truncated output (original token count: ${originalTokens})\nTotal output lines: ${totalLines}\n\n`
  return `${header}${buffer.subarray(0, leftEnd).toString('utf8')}${marker}${buffer.subarray(Math.max(leftEnd, rightStart)).toString('utf8')}`
}

const DEFAULT_HOOK_OUTPUT_DIR = join(tmpdir(), 'hook_outputs')

function safeThreadComponent(threadId) {
  let cleaned = String(threadId ?? 'hook')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 80)
  if (cleaned.length === 0) cleaned = 'hook'
  if (cleaned.startsWith('.')) cleaned = `_${cleaned}`
  return cleaned
}

function hookOutputRoot(options = {}) {
  return typeof options.hookOutputDir === 'string' && options.hookOutputDir.length > 0
    ? options.hookOutputDir
    : DEFAULT_HOOK_OUTPUT_DIR
}

async function spillHookText(text, tokenLimit, options = {}) {
  const limit = Number.isFinite(tokenLimit) && tokenLimit >= 0
    ? Math.floor(tokenLimit)
    : DEFAULT_HOOK_OUTPUT_TOKEN_LIMIT
  if (limit === 0 || approxTokenCount(text) <= limit) return text
  let footer = ''
  let previewLimit = limit
  try {
    const dir = join(hookOutputRoot(options), safeThreadComponent(options.threadId))
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const path = join(dir, `${randomUUID()}.txt`)
    await writeFile(path, text, { encoding: 'utf8', mode: 0o600 })
    options.runtime?.recordSpillFile(options.threadId, path)
    for (const ownerId of options.ownerIds ?? []) {
      if (typeof ownerId === 'string' && ownerId.length > 0 && ownerId !== options.threadId) {
        options.runtime?.recordSpillFile(ownerId, path)
      }
    }
    footer = `\n\nFull hook output saved to: ${path}`
    previewLimit = Math.max(0, limit - approxTokenCount(footer))
  } catch {
    footer = ''
  }
  return `${formattedTruncateText(text, previewLimit)}${footer}`
}

export function hookContextMessage(texts, options = {}) {
  if (texts.length === 0) return undefined
  return {
    role: 'user',
    source: {
      kind: 'codex-hook',
      form: options.form ?? 'instructions',
      ...(options.toolUseId !== undefined ? { toolUseId: String(options.toolUseId) } : {}),
      ...(options.placement !== undefined ? { placement: options.placement } : {}),
    },
    content: texts.map((text) => ({ type: 'text', text })),
    id: randomUUID(),
  }
}

function lastAssistantText(agent) {
  try {
    const events = agent?.session?.snapshotEvents?.() ?? []
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index]
      if (event?.type !== 'assistant/message') continue
      const text = (event.data?.message?.content ?? [])
        .filter((part) => part?.type === 'text')
        .map((part) => part.text)
        .join('')
      if (text.length > 0) return text
    }
  } catch {
    // best effort
  }
  return null
}

function currentTurnNumber(agent) {
  try {
    const events = agent?.session?.snapshotEvents?.() ?? []
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index]
      if (event?.type === 'turn/start') return event.data?.turn
    }
  } catch {
    // best effort
  }
  return undefined
}

function isSubagentSessionHeader(header) {
  return header?.origin === 'subagent'
    || (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0)
}

function contentText(blocks) {
  if (typeof blocks === 'string') return blocks
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((part) => part?.type === 'text')
    .map((part) => part.text)
    .join('')
}

const RESULT_DELIVERY_GUIDANCE =
  'Your final answer is delivered automatically if your parent is still online. Include the result and relevant evidence in that answer; the parent does not receive your full transcript, tool output, or reasoning. If your last action is a message to your parent, the completion notice omits your final answer; include the result and relevant evidence in that message.'

function agentMessagePromptText(message) {
  const parts = (Array.isArray(message?.content) ? message.content : [])
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
  const first = parts[0] ?? ''
  const prefix = /^Agent (\S+) sent a message: ?/.exec(first)
  if (prefix === null) return undefined
  const rest = [first.slice(prefix[0].length), ...parts.slice(1)]
  while (rest.length > 0 && rest[rest.length - 1].trim() === RESULT_DELIVERY_GUIDANCE) rest.pop()
  return rest.join('')
}

function currentModelFor(agent, fallback, selection) {
  const candidates = []
  if (selection !== null && typeof selection === 'object') candidates.push(selection.model)
  try {
    const current = agent?.model?.current?.()
    if (current !== undefined) candidates.push(current.model)
  } catch {
    // best effort
  }
  try {
    candidates.push(agent?.session?.requestContext?.()?.model)
  } catch {
    // best effort
  }
  try {
    candidates.push(agent?.session?.requestHeader?.()?.config?.model)
  } catch {
    // best effort
  }
  try {
    candidates.push(agent?.session?.header?.config?.model, agent?.session?.model, agent?.model)
  } catch {
    // best effort
  }
  try {
    candidates.push(agent?.options?.model)
  } catch {
    // best effort
  }
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate
  }
  return fallback
}

function agentForSession(ctx, sessionId) {
  if (sessionId === undefined || sessionId === null) return undefined
  const id = String(sessionId)
  try {
    const agents = ctx?.get?.('agents')
    const direct = agents?.get?.(id)
    if (direct !== undefined) return direct
    const list = agents?.list?.()
    if (Array.isArray(list)) {
      return list.find((candidate) => candidate?.session?.id === id || candidate?.id === id)
    }
  } catch {
    // Agent lookup is best effort; the durable session header remains usable.
  }
  return undefined
}

function spawnedRoleNameFor(...ids) {
  for (const id of ids) {
    if (id === undefined || id === null) continue
    const settings = spawnedAgentSettings(String(id))
    if (typeof settings?.roleName === 'string' && settings.roleName.length > 0) {
      return settings.roleName
    }
  }
  return undefined
}

function resolvedAgentTypeFor(agent, options = {}) {
  return options.agentType
    ?? options.agentRole
    ?? options.roleName
    ?? spawnedRoleNameFor(
      agent?.session?.id,
      agent?.id,
      options.agentId,
      options.childId,
    )
    ?? 'default'
}

function sessionStartSourceFor(agent, source) {
  if (source === 'fork' || source === 'resume' || source === 'clear' || source === 'compact') {
    return source
  }
  const header = agent?.session?.header
  if (header?.isSeeded === true) return 'fork'
  if (!isSubagentSessionHeader(header)
    && typeof header?.parentSession === 'string'
    && header.parentSession.length > 0) {
    return 'fork'
  }
  return 'startup'
}

function resolveParentHookPolicy(ctx, parentAgent, parentSession, parentSessionId, cwd) {
  let session = parentAgent?.session ?? parentSession
  if (session === undefined && parentSessionId !== undefined && parentSessionId !== null) {
    try {
      session = ctx?.get?.('sessions')?.get?.(String(parentSessionId))
    } catch {
      session = undefined
    }
    if (session === undefined) {
      session = agentForSession(ctx, parentSessionId)?.session
    }
  }
  let policy
  try {
    policy = resolvePolicy(ctx, session, cwd)
  } catch {
    policy = undefined
  }
  return { session, policy, permissionMode: codexPermissionMode(policy?.approval) }
}

function resolveSubagentParentHookPolicy(ctx, agent, cwd) {
  const header = agent?.session?.header
  const parentSessionId = header?.parentSession ?? agent?.session?.parentSession
  const parentAgent = parentSessionId === undefined || parentSessionId === null
    ? undefined
    : agentForSession(ctx, parentSessionId)
  return resolveParentHookPolicy(ctx, parentAgent, undefined, parentSessionId, cwd)
}

function hookPermissionMode(ctx, agent, cwd) {
  try {
    const policy = resolvePolicy(ctx, agent?.session, cwd)
    if (policy?.approval === 'never' && isSubagentSessionHeader(agent?.session?.header)) {
      return resolveSubagentParentHookPolicy(ctx, agent, cwd).permissionMode
    }
    return codexPermissionMode(policy?.approval)
  } catch {
    return codexPermissionMode('ask')
  }
}

function providerFromShadowSession(session) {
  try {
    const provider = session?.requestContext?.()?.provider
    if (typeof provider === 'string' && provider.length > 0) return provider
  } catch {
    // Fall through to the durable request header.
  }
  try {
    const provider = session?.requestHeader?.()?.config?.provider
    if (typeof provider === 'string' && provider.length > 0) return provider
  } catch {
    // Best effort only; a missing route has no binding scope.
  }
  return undefined
}

function agentMatchesShadowTarget(agent, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return false
  if (agent === null || typeof agent !== 'object') return false
  const agentSessionId = String(agent.session?.id ?? agent.session?.header?.id ?? '')
  const agentId = String(agent.id ?? '')
  return agentSessionId === sessionId || agentId === sessionId
}

function providerFromAgentModel(agent) {
  try {
    const provider = agent?.model?.current?.()?.provider
    if (typeof provider === 'string' && provider.length > 0) return provider
  } catch {
    // Fall through to the durable session metadata.
  }
  return undefined
}

function shadowProviderFor(ctx, sessionId, options = {}) {
  const selectionProvider = options?.modelSelection?.provider
  if (typeof selectionProvider === 'string' && selectionProvider.length > 0) return selectionProvider
  const id = sessionId === undefined || sessionId === null ? '' : String(sessionId)
  if (agentMatchesShadowTarget(options?.agent, id)) {
    const provider = providerFromAgentModel(options.agent)
    if (provider !== undefined) return provider
  }
  let session = options?.session
  if (session !== undefined) {
    const sessionIdValue = String(session?.id ?? session?.header?.id ?? '')
    if (id.length > 0 && sessionIdValue.length > 0 && sessionIdValue !== id) session = undefined
  }
  if (session === undefined && id.length > 0) {
    try {
      session = ctx?.get?.('sessions')?.get?.(id)
    } catch {
      session = undefined
    }
  }
  if (session !== undefined) {
    const provider = providerFromShadowSession(session)
    if (provider !== undefined) return provider
  }
  if (typeof options?.provider === 'string' && options.provider.length > 0) return options.provider
  try {
    const provider = resolveAgentProvider(options?.agent, options?.modelSelection)
    if (typeof provider === 'string' && provider.length > 0) return provider
  } catch {
    // Best effort; an unknown provider falls back to preset requirements.
  }
  return undefined
}

// Resolve the shadow transcript catalog like the pre-step/transport paths:
// explicit options win, then the provider binding, then the preset config.
// `catalogPath` and `modelCatalogJson` follow the same mutual precedence as
// binding catalog selection (explicit catalogPath overrides lower catalogs).
function shadowCatalogOptionsFor(ctx, id, options = {}) {
  const provider = shadowProviderFor(ctx, id, options)
  const binding = provider === undefined ? undefined : getBridgeCatalogOptions(provider)
  const preset = getPresetTransportConfig() ?? {}
  const source = binding === undefined ? {} : { ...binding }
  const explicit = options !== null && typeof options === 'object' ? options : {}
  const hasBindingCatalog = binding !== undefined
    && (binding.modelCatalogJson !== undefined || binding.catalogPath !== undefined)
  // Hook options often forward the preset row config as top-level fields. Do
  // not let a preset-forwarded catalog shadow an explicit provider binding.
  const explicitCatalogJson = explicit.modelCatalogJson !== undefined
    && !(hasBindingCatalog && explicit.modelCatalogJson === preset.modelCatalogJson)
    ? explicit.modelCatalogJson
    : undefined
  const explicitCatalogPath = explicit.catalogPath !== undefined
    && !(hasBindingCatalog && explicit.catalogPath === preset.catalogPath)
    ? explicit.catalogPath
    : undefined
  if (explicitCatalogJson !== undefined) {
    source.modelCatalogJson = explicitCatalogJson
    delete source.catalogPath
  } else if (explicitCatalogPath !== undefined) {
    source.catalogPath = explicitCatalogPath
    delete source.modelCatalogJson
  }
  for (const key of ['codexHome', 'codexProfile', 'env']) {
    if (explicit[key] === undefined) continue
    if (source[key] !== undefined && explicit[key] === preset[key]) continue
    source[key] = explicit[key]
  }
  return effectiveCatalogOptions(source)
}

function shadowRequirementsOnly(value) {
  if (value === null || typeof value !== 'object') return {}
  return {
    ...(value.requirementsLayers === undefined ? {} : { requirementsLayers: value.requirementsLayers }),
    ...(value.requirementsPath === undefined ? {} : { requirementsPath: value.requirementsPath }),
  }
}

function shadowRequirementsForEarlyHook(options = {}, ctx, sessionId, providerOptions) {
  if (options.shadowRequirements !== undefined) return shadowRequirementsOnly(options.shadowRequirements)
  const hasExplicit = options.requirementsLayers !== undefined || options.requirementsPath !== undefined
  if (!hasExplicit) {
    const captured = options.transportConfig ?? options.rawConfig
    if (captured !== null && typeof captured === 'object'
      && (captured.requirementsLayers !== undefined || captured.requirementsPath !== undefined)) {
      return shadowRequirementsOnly(captured)
    }
  }
  const base = hasExplicit ? shadowRequirementsOnly(options) : (getPresetTransportConfig() ?? {})
  return shadowRequirementsForConfig(base, shadowProviderFor(ctx, sessionId, providerOptions))
}

export function shadowRequirementsSnapshot(options = {}, ctx, agent) {
  return shadowRequirementsForEarlyHook(
    options,
    ctx,
    agent?.session?.id ?? agent?.id,
    { session: agent?.session, agent, modelSelection: options.modelSelection },
  )
}

// DSH records hook bookkeeping as session events. They are internal to the
// harness and carry no Codex rollout equivalent; keeping them in the shadow
// event stream would break parallel tool-batch output deferral because the
// shadow rollout flushes deferred outputs on any non-result event.
function shadowTranscriptSession(session) {
  if (session === null || typeof session !== 'object' || typeof session.snapshotEvents !== 'function') {
    return session
  }
  return new Proxy(session, {
    get(target, property, receiver) {
      if (property === 'snapshotEvents') {
        return () => {
          const events = target.snapshotEvents()
          if (!Array.isArray(events)) return events
          return events.filter((event) => event?.type !== 'hook/invoked' && event?.type !== 'hook/result')
        }
      }
      const value = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

export async function resolveTranscriptPath(ctx, sessionId, options = {}) {
  if (sessionId === undefined || sessionId === null || String(sessionId).length === 0) return null
  const id = String(sessionId)
  let session = options.session
  if (session === undefined) {
    try {
      session = ctx?.get?.('sessions')?.get?.(id)
    } catch {
      session = undefined
    }
  }
  let resolvedOptions = options
  if (resolvedOptions.tools === undefined && ctx !== undefined) {
    try {
      const agent = resolvedOptions.agent
        ?? ctx.get?.('agents')?.list?.().find((candidate) => candidate?.session?.id === id)
      const toolsService = ctx.get?.('tools') ?? ctx.tools
      if (agent !== undefined && typeof toolsService?.getAll === 'function') {
        const tools = toolsService.getAll(agent)
        if (Array.isArray(tools)) resolvedOptions = { ...resolvedOptions, tools }
      }
    } catch {
      // Tool lookup is best effort; the request header may still carry tools.
    }
  }
  if (resolvedOptions.policy === undefined) {
    try {
      resolvedOptions = {
        ...resolvedOptions,
        policy: resolvePolicy(ctx, session, resolvedOptions.cwd),
      }
    } catch {
      resolvedOptions = options
    }
  }
  const shadowAgent = resolvedOptions.agent
  const transcriptAgentId = resolvedOptions.agentId
    ?? (shadowAgent !== undefined
      && String(shadowAgent.session?.id ?? shadowAgent.id) === id
      ? (shadowAgent.id ?? shadowAgent.session?.id)
      : undefined)
  let shadowEnvironmentTimezone = resolvedOptions.environmentTimezone
  if (shadowEnvironmentTimezone === undefined) {
    try {
      shadowEnvironmentTimezone = await resolveShadowEnvironmentTimezone(ctx, id, {
        agent: shadowAgent,
        session: resolvedOptions.session ?? session,
        isSubagent: resolvedOptions.isSubagent,
        modelSelection: resolvedOptions.modelSelection,
        rawConfig: resolvedOptions.rawConfig,
        env: resolvedOptions.env,
      })
    } catch {
      shadowEnvironmentTimezone = undefined
    }
  }
  const shadowPreset = getPresetTransportConfig() ?? {}
  const shadowCatalog = shadowCatalogOptionsFor(ctx, id, resolvedOptions)
  const effectiveCodexHome = shadowCatalog.codexHome
  const effectiveCodexProfile = shadowCatalog.codexProfile
  const effectiveModelCatalogJson = shadowCatalog.modelCatalogJson
  const effectiveCatalogPath = shadowCatalog.catalogPath
  const effectiveEnv = shadowCatalog.env
  const catalogSnapshot = snapshotModelCatalog({
    ...(effectiveModelCatalogJson === undefined ? {} : { modelCatalogJson: effectiveModelCatalogJson }),
    ...(effectiveCatalogPath === undefined ? {} : { catalogPath: effectiveCatalogPath }),
    ...(effectiveCodexHome === undefined ? {} : { codexHome: effectiveCodexHome }),
    ...(effectiveCodexProfile === undefined ? {} : { codexProfile: effectiveCodexProfile }),
    ...(effectiveEnv === undefined ? {} : { env: effectiveEnv }),
  })
  const capturedHookConfig = resolvedOptions.transportConfig ?? resolvedOptions.rawConfig
  const capturedTrustProject = capturedHookConfig?.hooksTrustProject
  const effectiveTrustProject = resolvedOptions.trustProject !== undefined
    ? resolvedOptions.trustProject === true
    : capturedTrustProject !== undefined
      ? capturedTrustProject === true
      : shadowPreset.hooksTrustProject === true
  const shadowRequirements = resolvedOptions.shadowRequirements
  const requirementsCaptured = resolvedOptions.requirementsSnapshot === true
  const hasExplicitRequirements = resolvedOptions.requirementsLayers !== undefined
    || resolvedOptions.requirementsPath !== undefined
  let effectiveRequirementsLayers
  let effectiveRequirementsPath
  if (shadowRequirements !== undefined) {
    const frozen = shadowRequirementsOnly(shadowRequirements)
    effectiveRequirementsLayers = frozen.requirementsLayers
    effectiveRequirementsPath = frozen.requirementsPath
  } else if (requirementsCaptured) {
    if (!hasExplicitRequirements && capturedHookConfig !== undefined
      && (capturedHookConfig.requirementsLayers !== undefined || capturedHookConfig.requirementsPath !== undefined)) {
      effectiveRequirementsLayers = capturedHookConfig.requirementsLayers
      effectiveRequirementsPath = capturedHookConfig.requirementsPath
    } else {
      const provider = shadowProviderFor(ctx, id, resolvedOptions)
      const merged = shadowRequirementsForConfig({
        ...(resolvedOptions.requirementsLayers === undefined ? {} : { requirementsLayers: resolvedOptions.requirementsLayers }),
        ...(resolvedOptions.requirementsPath === undefined ? {} : { requirementsPath: resolvedOptions.requirementsPath }),
      }, provider)
      effectiveRequirementsLayers = merged.requirementsLayers
      effectiveRequirementsPath = merged.requirementsPath
    }
  } else if (hasExplicitRequirements) {
    effectiveRequirementsLayers = resolvedOptions.requirementsLayers
    effectiveRequirementsPath = resolvedOptions.requirementsPath
  } else if (capturedHookConfig !== undefined) {
    effectiveRequirementsLayers = capturedHookConfig.requirementsLayers
    effectiveRequirementsPath = capturedHookConfig.requirementsPath
  } else {
    const provider = shadowProviderFor(ctx, id, resolvedOptions)
    const merged = shadowRequirementsForConfig(shadowPreset, provider)
    effectiveRequirementsLayers = merged.requirementsLayers
    effectiveRequirementsPath = merged.requirementsPath
  }
  let shadowTransportConfig = capturedHookConfig
  if ((shadowRequirements !== undefined || requirementsCaptured)
    && effectiveRequirementsLayers === undefined
    && effectiveRequirementsPath === undefined
    && capturedHookConfig !== undefined
    && (Object.prototype.hasOwnProperty.call(capturedHookConfig, 'requirementsLayers')
      || Object.prototype.hasOwnProperty.call(capturedHookConfig, 'requirementsPath'))) {
    const { requirementsLayers: _layers, requirementsPath: _path, ...rest } = capturedHookConfig
    shadowTransportConfig = rest
  }
  const shadowOptions = {
    ...resolvedOptions,
    ...(transcriptAgentId === undefined ? {} : { agentId: transcriptAgentId }),
    ...(shadowEnvironmentTimezone === undefined ? {} : { environmentTimezone: shadowEnvironmentTimezone }),
    ...(effectiveCodexHome === undefined ? {} : { codexHome: effectiveCodexHome }),
    ...(effectiveCodexProfile === undefined ? {} : { codexProfile: effectiveCodexProfile }),
    ...(effectiveEnv === undefined ? {} : { env: effectiveEnv }),
    ...(effectiveCatalogPath === undefined ? {} : { catalogPath: effectiveCatalogPath }),
    modelCatalogJson: catalogSnapshot,
    trustProject: effectiveTrustProject,
    ...(shadowTransportConfig === undefined ? {} : { transportConfig: shadowTransportConfig }),
    ...(shadowRequirements === undefined ? {} : { requirementsSnapshot: true }),
  }
  if (shadowRequirements !== undefined) delete shadowOptions.shadowRequirements
  if (effectiveRequirementsLayers === undefined) delete shadowOptions.requirementsLayers
  else shadowOptions.requirementsLayers = effectiveRequirementsLayers
  if (effectiveRequirementsPath === undefined) delete shadowOptions.requirementsPath
  else shadowOptions.requirementsPath = effectiveRequirementsPath
  if (session !== undefined && session !== null) {
    try {
      const transcriptPath = ensureShadowTranscript(shadowTranscriptSession(session), { ...shadowOptions, sessionId: id })
      const trackingRuntime = resolvedOptions.hookRuntime ?? options.hookRuntime ?? hookRuntimeForCtx(ctx)
      trackingRuntime?.recordShadowTranscript(id, hookOutputRoot(resolvedOptions), transcriptPath)
      return transcriptPath
    } catch {
      // Fall through to the persistence path if shadow materialization fails.
    }
  }
  if (typeof options.cwd === 'string' && options.cwd.length > 0) {
    try {
      const transcriptPath = ensureShadowTranscript(
        { id, header: { id, cwd: options.cwd }, snapshotEvents: () => [] },
        { ...shadowOptions, sessionId: id },
      )
      const trackingRuntime = resolvedOptions.hookRuntime ?? options.hookRuntime ?? hookRuntimeForCtx(ctx)
      trackingRuntime?.recordShadowTranscript(id, hookOutputRoot(resolvedOptions), transcriptPath)
      return transcriptPath
    } catch {
      // Fall through to the persistence path.
    }
  }
  try {
    const persistence = ctx?.get?.('sessionPersistence')
    if (persistence !== undefined && typeof persistence.stat === 'function') {
      let stored = await persistence.stat(id)
      if (!(typeof stored?.location?.path === 'string' && stored.location.path.length > 0)) {
        try {
          const sessions = ctx?.get?.('sessions')
          const session = sessions?.get?.(id)
          if (session !== undefined && typeof sessions?.flush === 'function') {
            await sessions.flush(session)
            stored = await persistence.stat(id)
          }
        } catch {
          // best effort
        }
      }
      const path = stored?.location?.path
      if (typeof path === 'string' && path.length > 0) return path
    }
  } catch {
    // best effort
  }
  return null
}

function shadowSnapshotOptionsFor(options = {}) {
  return {
    ...(options.trustProject === undefined ? {} : { trustProject: options.trustProject === true }),
    ...(options.requirementsLayers === undefined ? {} : { requirementsLayers: options.requirementsLayers }),
    ...(options.requirementsPath === undefined ? {} : { requirementsPath: options.requirementsPath }),
    ...(options.catalogPath === undefined ? {} : { catalogPath: options.catalogPath }),
    ...(options.rawConfig === undefined ? {} : { rawConfig: options.rawConfig }),
    ...(options.transportConfig === undefined ? {} : { transportConfig: options.transportConfig }),
  }
}

function hookBase(agent, event, model, cwd, turnId, options = {}) {
  const header = agent?.session?.header
  return {
    session_id: String(agent?.session?.id ?? agent?.id ?? ''),
    ...(turnId !== undefined ? { turn_id: resolveHookTurnId(agent, turnId) } : {}),
    transcript_path: options.transcriptPath ?? null,
    cwd,
    hook_event_name: event,
    model: model ?? '',
    ...(options.includePermissionMode === false
      ? {}
      : { permission_mode: options.permissionMode ?? codexPermissionMode('ask') }),
    ...(isSubagentSessionHeader(header)
      ? {
          agent_id: String(agent?.session?.id ?? agent?.id ?? ''),
          agent_type: resolvedAgentTypeFor(agent, options),
        }
      : {}),
  }
}

function subagentStopPayload({
  sessionId,
  turnId,
  transcriptPath,
  agentTranscriptPath,
  workspaceRoots,
  cwd,
  model,
  permissionMode,
  stopHookActive,
  agentId,
  agentType,
  lastAssistantMessage,
}) {
  return {
    session_id: sessionId,
    ...(turnId === undefined ? {} : { turn_id: turnId }),
    transcript_path: transcriptPath,
    agent_transcript_path: agentTranscriptPath,
    ...(workspaceRoots === undefined ? {} : { workspace_roots: workspaceRoots }),
    cwd,
    hook_event_name: 'SubagentStop',
    model,
    permission_mode: permissionMode,
    stop_hook_active: stopHookActive,
    agent_id: agentId,
    agent_type: agentType,
    last_assistant_message: lastAssistantMessage,
  }
}

function resolveHookTurnId(agent, turnId) {
  if (turnId === undefined || turnId === null) return undefined
  const sessionId = String(agent?.session?.id ?? agent?.id ?? '')
  if (sessionId.length === 0) return String(turnId)
  try {
    noteHookTurnTimes(sessionId, agent?.session?.snapshotEvents?.() ?? [])
  } catch {
    // Best effort: turn ids remain stable UUIDv7 values.
  }
  const numeric = Number(turnId)
  if (String(turnId).trim().length > 0 && Number.isFinite(numeric) && numeric >= 1) {
    return hookTurnIdForSession(sessionId, Math.trunc(numeric))
  }
  if (typeof turnId === 'string' && turnId.trim().length > 0) return turnId
  return hookTurnIdForSession(sessionId, currentTurnNumber(agent) ?? 1)
}

function resultText(result) {
  const content = result?.content ?? []
  if (typeof content === 'string') return content
  return content
    .filter((part) => part?.type === 'text')
    .map((part) => part.text)
    .join('')
}

function rawExecToolResponse(text) {
  if (text.includes('Process running with session ID ')) return text
  const marker = '\nOutput:\n'
  const index = text.indexOf(marker)
  if (index !== -1) return text.slice(index + marker.length)
  if (text.startsWith('Output:\n')) return text.slice('Output:\n'.length)
  return text
}

function hookToolResponse(toolName, result) {
  const text = resultText(result)
  if (toolName === 'exec_command' || toolName === 'write_stdin') return rawExecToolResponse(text)
  return text
}

function hookToolCwd(toolName, args, baseCwd) {
  if (toolName !== 'exec_command' && toolName !== 'write_stdin') return baseCwd
  const workdir = args !== null && typeof args === 'object' ? args.workdir : undefined
  if (typeof workdir !== 'string' || workdir.length === 0) return baseCwd
  try {
    return resolve(baseCwd, workdir)
  } catch {
    return baseCwd
  }
}

function permissionHookToolName(rawName) {
  if (rawName === 'exec_command') return 'Bash'
  if (rawName === 'write_stdin') return 'write_stdin'
  return rawName
}

function permissionHookToolInput(rawName, args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return {}
  if (rawName === 'exec_command') {
    const input = { command: typeof args.cmd === 'string' ? args.cmd : '' }
    const description = typeof args.justification === 'string' ? args.justification.trim() : ''
    if (description.length > 0) input.description = description
    if (args.sandbox_permissions === 'require_escalated') input.sandbox_permissions = 'require_escalated'
    return input
  }
  if (rawName === 'apply_patch') {
    return { command: typeof args.input === 'string' ? args.input : '' }
  }
  return args
}

/**
 * Run Codex's SubagentStart hook before a child activation starts. The child's
 * pre-step consumes the queued context or stop decision without a synthetic
 * wake message.
 */
export async function runSubagentStartHook(ctx, parentAgent, childId, cwd, signal, options = {}) {
  if (options.enabled === false || isNonCodexPresetAgent(parentAgent)) {
    return {
      outcome: {
        decision: undefined,
        reason: undefined,
        additionalContexts: [],
        updatedInput: undefined,
        stop: false,
        results: [],
      },
      context: undefined,
    }
  }
  const sessionId = String(parentAgent?.session?.id ?? parentAgent?.id ?? '')
  const runtime = resolveHookRuntime({
    ctx,
    sessionId,
    runtime: options.hookRuntime ?? options.runtime,
  })
  rememberHookSessionOwner(runtime, sessionId)
  const model = options.model ?? 'gpt-5.5'
  const agentType = options.agentType
    ?? options.agentRole
    ?? options.roleName
    ?? spawnedRoleNameFor(childId, options.agentId, parentAgent?.session?.id, parentAgent?.id)
    ?? 'default'
  const shadowRequirements = shadowRequirementsForEarlyHook(
    options,
    ctx,
    childId,
    { agent: parentAgent, isSubagent: true },
  )
  const config = loadHooksConfig(cwd, {
    ...hookConfigDiscoveryOptions(options),
    trustProject: options.trustProject === true,
    bypassHookTrust: options.bypassHookTrust === true,
  })
  let rootId = String(parentAgent?.session?.id ?? parentAgent?.id ?? '')
  const seen = new Set()
  while (rootId.length > 0 && !seen.has(rootId)) {
    seen.add(rootId)
    let session
    try {
      session = ctx?.get?.('sessions')?.get?.(rootId)
    } catch {
      session = undefined
    }
    const parent = session?.header?.parentSession ?? session?.parentSession
    if (parent === undefined || parent === null || String(parent).length === 0) break
    rootId = String(parent)
  }
  const modelName = currentModelFor(parentAgent, model)
  const childSessionId = String(childId)
  try {
    const childSession = ctx?.get?.('sessions')?.get?.(childSessionId)
    if (childSession !== undefined) {
      noteHookTurnTimes(childSessionId, childSession.snapshotEvents?.() ?? [])
    }
  } catch {
    // The child session may not exist until activation starts.
  }
  // SubagentStart runs before the child's first turn/start event exists. Bind
  // the first-turn UUID now so later hooks and shadow transcripts reuse the
  // same value once the real turn timestamp is recorded.
  const turnId = bindHookTurnId(childSessionId, 1, hookTurnIdForSession(childSessionId, 1))
  const transcriptPath = await resolveTranscriptPath(ctx, childId, {
    ...shadowSnapshotOptionsFor(options),
    shadowRequirements,
    hookOutputDir: options.hookOutputDir,
    hookRuntime: runtime,
    cwd,
    model: modelName,
    policy: resolvePolicy(ctx, parentAgent?.session, cwd),
    agent: parentAgent,
    isSubagent: true,
    parentSessionId: String(parentAgent?.session?.id ?? parentAgent?.id ?? '') || undefined,
    rootSessionId: String(rootId ?? '') || undefined,
  })
  const payload = {
    session_id: rootId,
    // Codex's SubagentStart runs in the child turn context, so turn_id is the
    // child's first-turn UUID (matching its transcript turn_context).
    turn_id: turnId,
    transcript_path: transcriptPath,
    cwd,
    hook_event_name: 'SubagentStart',
    model: modelName,
    permission_mode: hookPermissionMode(ctx, parentAgent, cwd),
    agent_id: String(childId),
    agent_type: agentType,
  }
  const outcome = await runHookEvent(config, 'SubagentStart', payload, {
    cwd,
    signal,
    matcherInput: agentType,
    hookOutputDir: options.hookOutputDir,
    session: parentAgent?.session,
    ctx,
    agent: parentAgent,
    hookRuntime: runtime,
    ownerIds: [String(childId), childSessionId],
  })
  const key = String(childId)
  if (outcome.stop || outcome.decision === 'deny') {
    clearHookTurnOverrides(childSessionId)
    runtime.subagentStartBlocked.set(key, outcome.reason ?? 'Subagent start stopped by hook')
    return { outcome, context: undefined }
  }
  const context = hookContextMessage(outcome.additionalContexts)
  if (context !== undefined) {
    const existing = runtime.subagentStartContexts.get(key) ?? []
    existing.push(context)
    runtime.subagentStartContexts.set(key, existing)
  }
  return { outcome, context }
}

/**
 * Run Codex's PreCompact or PostCompact command hook for a compaction
 * transaction. The caller owns aborting/rolling back on a stop/deny outcome.
 */
export async function runCompactionHook(agent, event, trigger, options = {}) {
  if (options.enabled === false) return undefined
  if (isNonCodexPresetAgent(agent)) return undefined
  const sessionId = String(agent?.session?.id ?? agent?.id ?? '')
  const runtime = resolveHookRuntime({
    ctx: options.ctx,
    sessionId,
    runtime: options.hookRuntime ?? options.runtime,
  })
  rememberHookSessionOwner(runtime, sessionId)
  const cwd = options.cwd ?? agent?.session?.header?.cwd ?? process.cwd()
  const config = loadHooksConfig(cwd, {
    ...hookConfigDiscoveryOptions(options),
    trustProject: options.trustProject === true,
    bypassHookTrust: options.bypassHookTrust === true,
  })
  if ((config?.[event]?.length ?? 0) === 0) return undefined
  const stepModel = typeof options.stepModel === 'string' && options.stepModel.length > 0
    ? options.stepModel
    : undefined
  const model = stepModel === undefined
    ? currentModelFor(agent, options.model ?? 'gpt-5.5')
    : currentModelFor(agent, options.model ?? 'gpt-5.5', { model: stepModel })
  const turnId = options.turnId ?? currentTurnNumber(agent)
  const shadowRequirements = shadowRequirementsSnapshot(options, options.ctx, agent)
  const hookConfigCapture = {
    ...(options.modelCatalogJson === undefined ? {} : { modelCatalogJson: options.modelCatalogJson }),
    ...(options.catalogPath === undefined ? {} : { catalogPath: options.catalogPath }),
    ...(options.codexHome === undefined ? {} : { codexHome: options.codexHome }),
    ...(options.codexProfile === undefined ? {} : { codexProfile: options.codexProfile }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...shadowSnapshotOptionsFor(options),
    shadowRequirements,
    ...(options.sessionFlagsToml === undefined ? {} : { sessionFlagsToml: options.sessionFlagsToml }),
  }
  const payload = {
    ...hookBase(agent, event, model, cwd, turnId, {
      includePermissionMode: false,
      transcriptPath: await resolveTranscriptPath(options.ctx, agent?.session?.id ?? agent?.id, {
        ...hookConfigCapture,
        hookOutputDir: options.hookOutputDir,
        hookRuntime: runtime,
        cwd,
        model,
        session: agent?.session,
        agent,
        compactionTurnId: event === 'PostCompact' && typeof options.turnId === 'string' ? options.turnId : undefined,
        preCompact: event === 'PreCompact',
      }),
    }),
    trigger,
  }
  return runHookEvent(config, event, payload, {
    cwd,
    signal: options.signal,
    matcherInput: trigger,
    hookOutputDir: options.hookOutputDir,
    session: agent?.session,
    ctx: options.ctx,
    agent,
    hookRuntime: runtime,
  })
}

async function compactSessionStartCwd(ctx, agent, options = {}) {
  if (typeof options.cwd === 'string' && options.cwd.length > 0) return options.cwd
  let service
  try {
    service = ctx?.get?.('workingDirectory')
  } catch {
    service = undefined
  }
  if (service === undefined) {
    try {
      service = ctx?.workingDirectory
    } catch {
      service = undefined
    }
  }
  try {
    if (typeof service?.ensure === 'function' && agent !== undefined) {
      const ensured = await service.ensure(agent, options.signal)
      if (typeof ensured === 'string' && ensured.length > 0) return ensured
    }
  } catch {
    // Fall through to the session header cwd.
  }
  const headerCwd = agent?.session?.header?.cwd
  return typeof headerCwd === 'string' && headerCwd.length > 0 ? headerCwd : process.cwd()
}

/**
 * Run Codex's SessionStart(source=compact) hook immediately after a compaction
 * transaction persists its fresh initial context. The queued compact source is
 * consumed exactly once, so the next pre-step never reruns it; non-empty
 * additionalContext is appended to the session surface as a codex-hook user
 * message (rendered as developer context by the Responses transport).
 */
export async function runCompactSessionStartHook(agent, ctx, options = {}) {
  if (options.enabled === false) return undefined
  const session = agent?.session
  const sessionId = String(session?.id ?? agent?.id ?? '')
  if (sessionId.length === 0) return undefined
  if (!takePendingSessionStartCompactSource(sessionId)) return undefined
  if (isSubagentSessionHeader(session?.header)) return undefined
  if (isNonCodexPresetAgent(agent)) return undefined
  try {
    const cwd = await compactSessionStartCwd(ctx, agent, options)
    const config = loadHooksConfig(cwd, {
      ...hookConfigDiscoveryOptions(options),
      trustProject: options.trustProject === true,
      bypassHookTrust: options.bypassHookTrust === true,
    })
    if ((config?.SessionStart?.length ?? 0) === 0) return undefined
    const model = currentModelFor(agent, options.model ?? 'gpt-5.5')
    const permissionMode = hookPermissionMode(ctx, agent, cwd)
    const transcriptPath = await resolveTranscriptPath(ctx, sessionId, {
      ...shadowSnapshotOptionsFor(options),
      requirementsSnapshot: true,
      hookOutputDir: options.hookOutputDir,
      cwd,
      model,
      session,
      agent,
      permissionMode,
    })
    const payload = {
      ...hookBase(agent, 'SessionStart', model, cwd, undefined, {
        permissionMode,
        transcriptPath,
      }),
      source: 'compact',
    }
    const outcome = await runHookEvent(config, 'SessionStart', payload, {
      cwd,
      signal: options.signal,
      matcherInput: 'compact',
      hookOutputDir: options.hookOutputDir,
      session,
      ctx,
      agent,
    })
    if (outcome?.stop || outcome?.decision === 'deny') {
      const reason = String(outcome.reason ?? 'Session start stopped by hook')
      rememberCompactSessionStartStop(sessionId, reason)
      return undefined
    }
    const contexts = (outcome?.additionalContexts ?? [])
      .filter((text) => typeof text === 'string' && text.length > 0)
    const message = hookContextMessage(contexts, { form: 'session_start' })
    if (message !== undefined && typeof session?.append === 'function') {
      session.append('user/message', message, { surfaceOp: 'append' })
    }
    return message
  } catch {
    // SessionStart(compact) context is best-effort; compaction already committed.
    return undefined
  }
}

function buildModelRequestHookPayload(input) {
  const event = input.event
  const payload = {
    kind: input.kind ?? 'sampling',
    request_id: String(input.requestId ?? ''),
    attempt_number: Number.isSafeInteger(input.attemptNumber) && input.attemptNumber > 0 ? input.attemptNumber : 1,
    session_id: String(input.sessionId ?? ''),
    thread_id: String(input.threadId ?? input.sessionId ?? ''),
    turn_id: String(input.turnId ?? ''),
    cwd: input.cwd,
    transcript_path: input.transcriptPath ?? null,
    model: input.model ?? '',
  }
  if (input.agentId !== undefined) payload.agent_id = String(input.agentId)
  if (input.agentType !== undefined) payload.agent_type = String(input.agentType)
  payload.hook_event_name = event
  if (event === 'PostModelRequest') {
    payload.status = input.status ?? 'completed'
    payload.error = input.error ?? null
    payload.token_usage = input.tokenUsage ?? null
    payload.response_id = input.responseId ?? null
  }
  return payload
}

/**
 * Validate PostModelRequest MCP `structuredContent.extra_codex_rollout_budget_units`
 * using Codex's rules. DSH has no rollout-budget host accounting, so this
 * preserves the hook-side charge/validation contract without spending units.
 */
export function modelRequestHookCharge(outcome, input = {}) {
  const billable = input.event === 'PostModelRequest'
    && (input.status === 'completed'
      || (input.status === 'failed' && input.tokenUsage !== null && input.tokenUsage !== undefined))
  let units = 0
  let overflow = false
  let invalidPrice = null
  if (billable) {
    for (const entry of outcome?.results ?? []) {
      if (entry?.parsed?.invalidReason !== undefined) continue
      const result = entry?.result
      if (result?.exitCode !== 0) continue
      const structured = result?.structuredContent
      if (structured === undefined || structured === null) continue
      if (typeof structured !== 'object' || Array.isArray(structured)) {
        invalidPrice = 'post-hook structuredContent must be an object or null'
        continue
      }
      const value = structured.extra_codex_rollout_budget_units
      if (value === undefined) continue
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        invalidPrice = typeof value === 'number'
          ? 'hook extra_codex_rollout_budget_units must be finite and nonnegative'
          : 'invalid post-hook structuredContent.extra_codex_rollout_budget_units'
        continue
      }
      units += value
      if (!Number.isFinite(units)) overflow = true
    }
  }
  return {
    billable,
    charge: overflow ? 'overflow' : { units },
    invalidPrice,
  }
}

/**
 * Resolve whether PreModelRequest/PostModelRequest hooks can run for a
 * model request (Codex preset + at least one allowed handler) and return
 * the loaded config so callers can avoid resolving a shadow transcript when
 * no hook will consume it.
 */
export function planModelRequestHooks(ctx, options = {}) {
  const sessionId = options.sessionId ?? options.threadId
    ?? options.session?.id ?? options.agent?.session?.id
  let session = options.session ?? options.agent?.session
  if (session === undefined && typeof sessionId === 'string' && sessionId.length > 0) {
    try {
      session = ctx?.get?.('sessions')?.get?.(sessionId)
    } catch {
      session = undefined
    }
  }
  if (isNonCodexPresetAgent(options.agent, session)) {
    return { active: false, config: undefined, hasPre: false, hasPost: false, session, codexPreset: false }
  }
  const cwd = typeof options.cwd === 'string' && options.cwd.length > 0
    ? options.cwd
    : process.cwd()
  let config = options.config
  if (config === undefined) {
    try {
      config = loadHooksConfig(cwd, {
        ...hookConfigDiscoveryOptions(options),
        trustProject: options.trustProject === true,
        bypassHookTrust: options.bypassHookTrust === true,
      })
    } catch {
      return { active: false, config: undefined, hasPre: false, hasPost: false, session, codexPreset: true }
    }
  }
  const hasPre = (config?.PreModelRequest?.length ?? 0) > 0
  const hasPost = (config?.PostModelRequest?.length ?? 0) > 0
  return { active: hasPre || hasPost, config, hasPre, hasPost, session, codexPreset: true }
}

/**
 * Dispatch Codex's observer PreModelRequest/PostModelRequest hooks. These
 * hooks cannot modify or block the model request; stdout is diagnostic only.
 */
export async function runModelRequestHook(ctx, input = {}, options = {}) {
  const event = input.event
  if (event !== 'PreModelRequest' && event !== 'PostModelRequest') return undefined
  if (options.enabled === false) return undefined
  const sessionId = input.sessionId ?? input.threadId ?? options.session?.id ?? options.agent?.session?.id
  let session = options.session ?? options.agent?.session
  if (session === undefined && typeof sessionId === 'string' && sessionId.length > 0) {
    try {
      session = ctx?.get?.('sessions')?.get?.(sessionId)
    } catch {
      session = undefined
    }
  }
  if (isNonCodexPresetAgent(options.agent, session)) return undefined
  const runtime = resolveHookRuntime({
    ctx,
    sessionId,
    runtime: options.hookRuntime ?? options.runtime,
  })
  rememberHookSessionOwner(runtime, sessionId)
  const cwd = typeof input.cwd === 'string' && input.cwd.length > 0
    ? input.cwd
    : (typeof options.cwd === 'string' && options.cwd.length > 0 ? options.cwd : process.cwd())
  let config = options.config
  if (config === undefined) {
    try {
      config = loadHooksConfig(cwd, {
        ...hookConfigDiscoveryOptions(options),
        trustProject: options.trustProject === true,
        bypassHookTrust: options.bypassHookTrust === true,
      })
    } catch {
      return undefined
    }
  }
  if ((config?.[event]?.length ?? 0) === 0) return undefined
  let agentType = input.agentType
  if (input.agentId !== undefined || input.agentType !== undefined) {
    agentType = spawnedRoleNameFor(
      options.agent?.session?.id,
      options.agent?.id,
      options.session?.id,
      input.threadId,
      input.agentId,
    ) ?? agentType
  }
  const payload = buildModelRequestHookPayload({
    ...input,
    ...(agentType === undefined ? {} : { agentType }),
    cwd,
  })
  try {
    const outcome = await runHookEvent(config, event, payload, {
      cwd,
      signal: options.signal,
      hookOutputDir: options.hookOutputDir,
      session: options.session,
      turn: options.turn,
      ctx,
      agent: options.agent,
      hookRuntime: runtime,
    })
    if (event === 'PostModelRequest') {
      outcome.hookCharge = modelRequestHookCharge(outcome, input)
    }
    return outcome
  } catch {
    return undefined
  }
}

/**
 * Register Codex hook handlers on DSH's interception seams.
 * @param {any} ctx plugin context
 * @param {{model?: string}} options
 */
export function registerHooks(ctx, options = {}) {
  if (options.enabled === false) return
  const shadowSnapshotCapture = { ...shadowSnapshotOptionsFor(options), requirementsSnapshot: true }
  const model = options.model ?? 'gpt-5.5'
  const toolBatchCoordinator = toolBatchCoordinatorFor(ctx)
  const hookRuntime = createHookRuntimeState(ctx)
  hookRuntimes.add(hookRuntime)
  if (ctx !== null && (typeof ctx === 'object' || typeof ctx === 'function')) {
    hookRuntimeByCtx.set(ctx, hookRuntime)
  }
  hookRuntime.env = {
    snapshot: { ...process.env },
    mode: (options.hooksEnvMode ?? options.envMode) === 'official' ? 'official' : 'scrubbed',
  }
  absorbStandaloneRuntimeState(hookRuntime)
  try {
    pruneHookOutputDir(hookOutputRoot(options), {
      ttlMs: options.hookOutputTtlMs,
      quotaBytes: options.hookOutputQuotaBytes,
    })
  } catch {
    // Best effort cleanup of stale hook_outputs state.
  }
  let cachedConfig
  let cachedCwd
  const stopHookActive = new Map()
  const stopContinuations = new Map()
  const startBlocked = new Map()
  const pendingPermissionInputs = new Map()
  const agentStateKey = (agent) => String(agent?.session?.id ?? agent?.id ?? '')
  const permissionInputKey = (agent, callId) => `${agentStateKey(agent)}:${String(callId ?? '')}`
  const rememberPermissionInput = (agent, callId, entry) => {
    if (callId === undefined || callId === null) return
    const key = permissionInputKey(agent, callId)
    pendingPermissionInputs.set(key, entry)
    while (pendingPermissionInputs.size > 1000) {
      const oldest = pendingPermissionInputs.keys().next().value
      if (oldest === undefined) break
      pendingPermissionInputs.delete(oldest)
    }
  }
  const sessionStore = () => ctx.get?.('sessions')
  const rootSessionId = (sessionId) => {
    let id = sessionId === undefined || sessionId === null ? '' : String(sessionId)
    const seen = new Set()
    while (id.length > 0 && !seen.has(id)) {
      seen.add(id)
      let session
      try {
        session = sessionStore()?.get?.(id)
      } catch {
        session = undefined
      }
      const parent = session?.header?.parentSession ?? session?.parentSession
      if (parent === undefined || parent === null || String(parent).length === 0) break
      id = String(parent)
    }
    return id
  }
  const pendingSessionEndHooks = new Set()
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => async () => {
      // DSH's agent/disposed emit is fire-and-forget. Cordis runs effect
      // disposers in parallel, so wait for an in-flight SessionEnd hook here
      // before hookRuntime.dispose() kills its child process.
      const pending = [...pendingSessionEndHooks]
      if (pending.length > 0) await Promise.allSettled(pending)
      if (!hookRuntime.dispose()) return
      hookRuntimes.delete(hookRuntime)
      // Per-instance shadow transcripts were removed by dispose(); the global
      // store still holds turn/compaction ids and is cleared when no instance
      // remains live.
      if (hookRuntimes.size === 0) {
        disposeShadowTranscripts()
        cleanupRuntimeSpillFiles(standaloneHookRuntime)
      }
    }, 'codex-replica hook processes')
  }
  let cachedSignature
  const configSignature = (cwd) => {
    try {
      const discovery = hookConfigDiscoveryOptions(options)
      const discovered = discoverHooks(cwd, { ...discovery, migrateLegacyTrust: false })
      return JSON.stringify({
        allowManagedHooksOnly: discovered.allowManagedHooksOnly,
        sources: discovered.sources.map((source) => ({
          kind: source.kind,
          layerId: source.layerId,
          sourcePath: source.sourcePath,
          keySource: source.keySource,
          hookSource: source.hookSource,
          isManaged: source.isManaged,
        })),
        hooks: discovered.hooks.map((entry) => ({
          officialKey: entry.hook.officialKey,
          hash: entry.hook.hash,
          contentHash: entry.hook.contentHash ?? null,
          command: entry.hook.command ?? null,
          mcpServerConfig: entry.hook.mcpServerConfig ?? null,
          env: entry.hook.env ?? null,
          pluginRoot: entry.hook.pluginRoot ?? null,
          pluginDataRoot: entry.hook.pluginDataRoot ?? null,
          enabled: entry.enabled,
          trustStatus: entry.trustStatus,
          allowed: entry.allowed,
        })),
      })
    } catch {
      return 'error'
    }
  }
  const configFor = (cwd) => {
    const signature = configSignature(cwd)
    if (cachedConfig === undefined || cachedCwd !== cwd || cachedSignature !== signature) {
      cachedConfig = loadHooksConfig(cwd, {
        trustProject: options.trustProject === true,
        bypassHookTrust: options.bypassHookTrust,
        hookStates: options.hookStates,
        ...hookConfigDiscoveryOptions(options),
      })
      cachedCwd = cwd
      cachedSignature = signature
    }
    return cachedConfig
  }
  const ensureCwd = async (agent, signal) => {
    try {
      if (ctx.workingDirectory !== undefined && agent !== undefined) {
        return await ctx.workingDirectory.ensure(agent, signal)
      }
    } catch {
      // fall through
    }
    return process.cwd()
  }

  ctx.on('approval/request', async (request, next) => {
    const agent = request?.agent
    if (agent === undefined) return next()
    if (isNonCodexPresetAgent(agent)) return next()
    rememberHookSessionOwner(hookRuntime, agentStateKey(agent))
    const cwd = await ensureCwd(agent, request.signal)
    const config = configFor(cwd)
    if ((config?.PermissionRequest?.length ?? 0) === 0) return next()
    const pendingKey = request.callId === undefined ? undefined : permissionInputKey(agent, request.callId)
    const pending = pendingKey === undefined ? undefined : pendingPermissionInputs.get(pendingKey)
    if (pendingKey !== undefined) pendingPermissionInputs.delete(pendingKey)
    const rawName = typeof request.hookToolName === 'string' && request.hookToolName.length > 0
      ? request.hookToolName
      : (pending?.name ?? request.toolName ?? '')
    const toolName = permissionHookToolName(rawName)
    const args = request.hookToolInput !== undefined
      ? request.hookToolInput
      : (pending?.args ?? {})
    const toolInput = request.hookToolInput !== undefined
      ? request.hookToolInput
      : permissionHookToolInput(rawName, args)
    const payloadCwd = request.hookCwd
      ?? pending?.payloadCwd
      ?? hookToolCwd(rawName, args, cwd)
    const transcriptPath = await resolveTranscriptPath(ctx, agent?.session?.id ?? agent?.id, {
      ...shadowSnapshotCapture,
      hookOutputDir: options.hookOutputDir,
      cwd,
      model: currentModelFor(agent, model),
      session: agent?.session,
      agent,
      permissionMode: hookPermissionMode(ctx, agent, cwd),
    })
    const payload = {
      ...hookBase(agent, 'PermissionRequest', currentModelFor(agent, model), payloadCwd, currentTurnNumber(agent), {
        permissionMode: hookPermissionMode(ctx, agent, cwd),
        transcriptPath,
      }),
      tool_name: toolName,
      tool_input: toolInput,
    }
    const matcherInputs = [toolName, ...(HOOK_TOOL_ALIASES.get(rawName) ?? [])]
    let outcome
    try {
      outcome = await runHookEvent(config, 'PermissionRequest', payload, {
        cwd,
        signal: request.signal,
        matcherInput: matcherInputs,
        hookOutputDir: options.hookOutputDir,
        session: agent?.session,
        ctx,
        agent,
        turn: currentTurnNumber(agent),
        hookRuntime,
      })
    } catch {
      return next()
    }
    if (outcome.decision === 'deny') {
      const message = typeof outcome.reason === 'string' && outcome.reason.length > 0
        ? outcome.reason
        : 'PermissionRequest hook denied approval'
      try {
        request.__codexHookDenied = { message }
      } catch {
        // The request is normally mutable; fall through with the rejection.
      }
      return 'rejected'
    }
    if (outcome.decision === 'allow') return 'allowed-once'
    return next()
  }, { prepend: true })

  ctx.on('agent/created', async ({ agent, source, signal }) => {
    // Spawned subagents dispatch SubagentStart (from subagent/start), not
    // SessionStart; Codex skips SessionStart for subagent sessions.
    if (isSubagentSessionHeader(agent?.session?.header)) return
    if (isNonCodexPresetAgent(agent)) return
    rememberHookSessionOwner(hookRuntime, agentStateKey(agent))
    const resolvedSource = sessionStartSourceFor(agent, source)
    hookRuntime.queueSessionStartSource(agentStateKey(agent), resolvedSource)
    // Keep DSH's serial creation contract (stop/deny rejects creation and
    // additionalContext is injected before the first turn) while tracking the
    // source through the pending queue consumed at the turn boundary.
    await consumePendingSessionStartSources(agent, { signal, atCreation: true })
  })

  async function consumePendingSessionStartSources(agent, { signal, atCreation = false } = {}) {
    if (isSubagentSessionHeader(agent?.session?.header)) {
      hookRuntime.takePendingSessionStartSources(agentStateKey(agent))
      return { blockedReason: undefined, contexts: [] }
    }
    const stateKey = agentStateKey(agent)
    const sources = hookRuntime.takePendingSessionStartSources(stateKey)
    if (sources.length === 0) return { blockedReason: undefined, contexts: [] }
    const cwd = await ensureCwd(agent, signal)
    const config = configFor(cwd)
    const contexts = []
    for (const source of sources) {
      const transcriptPath = await resolveTranscriptPath(ctx, agent?.session?.id ?? agent?.id, {
        ...shadowSnapshotCapture,
        hookOutputDir: options.hookOutputDir,
        cwd,
        model: currentModelFor(agent, model),
        session: agent?.session,
        agent,
        permissionMode: hookPermissionMode(ctx, agent, cwd),
      })
      const payload = {
        ...hookBase(agent, 'SessionStart', currentModelFor(agent, model), cwd, undefined, {
          permissionMode: hookPermissionMode(ctx, agent, cwd),
          transcriptPath,
        }),
        source,
      }
      const outcome = await runHookEvent(config, 'SessionStart', payload, {
        cwd,
        signal,
        matcherInput: source,
        hookOutputDir: options.hookOutputDir,
        session: agent?.session,
        ctx,
        agent,
        hookRuntime,
      })
      if (outcome.stop || outcome.decision === 'deny') {
        const reason = outcome.reason ?? 'Session start stopped by hook'
        if (atCreation) {
          startBlocked.set(stateKey, reason)
          // DSH's agent/created dispatch is serial and its listener failure
          // rejects AgentRegistry.register (dsh-agent/lib/index.js:640-673,746-763),
          // so throwing prevents the agent from being created/announced like
          // Codex's SessionStart stop/continue:false decision.
          const error = new Error(reason)
          error.code = 'HOOK_SESSION_START_BLOCKED'
          throw error
        }
        return { blockedReason: reason, contexts }
      }
      const context = hookContextMessage(outcome.additionalContexts)
      if (context !== undefined) {
        if (atCreation) agent.inject?.(context)
        else contexts.push(context)
      }
    }
    return { blockedReason: undefined, contexts }
  }

  // PreCompact / PostCompact follow DSH's durable compaction markers. The
  // trigger label matches Codex: a manual command carries sourceCommandId.
  ctx.on('session/event', async (session, event) => {
    const type = event?.type
    if (isNonCodexPresetAgent(undefined, session)) return
    rememberHookSessionOwner(hookRuntime, session?.id)
    if (type === 'turn/start') {
      const sessionId = String(session?.id ?? '')
      stopHookActive.delete(sessionId)
      stopContinuations.delete(sessionId)
      return
    }
    if (type === 'turn/end') {
      const reason = event?.data?.reason
      if (reason?.kind !== 'aborted' || reason?.reason?.kind !== 'user') return
      if (isSubagentSessionHeader(session?.header)) return
      if (isNonCodexPresetAgent(undefined, session)) return
      const agents = ctx.get?.('agents')
      const found = agents?.list?.().find((candidate) => candidate?.session?.id === session?.id)
      const agent = found ?? { session }
      const cwd = found === undefined
        ? (typeof session?.header?.cwd === 'string' && session.header.cwd.length > 0 ? session.header.cwd : process.cwd())
        : await ensureCwd(found, undefined)
      const config = configFor(cwd)
      if ((config?.Interrupt?.length ?? 0) === 0) return
      const turnId = typeof event?.data?.turn === 'number'
        ? event.data.turn
        : currentTurnNumber(agent)
      const payload = hookBase(agent, 'Interrupt', currentModelFor(agent, model), cwd, turnId, {
        permissionMode: hookPermissionMode(ctx, agent, cwd),
        transcriptPath: await resolveTranscriptPath(ctx, session?.id, {
          ...shadowSnapshotCapture,
          hookOutputDir: options.hookOutputDir,
          cwd,
          model: currentModelFor(agent, model),
          session,
          agent,
          permissionMode: hookPermissionMode(ctx, agent, cwd),
        }),
      })
      await runHookEvent(config, 'Interrupt', payload, {
        cwd,
        hookOutputDir: options.hookOutputDir,
        session,
        ctx,
        agent,
        hookRuntime,
      })
      return
    }
    if (type !== 'compaction/start' && type !== 'compaction/end') return
    if (type === 'compaction/end' && event?.data?.error === undefined) {
      const compactionSessionId = String(session?.id ?? '')
      if (compactionSessionId.length > 0
        && rememberQueuedCompactSessionEvent(session, event)) {
        runtimeForSessionOrPrimary(compactionSessionId).queueSessionStartSource(compactionSessionId, 'compact')
      }
    }
    const directCompactionId = event?.data?.compactionId
    if (type === 'compaction/start') {
      const sessionId = String(session?.id ?? '')
      if (consumeCompactionHookSessionSkip(sessionId, hookRuntime)) {
        if (typeof directCompactionId === 'string' && directCompactionId.length > 0) {
          rememberDirectCompactionHookId(directCompactionId)
        }
        return
      }
    }
    if (typeof directCompactionId === 'string' && directCompactionId.length > 0) {
      if (type === 'compaction/end' && hookRuntime.directCompactionHookIds.has(directCompactionId)) {
        completeHandledCompactionHookId(directCompactionId)
        return
      }
      if (compactionHookHandled(hookRuntime, directCompactionId)) return
    }
    if (type === 'compaction/end' && event?.data?.error !== undefined) return
    const agents = ctx.get?.('agents')
    const agent = agents?.list?.().find((candidate) => candidate?.session?.id === session?.id)
    if (isNonCodexPresetAgent(agent, session)) return
    const cwd = agent === undefined ? process.cwd() : await ensureCwd(agent, undefined)
    const config = configFor(cwd)
    const trigger = event?.data?.sourceCommandId !== undefined ? 'manual' : 'auto'
    const eventName = type === 'compaction/start' ? 'PreCompact' : 'PostCompact'
    if ((config?.[eventName]?.length ?? 0) === 0) return
    const turnId = typeof event?.data?.turn === 'number'
      ? event.data.turn
      : (currentTurnNumber(agent) ?? String(session?.id ?? ''))
    const payload = {
      ...hookBase(agent, eventName, currentModelFor(agent, model), cwd, turnId, {
        includePermissionMode: false,
        transcriptPath: await resolveTranscriptPath(ctx, session?.id, {
          ...shadowSnapshotCapture,
          hookOutputDir: options.hookOutputDir,
          cwd,
          model: currentModelFor(agent, model),
          session,
          agent,
        }),
      }),
      session_id: String(session?.id ?? ''),
      trigger,
    }
    await runHookEvent(config, eventName, payload, {
      cwd,
      matcherInput: trigger,
      hookOutputDir: options.hookOutputDir,
      session,
      ctx,
      agent,
      hookRuntime,
    })
  }, { global: true })

  // Codex SessionEnd runs once for the root session on teardown; the replica
  // maps it to agent/disposed and skips subagent sessions.
  ctx.on('agent/disposed', ({ agent }) => {
    const sessionEndTask = (async () => {
    const session = agent?.session
    const sessionId = String(session?.id ?? agent?.id ?? '')
    const stateKey = agentStateKey(agent)
    stopHookActive.delete(stateKey)
    stopContinuations.delete(stateKey)
    startBlocked.delete(stateKey)
    hookRuntime.pendingAsyncHookResults.delete(stateKey)
    hookRuntime.subagentStartContexts.delete(stateKey)
    hookRuntime.subagentStartBlocked.delete(stateKey)
    hookRuntime.pendingSessionStartSources.delete(stateKey)
    if (sessionId !== stateKey) hookRuntime.pendingSessionStartSources.delete(sessionId)
    compactSessionStartStops.delete(stateKey)
    compactSessionStartStops.delete(sessionId)
    forgetQueuedCompactSessionEvents(session)
    const cleanupSpill = () => {
      const outputRoot = hookOutputRoot(options)
      const keys = new Set([stateKey, sessionId].filter((key) => key.length > 0))
      const runtimes = new Set([hookRuntime, ...hookRuntimes, standaloneHookRuntime])
      for (const runtime of runtimes) {
        if (runtime === undefined || runtime === null) continue
        for (const key of keys) {
          for (const path of runtime.takeSpillFiles(key)) {
            unlinkRecordedFile(path)
            // Spill files for subagent hooks live in the root session's
            // directory; derive the real session directory from the path.
            removeEmptyDirectoriesUpTo(path, dirname(path))
          }
        }
        for (const [shadowKey, entry] of [...runtime.shadowTranscripts]) {
          if (!keys.has(entry.sessionId)) continue
          const sessionRoot = join(entry.root, safeThreadComponent(entry.sessionId))
          for (const transcriptPath of entry.paths) {
            unlinkRecordedFile(transcriptPath)
            removeEmptyDirectoriesUpTo(transcriptPath, sessionRoot)
          }
          // Drop the runtime bookkeeping entry as well, otherwise the sweep
          // active-set keeps treating the disposed session as live.
          runtime.shadowTranscripts.delete(shadowKey)
        }
      }
      for (const key of keys) hookSessionOwners.delete(key)
      for (const key of keys) {
        for (const transcriptPath of removeShadowTranscriptFile(key, { hookOutputDir: outputRoot })) {
          const rel = relative(outputRoot, transcriptPath)
          const sessionDir = rel.startsWith('..') || isAbsolute(rel) ? outputRoot : join(outputRoot, rel.split(sep)[0])
          removeEmptyDirectoriesUpTo(transcriptPath, sessionDir)
        }
        clearCompactionResponseIds(key, { hookOutputDir: outputRoot })
      }
      forgetShadowTranscript(sessionId)
      clearHookTurnOverrides(sessionId)
    }
    if (isSubagentSessionHeader(session?.header)) {
      cleanupSpill()
      return
    }
    if (isNonCodexPresetAgent(agent)) {
      cleanupSpill()
      return
    }
    const cwd = await ensureCwd(agent, undefined)
    const config = configFor(cwd)
    if ((config?.SessionEnd?.length ?? 0) === 0) {
      cleanupSpill()
      return
    }
    const payload = {
      session_id: sessionId,
      transcript_path: await resolveTranscriptPath(ctx, sessionId, {
        ...shadowSnapshotCapture,
        hookOutputDir: options.hookOutputDir,
        cwd,
        model: currentModelFor(agent, model),
        session,
        agent,
      }),
      cwd,
      hook_event_name: 'SessionEnd',
      reason: 'other',
    }
    try {
      await runHookEvent(config, 'SessionEnd', payload, {
        cwd,
        matcherInput: 'other',
        hookOutputDir: options.hookOutputDir,
        session,
        ctx,
        agent,
        hookRuntime,
      })
    } finally {
      cleanupSpill()
    }
    })()
    pendingSessionEndHooks.add(sessionEndTask)
    const settleSessionEnd = () => { pendingSessionEndHooks.delete(sessionEndTask) }
    sessionEndTask.then(settleSessionEnd, settleSessionEnd)
    return sessionEndTask
  })

  // SubagentStart runs before spawn_agent activation via runSubagentStartHook;
  // SubagentStop runs on the serial agent/turn-stopping seam below. The DSH
  // lifecycle events are fire-and-forget, so external subagents fall back to
  // the old subagent/end handler only.
  ctx.on('subagent/end', async (info) => {
    if (info?.local !== false) return
    const agents = ctx.get?.('agents')
    const agent = agents?.get?.(info.id)
    const parentSession = ctx.get?.('sessions')?.get?.(String(info.parentSessionId))
    if (isNonCodexPresetAgent(undefined, parentSession)) return
    const cwd = agent === undefined ? process.cwd() : await ensureCwd(agent, undefined)
    const config = configFor(cwd)
    if ((config?.SubagentStop?.length ?? 0) === 0) return
    const agentType = resolvedAgentTypeFor(agent, {
      agentId: info.id,
      childId: info.id,
      roleName: info.roleName,
      agentRole: info.agentType,
    })
    const parentAgent = agentForSession(ctx, info.parentSessionId)
    const parentPolicy = resolveParentHookPolicy(ctx, parentAgent, parentSession, info.parentSessionId, cwd)
    const parentTranscript = await resolveTranscriptPath(ctx, info.parentSessionId, {
      ...shadowSnapshotCapture,
      hookOutputDir: options.hookOutputDir,
      cwd,
      model: currentModelFor(agent, model),
      session: parentSession,
      ...(parentAgent === undefined ? {} : { agent: parentAgent }),
      isSubagent: isSubagentSessionHeader(parentSession?.header),
      policy: parentPolicy.policy,
      permissionMode: parentPolicy.permissionMode,
    })
    const agentTranscript = await resolveTranscriptPath(ctx, info.id, {
      ...shadowSnapshotCapture,
      hookOutputDir: options.hookOutputDir,
      cwd,
      model: currentModelFor(agent, model),
      session: agent?.session,
      ...(agent === undefined ? {} : { agent }),
      isSubagent: true,
      policy: parentPolicy.policy,
      permissionMode: parentPolicy.permissionMode,
    })
    const rawTurn = currentTurnNumber(agent)
    const payload = subagentStopPayload({
      sessionId: rootSessionId(info.parentSessionId),
      turnId: rawTurn === undefined || rawTurn === null ? undefined : resolveHookTurnId(agent, rawTurn),
      transcriptPath: parentTranscript,
      agentTranscriptPath: agentTranscript,
      workspaceRoots: hooksOptedIntoWorkspaceRoots(config, 'SubagentStop', agentType) ? [cwd] : undefined,
      cwd,
      model: currentModelFor(agent, model),
      permissionMode: parentPolicy.permissionMode,
      stopHookActive: false,
      agentId: String(info.id),
      agentType,
      lastAssistantMessage: contentText(info.lastAssistantMessage) || lastAssistantText(agent),
    })
    await runHookEvent(config, 'SubagentStop', payload, {
      cwd,
      matcherInput: agentType,
      hookOutputDir: options.hookOutputDir,
      session: agent?.session,
      ctx,
      agent,
      hookRuntime,
    })
  })

  const withPendingAsyncHooks = (payload, decision) => {
    if (decision.kind !== 'enter') return decision
    const stateKey = agentStateKey(payload.agent)
    const startContexts = hookRuntime.subagentStartContexts.get(stateKey)
    if (startContexts !== undefined) hookRuntime.subagentStartContexts.delete(stateKey)
    const pending = [...(startContexts ?? []).map((message) => contentText(message.content)), ...hookRuntime.drainAsyncHookResults(stateKey)]
      .filter((text) => typeof text === 'string' && text.length > 0)
    if (pending.length === 0) return decision
    const context = hookContextMessage(pending)
    return context === undefined ? decision : { ...decision, messages: [...decision.messages, context] }
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    if (isNonCodexPresetAgent(payload.agent)) return next()
    const stateKeyForStart = agentStateKey(payload.agent)
    rememberHookSessionOwner(hookRuntime, stateKeyForStart)
    const subagentStartReason = hookRuntime.subagentStartBlocked.get(stateKeyForStart)
    if (subagentStartReason !== undefined) {
      hookRuntime.subagentStartBlocked.delete(stateKeyForStart)
      hookRuntime.subagentStartContexts.delete(stateKeyForStart)
      return { kind: 'reject', reason: subagentStartReason }
    }
    const blockedKey = stateKeyForStart
    if (startBlocked.has(blockedKey)) {
      const reason = startBlocked.get(blockedKey)
      startBlocked.delete(blockedKey)
      return { kind: 'reject', ...(reason !== undefined ? { reason } : {}) }
    }
    const cwd = await ensureCwd(payload.agent, payload.signal)
    const config = configFor(cwd)
    // SessionStart sources queued after creation (compaction/clear/fork) are
    // consumed at the turn boundary before UserPromptSubmit.
    const compactStopReason = takeCompactSessionStartStop(stateKeyForStart)
    if (compactStopReason !== undefined) {
      return { kind: 'reject', reason: compactStopReason }
    }
    const pendingStart = await consumePendingSessionStartSources(payload.agent, { signal: payload.signal })
    if (pendingStart.blockedReason !== undefined) {
      return { kind: 'reject', reason: pendingStart.blockedReason }
    }
    const pendingStartContexts = pendingStart.contexts
    const appendHookContexts = (decision, contexts) => decision.kind === 'enter' && contexts.length > 0
      ? { ...decision, messages: [...decision.messages, ...contexts] }
      : decision
    // Run the remaining pre-step chain first so automatic compaction hooks
    // (PreCompact, PostCompact, SessionStart(compact)) execute before
    // UserPromptSubmit, matching Codex's turn-boundary order.
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const postNextStart = await consumePendingSessionStartSources(payload.agent, { signal: payload.signal })
    if (postNextStart.blockedReason !== undefined) {
      return { kind: 'reject', reason: postNextStart.blockedReason }
    }
    const postNextCompactStop = takeCompactSessionStartStop(stateKeyForStart)
    if (postNextCompactStop !== undefined) {
      return { kind: 'reject', reason: postNextCompactStop }
    }
    const startContexts = [...pendingStartContexts, ...postNextStart.contexts]
    const realUserMessages = (payload.messages ?? []).filter((message) =>
      message?.role === 'user'
      && (message?.source?.kind === undefined || message?.source?.kind === 'user'))
    const realPromptText = realUserMessages
      .flatMap((message) => message.content ?? [])
      .filter((part) => part?.type === 'text')
      .map((part) => part.text)
      .join('\n')
    const isSubagent = isSubagentSessionHeader(payload.agent?.session?.header)
    const subagentPromptText = isSubagent
      ? (payload.messages ?? [])
        .filter((message) => message?.role === 'user' && message?.source?.kind === 'agent-message')
        .map((message) => agentMessagePromptText(message))
        .filter((text) => typeof text === 'string' && text.length > 0)
        .join('\n')
      : ''
    const promptText = realPromptText.trim().length > 0 ? realPromptText : subagentPromptText
    if (promptText.trim().length > 0 && (config?.UserPromptSubmit?.length ?? 0) > 0) {
      const modelName = currentModelFor(payload.agent, model, payload.modelSelection)
      const parentPolicy = isSubagent
        ? resolveSubagentParentHookPolicy(ctx, payload.agent, cwd)
        : undefined
      const permissionMode = isSubagent
        ? parentPolicy.permissionMode
        : hookPermissionMode(ctx, payload.agent, cwd)
      const transcriptPath = await resolveTranscriptPath(ctx, payload.agent?.session?.id ?? payload.agent?.id, {
        ...shadowSnapshotCapture,
        hookOutputDir: options.hookOutputDir,
        cwd,
        model: modelName,
        modelSelection: payload.modelSelection,
        session: payload.agent?.session,
        agent: payload.agent,
        permissionMode,
        ...(isSubagent
          ? { policy: parentPolicy.policy, isSubagent: true }
          : {}),
      })
      const agentSessionId = String(payload.agent?.session?.id ?? payload.agent?.id ?? '')
      const hookPayload = isSubagent
        ? {
            session_id: rootSessionId(agentSessionId),
            turn_id: resolveHookTurnId(payload.agent, payload.turn ?? currentTurnNumber(payload.agent) ?? 1),
            agent_id: agentSessionId,
            agent_type: resolvedAgentTypeFor(payload.agent),
            transcript_path: transcriptPath,
            cwd,
            hook_event_name: 'UserPromptSubmit',
            model: modelName,
            permission_mode: permissionMode,
            prompt: promptText,
          }
        : {
            ...hookBase(
              payload.agent,
              'UserPromptSubmit',
              modelName,
              cwd,
              payload.turn ?? currentTurnNumber(payload.agent),
              {
                permissionMode,
                transcriptPath,
              },
            ),
            prompt: promptText,
          }
      const outcome = await runHookEvent(config, 'UserPromptSubmit', hookPayload, {
        cwd,
        signal: payload.signal,
        hookOutputDir: options.hookOutputDir,
        session: payload.agent?.session,
        ctx,
        agent: payload.agent,
        hookRuntime,
      })
      // Codex's UserPromptSubmit decision:block or continue:false stops the
      // submitted prompt before the turn proceeds.
      if (outcome.decision === 'deny' || outcome.stop) {
        return { kind: 'reject', ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}) }
      }
      const hookContexts = [...startContexts]
      const context = hookContextMessage(outcome.additionalContexts)
      if (context !== undefined) hookContexts.push(context)
      const withContext = appendHookContexts(decision, hookContexts)
      return withPendingAsyncHooks(payload, withContext)
    }
    return withPendingAsyncHooks(payload, appendHookContexts(decision, startContexts))
  })

  ctx.on('tools/pre-execute', async (exec, next) => {
    if (isNonCodexPresetAgent(exec.agent)) return next()
    if (exec.name === 'write_stdin' || exec.name === 'tool_search') return next()
    const cwd = await ensureCwd(exec.agent, exec.signal)
    const config = configFor(cwd)
    const toolName = hookToolName(exec.name)
    const matcherInputs = [toolName, ...(HOOK_TOOL_ALIASES.get(exec.name) ?? [])]
    const sessionId = agentStateKey(exec.agent)
    rememberHookSessionOwner(hookRuntime, sessionId)
    const payloadCwd = hookToolCwd(exec.name, exec.arguments, cwd)
    if ((config?.PreToolUse?.length ?? 0) === 0) {
      rememberPermissionInput(exec.agent, exec.callId, {
        name: exec.name,
        args: exec.arguments ?? {},
        payloadCwd,
        cwd,
      })
      return next()
    }
    const transcriptPath = await resolveTranscriptPath(ctx, exec.agent?.session?.id ?? exec.agent?.id, {
      ...shadowSnapshotCapture,
      hookOutputDir: options.hookOutputDir,
      cwd,
      model: currentModelFor(exec.agent, model),
      session: exec.agent?.session,
      agent: exec.agent,
      permissionMode: hookPermissionMode(ctx, exec.agent, cwd),
      preTool: true,
    })
    const hookPayload = {
      ...hookBase(exec.agent, 'PreToolUse', currentModelFor(exec.agent, model), payloadCwd, currentTurnNumber(exec.agent), {
        permissionMode: hookPermissionMode(ctx, exec.agent, cwd),
        transcriptPath,
      }),
      tool_name: toolName,
      tool_input: hookInputForTool(exec.name, exec.arguments),
      tool_use_id: String(exec.callId),
      ...(hooksOptedIntoWorkspaceRoots(config, 'PreToolUse', matcherInputs) ? { workspace_roots: [cwd] } : {}),
    }
    const outcome = await runHookEvent(config, 'PreToolUse', hookPayload, {
      cwd,
      signal: exec.signal,
      matcherInput: matcherInputs,
      hookOutputDir: options.hookOutputDir,
      session: exec.agent?.session,
      ctx,
      agent: exec.agent,
      hookRuntime,
    })
    const context = hookContextMessage(outcome.additionalContexts, {
      toolUseId: exec.callId,
      placement: 'before-tool-output',
    })
    if (context !== undefined) exec.agent?.inject?.(context)
    if (outcome.decision === 'deny') {
      hookRuntime.consumeHookInputRewrite(exec.callId, sessionId)
      pendingPermissionInputs.delete(permissionInputKey(exec.agent, exec.callId))
      const reason = String(outcome.reason ?? 'blocked by PreToolUse hook').replace(/\.+$/, '')
      const message = toolName === 'Bash' || toolName === 'apply_patch'
        ? `Command blocked by PreToolUse hook: ${reason}`
        : `Tool call blocked by PreToolUse hook: ${reason}. Tool: ${toolName}`
      return { kind: 'deny', reason: message, info: { name: 'HookError', code: 'HOOK_DENIED' } }
    }
    if (outcome.updatedInput !== undefined) {
      try {
        const rewrite = hookInputRewriteFor(exec.name, outcome.updatedInput, exec.arguments)
        hookRuntime.recordHookInputRewrite(exec.callId, rewrite, sessionId)
      } catch (error) {
        pendingPermissionInputs.delete(permissionInputKey(exec.agent, exec.callId))
        return {
          kind: 'deny',
          reason: error?.message ?? String(error),
          info: { name: 'HookError', code: 'HOOK_INVALID_UPDATED_INPUT' },
        }
      }
    }
    let effectiveArgs = exec.arguments ?? {}
    try {
      if (outcome.updatedInput !== undefined) {
        const rewrite = hookInputRewriteFor(exec.name, outcome.updatedInput, exec.arguments)
        effectiveArgs = applyHookInputRewrite(exec.name, exec.arguments ?? {}, rewrite)
      }
    } catch {
      effectiveArgs = exec.arguments ?? {}
    }
    rememberPermissionInput(exec.agent, exec.callId, {
      name: exec.name,
      args: effectiveArgs,
      payloadCwd: hookToolCwd(exec.name, effectiveArgs, cwd),
      cwd,
    })
    return next()
  })

  ctx.on('tools/post-execute', async (exec, result, next) => {
    if (isNonCodexPresetAgent(exec.agent)) return next()
    if (exec.name === 'tool_search') return next()
    if (exec.callId !== undefined) pendingPermissionInputs.delete(permissionInputKey(exec.agent, exec.callId))
    rememberHookSessionOwner(hookRuntime, agentStateKey(exec.agent))
    let effective = exec
    if (exec.name === 'write_stdin') {
      if (result?.isError === true) return next()
      const origin = takeCompletedExecOrigin(exec.arguments?.session_id, agentStateKey(exec.agent))
      if (origin === undefined) return next()
      effective = {
        ...exec,
        name: origin.toolName ?? 'exec_command',
        arguments: origin.arguments ?? {},
        callId: origin.callId ?? exec.callId,
        ...(typeof origin.cwd === 'string' && origin.cwd.length > 0 ? { cwd: origin.cwd } : {}),
      }
      if (effective.callId !== undefined) pendingPermissionInputs.delete(permissionInputKey(exec.agent, effective.callId))
    } else {
      hookRuntime.consumeHookInputRewrite(exec.callId, agentStateKey(exec.agent))
      if (result?.isError === true) return next()
    }
    const cwd = await ensureCwd(exec.agent, exec.signal)
    const config = configFor(cwd)
    if ((config?.PostToolUse?.length ?? 0) === 0) return next()
    const toolName = hookToolName(effective.name)
    const matcherInputs = [toolName, ...(HOOK_TOOL_ALIASES.get(effective.name) ?? [])]
    const payloadCwd = effective.name === 'exec_command'
      ? hookToolCwd(effective.name, effective.arguments, cwd)
      : (typeof effective.cwd === 'string' && effective.cwd.length > 0 ? effective.cwd : cwd)
    const currentPendingToolResult = {
      callId: effective.callId,
      name: effective.name,
      arguments: effective.arguments,
      output: resultText(result),
    }
    let pendingToolResults
    let releaseToolBatch
    if (effective.callId === exec.callId && effective.name === exec.name) {
      try {
        const batch = await toolBatchCoordinator.collectPendingResults(exec, currentPendingToolResult, {
          signal: exec.signal,
        })
        if (Array.isArray(batch?.results) && batch.results.length > 1) pendingToolResults = batch.results
        releaseToolBatch = batch?.release
      } catch {
        // Fall back to the single current result when batch collection fails.
      }
    }
    let transcriptPath
    try {
      transcriptPath = await resolveTranscriptPath(ctx, exec.agent?.session?.id ?? exec.agent?.id, {
        ...shadowSnapshotCapture,
        hookOutputDir: options.hookOutputDir,
        cwd,
        model: currentModelFor(exec.agent, model),
        session: exec.agent?.session,
        agent: exec.agent,
        permissionMode: hookPermissionMode(ctx, exec.agent, cwd),
        pendingToolResult: currentPendingToolResult,
        ...(pendingToolResults === undefined ? {} : { pendingToolResults }),
      })
    } finally {
      try { releaseToolBatch?.() } catch { /* best effort cleanup */ }
    }
    const hookPayload = {
      ...hookBase(exec.agent, 'PostToolUse', currentModelFor(exec.agent, model), payloadCwd, currentTurnNumber(exec.agent), {
        permissionMode: hookPermissionMode(ctx, exec.agent, cwd),
        transcriptPath,
      }),
      tool_name: toolName,
      tool_input: hookInputForTool(effective.name, effective.arguments),
      tool_response: hookToolResponse(effective.name, result),
      tool_use_id: String(effective.callId),
      ...(hooksOptedIntoWorkspaceRoots(config, 'PostToolUse', matcherInputs) ? { workspace_roots: [cwd] } : {}),
    }
    const outcome = await runHookEvent(config, 'PostToolUse', hookPayload, {
      cwd,
      signal: exec.signal,
      matcherInput: matcherInputs,
      hookOutputDir: options.hookOutputDir,
      session: exec.agent?.session,
      ctx,
      agent: exec.agent,
      hookRuntime,
    })
    const context = hookContextMessage(outcome.additionalContexts, {
      toolUseId: effective.callId,
      placement: 'before-tool-output',
    })
    if (outcome.decision === 'deny' || outcome.stop) {
      const feedbackText = await spillHookText(
        String(outcome.reason ?? 'blocked by PostToolUse hook'),
        undefined,
        { threadId: agentStateKey(exec.agent), hookOutputDir: options.hookOutputDir, runtime: hookRuntime },
      )
      return {
        kind: 'block',
        feedback: [{ type: 'text', text: feedbackText }],
        info: { name: 'HookError', code: 'HOOK_BLOCKED' },
        ...(context !== undefined ? { additionalContexts: [context] } : {}),
      }
    }
    const downstream = await next()
    if (context === undefined) return downstream
    if (downstream.kind === 'block') {
      return { ...downstream, additionalContexts: [context, ...(downstream.additionalContexts ?? [])] }
    }
    return { ...downstream, additionalContexts: [context, ...(downstream.additionalContexts ?? [])] }
  })

  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    if (isNonCodexPresetAgent(agent)) return
    const cwd = await ensureCwd(agent, signal)
    const config = configFor(cwd)
    const stateKey = agentStateKey(agent)
    rememberHookSessionOwner(hookRuntime, stateKey)
    const isSubagent = isSubagentSessionHeader(agent?.session?.header)
    const event = isSubagent ? 'SubagentStop' : 'Stop'
    if ((config?.[event]?.length ?? 0) === 0) {
      stopHookActive.set(stateKey, false)
      stopContinuations.delete(stateKey)
      return
    }
    const agentSessionId = String(agent?.session?.id ?? agent?.id ?? '')
    const parentSessionId = agent?.session?.header?.parentSession ?? agent?.session?.parentSession
    const parentSession = isSubagent
      ? ctx.get?.('sessions')?.get?.(String(parentSessionId))
      : undefined
    const parentAgent = isSubagent ? agentForSession(ctx, parentSessionId) : undefined
    const parentPolicy = isSubagent
      ? resolveParentHookPolicy(ctx, parentAgent, parentSession, parentSessionId, cwd)
      : undefined
    const permissionMode = isSubagent
      ? parentPolicy.permissionMode
      : hookPermissionMode(ctx, agent, cwd)
    const transcriptPath = await resolveTranscriptPath(
      ctx,
      isSubagent ? parentSessionId : agentSessionId,
      {
        ...shadowSnapshotCapture,
        hookOutputDir: options.hookOutputDir,
        cwd,
        model: currentModelFor(agent, model),
        session: isSubagent ? parentSession : agent?.session,
        ...(isSubagent
          ? (parentAgent === undefined ? {} : { agent: parentAgent })
          : { agent }),
        isSubagent: isSubagent ? isSubagentSessionHeader(parentSession?.header) : false,
        permissionMode,
        ...(isSubagent ? { policy: parentPolicy.policy } : {}),
      },
    )
    const agentTranscriptPath = isSubagent
      ? await resolveTranscriptPath(ctx, agentSessionId, {
        ...shadowSnapshotCapture,
        hookOutputDir: options.hookOutputDir,
        cwd,
        model: currentModelFor(agent, model),
        session: agent?.session,
        agent,
        isSubagent,
        permissionMode,
        policy: parentPolicy.policy,
      })
      : null
    const subagentAgentType = isSubagent ? resolvedAgentTypeFor(agent) : undefined
    const hookPayload = isSubagent
      ? subagentStopPayload({
          sessionId: rootSessionId(agent?.session?.id),
          turnId: turn === undefined || turn === null ? undefined : resolveHookTurnId(agent, turn),
          transcriptPath,
          agentTranscriptPath,
          workspaceRoots: hooksOptedIntoWorkspaceRoots(config, 'SubagentStop', subagentAgentType) ? [cwd] : undefined,
          cwd,
          model: currentModelFor(agent, model),
          permissionMode,
          stopHookActive: stopHookActive.get(stateKey) === true,
          agentId: agentSessionId,
          agentType: subagentAgentType,
          lastAssistantMessage: lastAssistantText(agent),
        })
      : {
          ...hookBase(agent, 'Stop', currentModelFor(agent, model), cwd, turn, {
            permissionMode,
            transcriptPath,
          }),
          stop_hook_active: stopHookActive.get(stateKey) === true,
          last_assistant_message: lastAssistantText(agent),
          ...(hooksOptedIntoWorkspaceRoots(config, 'Stop') ? { workspace_roots: [cwd] } : {}),
        }
    const outcome = await runHookEvent(config, event, hookPayload, {
      cwd,
      signal,
      hookOutputDir: options.hookOutputDir,
      matcherInput: isSubagent ? subagentAgentType : undefined,
      session: agent?.session,
      ctx,
      agent,
      hookRuntime,
    })
    if (outcome.stop) {
      stopHookActive.set(stateKey, false)
      stopContinuations.delete(stateKey)
      return
    }
    if (outcome.decision === 'deny') {
      stopContinuations.delete(stateKey)
      stopHookActive.set(stateKey, true)
      const fragments = Array.isArray(outcome.continuationFragments) && outcome.continuationFragments.length > 0
        ? outcome.continuationFragments
        : (outcome.reason !== undefined ? [{ prompt: outcome.reason, hookRunId: '' }] : [])
      if (fragments.length > 0) {
        const sourceFragments = fragments.map((fragment) => ({
          prompt: fragment.prompt,
          hookRunId: fragment.hookRunId,
        }))
        agent.steer?.({
          role: 'user',
          source: {
            kind: 'codex-hook-prompt',
            form: 'instructions',
            ...(sourceFragments.length === 1
              ? { prompt: sourceFragments[0].prompt, hookRunId: sourceFragments[0].hookRunId }
              : {}),
            fragments: sourceFragments,
          },
          content: sourceFragments.map((fragment) => ({ type: 'text', text: fragment.prompt })),
          id: randomUUID(),
        })
      }
    } else {
      stopHookActive.set(stateKey, false)
      stopContinuations.delete(stateKey)
    }
  })
}

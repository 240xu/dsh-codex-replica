// Host plugin for the Codex replica preset: registers Codex model-facing
// tools and the Codex world-state context injector in the preset's scope.

import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { dshHomeDir } from './src/account-proxy.js'
import { clearContextStateForSessions, registerContext } from './src/context.js'
import { tokenBudgetFromConfig } from './src/token-budget.js'
import { setTokenBudgetRuntimeConfig, setTokenBudgetRuntimeRawConfig } from './src/token-budget-runtime.js'
import { registerTools, webRouteProvider } from './src/tools.js'
import { resolveMode } from './src/modes.js'
import { registerCodexCommands } from './src/commands.js'
import { registerHooks } from './src/hooks.js'
import { installFilteredToolRoot } from './src/tool-root.js'
import { appendPluginGuidanceToVariables } from './src/plugin-guidance.js'
import { createMcpResourceToolOverrides } from './src/mcp-runtime.js'
import { getHostMcpBridge } from './src/mcp-host-bridge.js'
import { clearMcpSessionInstructions, mcpStateKeysForContext, replaceMcpServerInstructions } from './src/mcp-state.js'
import {
  clearSubagentPathsForRoot,
  clearSubagentPathsForSessions,
  subagentPathAliasesForSessions,
} from './src/subagent-paths.js'
import { clearCompactionStateForSessions } from './src/compaction-state.js'
import { clearForkHistoryForSessions } from './src/fork-history.js'
import { forgetSpawnedAgentSettings, restoreSpawnedAgentSettings } from './src/multi-agent-runtime.js'
import { clearGoalStateForSessions } from './src/goal-state.js'
import { clearCodeModeNotifySession } from './src/code-mode-notify.js'
import { getPresetTransportConfig, setPresetTransportConfig } from './src/preset-config.js'
import { ensureCodexSystemSkills } from './src/system-skills.js'
import * as imageGenerationModule from './src/image-generation.js'
import { imageGenerationEligibleForAgent } from './src/image-generation.js'
const refreshImageGenerationAccountPlan = typeof imageGenerationModule.refreshImageGenerationAccountPlan === 'function'
  ? imageGenerationModule.refreshImageGenerationAccountPlan
  : async () => undefined

export const name = 'dsh-codex-replica'
export const inject = ['tools', 'workingDirectory']

const hostMcpBridgePreload = getHostMcpBridge()
// Cordis 4.3.1+ treats function-plugin return values as effects and rejects
// a Promise resolving to a plain object with TypeError('Invalid effect');
// keep preload failures from becoming unhandled rejections.
hostMcpBridgePreload?.catch?.(() => undefined)

export function resetAgentState(state, agentId, sessionId = undefined) {
  const keys = []
  for (const id of [agentId, sessionId]) {
    if (id === undefined || id === null) continue
    const key = String(id)
    if (key.length > 0 && !keys.includes(key)) keys.push(key)
  }
  for (const key of keys) {
    state.startInjected?.delete(key)
    state.modes?.delete(key)
    state.lastModes?.delete(key)
    state.fingerprints?.delete(key)
    state.snapshots?.delete(key)
    state.modelSnapshots?.delete(key)
    state.persistentModes?.delete(key)
    if (state.goalObjectives !== undefined) {
      for (const objectiveKey of [...state.goalObjectives.keys()]) {
        if (objectiveKey.startsWith(`${key}:`)) state.goalObjectives.delete(objectiveKey)
      }
    }
    if (state.goalBudgetNotices !== undefined) {
      for (const noticeKey of [...state.goalBudgetNotices]) {
        if (typeof noticeKey === 'string' && noticeKey.startsWith(`${key}:`)) state.goalBudgetNotices.delete(noticeKey)
      }
    }
  }
}

const MAX_SESSION_DELETION_IDS = 4096
const MAX_DELETION_ID_LENGTH = 1024
const MAX_SIDECAR_JSON_BYTES = 64 * 1024
// subagent-proxy.js caps the writer at 4096 assignments and 1024 roots without
// a byte cap; durable cleanup must be able to read a full writer-shaped sidecar.
const MAX_SUBAGENT_PROXY_JSON_BYTES = 4 * 1024 * 1024
const MAX_FORK_ALIAS_SCAN = 4096
const FORK_STORE_FILE_PATTERN = /^[0-9a-f]{64}\.json$/
const SIDECAR_LOCK_WAIT_MS = 300
const SIDECAR_LOCK_STALE_MS = 5000
const SIDECAR_LOCK_READ_LIMIT = 4096
const SIDECAR_LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4))

function normalizeDeletionIds(ids) {
  const wanted = []
  const seen = new Set()
  for (const raw of Array.isArray(ids) ? ids : [ids]) {
    if (typeof raw !== 'string') continue
    if (raw.length === 0 || raw.length > MAX_DELETION_ID_LENGTH || seen.has(raw)) continue
    seen.add(raw)
    wanted.push(raw)
    if (wanted.length >= MAX_SESSION_DELETION_IDS) break
  }
  return wanted
}

function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

function regularFileInfo(file, maxBytes = MAX_SIDECAR_JSON_BYTES) {
  try {
    const info = lstatSync(file)
    if (info.isSymbolicLink() || !info.isFile() || info.size > maxBytes) return undefined
    return info
  } catch {
    return undefined
  }
}

function readSidecarJson(file, maxBytes = MAX_SIDECAR_JSON_BYTES) {
  if (regularFileInfo(file, maxBytes) === undefined) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function removeSidecarFile(file) {
  try {
    const info = lstatSync(file)
    if (info.isDirectory()) return
    // Unlink removes a symlink itself, never its target.
    unlinkSync(file)
  } catch {
    // Missing or concurrently removed sidecars are already clean.
  }
}

function clearDeletedCompactionFingerprints(ids) {
  const directory = join(dshHomeDir(process.env), 'state', 'codex-replica-compaction', 'fingerprints')
  for (const id of ids) {
    const file = join(directory, `${sha256Hex(id)}.json`)
    const record = readSidecarJson(file)
    if (record === null || typeof record !== 'object' || Array.isArray(record)) continue
    if (record.sessionId !== id) continue
    removeSidecarFile(file)
  }
}

function childForkDirectory(name) {
  return join(dshHomeDir(process.env), 'state', 'codex-replica', 'child-forks', name)
}

function readChildForkAliasRecords() {
  let entries
  try {
    entries = readdirSync(childForkDirectory('aliases'), { withFileTypes: true })
  } catch {
    return []
  }
  const records = []
  for (const entry of entries) {
    if (records.length >= MAX_FORK_ALIAS_SCAN) break
    if (!entry.isFile() || !FORK_STORE_FILE_PATTERN.test(entry.name)) continue
    const path = join(childForkDirectory('aliases'), entry.name)
    const record = readSidecarJson(path)
    if (record === null || typeof record !== 'object' || Array.isArray(record)) continue
    if (typeof record.alias !== 'string' || record.alias.length === 0) continue
    if (typeof record.childId !== 'string' || record.childId.length === 0) continue
    records.push({ path, alias: record.alias, childId: record.childId })
  }
  return records
}

function childForkAliasTargetsForSessions(ids) {
  const wanted = new Set(ids)
  const targets = []
  for (const record of readChildForkAliasRecords()) {
    if (wanted.has(record.alias) && !wanted.has(record.childId) && !targets.includes(record.childId)) {
      targets.push(record.childId)
    }
  }
  return targets
}

function clearDeletedChildForkFiles(ids) {
  const records = readChildForkAliasRecords()
  const targets = new Set(ids)
  let changed = true
  while (changed) {
    changed = false
    for (const record of records) {
      if (!targets.has(record.alias) || targets.has(record.childId)) continue
      targets.add(record.childId)
      changed = true
    }
  }
  for (const record of records) {
    if (targets.has(record.alias) || targets.has(record.childId)) removeSidecarFile(record.path)
  }
  for (const id of targets) {
    removeSidecarFile(join(childForkDirectory('snapshots'), `${sha256Hex(id)}.json`))
    removeSidecarFile(join(childForkDirectory('aliases'), `${sha256Hex(id)}.json`))
  }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function readSidecarLockPrefix(lock) {
  let fd
  try {
    fd = openSync(lock, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | (fsConstants.O_NOFOLLOW ?? 0))
    const info = fstatSync(fd)
    if (!info.isFile()) return undefined
    const buffer = Buffer.allocUnsafe(SIDECAR_LOCK_READ_LIMIT)
    let total = 0
    while (total < SIDECAR_LOCK_READ_LIMIT) {
      const count = readSync(fd, buffer, total, SIDECAR_LOCK_READ_LIMIT - total, total)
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

function sidecarLockPid(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  try {
    const parsed = JSON.parse(raw)
    if (Number.isInteger(parsed) && parsed > 0) return parsed
    if (Number.isInteger(parsed?.pid) && parsed.pid > 0) return parsed.pid
  } catch {
    const match = /"pid"\s*:\s*"?(\d+)"?/.exec(raw) ?? /^\s*(\d+)\s*$/.exec(raw)
    if (match !== null) {
      const value = Number(match[1])
      if (Number.isInteger(value) && value > 0) return value
    }
  }
  return undefined
}

function inspectStaleSidecarLock(lock) {
  let info
  try {
    info = lstatSync(lock)
  } catch (error) {
    return { status: error?.code === 'ENOENT' ? 'missing' : 'unsafe' }
  }
  if (info.isSymbolicLink() || !info.isFile()) return { status: 'unsafe' }
  if (Date.now() - info.mtimeMs <= SIDECAR_LOCK_STALE_MS) return { status: 'fresh' }
  const pid = sidecarLockPid(readSidecarLockPrefix(lock))
  if (pid !== undefined && processAlive(pid)) return { status: 'alive' }
  return { status: 'stale', info }
}

function tryRemoveStaleSidecarLock(lock) {
  const guard = `${lock}.steal`
  let guardFd
  try {
    guardFd = openSync(guard, 'wx', 0o600)
    try {
      writeSync(guardFd, JSON.stringify({ token: randomUUID(), pid: process.pid, createdAt: Date.now() }), null, 'utf8')
    } catch {
      // The guard file's existence and mtime are what serialize stealers.
    }
  } catch (error) {
    if (error?.code === 'EEXIST') {
      try {
        if (Date.now() - statSync(guard).mtimeMs > SIDECAR_LOCK_STALE_MS) {
          const staleGuard = `${guard}.stale.${process.pid}.${randomUUID()}`
          try {
            renameSync(guard, staleGuard)
            unlinkSync(staleGuard)
          } catch {
            // Another waiter cleaned the stale guard.
          }
        }
      } catch {
        // Guard disappeared.
      }
    }
    return false
  }
  let guardInfo
  try { guardInfo = fstatSync(guardFd) } catch { /* ignore */ }
  try {
    const first = inspectStaleSidecarLock(lock)
    if (first.status === 'missing') return true
    if (first.status !== 'stale') return false
    // Re-inspect under the guard immediately before the rename so a lock
    // released and re-created after the first inspection is never stolen.
    const second = inspectStaleSidecarLock(lock)
    if (second.status === 'missing') return true
    if (second.status !== 'stale') return false
    if (second.info.dev !== first.info.dev || second.info.ino !== first.info.ino
      || second.info.mtimeMs !== first.info.mtimeMs) return false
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
    try {
      const current = lstatSync(guard)
      if (guardInfo === undefined || (current.dev === guardInfo.dev && current.ino === guardInfo.ino)) unlinkSync(guard)
    } catch {
      // Guard already replaced or removed.
    }
  }
}

function acquireSidecarLock(file) {
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  } catch {
    return null
  }
  const lock = `${file}.lock`
  const deadline = Date.now() + SIDECAR_LOCK_WAIT_MS
  const payload = JSON.stringify({ token: randomUUID(), pid: process.pid, createdAt: Date.now() })
  while (true) {
    let fd
    try {
      fd = openSync(lock, 'wx', 0o600)
    } catch (error) {
      if (error?.code !== 'EEXIST') return null
      if (tryRemoveStaleSidecarLock(lock)) continue
      if (Date.now() >= deadline) return null
      Atomics.wait(SIDECAR_LOCK_SLEEP, 0, 0, 5)
      continue
    }
    let info
    try {
      info = fstatSync(fd)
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
        if (current.ino !== info.ino || current.dev !== info.dev) return
        if (readSidecarLockPrefix(lock) !== payload) return
        unlinkSync(lock)
      } catch {
        // Lock already replaced or removed.
      }
    }
  }
}

function clearDeletedSubagentProxyAssignments(ids) {
  const file = join(dshHomeDir(process.env), 'state', 'codex-replica', 'subagent-proxies.json')
  if (regularFileInfo(file, MAX_SUBAGENT_PROXY_JSON_BYTES) === undefined) return false
  const wanted = new Set(ids)
  const release = acquireSidecarLock(file)
  if (release === null) return false
  try {
    const parsed = readSidecarJson(file, MAX_SUBAGENT_PROXY_JSON_BYTES)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.version !== 1) return false
    const assignments = parsed.assignments
    const nextByRoot = parsed.nextByRoot
    if (assignments === null || typeof assignments !== 'object' || Array.isArray(assignments)) return false
    if (nextByRoot === null || typeof nextByRoot !== 'object' || Array.isArray(nextByRoot)) return false
    let changed = false
    const nextAssignments = {}
    for (const [key, value] of Object.entries(assignments)) {
      if (wanted.has(key)) {
        changed = true
        continue
      }
      nextAssignments[key] = value
    }
    const nextRoots = {}
    for (const [key, value] of Object.entries(nextByRoot)) {
      if (wanted.has(key)) {
        changed = true
        continue
      }
      nextRoots[key] = value
    }
    if (!changed) return false
    const temp = `${file}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
    try {
      writeFileSync(temp, JSON.stringify({
        ...parsed,
        nextByRoot: nextRoots,
        assignments: nextAssignments,
      }), { encoding: 'utf8', mode: 0o600 })
      renameSync(temp, file)
      return true
    } catch {
      try { unlinkSync(temp) } catch { /* ignore */ }
      return false
    }
  } finally {
    release()
  }
}

/**
 * Purge process-local and durable plugin state for sessions the host confirmed
 * permanently deleted. Every step is best-effort and isolated so a single
 * unreadable sidecar never blocks the remaining cleanup or host dispatch.
 */
function cleanupDeletedSessionState(sessionIds, state, lastImagePlanRefresh) {
  const initial = normalizeDeletionIds(sessionIds)
  if (initial.length === 0) return
  const expanded = new Set(initial)
  const add = (raw) => {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_DELETION_ID_LENGTH) return false
    if (expanded.has(raw) || expanded.size >= MAX_SESSION_DELETION_IDS) return false
    expanded.add(raw)
    return true
  }
  try {
    for (const alias of subagentPathAliasesForSessions(initial)) add(alias)
  } catch {
    // Path alias expansion is best effort.
  }
  for (let pass = 0; pass < 2; pass++) {
    try {
      for (const target of childForkAliasTargetsForSessions([...expanded])) add(target)
    } catch {
      // Fork alias expansion is best effort.
    }
  }
  const ids = [...expanded]
  for (const id of ids) {
    try {
      resetAgentState(state, id)
    } catch {
      // Best effort.
    }
    lastImagePlanRefresh?.delete?.(id)
  }
  const steps = [
    () => clearContextStateForSessions(ids),
    () => clearCompactionStateForSessions(ids),
    () => clearGoalStateForSessions(ids),
    () => clearCodeModeNotifySession(ids),
    () => clearMcpSessionInstructions(ids),
    () => clearSubagentPathsForSessions(ids),
    () => forgetSpawnedAgentSettings(ids),
    () => clearDeletedCompactionFingerprints(ids),
    () => clearDeletedChildForkFiles(ids),
    () => clearForkHistoryForSessions(ids),
    () => clearDeletedSubagentProxyAssignments(ids),
  ]
  for (const step of steps) {
    try {
      step()
    } catch {
      // Each cleanup step is independent and best effort.
    }
  }
}

export async function apply(ctx, config = {}) {
  // Host-level carrier row for the bundle's client settings page; it shares
  // the package manifest (and therefore dsh.client) without registering tools.
  if (config?.uiOnly === true) return
  const hooksEnabled = config.hooks !== false && config.hooksEnabled !== false
  const hooksTrustProject = config.hooksTrustProject === true
  const hooksBypassTrust = config.hooksBypassTrust === true
  // Start resolving/patching the host MCP SDK immediately (Ajv compile
  // fallback must be in place before later mcp-client rows sync tools).
  const hostMcpBridgeReady = hostMcpBridgePreload
  // Match official Codex startup: materialize bundled system skills in
  // CODEX_HOME before skills discovery/instructions can run.
  try {
    ensureCodexSystemSkills({ codexHome: config.codexHome })
  } catch {
    // Best effort: system skill installation must never break plugin startup.
  }
  setPresetTransportConfig({
    mcpTools: config.mcpTools,
    extraTools: config.extraTools,
    includeDshSkills: config.includeDshSkills,
    hostSkillsRead: config.hostSkillsRead ?? config.features?.host_skills_read,
    pathlessHostSkills: config.pathlessHostSkills ?? config.features?.pathless_host_skills,
    updatePlanEnabled: config.enableUpdatePlan === true,
    codeModeAllToolsSchema: config.codeModeAllToolsSchema ?? config.features?.code_mode_all_tools_schema,
    indirectDescriptionPrefixes: config.indirectDescriptionPrefixes ?? config.indirect_description_prefixes,
    functionsNamespaceFunctionPrefixes: config.functionsNamespaceFunctionPrefixes ?? config.functions_namespace_functions_description_prefixes,
    namespaceDescriptions: config.namespaceDescriptions ?? config.namespace_descriptions,
    reviewModel: config.reviewModel ?? config.review_model,
    environmentTimezone: config.environmentTimezone ?? config.environment_timezone,
    hooksEnabled,
    hookModel: config.hookModel,
    hooksTrustProject,
    hooksBypassTrust,
    hookStates: config.hookStates,
    hookOutputDir: config.hookOutputDir,
    codexProfile: config.codexProfile,
    codexHome: config.codexHome,
    modelCatalogJson: config.modelCatalogJson,
    env: config.env,
    sessionFlagsToml: config.sessionFlagsToml,
    requirementsLayers: config.requirementsLayers,
    requirementsPath: config.requirementsPath,
  })
  const tokenBudget = tokenBudgetFromConfig(config)
  setTokenBudgetRuntimeConfig(tokenBudget)
  setTokenBudgetRuntimeRawConfig(config)
  const state = {
    startInjected: new Set(),
    modes: new Map(),
    lastModes: new Map(),
    fingerprints: new Map(),
    snapshots: new Map(),
    modelSnapshots: new Map(),
    persistentModes: new Map(),
    goalObjectives: new Map(),
  }
  // Codex mode needs a dynamic tool predicate (fixed Codex tools plus MCP
  // tools and opted-in plugin tools). Install the preset root before
  // registering tools; DSH passes the scope-resolved registrations through
  // include() and our root filters lookups without hiding MCP tools.
  // Web tools follow the selected provider's per-route readiness
  // (`web.fetchReady` / `web.searchReady`), like host `dsh-tool-web`. Those
  // checks are asynchronous while `admits()` is synchronous, so cache the
  // last known answer per (kind, provider), fail closed while a check is
  // pending, and refresh on the same lifecycle events the host uses.
  const webReadiness = new Map()
  const webReadinessPending = new Map()
  const webReadinessKeys = new Map()
  const lastImagePlanRefresh = new Map()
  let webReadinessGeneration = 0
  const providerForScope = (scope) => webRouteProvider(scope)
  const webReadinessKey = (kind, provider) => {
    const key = `${kind}\u0000${provider ?? ''}`
    if (!webReadinessKeys.has(key)) webReadinessKeys.set(key, { kind, provider })
    return key
  }
  const checkWebReadiness = (kind, provider, force = false) => {
    const web = ctx.get?.('web')
    const fn = kind === 'fetch' ? web?.fetchReady : web?.searchReady
    if (typeof fn !== 'function') return undefined
    const key = webReadinessKey(kind, provider)
    if (force && !webReadinessPending.has(key)) {
      webReadiness.delete(key)
    }
    if (webReadiness.has(key)) return webReadiness.get(key)
    if (!webReadinessPending.has(key)) {
      const generation = webReadinessGeneration
      let value
      try {
        value = fn.call(web, provider)
      } catch {
        webReadiness.set(key, false)
        return false
      }
      if (value !== null && typeof value === 'object' && typeof value.then === 'function') {
        const pending = Promise.resolve(value).then((ready) => {
          if (webReadinessGeneration === generation) {
            webReadiness.set(key, ready !== false)
          }
          return ready !== false
        }, () => {
          if (webReadinessGeneration === generation) {
            webReadiness.set(key, false)
          }
          return false
        }).finally(() => {
          if (webReadinessPending.get(key) === pending) webReadinessPending.delete(key)
        })
        webReadinessPending.set(key, pending)
        return false
      }
      const ready = value !== false
      webReadiness.set(key, ready)
      return ready
    }
    return false
  }
  const refreshAgentImagePlan = (agent, force = false) => {
    if (providerForScope(agent) === undefined) return
    const key = String(agent?.session?.id ?? agent?.id ?? '')
    if (!force && key.length > 0) {
      const previous = lastImagePlanRefresh.get(key)
      if (previous !== undefined && Date.now() - previous < 30_000) return
    }
    if (key.length > 0) lastImagePlanRefresh.set(key, Date.now())
    try {
      Promise.resolve(refreshImageGenerationAccountPlan(ctx, agent, config)).catch(() => {})
    } catch {
      // Best effort: a missing credentials service leaves admission unchanged.
    }
  }
  if (typeof ctx.on === 'function') {
    const refreshAgent = (agent, force = false) => {
      const provider = providerForScope(agent)
      checkWebReadiness('fetch', provider, force)
      checkWebReadiness('search', provider, force)
    }
    ctx.on('agent/created', ({ agent, source }) => {
      const header = agent?.session?.header
      const resumedOrChild = source === 'resume'
        || header?.origin === 'subagent'
        || (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0)
        || header?.parentSession !== undefined
      // Root teardown keeps descendant role settings on disk but clears them
      // from memory (bounded); cold-resuming a child in the same process must
      // rehydrate them before the resumed agent's first pre-step/lookup.
      if (resumedOrChild) {
        restoreSpawnedAgentSettings([agent?.session?.id, agent?.id, header?.id])
      }
      refreshAgent(agent, true)
      refreshAgentImagePlan(agent, true)
    })
    ctx.on('session/event', (session, event) => {
      if (event?.type !== 'model/selection' && event?.type !== 'request/header' && event?.type !== 'agent-preset/selected') return
      const agent = ctx.get?.('agents')?.get?.(session?.id)
      if (agent === undefined) return
      refreshAgent(agent, event.type === 'agent-preset/selected')
      if (event.type === 'model/selection' || event.type === 'agent-preset/selected') {
        refreshAgentImagePlan(agent, true)
      }
    })
    const invalidateWebReadiness = () => {
      webReadinessGeneration += 1
      webReadiness.clear()
      webReadinessPending.clear()
      for (const entry of webReadinessKeys.values()) checkWebReadiness(entry.kind, entry.provider)
      const agents = ctx.get?.('agents')?.list?.()
      if (Array.isArray(agents)) for (const agent of agents) refreshAgent(agent)
    }
    ctx.on('web/providers-changed', invalidateWebReadiness)
    ctx.on('credentials/reference-updated', invalidateWebReadiness)
    ctx.on('credentials/record-updated', invalidateWebReadiness)
  }
  const overrides = new Map()
  if (typeof ctx.tools?.setRoot === 'function') {
    const disposeRoot = installFilteredToolRoot(ctx, {
      extraTools: config.extraTools,
      mcpTools: config.mcpTools,
      admitTool: (name, scope, admission = {}) => {
        if (name === 'image_gen__imagegen') {
          refreshAgentImagePlan(scope, false)
          return imageGenerationEligibleForAgent({ agent: scope, config })
        }
        if (name === 'web_fetch') {
          if (admission?.explicit === true) return true
          if (config.webFetch === false || config.features?.web_fetch === false) return false
          const ready = checkWebReadiness('fetch', providerForScope(scope))
          if (ready !== undefined) return ready
          try {
            const providers = ctx.get?.('web')?.listProviders?.()?.fetch
            return Array.isArray(providers) && providers.length > 0
          } catch {
            return false
          }
        }
        if (name === 'web_search') {
          if (admission?.explicit === true) return true
          if (config.webSearch === false || config.features?.web_search === false) return false
          const ready = checkWebReadiness('search', providerForScope(scope))
          return ready === undefined ? true : ready
        }
        return true
      },
      overrides,
      hostContext: ctx,
    })
    ctx.effect(() => disposeRoot, 'codex-replica tool root')
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['mcpResources'], (resourceCtx) => {
      const resourceOverrides = createMcpResourceToolOverrides(resourceCtx.mcpResources)
      for (const [name, definition] of resourceOverrides) overrides.set(name, definition)
      return () => {
        for (const name of resourceOverrides.keys()) {
          if (overrides.get(name) === resourceOverrides.get(name)) overrides.delete(name)
        }
      }
    })
  }
  if (typeof ctx.on === 'function') {
    // DSH publishes literal MCP server instructions as `mcp:<server>` system
    // prompt sections; Codex uses the same text as the MCP namespace
    // description. Capture them before the complete Codex persona replaces the
    // presentation sections.
    ctx.on('system-prompt/assemble', async (assembly, _context, next) => {
      const current = Object.create(null)
      for (const section of assembly?.sections ?? []) {
        const name = section?.name
        if (typeof name !== 'string' || !name.startsWith('mcp:')) continue
        if (section?.retire === true) continue
        const server = name.slice('mcp:'.length)
        if (server.length === 0 || server.endsWith(':tools')) continue
        let text = String(section.text ?? '')
        if (text.startsWith('### On-demand tools from MCP server ')) continue
        const prefix = `### MCP server: ${server}\n\n`
        if (text.startsWith(prefix)) text = text.slice(prefix.length)
        current[server] = text
      }
      replaceMcpServerInstructions(current, mcpStateKeysForContext(_context))
      const transformed = await next()
      const header = _context?.agent?.session?.header
      const subagent = header?.origin === 'subagent'
        || (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0)
      const effectiveMcpTools = getPresetTransportConfig()?.mcpTools ?? config.mcpTools
      return appendPluginGuidanceToVariables(assembly, transformed, { subagent, mcpTools: effectiveMcpTools })
    })
  }
  const hostSkillsRead = config.hostSkillsRead ?? config.features?.host_skills_read
  const pathlessHostSkills = config.pathlessHostSkills ?? config.features?.pathless_host_skills
  const disposeTools = registerTools(ctx, {
    ...config,
    ...(hostSkillsRead === undefined ? {} : { hostSkillsRead: hostSkillsRead === true }),
    ...(pathlessHostSkills === undefined ? {} : { pathlessHostSkills: pathlessHostSkills === true }),
    modeOf: (agent) => resolveMode(agent, state),
  })
  ctx.effect(() => disposeTools, 'codex-replica tools')
  if (hooksEnabled) {
    registerHooks(ctx, {
      model: config.hookModel,
      trustProject: hooksTrustProject,
      bypassHookTrust: hooksBypassTrust,
      hookStates: config.hookStates,
      hookOutputDir: config.hookOutputDir,
      codexProfile: config.codexProfile,
      codexHome: config.codexHome,
      sessionFlagsToml: config.sessionFlagsToml,
      requirementsLayers: config.requirementsLayers,
      requirementsPath: config.requirementsPath,
      hooksEnvMode: config.hooksEnvMode,
    })
  }
  registerContext(ctx, state, {
    updatePlanEnabled: config.enableUpdatePlan === true,
    includeDshSkills: config.includeDshSkills !== false,
    rawConfig: config,
    codexHome: config.codexHome,
    hookOptions: {
      enabled: hooksEnabled,
      trustProject: hooksTrustProject,
      bypassHookTrust: hooksBypassTrust,
      hookStates: config.hookStates,
      hookOutputDir: config.hookOutputDir,
      codexProfile: config.codexProfile,
      codexHome: config.codexHome,
      modelCatalogJson: config.modelCatalogJson,
      env: config.env,
      rawConfig: config,
      sessionFlagsToml: config.sessionFlagsToml,
      requirementsLayers: config.requirementsLayers,
      requirementsPath: config.requirementsPath,
    },
  })
  if (typeof ctx.on === 'function') {
    ctx.on('agent/disposed', ({ agent }) => {
      const id = agent?.id ?? agent?.session?.id
      if (id !== undefined) {
        const sessionId = agent?.session?.id
        const disposedIds = [id]
        if (sessionId !== undefined && sessionId !== null && String(sessionId) !== String(id)) {
          disposedIds.push(sessionId)
        }
        resetAgentState(state, id, sessionId)
        for (const disposedId of disposedIds) lastImagePlanRefresh.delete(String(disposedId))
        clearContextStateForSessions(disposedIds)
        clearCompactionStateForSessions(disposedIds)
        // DSH disposes settled child Agents immediately, but a Codex child can
        // still be followed up, explicitly resumed, or cold-resumed. Keep its
        // role settings (memory + durable sidecar) for those paths; only
        // root-like agents release settings on disposal.
        const header = agent?.session?.header
        const continuableChild = header?.origin === 'subagent'
          || (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0)
          || header?.parentSession !== undefined
        // Root teardown clears descendant role settings from memory (bounded)
        // while retaining the durable entries so a cold resume can restore
        // them; exact root settings are removed from disk as well.
        if (!continuableChild) forgetSpawnedAgentSettings(disposedIds, { keepDescendantDisk: true })
        clearGoalStateForSessions(disposedIds)
        clearCodeModeNotifySession(disposedIds)
        try {
          clearMcpSessionInstructions(mcpStateKeysForContext({ agent }))
        } catch {
          // MCP state cleanup is best effort.
        }
        // Only drop the tree's /root/... path registry when its root goes
        // away. DSH also disposes settled child Agents, and clearing paths on
        // that event makes FINAL_ANSWER fall back to the raw child session id.
        if (header?.parentSession === undefined && header?.origin !== 'subagent') {
          // Keep the durable mapping for a later cold resume of the same root
          // session (the transport resolves replayed V2 sender paths from it).
          const sessionId = agent?.session?.id
          clearSubagentPathsForRoot(id, { persist: false })
          if (sessionId !== undefined && sessionId !== id) {
            clearSubagentPathsForRoot(sessionId, { persist: false })
          }
        }
      }
    })
    // DSH 0.4.x workspace registry announces members confirmed gone from
    // session persistence and the registry. This is the only host signal that
    // proves permanent deletion; older hosts (0.3.0-rc.3) never dispatch it,
    // which leaves durable cleanup best-effort until TTL/capacity pruning.
    ctx.on('workspace/session-deleted', (payload) => {
      try {
        cleanupDeletedSessionState(payload?.sessionIds, state, lastImagePlanRefresh)
      } catch {
        // Session-deletion cleanup must never reject host event dispatch.
      }
    })
  }
  // `commands` is an optional service; use the dependency-scoped child so the
  // preset still loads when a composition has no command registry.
  const commandOptions = {
    resolveCwd: async (agent, signal) => {
      try {
        const cwd = await ctx.workingDirectory?.ensure?.(agent, signal)
        if (typeof cwd === 'string' && cwd.length > 0) return cwd
      } catch {
        // Fall back to the durable session header cwd.
      }
      const headerCwd = agent?.session?.header?.cwd
      return typeof headerCwd === 'string' && headerCwd.length > 0 ? headerCwd : undefined
    },
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['commands'], (commandCtx) => {
      registerCodexCommands(commandCtx, state, commandOptions)
    })
  } else {
    registerCodexCommands(ctx, state, commandOptions)
  }
  // Cordis 4.3.1+ validates function-plugin return values as effects. Await
  // the MCP bridge preload (patching must finish before later mcp-client rows
  // sync tools) and resolve to undefined, never to the bridge state object
  // (which fails the fiber with TypeError('Invalid effect')). Preload
  // failures are non-fatal: the plugin still loads without the MCP patches.
  try {
    await hostMcpBridgeReady
  } catch {
    // Host MCP bridge preload is best effort.
  }
}

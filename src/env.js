// Child-process environment scrubbing shared by exec sessions and hooks.
// Mirrors DSH's subprocess hygiene: credentials and harness-internal variables
// from the parent process are never inherited by tool or hook children.

const SENSITIVE = /KEY|PASSWORD|SECRET|TOKEN/i
// Codex replica pinned version injected as CODEX_VERSION.
const CODEX_VERSION = '0.179.0'
// Codex filters these harness-internal names from every hook child env
// (`codex_protocol::shell_environment::is_non_inheritable_env_var`).
const OFFICIAL_NON_INHERITABLE_ENV_VARS = new Set([
  'CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN',
])

export function isOfficialNonInheritableEnvVar(name) {
  return OFFICIAL_NON_INHERITABLE_ENV_VARS.has(String(name).toUpperCase())
}

// Codex's unified_exec UNIFIED_EXEC_ENV defaults (v0.179.0). These are
// inserted after the inherited environment so host values never leak through.
export const UNIFIED_EXEC_ENV = Object.freeze({
  NO_COLOR: '1',
  TERM: 'dumb',
  LANG: 'C.UTF-8',
  LC_CTYPE: 'C.UTF-8',
  LC_ALL: 'C.UTF-8',
  COLORTERM: '',
  PAGER: 'cat',
  GIT_PAGER: 'cat',
  GH_PAGER: 'cat',
  CODEX_CI: '1',
})

// Runtime-owned unified exec variables must be recomputed per invocation or
// removed when absent, never inherited from a parent Codex/DSH process.
const RUNTIME_OWNED_KEYS = Object.freeze([
  'CODEX_THREAD_ID',
  'CODEX_SESSION_ID',
  'CODEX_TOOL_CALL_ID',
  'CODEX_VERSION',
  'CODEX_PERMISSION_PROFILE',
  'CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS',
  'CODEX_SANDBOX_NETWORK_DISABLED',
])

export function scrubbedChildEnv(extra = {}) {
  const env = {}
  for (const [key, value] of Object.entries({ ...process.env, ...extra })) {
    if (SENSITIVE.test(key) || key.toUpperCase().startsWith('DSH_')) continue
    env[key] = value
  }
  return env
}

/**
 * Build the environment for a hook child process.
 *
 * `mode: 'scrubbed'` (default) keeps DSH's credential/DSH_* hygiene while
 * replaying the session-start snapshot and official non-inheritable filtering.
 * `mode: 'official'` replays the snapshot exactly like Codex (all credentials
 * and DSH_* variables included; only official non-inheritable names are
 * filtered). Callers must opt into `'official'` explicitly.
 */
export function hookChildEnv({ snapshot, mode = 'scrubbed', extra = {} } = {}) {
  const source = snapshot !== null && snapshot !== undefined && typeof snapshot === 'object'
    ? snapshot
    : process.env
  const env = {}
  const official = mode === 'official'
  for (const [key, value] of Object.entries({ ...source, ...extra })) {
    if (value === undefined) continue
    if (isOfficialNonInheritableEnvVar(key)) continue
    if (!official && (SENSITIVE.test(key) || key.toUpperCase().startsWith('DSH_'))) continue
    env[key] = value
  }
  return env
}

/**
 * Build the child environment for unified exec commands, mirroring Codex
 * v0.179.0's exec_env + UNIFIED_EXEC_ENV behavior while retaining DSH's
 * credential scrubbing.
 *
 * DSH has no separate thread id; callers map CODEX_THREAD_ID to the session
 * id unless an explicit threadId is supplied. A named active permission
 * profile may be supplied via `permissionProfile` (string or `{ id }`), but
 * the managed sandbox presets used here have no official named profile, so
 * the variable is unset by default.
 */
export function unifiedExecChildEnv({
  sessionId,
  threadId = sessionId,
  toolCallId,
  permissionProfile,
  networkDisabled = false,
  extra = {},
} = {}) {
  const env = scrubbedChildEnv(extra)
  for (const key of RUNTIME_OWNED_KEYS) delete env[key]
  Object.assign(env, UNIFIED_EXEC_ENV)

  if (sessionId !== undefined && sessionId !== null && String(sessionId).length > 0) {
    env.CODEX_SESSION_ID = String(sessionId)
  }
  if (threadId !== undefined && threadId !== null && String(threadId).length > 0) {
    env.CODEX_THREAD_ID = String(threadId)
  }
  if (toolCallId !== undefined && toolCallId !== null) {
    const id = String(toolCallId)
    if (id.length > 0 && !id.includes('\0')) env.CODEX_TOOL_CALL_ID = id
  }
  env.CODEX_VERSION = CODEX_VERSION
  env.CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS = '1'

  const profileId = typeof permissionProfile === 'string'
    ? permissionProfile
    : permissionProfile?.id
  if (typeof profileId === 'string' && profileId.length > 0) {
    env.CODEX_PERMISSION_PROFILE = profileId
  }
  if (networkDisabled === true) env.CODEX_SANDBOX_NETWORK_DISABLED = '1'
  return env
}

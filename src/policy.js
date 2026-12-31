// DSH sandbox/approval policy bridge for Codex's model-facing tools.
//
// DSH owns the per-session sandbox mode and approval policy. Codex exposes
// those through its permissions instructions, environment permission profile,
// and path checks; this module renders the Codex text from the pinned
// upstream templates and enforces the resolved policy before tool effects.

import { readFileSync, realpathSync } from 'node:fs'
import { lstat, readdir, readFile, readlink, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const TEMPLATE_ROOT = fileURLToPath(new URL('../assets/gpt-5.5/permissions/', import.meta.url))
const templates = new Map()

function template(relativePath) {
  if (!templates.has(relativePath)) {
    templates.set(relativePath, readFileSync(join(TEMPLATE_ROOT, relativePath), 'utf8'))
  }
  return templates.get(relativePath)
}

const SANDBOX_TEMPLATES = {
  'danger-full-access': 'sandbox_mode/danger_full_access.md',
  'workspace-write': 'sandbox_mode/workspace_write.md',
  'read-only': 'sandbox_mode/read_only.md',
}

export function resolvePolicy(ctx, session, cwd) {
  let resolved
  let serviceAvailable = false
  try {
    const service = ctx?.get?.('sandboxPolicy')
    if (typeof service?.resolve === 'function') {
      serviceAvailable = true
      resolved = service.resolve({ session })
    }
  } catch {
    resolved = undefined
  }
  // Fail closed: if DSH's sandbox policy is unavailable or returns an unknown
  // mode, never silently upgrade the session to unrestricted danger access.
  const mode = serviceAvailable
    && (resolved?.mode === 'danger-full-access' || resolved?.mode === 'workspace-write' || resolved?.mode === 'read-only')
    ? resolved.mode
    : 'read-only'
  const workspaceRoot = typeof resolved?.workspaceRoot === 'string' && resolved.workspaceRoot.length > 0
    ? resolved.workspaceRoot
    : (cwd ?? process.cwd())
  let approval
  try {
    approval = ctx?.get?.('approval')?.effectivePolicy?.(session)
  } catch {
    approval = undefined
  }
  const networkAccess = resolved?.networkAccess === 'enabled'
    || resolved?.networkAccess === 'restricted'
    || resolved?.networkAccess === 'disabled'
    ? resolved.networkAccess
    : undefined
  return {
    mode,
    workspaceRoot,
    ...(Array.isArray(resolved?.additionalWritableRoots)
      ? { additionalWritableRoots: resolved.additionalWritableRoots }
      : {}),
    ...(typeof resolved?.sessionId === 'string' ? { sessionId: resolved.sessionId } : {}),
    ...(networkAccess !== undefined ? { networkAccess } : {}),
    approval: approval === 'never' ? 'never' : 'ask',
  }
}

export function resolveToolPolicy(ctx, exec, cwd) {
  return resolvePolicy(ctx, exec?.agent?.session, cwd)
}

function normalizeNetworkAccess(value) {
  if (value === 'enabled') return 'enabled'
  if (value === 'restricted' || value === 'disabled') return 'restricted'
  return undefined
}

function networkAccessFor(policy, mode) {
  return normalizeNetworkAccess(policy?.networkAccess)
    ?? (mode === 'danger-full-access' ? 'enabled' : 'restricted')
}

function normalizedRoot(value, options = {}) {
  if (typeof value !== 'string' || value.length === 0 || !isAbsolute(value)) return undefined
  const absolute = resolve(value)
  try {
    return realpathSync(absolute)
  } catch {
    return options.existingOnly === true ? undefined : absolute
  }
}

function normalizeRootList(values, options = {}) {
  const roots = []
  const seen = new Set()
  for (const value of values) {
    const root = normalizedRoot(value, options)
    if (root === undefined || seen.has(root)) continue
    seen.add(root)
    roots.push(root)
  }
  return roots
}

function workspaceRootValues(policy, fallbackCwd) {
  const values = []
  const workspaceRoot = typeof policy?.workspaceRoot === 'string' && policy.workspaceRoot.length > 0
    ? policy.workspaceRoot
    : (typeof fallbackCwd === 'string' && fallbackCwd.length > 0 ? fallbackCwd : undefined)
  if (workspaceRoot !== undefined) values.push(workspaceRoot)
  if (Array.isArray(policy?.additionalWritableRoots)) {
    for (const root of policy.additionalWritableRoots) values.push(root)
  }
  return values
}

export function normalizedWorkspaceRoots(policy, fallbackCwd) {
  return normalizeRootList(workspaceRootValues(policy, fallbackCwd))
}

function normalizedWritableRoots(policy, fallbackCwd, options = {}) {
  const values = workspaceRootValues(policy, fallbackCwd)
  if (options.includeTemp !== false) {
    values.push('/tmp')
    const temp = tmpdir()
    if (typeof temp === 'string' && temp.length > 0) values.push(temp)
  }
  return normalizeRootList(values, { existingOnly: options.existingOnly === true })
}

export function permissionTextFor(policy) {
  const mode = policy?.mode ?? 'danger-full-access'
  const approval = policy?.approval ?? 'never'
  const network = networkAccessFor(policy, mode)
  const sandbox = template(SANDBOX_TEMPLATES[mode] ?? SANDBOX_TEMPLATES['danger-full-access'])
    .replaceAll('{{ network_access }}', network)
    .trimEnd()
  let approvalFile
  if (approval === 'ask') approvalFile = 'approval_policy/on_request.md'
  else if (mode === 'danger-full-access' && network === 'enabled') approvalFile = 'approval_policy/never_full_access.md'
  else approvalFile = 'approval_policy/never.md'
  const approvalText = template(approvalFile).trimEnd()
  let text = `${sandbox}\n${approvalText}`
  if (mode === 'workspace-write') {
    const sorted = normalizedWritableRoots(policy, undefined, { includeTemp: true }).sort()
    const list = sorted.map((root) => `\`${root}\``).join(', ')
    text += sorted.length === 1
      ? `\n The writable root is ${list}.`
      : `\n The writable roots are ${list}.`
  }
  return text
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

export const PROTECTED_METADATA_PATHS = ['.git', '.agents', '.codex', '.aws']
// Tool-layer writes (apply_patch) are checked against these paths below;
// exec_command's bwrap confinement applies the same carveouts in
// exec-carveout.js.

/**
 * Render the Codex filesystem permission profile for the effective DSH
 * sandbox policy. The shape mirrors Codex's managed profile: read-only grants
 * read access to :root; workspace-write grants the workspace and temporary
 * directories while keeping project metadata read-only; full access disables
 * the profile.
 */
export function environmentPermissionParts(policy, cwd) {
  const mode = policy?.mode ?? 'danger-full-access'
  if (mode === 'danger-full-access') {
    return '<permission_profile type="disabled"><file_system type="unrestricted" /></permission_profile>'
  }
  const entries = ['<entry access="read"><special>:root</special></entry>']
  if (mode === 'workspace-write') {
    const workspaceRoots = normalizedWorkspaceRoots(policy, cwd)
    for (const root of workspaceRoots) {
      entries.push(`<entry access="write"><path>${escapeXml(root)}</path></entry>`)
    }
    entries.push('<entry access="write"><special>:slash_tmp</special></entry>')
    entries.push('<entry access="write"><special>:tmpdir</special></entry>')
    for (const name of PROTECTED_METADATA_PATHS) {
      for (const root of workspaceRoots) {
        entries.push(`<entry access="read"><path>${escapeXml(join(root, name))}</path></entry>`)
      }
    }
  }
  return `<permission_profile type="managed"><file_system type="restricted">${entries.join('')}</file_system></permission_profile>`
}

function isInside(root, target) {
  const left = process.platform === 'win32' ? String(root).toLowerCase() : root
  const right = process.platform === 'win32' ? String(target).toLowerCase() : target
  if (right === left) return true
  const prefix = left.endsWith(sep) ? left : `${left}${sep}`
  return right.startsWith(prefix)
}

async function canonicalPathForComparison(path, depth = 0) {
  if (depth > 40) throw new Error('too many symbolic links in target path')
  const absolute = resolve(path)
  // Resolve from the filesystem root (drive root on Windows); splitting on
  // `sep` and starting at `sep` would turn `C:\\ws` into `\\C:\\ws`.
  const root = parse(absolute).root
  // POSIX filenames may contain a literal backslash; only Windows treats both
  // separators as path delimiters. Splitting POSIX paths on backslash lets a
  // workspace symlink named `a\\b` bypass containment checks.
  const rawParts = process.platform === 'win32'
    ? absolute.slice(root.length).split(/[\\/]+/)
    : absolute.slice(root.length).split(sep)
  const parts = rawParts.filter((part) => part.length > 0)
  let current = root
  for (let index = 0; index < parts.length; index++) {
    const next = join(current, parts[index])
    let info
    try {
      info = await lstat(next)
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
      // The remaining components do not exist yet; keep them under the
      // already-resolved physical parent so containment checks still apply.
      return join(current, ...parts.slice(index))
    }
    if (info.isSymbolicLink()) {
      let target
      try {
        target = await readlink(next)
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
        return join(current, ...parts.slice(index))
      }
      const resolvedTarget = isAbsolute(target) ? target : resolve(dirname(next), target)
      return canonicalPathForComparison(join(resolvedTarget, ...parts.slice(index + 1)), depth + 1)
    }
    current = next
  }
  try {
    return await realpath(current)
  } catch {
    return current
  }
}

function isInsideCaseInsensitive(root, target) {
  const left = root.toLowerCase()
  const right = target.toLowerCase()
  if (right === left) return true
  const prefix = left.endsWith(sep) ? left : `${left}${sep}`
  return right.startsWith(prefix)
}

async function protectedMetadataRoots(policy) {
  const roots = []
  const workspaceRoots = normalizedWorkspaceRoots(policy, undefined)
  for (const root of workspaceRoots) {
    for (const name of PROTECTED_METADATA_PATHS) {
      const candidate = join(root, name)
      let canonicalPath
      try {
        canonicalPath = await canonicalPathForComparison(candidate)
      } catch {
        canonicalPath = candidate
      }
      roots.push(canonicalPath)
      if (name !== '.git') continue
      // A `.git` file points at the real gitdir (worktree/submodule). Protect
      // the referenced metadata directory like exec-carveout does.
      try {
        const info = await lstat(canonicalPath)
        if (info.isFile() && info.size > 0 && info.size <= 4096) {
          const contents = await readFile(canonicalPath, 'utf8')
          const trimmed = contents.trim()
          const separator = trimmed.indexOf(':')
          if (separator !== -1 && trimmed.slice(0, separator).trim() === 'gitdir') {
            const raw = trimmed.slice(separator + 1).trim()
            if (raw.length > 0) {
              const resolved = await canonicalPathForComparison(resolve(dirname(canonicalPath), raw))
              // A malformed `gitdir: .` pointer resolves to the workspace root
              // itself; protecting it would deny every workspace write.
              if (workspaceRoots.some((root) => resolved !== root && isInsideCaseInsensitive(root, resolved))) {
                roots.push(resolved)
              }
            }
          }
        }
      } catch {
        // Missing or unreadable .git pointer: the .git path itself is protected.
      }
    }
  }
  return roots
}

async function isHardlinkedToProtectedRoots(canonical, protectedRoots) {
  let targetInfo
  try {
    targetInfo = await lstat(canonical)
  } catch {
    return false
  }
  if (!targetInfo.isFile() || targetInfo.nlink <= 1) return false
  const wanted = `${targetInfo.dev}:${targetInfo.ino}`
  const queue = [...protectedRoots]
  let visited = 0
  while (queue.length > 0) {
    // Fail closed when the protected tree is too large or unreadable to verify.
    if (visited >= 10000) return true
    const current = queue.shift()
    let info
    try {
      info = await lstat(current)
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue
      return true
    }
    visited += 1
    if (info.isFile()) {
      if (`${info.dev}:${info.ino}` === wanted) return true
    } else if (info.isDirectory()) {
      let entries
      try {
        entries = await readdir(current, { withFileTypes: true })
      } catch (error) {
        if (error?.code === 'ENOENT') continue
        return true
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue
        queue.push(join(current, entry.name))
      }
    }
  }
  return false
}

async function isProtectedCanonicalTarget(policy, canonical) {
  const protectedRoots = await protectedMetadataRoots(policy)
  if (protectedRoots.some((protectedPath) => isInsideCaseInsensitive(protectedPath, canonical))) return true
  return isHardlinkedToProtectedRoots(canonical, protectedRoots)
}

export async function assertPathAllowed(policy, target, options = {}) {
  const write = options.write !== false
  if (!write) return
  const mode = policy?.mode ?? 'danger-full-access'
  if (mode === 'danger-full-access') return
  const denied = () => {
    const error = new Error(`[sandbox: file access denied under ${mode} mode]`)
    error.code = 'SANDBOX_DENIED'
    return error
  }
  if (mode === 'read-only') throw denied()
  const requested = typeof target === 'string' ? target : String(target ?? '')
  const base = typeof policy?.workspaceRoot === 'string' && policy.workspaceRoot.length > 0
    ? policy.workspaceRoot
    : process.cwd()
  const absoluteTarget = isAbsolute(requested) ? requested : resolve(base, requested)
  let canonical
  try {
    canonical = await canonicalPathForComparison(absoluteTarget)
  } catch {
    throw denied()
  }
  const roots = normalizedWritableRoots(policy, undefined, { includeTemp: true, existingOnly: true })
  if (!roots.some((root) => isInside(root, canonical))) throw denied()
  try {
    if (await isProtectedCanonicalTarget(policy, canonical)) throw denied()
  } catch (error) {
    if (error?.code === 'SANDBOX_DENIED') throw error
    // Fail closed if protected metadata cannot be inspected safely.
    throw denied()
  }
}

export async function isProtectedMetadataPath(policy, target) {
  const mode = policy?.mode ?? 'danger-full-access'
  if (mode === 'danger-full-access') return false
  const requested = typeof target === 'string' ? target : String(target ?? '')
  const base = typeof policy?.workspaceRoot === 'string' && policy.workspaceRoot.length > 0
    ? policy.workspaceRoot
    : process.cwd()
  let canonical
  try {
    canonical = await canonicalPathForComparison(isAbsolute(requested) ? requested : resolve(base, requested))
  } catch {
    return false
  }
  try {
    return await isProtectedCanonicalTarget(policy, canonical)
  } catch {
    return true
  }
}

export async function requestToolEscalation(ctx, exec, policy, options = {}) {
  const justification = typeof options.justification === 'string' ? options.justification.trim() : ''
  if (justification.length === 0) {
    throw new Error('sandbox_permissions require_escalated requires a non-empty justification')
  }
  const requestedMode = options.requestedMode ?? 'danger-full-access'
  if (requestedMode === policy.mode) return policy
  const approver = ctx?.get?.('approval')
  if (approver === undefined || typeof approver.request !== 'function' || exec?.agent === undefined) {
    throw new Error('sandbox_permissions require_escalated was not approved')
  }
  const request = {
    agent: exec.agent,
    toolName: options.toolName ?? 'exec_command',
    ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
    reason: `escalate sandbox to ${requestedMode}: ${justification}`,
    ...(exec.signal !== undefined ? { signal: exec.signal } : {}),
    ...(typeof options.hookToolName === 'string' ? { hookToolName: options.hookToolName } : {}),
    ...(options.hookToolInput !== undefined ? { hookToolInput: options.hookToolInput } : {}),
    ...(typeof options.hookCwd === 'string' ? { hookCwd: options.hookCwd } : {}),
  }
  const outcome = await approver.request(request)
  if (outcome !== 'allowed-once') {
    if (exec.signal?.aborted) throw exec.signal.reason ?? new Error('aborted')
    if (typeof request.__codexHookDenied?.message === 'string' && request.__codexHookDenied.message.length > 0) {
      const message = request.__codexHookDenied.message
      if ((options.toolName ?? 'exec_command') === 'exec_command') {
        throw new Error(`exec_command failed: CreateProcess { message: ${JSON.stringify(`Rejected(${JSON.stringify(message)})`)} }`)
      }
      throw new Error(message)
    }
    throw new Error('sandbox_permissions require_escalated was not approved')
  }
  return { ...policy, mode: requestedMode }
}

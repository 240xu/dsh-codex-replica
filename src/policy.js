// DSH sandbox/approval policy bridge for Codex's model-facing tools.
//
// DSH owns the per-session sandbox mode and approval policy. Codex exposes
// those through its permissions instructions, environment permission profile,
// and path checks; this module renders the Codex text from the pinned
// upstream templates and enforces the resolved policy before tool effects.

import { readFileSync } from 'node:fs'
import { lstat, readlink, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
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
  return {
    mode,
    workspaceRoot,
    ...(Array.isArray(resolved?.additionalWritableRoots)
      ? { additionalWritableRoots: resolved.additionalWritableRoots }
      : {}),
    ...(typeof resolved?.sessionId === 'string' ? { sessionId: resolved.sessionId } : {}),
    approval: approval === 'never' ? 'never' : 'ask',
  }
}

export function resolveToolPolicy(ctx, exec, cwd) {
  return resolvePolicy(ctx, exec?.agent?.session, cwd)
}

function networkAccessFor(policy, mode) {
  if (policy?.networkAccess === 'enabled' || policy?.networkAccess === 'disabled') {
    return policy.networkAccess === 'enabled' ? 'enabled' : 'restricted'
  }
  return mode === 'danger-full-access' ? 'enabled' : 'restricted'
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
  else if (mode === 'danger-full-access') approvalFile = 'approval_policy/never_full_access.md'
  else approvalFile = 'approval_policy/never.md'
  const approvalText = template(approvalFile).trimEnd()
  let text = `${sandbox}\n${approvalText}`
  if (mode === 'workspace-write') {
    const roots = new Set()
    if (typeof policy?.workspaceRoot === 'string' && policy.workspaceRoot.length > 0) roots.add(policy.workspaceRoot)
    if (Array.isArray(policy?.additionalWritableRoots)) {
      for (const root of policy.additionalWritableRoots) {
        if (typeof root === 'string' && root.length > 0) roots.add(root)
      }
    }
    roots.add('/tmp')
    const temp = tmpdir()
    if (typeof temp === 'string' && temp.length > 0) roots.add(temp)
    const sorted = [...roots].sort()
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

const PROTECTED_METADATA_PATHS = ['.git', '.agents', '.codex', '.aws']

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
    const workspaceRoot = typeof policy?.workspaceRoot === 'string' && policy.workspaceRoot.length > 0
      ? policy.workspaceRoot
      : (typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined)
    const writableRoots = []
    if (workspaceRoot !== undefined) writableRoots.push(workspaceRoot)
    if (Array.isArray(policy?.additionalWritableRoots)) {
      for (const root of policy.additionalWritableRoots) {
        if (typeof root === 'string' && root.length > 0 && !writableRoots.includes(root)) writableRoots.push(root)
      }
    }
    for (const root of writableRoots) {
      entries.push(`<entry access="write"><path>${escapeXml(root)}</path></entry>`)
    }
    entries.push('<entry access="write"><special>:slash_tmp</special></entry>')
    entries.push('<entry access="write"><special>:tmpdir</special></entry>')
    for (const root of writableRoots) {
      for (const name of PROTECTED_METADATA_PATHS) {
        entries.push(`<entry access="read"><path>${escapeXml(join(root, name))}</path></entry>`)
      }
    }
  }
  return `<permission_profile type="managed"><file_system type="restricted">${entries.join('')}</file_system></permission_profile>`
}

function isInside(root, target) {
  if (target === root) return true
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  return target.startsWith(prefix)
}

async function canonicalPathForComparison(path, depth = 0) {
  if (depth > 40) throw new Error('too many symbolic links in target path')
  const absolute = resolve(path)
  const parts = absolute.split(sep).filter((part) => part.length > 0)
  let current = sep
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

async function writableRoots(policy) {
  const roots = []
  const add = async (root) => {
    if (typeof root !== 'string' || !isAbsolute(root)) return
    try {
      const physical = await realpath(root)
      if (!roots.includes(physical)) roots.push(physical)
    } catch {
      // Non-existent fallback roots grant nothing.
    }
  }
  await add(policy?.workspaceRoot)
  for (const root of policy?.additionalWritableRoots ?? []) await add(root)
  await add('/tmp')
  await add(tmpdir())
  return roots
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
  const canonical = await canonicalPathForComparison(target)
  const roots = await writableRoots(policy)
  if (roots.some((root) => isInside(root, canonical))) return
  throw denied()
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
  const outcome = await approver.request({
    agent: exec.agent,
    toolName: options.toolName ?? 'exec_command',
    ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
    reason: `escalate sandbox to ${requestedMode}: ${justification}`,
    ...(exec.signal !== undefined ? { signal: exec.signal } : {}),
  })
  if (outcome !== 'allowed-once') {
    if (exec.signal?.aborted) throw exec.signal.reason ?? new Error('aborted')
    throw new Error('sandbox_permissions require_escalated was not approved')
  }
  return { ...policy, mode: requestedMode }
}

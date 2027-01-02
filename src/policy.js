// DSH sandbox/approval policy bridge for Codex's model-facing tools.
//
// DSH owns the per-session sandbox mode and approval policy. Codex exposes
// those through its permissions instructions, environment permission profile,
// and path checks; this module renders the Codex text from the pinned
// upstream templates and enforces the resolved policy before tool effects.

import { readFileSync, realpathSync } from 'node:fs'
import { lstat, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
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

const CASE_INSENSITIVE_PATHS = process.platform === 'win32' || process.platform === 'darwin'
const GITDIR_POINTER_MAX_BYTES = 4096
const NESTED_GIT_SCAN_BUDGET = 1024
const NESTED_GIT_SCAN_MAX_DEPTH = 12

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

function normalizePathCase(value) {
  return CASE_INSENSITIVE_PATHS ? String(value).toLowerCase() : String(value)
}

function isInside(root, target) {
  const left = normalizePathCase(root)
  const right = normalizePathCase(target)
  if (right === left) return true
  const prefix = left.endsWith(sep) ? left : `${left}${sep}`
  return right.startsWith(prefix)
}

function metadataNameMatches(value, expected) {
  return CASE_INSENSITIVE_PATHS
    ? value.toLowerCase() === expected.toLowerCase()
    : value === expected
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

function addUniquePath(seen, paths, value) {
  if (typeof value !== 'string' || value.length === 0 || seen.has(value)) return
  seen.add(value)
  paths.push(value)
}

async function canonicalMetadataPath(candidate) {
  try {
    return await canonicalPathForComparison(candidate)
  } catch {
    return candidate
  }
}

function containsWritableRoot(candidate, roots) {
  return roots.some((root) => root === candidate || isInside(candidate, root))
}

function metadataInspectionError(path) {
  return new Error(`cannot inspect protected metadata: ${path}`)
}

async function readGitdirPointer(filePath) {
  let info
  try {
    info = await lstat(filePath)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return undefined
    throw metadataInspectionError(filePath)
  }
  if (!info.isFile()) throw metadataInspectionError(filePath)
  if (info.size <= 0 || info.size > GITDIR_POINTER_MAX_BYTES) return undefined
  let contents
  try {
    contents = await readFile(filePath, 'utf8')
  } catch {
    throw metadataInspectionError(filePath)
  }
  const trimmed = contents.trim()
  const separator = trimmed.indexOf(':')
  if (separator === -1 || trimmed.slice(0, separator).trim() !== 'gitdir') return undefined
  const raw = trimmed.slice(separator + 1).trim()
  return raw.length > 0 ? raw : undefined
}

async function readCommondirPointer(gitDir) {
  const commondirPath = join(gitDir, 'commondir')
  let info
  try {
    info = await lstat(commondirPath)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw metadataInspectionError(commondirPath)
  }
  // A commondir pointer must be a readable, non-empty, bounded regular file.
  // Symlinks, directories, FIFOs, empty/oversized files and unreadable entries
  // cannot be validated safely, so fail closed.
  if (!info.isFile() || info.size <= 0 || info.size > GITDIR_POINTER_MAX_BYTES) {
    throw metadataInspectionError(commondirPath)
  }
  let raw
  try {
    raw = (await readFile(commondirPath, 'utf8')).trim()
  } catch {
    throw metadataInspectionError(commondirPath)
  }
  if (raw.length === 0) throw metadataInspectionError(commondirPath)
  return raw
}

// Resolve a commondir target. The target must exist and be a directory
// (following symlinks); dangling/non-directory targets fail closed. A
// malformed pointer at a writable root (or an ancestor containing one) is not
// made protected wholesale because that would lock the workspace or temp root.
async function resolveCommondirTarget(baseDir, raw, roots) {
  let resolved
  try {
    resolved = await canonicalPathForComparison(resolve(baseDir, raw))
  } catch {
    throw metadataInspectionError(raw)
  }
  if (containsWritableRoot(resolved, roots)) return undefined
  let info
  try {
    info = await stat(resolved)
  } catch {
    throw metadataInspectionError(resolved)
  }
  if (!info.isDirectory()) throw metadataInspectionError(resolved)
  return resolved
}

async function registerGitMetadataEntry(entryPath, roots, add) {
  const canonical = await canonicalMetadataPath(entryPath)
  // A malformed `.git` symlink pointing at a writable root (or one of its
  // ancestors) must not turn the whole workspace or temp root read-only.
  if (!containsWritableRoot(canonical, roots)) add(canonical)
  let info
  try {
    info = await lstat(canonical)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return
    throw metadataInspectionError(canonical)
  }
  if (info.isFile()) {
    // Resolve a relative gitdir pointer against the directory that contains
    // the `.git` entry (the worktree root), matching git and exec-carveout.
    // The canonical path may follow a `.git` symlink into another directory.
    const raw = await readGitdirPointer(canonical)
    if (raw === undefined) return
    let gitdir
    try {
      gitdir = await canonicalPathForComparison(resolve(dirname(entryPath), raw))
    } catch {
      throw metadataInspectionError(raw)
    }
    if (containsWritableRoot(gitdir, roots)) return
    add(gitdir)
    const commonRaw = await readCommondirPointer(gitdir)
    if (commonRaw === undefined) return
    const commonDir = await resolveCommondirTarget(gitdir, commonRaw, roots)
    if (commonDir !== undefined) add(commonDir)
  } else if (info.isDirectory()) {
    const commonRaw = await readCommondirPointer(canonical)
    if (commonRaw === undefined) return
    const commonDir = await resolveCommondirTarget(canonical, commonRaw, roots)
    if (commonDir !== undefined) add(commonDir)
  } else {
    throw metadataInspectionError(canonical)
  }
}

async function addDirectGitEntry(targetDir, entries) {
  const entry = join(targetDir, '.git')
  try {
    const info = await lstat(entry)
    if (info.isFile() || info.isDirectory() || info.isSymbolicLink()) entries.push(entry)
  } catch {
    // No readable `.git` entry at this target.
  }
}

const EXTERNAL_SYMLINK_GIT_SCAN_BUDGET = 512

// Bounded direct/nearby scan for directory symlinks that leave the workspace
// traversal. It discovers a repo rooted at the target and immediate child
// worktrees without consuming the workspace budget or marking the workspace
// truncated (a benign large external directory must not lock out the project).
async function collectExternalSymlinkGitEntries(targetDir, entries) {
  await addDirectGitEntry(targetDir, entries)
  let children
  try {
    children = await readdir(targetDir, { withFileTypes: true })
  } catch {
    return
  }
  let scanned = 0
  for (const child of children) {
    if (scanned >= EXTERNAL_SYMLINK_GIT_SCAN_BUDGET) break
    if (!child.isDirectory()) continue
    scanned += 1
    await addDirectGitEntry(join(targetDir, child.name), entries)
  }
}

// Direct child worktree `.git` entries under a directory (bounded). Used to
// discover temp-root linked worktrees whose gitdir points into a workspace
// without scanning the entire shared temp root.
async function directWorktreeGitEntries(dir, limit = EXTERNAL_SYMLINK_GIT_SCAN_BUDGET) {
  const entries = []
  let children
  try {
    children = await readdir(dir, { withFileTypes: true })
  } catch {
    return entries
  }
  let scanned = 0
  for (const child of children) {
    if (scanned >= limit) break
    if (!child.isDirectory() && !child.isSymbolicLink()) continue
    let childDir
    if (child.isSymbolicLink()) {
      try {
        const target = await canonicalPathForComparison(join(dir, child.name))
        const info = await lstat(target)
        if (!info.isDirectory()) continue
        childDir = target
      } catch {
        continue
      }
    } else {
      childDir = join(dir, child.name)
    }
    scanned += 1
    const entry = join(childDir, '.git')
    try {
      const info = await lstat(entry)
      if (info.isFile()) entries.push(entry)
    } catch {
      // Sibling directory without a `.git` worktree pointer.
    }
  }
  return entries
}

async function collectNestedGitEntries(workspaceRoots, options = {}) {
  const entries = []
  const truncatedRoots = []
  const traversalRoots = options.traversalRoots ?? workspaceRoots
  const skipRoots = new Set(options.skipRoots ?? [])
  for (const root of workspaceRoots) {
    if (root === '/' || root === '/tmp') continue
    let rootInfo
    try {
      rootInfo = await lstat(root)
    } catch {
      continue
    }
    if (!rootInfo.isDirectory()) continue
    let canonicalRoot = root
    try {
      canonicalRoot = await canonicalPathForComparison(root)
    } catch {
      // Keep the normalized root when canonicalization races with deletion.
    }
    // The budget bounds directory scans only: a workspace with thousands of
    // regular files must still have its nested `.git` entries discovered.
    let budget = NESTED_GIT_SCAN_BUDGET
    const visitedDirs = new Set([canonicalRoot])
    const queue = [{ dir: canonicalRoot, depth: 0 }]
    let cursor = 0
    let truncated = false
    while (cursor < queue.length) {
      if (budget <= 0) {
        truncated = true
        break
      }
      const { dir, depth } = queue[cursor]
      cursor += 1
      budget -= 1
      let children
      try {
        children = await readdir(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const child of children) {
        const name = child.name
        if (dir === canonicalRoot && PROTECTED_METADATA_PATHS.some((expected) => metadataNameMatches(name, expected))) {
          continue
        }
        if (metadataNameMatches(name, '.git')) {
          entries.push(join(dir, name))
          continue
        }
        const childPath = join(dir, name)
        if (child.isSymbolicLink()) {
          let target
          try {
            target = await canonicalPathForComparison(childPath)
          } catch {
            continue
          }
          let targetInfo
          try {
            targetInfo = await lstat(target)
          } catch {
            continue
          }
          if (!targetInfo.isDirectory()) continue
          // Only an internal symlink consumes the workspace traversal budget.
          // External targets (shared temp roots, sibling workspaces, other
          // directories) use a bounded direct/nearby scan and never truncate
          // the workspace scan.
          if (!isInside(canonicalRoot, target)) {
            await collectExternalSymlinkGitEntries(target, entries)
            continue
          }
          if (visitedDirs.has(target)) continue
          if (depth + 1 > NESTED_GIT_SCAN_MAX_DEPTH) {
            truncated = true
            continue
          }
          visitedDirs.add(target)
          queue.push({ dir: target, depth: depth + 1 })
          continue
        }
        if (!child.isDirectory()) continue
        if (depth + 1 > NESTED_GIT_SCAN_MAX_DEPTH) {
          // Unscanned subdirectories may contain `.git` gitfiles; callers
          // fail closed for targets inside a truncated root.
          truncated = true
          continue
        }
        if (visitedDirs.has(childPath)) continue
        visitedDirs.add(childPath)
        queue.push({ dir: childPath, depth: depth + 1 })
      }
    }
    if (truncated) truncatedRoots.push(root)
  }
  return { entries, truncatedRoots }
}

function dedupeContainedRoots(roots) {
  const sorted = [...roots].sort((left, right) => left.length - right.length)
  const result = []
  for (const root of sorted) {
    if (result.some((parent) => isInside(parent, root))) continue
    result.push(root)
  }
  return result
}

async function protectedMetadataContext(policy) {
  const workspaceRoots = normalizedWorkspaceRoots(policy, undefined)
  const tempRoots = normalizeRootList(['/tmp', tmpdir()], { existingOnly: true })
  const writableRoots = []
  const seenRoots = new Set()
  for (const root of [...workspaceRoots, ...tempRoots]) {
    addUniquePath(seenRoots, writableRoots, root)
  }
  const protectedRoots = []
  const seenProtected = new Set()
  const add = (value) => addUniquePath(seenProtected, protectedRoots, value)
  for (const root of writableRoots) {
    for (const name of PROTECTED_METADATA_PATHS) {
      const candidate = join(root, name)
      if (name === '.git') {
        await registerGitMetadataEntry(candidate, writableRoots, add)
      } else {
        add(await canonicalMetadataPath(candidate))
      }
    }
  }
  // Nested repositories/submodule checkouts inside the project roots.
  const { entries, truncatedRoots } = await collectNestedGitEntries(workspaceRoots, {
    traversalRoots: writableRoots,
    skipRoots: tempRoots,
  })
  for (const entry of entries) {
    await registerGitMetadataEntry(entry, writableRoots, add)
  }
  return {
    workspaceRoots,
    tempRoots,
    writableRoots,
    protectedRoots: dedupeContainedRoots(protectedRoots),
    truncatedRoots,
  }
}

function hasNestedGitComponent(writableRoots, canonical) {
  for (const root of writableRoots) {
    if (canonical === root || !isInside(root, canonical)) continue
    const rel = relative(root, canonical)
    if (rel.length === 0 || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue
    for (const part of rel.split(sep)) {
      if (metadataNameMatches(part, '.git')) return true
    }
  }
  return false
}

// Resolve the gitdir and commondir targets referenced by a `.git` entry
// without applying the writable-root exclusions used for registration. The
// caller decides whether the target contains a path it is inspecting.
async function gitEntryMetadataTargets(entryPath) {
  const canonical = await canonicalMetadataPath(entryPath)
  let info
  try {
    info = await lstat(canonical)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return []
    throw metadataInspectionError(canonical)
  }
  const targets = []
  if (info.isFile()) {
    const raw = await readGitdirPointer(canonical)
    if (raw === undefined) return []
    let gitdir
    try {
      gitdir = await canonicalPathForComparison(resolve(dirname(entryPath), raw))
    } catch {
      throw metadataInspectionError(raw)
    }
    targets.push(gitdir)
    let commonRaw
    try {
      commonRaw = await readCommondirPointer(gitdir)
    } catch {
      commonRaw = undefined
    }
    if (commonRaw !== undefined) {
      try {
        const commonDir = await canonicalPathForComparison(resolve(gitdir, commonRaw))
        if (commonDir !== gitdir) targets.push(commonDir)
      } catch {
        // Unresolvable commondir targets protect the gitdir above only.
      }
    }
  } else if (info.isDirectory()) {
    let commonRaw
    try {
      commonRaw = await readCommondirPointer(canonical)
    } catch {
      commonRaw = undefined
    }
    if (commonRaw !== undefined) {
      try {
        const commonDir = await canonicalPathForComparison(resolve(canonical, commonRaw))
        if (commonDir !== canonical) targets.push(commonDir)
      } catch {
        // Ignore unresolvable commondir targets for the nearby scan.
      }
    }
  }
  return targets
}

async function hasGitdirMarker(path) {
  try {
    const info = await lstat(join(path, 'HEAD'))
    return info.isFile()
  } catch {
    return false
  }
}

async function collectNearbyGitEntries(gitdirCandidate, tempRoot, traversalRoots) {
  const entries = []
  const seen = new Set()
  const addIfPresent = async (entry) => {
    if (seen.has(entry)) return
    try {
      await lstat(entry)
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return
      // Other errors are handled when the entry is inspected.
    }
    seen.add(entry)
    entries.push(entry)
  }
  const parent = dirname(gitdirCandidate)
  if (isInside(tempRoot, parent)) await addIfPresent(join(parent, '.git'))
  if (isInside(tempRoot, gitdirCandidate)) await addIfPresent(join(gitdirCandidate, '.git'))
  if (parent === tempRoot && tempRoot === '/tmp') {
    // Never recursively scan the shared /tmp root. Only look for sibling
    // worktrees directly under /tmp when the candidate itself looks like a
    // gitdir (has a HEAD file).
    if (!(await hasGitdirMarker(gitdirCandidate))) return entries
    let children
    try {
      children = await readdir(tempRoot, { withFileTypes: true })
    } catch {
      return entries
    }
    for (const child of children) {
      let childDir
      if (child.isSymbolicLink()) {
        let target
        try {
          target = await canonicalPathForComparison(join(tempRoot, child.name))
        } catch {
          continue
        }
        let targetInfo
        try {
          targetInfo = await lstat(target)
        } catch {
          continue
        }
        if (!targetInfo.isDirectory()) continue
        childDir = target
      } else if (child.isDirectory()) {
        childDir = join(tempRoot, child.name)
      } else {
        continue
      }
      if (childDir === gitdirCandidate) continue
      const entry = join(childDir, '.git')
      try {
        const info = await lstat(entry)
        if (info.isFile()) {
          if (!seen.has(entry)) {
            seen.add(entry)
            entries.push(entry)
          }
        }
      } catch {
        // Missing/unreadable sibling worktrees are skipped.
      }
    }
    return entries
  }
  const scanRoots = []
  if (isInside(tempRoot, parent) && (parent !== tempRoot || tempRoot !== '/tmp')) scanRoots.push(parent)
  for (const root of scanRoots) {
    const result = await collectNestedGitEntries([root], {
      traversalRoots,
      skipRoots: [tempRoot],
    })
    for (const entry of result.entries) {
      if (!seen.has(entry)) {
        seen.add(entry)
        entries.push(entry)
      }
    }
  }
  return entries
}

// A nested `.git` file under a temp root can point at a sibling directory
// whose name has no `.git` component. Scan only the directory neighborhood of
// each ancestor that could be the gitdir target, rather than the whole temp
// root.
async function isTempRootGitdirTarget(canonical, context) {
  const { tempRoots, workspaceRoots, writableRoots } = context
  const containingWorkspaces = workspaceRoots.filter((root) => isInside(root, canonical))
  if (containingWorkspaces.length > 0) {
    // A linked worktree can live under a temp root while its gitdir lives in
    // a workspace (workspace-write). Scan bounded direct worktree siblings
    // near the workspace root (and temp-root direct children when the
    // workspace is outside the temp roots), but never recursively sweep /tmp.
    const candidateDirs = new Set()
    for (const tempRoot of tempRoots) {
      for (const wsRoot of containingWorkspaces) {
        if (!isInside(tempRoot, wsRoot)) continue
        // The immediate parent of the workspace root is the closest place
        // where sibling temporary worktrees are created (e.g. /tmp/<id>/wt).
        const parent = dirname(wsRoot)
        if (parent !== wsRoot && isInside(tempRoot, parent)) {
          if (parent === tempRoot) candidateDirs.add(tempRoot)
          else candidateDirs.add(parent)
        }
      }
    }
    if (candidateDirs.size === 0) {
      for (const tempRoot of tempRoots) candidateDirs.add(tempRoot)
    }
    for (const dir of candidateDirs) {
      const worktreeEntries = await directWorktreeGitEntries(dir)
      for (const entry of worktreeEntries) {
        let targets
        try {
          targets = await gitEntryMetadataTargets(entry)
        } catch {
          continue
        }
        for (const target of targets) {
          if (containsWritableRoot(target, writableRoots)) continue
          if (isInside(target, canonical)) return true
        }
      }
    }
    return false
  }
  for (const tempRoot of tempRoots) {
    if (canonical === tempRoot || !isInside(tempRoot, canonical)) continue
    const candidateDirs = []
    const seenDirs = new Set()
    const addDir = (dir) => {
      if (dir === tempRoot || !isInside(tempRoot, dir) || seenDirs.has(dir)) return
      seenDirs.add(dir)
      candidateDirs.push(dir)
    }
    try {
      const info = await lstat(canonical)
      if (info.isDirectory()) addDir(canonical)
    } catch {
      // Missing targets still inspect their ancestor directories.
    }
    let dir = dirname(canonical)
    while (dir !== tempRoot && isInside(tempRoot, dir)) {
      addDir(dir)
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    for (const gitdirCandidate of candidateDirs) {
      const entries = await collectNearbyGitEntries(gitdirCandidate, tempRoot, writableRoots)
      for (const entry of entries) {
        let targets
        try {
          targets = await gitEntryMetadataTargets(entry)
        } catch {
          continue
        }
        for (const target of targets) {
          if (containsWritableRoot(target, writableRoots)) continue
          if (isInside(target, canonical)) return true
        }
      }
    }
  }
  return false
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
  const context = await protectedMetadataContext(policy)
  const { writableRoots, protectedRoots, truncatedRoots } = context
  if (protectedRoots.some((protectedPath) => isInside(protectedPath, canonical))) return true
  if (hasNestedGitComponent(writableRoots, canonical)) return true
  // If the nested `.git` scan could not prove completeness, fail closed for
  // targets inside the truncated root instead of letting gitdir targets slip
  // through.
  if (truncatedRoots.some((root) => isInside(root, canonical))) return true
  try {
    if (await isTempRootGitdirTarget(canonical, context)) return true
  } catch {
    throw new Error('cannot inspect protected metadata: temp-root gitdir scan failed')
  }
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
  } catch (error) {
    // A path that cannot exist (for example a >255-byte component) is an I/O
    // error, not a sandbox policy denial: keep ENAMETOOLONG for the caller.
    if (error?.code === 'ENAMETOOLONG') throw error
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

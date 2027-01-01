// Codex-style apply_patch implementation built on the vendored DSH fs-patch
// parser/matcher (which is itself adapted from Codex's rust implementation).
// Preflight checks every operation before touching the filesystem.

import { constants as fsConstants } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { applyHunks, parsePatch } from '../vendor/dsh-fs-patch.js'
import { formatOsErrorDetail } from './os-error.js'
import { assertPathAllowed, isProtectedMetadataPath } from './policy.js'

// Match DSH's new-text-file-permissions guide: new text files request 0o644
// (subject to umask); replacing an existing file preserves its mode bits.
const NEW_TEXT_FILE_MODE = 0o644

export function parseApplyPatchOperations(input) {
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw new Error('patch input is empty')
  }
  return parsePatch(input)
}

function splitWithEndings(text) {
  const lines = []
  const endings = []
  let index = 0
  while (index < text.length) {
    let end = index
    while (end < text.length && text[end] !== '\n' && text[end] !== '\r') end += 1
    const line = text.slice(index, end)
    let ending = ''
    if (text[end] === '\r') {
      if (text[end + 1] === '\n') {
        ending = '\r\n'
        end += 2
      } else {
        ending = '\r'
        end += 1
      }
    } else if (text[end] === '\n') {
      ending = '\n'
      end += 1
    }
    lines.push(line)
    endings.push(ending)
    index = end
    if (ending === '') break
  }
  return { lines, endings }
}

function normalizeLineEndings(text) {
  return text.replace(/\r\n|\r/g, '\n')
}

function dominantEnding(endings) {
  const counts = new Map()
  for (const ending of endings) {
    if (ending === '') continue
    counts.set(ending, (counts.get(ending) ?? 0) + 1)
  }
  let best = '\n'
  let bestCount = 0
  for (const [ending, count] of counts) {
    if (count > bestCount) {
      best = ending
      bestCount = count
    }
  }
  return best
}

// Restore the original line endings of unchanged lines after the normalized
// hunk application. Replaced lines keep their own line's ending; inserted
// lines use the file's dominant ending.
function restoreMixedLineEndings(before, after) {
  const old = splitWithEndings(before)
  const next = splitWithEndings(after)
  if (old.lines.length === 0) {
    const ending = next.endings[0] || '\n'
    return next.lines.map((line) => `${line}${ending}`).join('')
  }
  const endingPositions = new Map()
  for (let index = 0; index < old.lines.length; index++) {
    const line = old.lines[index]
    if (!endingPositions.has(line)) endingPositions.set(line, [])
    endingPositions.get(line).push(index)
  }
  const matches = new Array(next.lines.length).fill(undefined)
  let cursor = 0
  for (let index = 0; index < next.lines.length; index++) {
    const candidates = endingPositions.get(next.lines[index])
    if (candidates === undefined) continue
    const match = candidates.find((candidate) => candidate >= cursor)
    if (match !== undefined) {
      matches[index] = match
      cursor = match + 1
    }
  }
  const fallback = dominantEnding(old.endings)
  let result = ''
  let oldCursor = 0
  for (let index = 0; index < next.lines.length; index++) {
    const line = next.lines[index]
    const match = matches[index]
    let ending = fallback
    if (match !== undefined) {
      const preserved = old.endings[match]
      ending = preserved === '' ? fallback : preserved
      oldCursor = match + 1
    } else {
      // Find the next matched old index: if there is an unmatched old line
      // before it, this new line replaced that line and keeps its ending.
      let nextMatchedOld = old.lines.length
      for (let ahead = index + 1; ahead < next.lines.length; ahead++) {
        if (matches[ahead] !== undefined) {
          nextMatchedOld = matches[ahead]
          break
        }
      }
      if (oldCursor < nextMatchedOld && oldCursor < old.lines.length) {
        const preserved = old.endings[oldCursor]
        ending = preserved === '' ? fallback : preserved
        oldCursor += 1
      } else if (oldCursor > 0 && oldCursor - 1 < old.endings.length) {
        const preserved = old.endings[oldCursor - 1]
        ending = preserved === '' ? fallback : preserved
      }
    }
    if (index === next.lines.length - 1 && next.endings[index] === '' && old.endings.at(-1) === '') {
      ending = ''
    }
    result += `${line}${ending}`
  }
  return result
}

function resolvedPath(cwd, path) {
  return resolve(cwd, path)
}

// /dev/fd entries are not traversable on macOS (open(/dev/fd/N/name) ENOENT);
// only Linux procfs fd paths support child lookups.
const FD_BASE = process.platform === 'linux' ? '/proc/self/fd' : undefined

async function openParentDirectory(target, checkAllowed) {
  const parent = dirname(target)
  let realParent
  try {
    realParent = await realpath(parent)
  } catch {
    realParent = parent
  }
  if (FD_BASE === undefined) {
    // Non-Linux hosts have no traversable fd path. Validate the physical
    // parent directory as well as the target and rely on temp+rename. Hold the
    // parent's device/inode identity and re-check it around the write; this
    // narrows the ancestor-swap window (a micro-race before rename remains
    // without native openat/renameat support).
    let before
    try {
      before = await stat(realParent)
    } catch {
      throw new Error(`Failed to write file ${target}`)
    }
    await checkAllowed(realParent)
    await checkAllowed(target)
    const after = await stat(realParent).catch(() => undefined)
    if (after === undefined || after.dev !== before.dev || after.ino !== before.ino) {
      throw new Error(`Failed to write file ${target}`)
    }
    return {
      handle: undefined,
      procfd: realParent,
      parentIdentity: { dev: after.dev, ino: after.ino },
    }
  }
  let handle
  try {
    handle = await open(realParent, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0))
  } catch {
    throw new Error(`Failed to write file ${target}`)
  }
  const procfd = `${FD_BASE}/${handle.fd}`
  try {
    // Validate the physical parent directory itself (rejects an outside
    // symlink-parent whose basename points back inside the workspace), then
    // re-validate the target through the held descriptor.
    await checkAllowed(procfd)
    await checkAllowed(join(procfd, basename(target)))
  } catch (error) {
    try { await handle.close() } catch { /* ignore */ }
    throw error
  }
  return { handle, procfd }
}

async function verifyParentIdentity(parentPath, identity) {
  if (identity === undefined) return
  const info = await stat(parentPath).catch(() => undefined)
  if (info === undefined || info.dev !== identity.dev || info.ino !== identity.ino) {
    throw new Error('parent directory changed during patch')
  }
}

async function writeFileNoFollow(target, content, checkAllowed, options = {}) {
  if (options.unsafe === true) {
    // `mode` applies only when the target does not exist yet, so replacing an
    // existing file keeps its permissions.
    await writeFile(target, content, { encoding: 'utf8', mode: NEW_TEXT_FILE_MODE })
    return
  }
  const { handle, procfd, parentIdentity } = await openParentDirectory(target, checkAllowed)
  const name = basename(target)
  const temporaryName = `.crb-${process.pid}-${randomBytes(6).toString('hex')}.tmp`
  let tempHandle
  let tempPath
  try {
    const existing = await stat(target).catch(() => undefined)
    await verifyParentIdentity(procfd, parentIdentity)
    const mode = existing?.isFile() === true ? (existing.mode & 0o777) : NEW_TEXT_FILE_MODE
    tempPath = join(procfd, temporaryName)
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0)
    tempHandle = await open(tempPath, flags, mode)
    await verifyParentIdentity(procfd, parentIdentity)
    if (existing?.isFile() === true) {
      try { await tempHandle.chmod(existing.mode & 0o777) } catch { /* ignore */ }
    }
    await tempHandle.writeFile(content, 'utf8')
    await tempHandle.close()
    tempHandle = undefined
    await verifyParentIdentity(procfd, parentIdentity)
    // rename replaces the directory entry atomically, never follows a symlink
    // or writes through a hard link to an external/protected inode.
    await rename(tempPath, join(procfd, name))
    tempPath = undefined
  } finally {
    if (tempHandle !== undefined) {
      try { await tempHandle.close() } catch { /* ignore */ }
    }
    if (tempPath !== undefined) {
      try { await unlink(tempPath) } catch { /* ignore */ }
    }
    if (handle !== undefined) {
      try { await handle.close() } catch { /* ignore */ }
    }
  }
}

async function removeFileNoFollow(target, checkAllowed, options = {}) {
  if (options.unsafe === true) {
    await rm(target)
    return
  }
  const { handle, procfd, parentIdentity } = await openParentDirectory(target, checkAllowed)
  try {
    await verifyParentIdentity(procfd, parentIdentity)
    await unlink(join(procfd, basename(target)))
  } finally {
    if (handle !== undefined) {
      try { await handle.close() } catch { /* ignore */ }
    }
  }
}

function verificationError(message) {
  return new Error(`apply_patch verification failed: ${message}`)
}

async function readSourceBytes(source, update) {
  const prefix = update ? `Failed to read file to update ${source}` : `Failed to read ${source}`
  let info
  try {
    info = await stat(source)
  } catch (error) {
    throw verificationError(`${prefix}: ${formatOsErrorDetail(error)}`)
  }
  if (!info.isFile()) {
    throw verificationError(`${prefix}: path \`${source}\` is not a file`)
  }
  try {
    return await readFile(source)
  } catch (error) {
    throw verificationError(`${prefix}: ${formatOsErrorDetail(error)}`)
  }
}

async function readText(source) {
  const bytes = await readSourceBytes(source, true)
  try {
    // ignoreBOM keeps a leading UTF-8 BOM in the decoded text so patch
    // application and rewrite preserve it.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw verificationError(`Failed to read file to update ${source}: invalid UTF-8`)
  }
}

/**
 * Apply a Codex-format patch.
 * @param {string} input raw patch text (without wrapper)
 * @param {string} cwd session working directory
 * @param {{policy?: any}} [options]
 * @returns {Promise<string>} model-visible success text
 */
export async function applyCodexPatch(input, cwd, options = {}) {
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw new Error('apply_patch verification failed: patch input is empty')
  }
  let operations
  try {
    operations = parsePatch(input)
  } catch (error) {
    throw new Error(`apply_patch verification failed: ${error?.message ?? String(error)}`)
  }
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new Error('apply_patch verification failed: No files were modified.')
  }

  const checkAllowed = async (target) => {
    if (options.protectedPolicy !== undefined) {
      let protectedTarget = false
      try {
        protectedTarget = await isProtectedMetadataPath(options.protectedPolicy, target)
      } catch {
        protectedTarget = true
      }
      if (protectedTarget) {
        throw new Error('apply_patch verification failed: [sandbox: file access denied under protected metadata policy]')
      }
    }
    if (options.policy === undefined) return
    try {
      await assertPathAllowed(options.policy, target)
    } catch (error) {
      throw new Error(`apply_patch verification failed: ${error?.message ?? String(error)}`)
    }
  }

  const plannedContents = new Map()
  const planned = []
  for (const op of operations) {
    const source = resolvedPath(cwd, op.path)
    if (op.kind === 'add') {
      await checkAllowed(source)
      plannedContents.set(source, op.content)
      planned.push({ op, source, destination: undefined, content: op.content })
    } else if (op.kind === 'delete') {
      await checkAllowed(source)
      await readSourceBytes(source, false)
      plannedContents.delete(source)
      planned.push({ op, source, destination: undefined, delete: true })
    } else if (op.kind === 'update') {
      await checkAllowed(source)
      const destination = op.moveTo ? resolvedPath(cwd, op.moveTo) : undefined
      if (destination !== undefined) {
        if (destination === source) {
          throw new Error(`apply_patch verification failed: Move destination is the same as source path ${op.path}`)
        }
        await checkAllowed(destination)
      }
      const original = plannedContents.has(source)
        ? plannedContents.get(source)
        : await readText(source)
      const hasBom = original.startsWith('\ufeff')
      const originalBody = hasBom ? original.slice(1) : original
      const result = applyHunks(normalizeLineEndings(originalBody), op.hunks)
      if (!result.ok) {
        const failure = result.failure
        const expected = Array.isArray(failure?.pattern) ? failure.pattern.join('\n') : ''
        throw new Error(`apply_patch verification failed: Failed to find expected lines in ${op.path}:\n${expected}`)
      }
      const content = `${hasBom ? '\ufeff' : ''}${restoreMixedLineEndings(originalBody, result.after)}`
      plannedContents.set(source, content)
      if (destination !== undefined) {
        plannedContents.delete(source)
        plannedContents.set(destination, content)
      }
      planned.push({
        op,
        source,
        destination,
        content,
      })
    } else {
      throw new Error(`Unsupported patch operation: ${op.kind}`)
    }
  }

  const unsafeWrites = options.safeWrites !== true
    && (options.policy === undefined || (options.policy?.mode ?? 'danger-full-access') === 'danger-full-access')
  const completed = []
  for (const item of planned) {
    const { op, source, destination, content, delete: isDelete } = item
    if (isDelete) {
      // Re-check immediately before the effect so a path swapped after
      // preflight (symlink) cannot escape the policy.
      await checkAllowed(source)
      try {
        await removeFileNoFollow(source, checkAllowed, { unsafe: unsafeWrites })
      } catch (error) {
        if (/\[sandbox: file access denied under/.test(error?.message ?? '')) throw error
        throw new Error(`Failed to delete file ${source}`)
      }
      completed.push({ kind: 'delete', path: op.path, line: op.lineNumber })
      continue
    }
    if (op.kind === 'add') {
      await checkAllowed(source)
      try {
        await mkdir(dirname(source), { recursive: true })
        await checkAllowed(source)
        await writeFileNoFollow(source, content, checkAllowed, { unsafe: unsafeWrites })
      } catch (error) {
        if (/\[sandbox: file access denied under/.test(error?.message ?? '')) throw error
        throw new Error(`Failed to write file ${source}`)
      }
      completed.push({ kind: 'add', path: op.path, line: op.lineNumber })
      continue
    }
    if (op.kind === 'update') {
      if (destination !== undefined) {
        await checkAllowed(destination)
        let sameMoveTarget = false
        try {
          const [sourceReal, destinationReal] = await Promise.all([realpath(source), realpath(destination)])
          sameMoveTarget = sourceReal === destinationReal
        } catch {
          try {
            const [sourceParent, destinationParent] = await Promise.all([realpath(dirname(source)), realpath(dirname(destination))])
            sameMoveTarget = sourceParent === destinationParent && basename(source) === basename(destination)
          } catch {
            sameMoveTarget = false
          }
        }
        try {
          await mkdir(dirname(destination), { recursive: true })
          await checkAllowed(destination)
          await writeFileNoFollow(destination, content, checkAllowed, { unsafe: unsafeWrites })
        } catch (error) {
          if (/\[sandbox: file access denied under/.test(error?.message ?? '')) throw error
          throw new Error(`Failed to write file ${destination}`)
        }
        // Moving a file onto one of its own aliases (symlinked directory,
        // hard link, case-insensitive volume) must not delete the file after
        // writing it.
        if (!sameMoveTarget) {
          await checkAllowed(source)
          try {
            await removeFileNoFollow(source, checkAllowed, { unsafe: unsafeWrites })
          } catch (error) {
            if (/\[sandbox: file access denied under/.test(error?.message ?? '')) throw error
            throw new Error(`Failed to delete file ${source}`)
          }
        }
        completed.push({ kind: 'update', path: op.moveTo, line: op.lineNumber })
      } else {
        await checkAllowed(source)
        try {
          await mkdir(dirname(source), { recursive: true })
          await checkAllowed(source)
          await writeFileNoFollow(source, content, checkAllowed, { unsafe: unsafeWrites })
        } catch (error) {
          if (/\[sandbox: file access denied under/.test(error?.message ?? '')) throw error
          throw new Error(`Failed to write file ${source}`)
        }
        completed.push({ kind: 'update', path: op.path, line: op.lineNumber })
      }
    }
  }

  const lines = ['Success. Updated the following files:']
  for (const kind of ['add', 'update', 'delete']) {
    for (const item of completed.filter((entry) => entry.kind === kind)) {
      const marker = kind === 'add' ? 'A' : kind === 'delete' ? 'D' : 'M'
      lines.push(`${marker} ${item.path}`)
    }
  }
  return lines.join('\n')
}


/**
 * Wrap a successful apply_patch result the way Codex's apply_patch emitter does:
 * the same exit-code/wall-time/output header used for exec-style tool output.
 * The body keeps its trailing newline so tool history matches the official CLI.
 */
export function formatApplyPatchExecOutput(content, wallTimeMs) {
  const seconds = Math.round(Math.max(0, Number(wallTimeMs) || 0) / 100) / 10
  const text = String(content ?? '')
  const body = text.endsWith('\n') ? text : `${text}\n`
  return `Exit code: 0\nWall time: ${seconds} seconds\nOutput:\n${body}`
}

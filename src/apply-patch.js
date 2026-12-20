// Codex-style apply_patch implementation built on the vendored DSH fs-patch
// parser/matcher (which is itself adapted from Codex's rust implementation).
// Preflight checks every operation before touching the filesystem.

import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { applyHunks, parsePatch } from '../vendor/dsh-fs-patch.js'
import { assertPathAllowed } from './policy.js'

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

async function readText(path) {
  try {
    const bytes = await readFile(path)
    try {
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
    } catch {
      return { invalid: true }
    }
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'EISDIR')) return undefined
    throw error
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
      let info
      try {
        info = await stat(source)
      } catch (error) {
        if (error?.code === 'ENOENT') {
          throw new Error(`apply_patch verification failed: Failed to delete file ${source}: No such file or directory (os error 2)`)
        }
        throw error
      }
      if (info.isDirectory()) {
        throw new Error(`apply_patch verification failed: Failed to delete file ${op.path}: path is a directory`)
      }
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
        ? { text: plannedContents.get(source) }
        : await readText(source)
      if (original === undefined) {
        let detail = 'No such file or directory (os error 2)'
        try {
          const info = await stat(source)
          if (info.isDirectory()) detail = 'Is a directory (os error 21)'
        } catch {
          // Keep the ENOENT detail when the file is absent.
        }
        throw new Error(`apply_patch verification failed: Failed to read file to update ${source}: ${detail}`)
      }
      if (original.invalid === true) {
        throw new Error(`apply_patch verification failed: Failed to read file to update ${source}: invalid UTF-8`)
      }
      const result = applyHunks(normalizeLineEndings(original.text), op.hunks)
      if (!result.ok) {
        const failure = result.failure
        const expected = Array.isArray(failure?.pattern) ? failure.pattern.join('\n') : ''
        throw new Error(`apply_patch verification failed: Failed to find expected lines in ${op.path}:\n${expected}`)
      }
      const content = restoreMixedLineEndings(original.text, result.after)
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

  const completed = []
  for (const item of planned) {
    const { op, source, destination, content, delete: isDelete } = item
    if (isDelete) {
      await rm(source)
      completed.push({ kind: 'delete', path: op.path, line: op.lineNumber })
      continue
    }
    if (op.kind === 'add') {
      await mkdir(dirname(source), { recursive: true })
      await writeFile(source, content, 'utf8')
      completed.push({ kind: 'add', path: op.path, line: op.lineNumber })
      continue
    }
    if (op.kind === 'update') {
      await mkdir(dirname(source), { recursive: true })
      if (destination !== undefined) {
        await mkdir(dirname(destination), { recursive: true })
        await writeFile(destination, content, 'utf8')
        await rm(source)
        completed.push({ kind: 'update', path: op.moveTo, line: op.lineNumber })
      } else {
        await writeFile(source, content, 'utf8')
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

// Codex review target parsing, prompt rendering, and review model selection.
//
// Mirrors `codex exec review` (rust-v0.179.0): `--uncommitted`, `--base
// <branch>`, `--commit <sha> [--title <title>]`, and custom instructions, plus
// the `review_model` config override used by the review sub-agent thread.

import { execFileSync } from 'node:child_process'
import { resolveReviewModelProfile } from './model-profiles.js'

export const REVIEW_UNCOMMITTED_PROMPT =
  'Review the current code changes (staged, unstaged, and untracked files) and provide prioritized findings.'

const REVIEW_BASE_BRANCH_PROMPT_BACKUP = "Review the code changes against the base branch '{{branch}}'. Start by finding the merge diff between the current branch and {{branch}}'s upstream e.g. (`git merge-base HEAD \"$(git rev-parse --abbrev-ref \"{{branch}}@{upstream}\")\"`), then run `git diff` against that SHA to see what changes we would merge into the {{branch}} branch. Provide prioritized, actionable findings."

export function reviewBaseBranchPrompt(branch, mergeBaseSha) {
  return `Review the code changes against the base branch '${branch}'. The merge base commit for this comparison is ${mergeBaseSha}. Run \`git diff ${mergeBaseSha}\` to inspect the changes relative to ${branch}. Provide prioritized, actionable findings.`
}

export function reviewBaseBranchBackupPrompt(branch) {
  return REVIEW_BASE_BRANCH_PROMPT_BACKUP.replaceAll('{{branch}}', () => branch)
}

export function reviewCommitPrompt(sha, title) {
  return title === undefined
    ? `Review the code changes introduced by commit ${sha}. Provide prioritized, actionable findings.`
    : `Review the code changes introduced by commit ${sha} ("${title}"). Provide prioritized, actionable findings.`
}

function flagError(message) {
  return new Error(message)
}

function readFlagValue(input, index, flagLabel) {
  // `index` points at the first character after the flag token (or after `=`).
  let cursor = index
  while (cursor < input.length && /\s/.test(input[cursor])) cursor += 1
  if (cursor >= input.length) {
    throw flagError(`a value is required for '${flagLabel}' but none was supplied`)
  }
  const quote = input[cursor] === '"' || input[cursor] === "'" ? input[cursor] : undefined
  if (quote === undefined) {
    let end = cursor
    while (end < input.length && !/\s/.test(input[end])) end += 1
    return { value: input.slice(cursor, end), next: end }
  }
  const start = cursor + 1
  cursor = start
  let value = ''
  while (cursor < input.length) {
    const char = input[cursor]
    if (quote === '"' && char === '\\' && cursor + 1 < input.length) {
      value += input[cursor + 1]
      cursor += 2
      continue
    }
    if (char === quote) return { value, next: cursor + 1 }
    value += char
    cursor += 1
  }
  throw flagError(`unterminated quoted value for '${flagLabel}'`)
}

function parseInlineValue(raw, flagLabel) {
  if (raw.length === 0) return ''
  const quote = raw[0] === '"' || raw[0] === "'" ? raw[0] : undefined
  if (quote === undefined) return raw
  let cursor = 1
  let value = ''
  while (cursor < raw.length) {
    const char = raw[cursor]
    if (quote === '"' && char === '\\' && cursor + 1 < raw.length) {
      value += raw[cursor + 1]
      cursor += 2
      continue
    }
    if (char === quote) {
      if (raw.slice(cursor + 1).trim().length > 0) {
        throw flagError(`unexpected trailing characters for '${flagLabel}'`)
      }
      return value
    }
    value += char
    cursor += 1
  }
  throw flagError(`unterminated quoted value for '${flagLabel}'`)
}

/**
 * Parse the raw text following `/codex-review` (or the official review
 * options) into a ReviewTarget-shaped object.
 * @param {string} rawInput
 * @returns {{kind:'uncommitted'} | {kind:'base', branch:string} | {kind:'commit', sha:string, title?:string} | {kind:'custom', instructions:string}}
 */
export function parseReviewInput(rawInput = '') {
  const input = String(rawInput ?? '')
  const trimmedStart = input.trimStart()
  if (trimmedStart.length === 0) return { kind: 'uncommitted' }

  let index = input.length - trimmedStart.length
  let target
  let title
  const seenFlags = new Set()

  const targetLabel = (kind) => kind === 'uncommitted'
    ? '--uncommitted'
    : kind === 'base' ? '--base <BRANCH>' : '--commit <SHA>'

  const setTarget = (next) => {
    if (target !== undefined) {
      throw flagError(`the argument '${targetLabel(target.kind)}' cannot be used with '${targetLabel(next.kind)}'`)
    }
    target = next
  }

  while (index < input.length) {
    const whitespaceStart = index
    while (index < input.length && /\s/.test(input[index])) index += 1
    if (index >= input.length) break
    if (!input.startsWith('--', index)) {
      // Everything from the first non-option character onward is custom
      // instructions, preserving the existing `/codex-review <instructions>`
      // behavior (including prompts that mention flag-like words later).
      index = whitespaceStart
      break
    }
    const tokenStart = index
    if (input.startsWith('--', index)
      && (index + 2 >= input.length || /\s/.test(input[index + 2]))) {
      // `--` terminates option parsing.
      const rest = input.slice(index + 2).trim()
      if (rest.length === 0) {
        if (target === undefined) throw flagError('Review prompt cannot be empty')
        break
      }
      if (target !== undefined) {
        throw flagError(`the argument '${targetLabel(target.kind)}' cannot be used with '[PROMPT]'`)
      }
      return { kind: 'custom', instructions: rest }
    }
    let tokenEnd = index
    let quoteState
    while (tokenEnd < input.length) {
      const char = input[tokenEnd]
      if (quoteState !== undefined) {
        if (quoteState === '"' && char === '\\' && tokenEnd + 1 < input.length) {
          tokenEnd += 2
          continue
        }
        if (char === quoteState) quoteState = undefined
        tokenEnd += 1
        continue
      }
      if (/\s/.test(char)) break
      if (char === '"' || char === "'") quoteState = char
      tokenEnd += 1
    }
    let token = input.slice(tokenStart, tokenEnd)
    let inlineValue
    const equalsIndex = token.indexOf('=')
    if (equalsIndex !== -1) {
      inlineValue = token.slice(equalsIndex + 1)
      token = token.slice(0, equalsIndex)
    }
    const consumeValue = (label) => {
      if (inlineValue !== undefined) {
        index = tokenEnd
        return parseInlineValue(inlineValue, label)
      }
      const parsed = readFlagValue(input, tokenEnd, label)
      index = parsed.next
      return parsed.value
    }
    if (seenFlags.has(token)) {
      const label = token === '--base' ? '--base <BRANCH>'
        : token === '--commit' ? '--commit <SHA>'
          : token === '--title' ? '--title <TITLE>'
            : token
      throw flagError(`the argument '${label}' cannot be used multiple times`)
    }
    if (token === '--uncommitted') {
      if (inlineValue !== undefined) throw flagError("unexpected value for '--uncommitted'")
      seenFlags.add(token)
      setTarget({ kind: 'uncommitted' })
      index = tokenEnd
      continue
    }
    if (token === '--base') {
      seenFlags.add(token)
      const branch = consumeValue('--base <BRANCH>')
      if (branch.length === 0) throw flagError('branch must not be empty')
      setTarget({ kind: 'base', branch })
      continue
    }
    if (token === '--commit') {
      seenFlags.add(token)
      const sha = consumeValue('--commit <SHA>')
      if (sha.length === 0) throw flagError('sha must not be empty')
      setTarget({ kind: 'commit', sha })
      continue
    }
    if (token === '--title') {
      seenFlags.add(token)
      const value = consumeValue('--title <TITLE>').trim()
      title = value.length > 0 ? value : undefined
      continue
    }
    throw flagError(`unexpected argument '${token}' found`)
  }

  if (index < input.length) {
    const remainder = input.slice(index).trim()
    if (remainder.length > 0) {
      if (target !== undefined) {
        throw flagError(`the argument '${targetLabel(target.kind)}' cannot be used with '[PROMPT]'`)
      }
      return { kind: 'custom', instructions: remainder }
    }
  }

  if (target === undefined) {
    if (title !== undefined) {
      throw flagError("the following required arguments were not provided:\n  --commit <SHA>")
    }
    return { kind: 'custom', instructions: '' }
  }
  if (target.kind === 'commit') {
    return title === undefined
      ? { kind: 'commit', sha: target.sha }
      : { kind: 'commit', sha: target.sha, title }
  }
  return target
}

function defaultRunGit(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch (error) {
    const stderr = typeof error?.stderr === 'string'
      ? error.stderr.trim()
      : error?.stderr !== undefined ? String(error.stderr).trim() : ''
    const status = error?.status ?? error?.code ?? 'error'
    const detail = stderr.length > 0 ? `: ${stderr}` : ''
    throw new Error(`git ${args.join(' ')} failed (status ${status})${detail}`)
  }
}

function resolveCommitGitRef(runGit, cwd, ref) {
  try {
    return runGit(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], cwd).trim()
  } catch {
    return undefined
  }
}

export function resolveBaseBranchPrompt(branch, options = {}) {
  if (typeof branch !== 'string' || branch.length === 0) throw new Error('branch must not be empty')
  const cwd = options.cwd ?? process.cwd()
  const runGit = options.runGit ?? defaultRunGit
  const headSha = runGit(['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'], cwd).trim()
  if (headSha.length === 0) throw new Error('cannot resolve HEAD commit')
  const baseSha = resolveCommitGitRef(runGit, cwd, branch)
  if (baseSha === undefined || baseSha.length === 0) {
    return reviewBaseBranchBackupPrompt(branch)
  }
  let mergeBase
  try {
    mergeBase = runGit([
      '-c', 'safe.bareRepository=explicit',
      '-c', 'core.hooksPath=/dev/null',
      'merge-base', headSha, baseSha,
    ], cwd).trim()
  } catch (error) {
    throw new Error(`git command \`git -c safe.bareRepository=explicit -c core.hooksPath=/dev/null merge-base ${headSha} ${baseSha}\` failed: ${error?.message ?? error}`)
  }
  if (mergeBase.length === 0) {
    throw new Error(`git merge-base ${headSha} ${baseSha} produced no merge base`)
  }
  return reviewBaseBranchPrompt(branch, mergeBase)
}

export function resolveReviewPrompt(target, options = {}) {
  switch (target?.kind) {
    case 'uncommitted':
      return REVIEW_UNCOMMITTED_PROMPT
    case 'base':
      return resolveBaseBranchPrompt(target.branch, options)
    case 'commit':
      return reviewCommitPrompt(target.sha, target.title)
    case 'custom': {
      const prompt = String(target.instructions ?? '').trim()
      if (prompt.length === 0) throw new Error('Review prompt cannot be empty')
      return prompt
    }
    default:
      throw new Error('unknown review target')
  }
}

export function reviewRequestMessageForTarget(target, options = {}) {
  return {
    role: 'user',
    source: { kind: 'codex-review', form: 'instructions' },
    content: [{ type: 'text', text: resolveReviewPrompt(target, options) }],
  }
}

export function reviewRequestMessage(rawInput = '', options = {}) {
  return reviewRequestMessageForTarget(parseReviewInput(rawInput), options)
}

export function normalizeReviewModel(value) {
  if (typeof value !== 'string') return undefined
  return value
}

export function resolveReviewModel(config = {}) {
  const value = normalizeReviewModel(config?.reviewModel ?? config?.review_model)
  if (value === undefined) return undefined
  if (value.trim().length === 0) throw new Error('reviewModel must not be empty')
  return value
}

/**
 * Mirror `codex-rs/core/src/session/review.rs`: when a review model override
 * differs from the parent model and the requested effort is unsupported by the
 * review model, use the middle supported level (or the review model default).
 * An omitted/defaulted effort follows the review model's default.
 */
export function adjustReviewEffort({ parentModel, reviewModel, effort, defaulted = false } = {}) {
  if (reviewModel === undefined || reviewModel === parentModel) return effort
  const { profile, synthetic } = resolveReviewModelProfile(reviewModel)
  // Codex skips effort clamping for Synthetic fallback metadata.
  if (synthetic) return effort
  if (defaulted || effort === undefined) {
    return profile?.defaultReasoningLevel ?? effort
  }
  const levels = profile?.supportedReasoningLevels
  if (Array.isArray(levels) && levels.length > 0 && !levels.includes(effort)) {
    return levels[Math.floor((levels.length - 1) / 2)] ?? profile?.defaultReasoningLevel ?? effort
  }
  return effort
}

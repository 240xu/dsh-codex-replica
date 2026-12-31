// Codex-style unified exec session manager for exec_command / write_stdin.
//
// This mirrors the model-visible behavior of Codex's unified_exec tool:
// a command may finish within its yield window (returning an exit code) or
// keep running under a numeric session id that later write_stdin calls use.
// The implementation is deliberately self-contained (Node builtins only).
// `tty: true` allocates a real PTY through util-linux `script`; `tty: false`
// uses pipes with stdin closed, matching Codex's `stdin_open: tty ||
// pipe_stdin` (pipe_stdin is false for unified exec).

import { spawn } from 'node:child_process'
import { randomBytes, randomInt } from 'node:crypto'
import { existsSync } from 'node:fs'
import { userInfo } from 'node:os'
import { resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { applySnapshotEnv, isSnapshotEnvKeyAllowed, unifiedExecChildEnv } from './env.js'
import { findProtectedMetadataHardlinkAliases, protectWorkspaceMetadata } from './exec-carveout.js'
import { protocolUuid } from './protocol-ids.js'
import { captureLoginShellEnv, shellSnapshotKind } from './shell-snapshot.js'

const DEFAULT_EXEC_YIELD_MS = 10_000
const MIN_EXEC_YIELD_MS = 250
const MAX_EXEC_YIELD_MS = 30_000
const DEFAULT_WRITE_YIELD_MS = 250
const DEFAULT_EMPTY_POLL_YIELD_MS = 5_000
const MAX_WRITE_YIELD_MS = 300_000
const DEFAULT_MAX_OUTPUT_TOKENS = 10_000
// Codex's gpt-5.5 catalog truncation_policy is tokens:10000; a larger
// max_output_tokens request is capped by that model policy.
const MODEL_TRUNCATION_TOKENS = 10_000
const INTERRUPT = '\u0003'
const MAX_OUTPUT_BYTES = 1024 * 1024
const MAX_SESSIONS = 64
// Codex allocates production process ids randomly in 1000..=99999 and retries
// on collision with a retained process.
const MIN_PROCESS_ID = 1000
const MAX_PROCESS_ID = 99_999
// Managers are shared across agent sessions, so cap each session's share to
// keep one conversation from exhausting capacity or evicting another's.
const MAX_SESSIONS_PER_SESSION = 16
const MAX_SNAPSHOT_SESSIONS = 16
const EXEC_FAILURE_MAX_BYTES = 900

async function protectWorkspaceMetadataForExec(argv, options) {
  const hardlinkAliases = await findProtectedMetadataHardlinkAliases(argv, options)
  return protectWorkspaceMetadata(argv, { ...options, hardlinkAliases })
}

export const WRITE_STDIN_BYPASS_REASON = 'Send input to an existing terminal. This terminal was launched outside the sandbox, bypassing any managed network proxy. The cwd is its launch directory; the terminal\'s current directory and state may have changed.'
export const WRITE_STDIN_DRIFT_REASON = 'Send input to an existing terminal. This terminal retains sandbox or network settings that differ from the current permissions. The cwd is its launch directory; the terminal\'s current directory and state may have changed.'

function terminalPolicyKey(policy) {
  if (policy === undefined || policy === null) return undefined
  const mode = typeof policy.mode === 'string' ? policy.mode : 'danger-full-access'
  const networkAccess = policy.networkAccess === 'enabled'
    || policy.networkAccess === 'restricted'
    || policy.networkAccess === 'disabled'
    ? policy.networkAccess
    : (mode === 'danger-full-access' ? 'enabled' : 'restricted')
  return JSON.stringify({
    mode,
    workspaceRoot: typeof policy.workspaceRoot === 'string' ? resolve(policy.workspaceRoot) : undefined,
    additionalWritableRoots: Array.isArray(policy.additionalWritableRoots)
      ? policy.additionalWritableRoots.map((root) => resolve(root)).sort()
      : [],
    networkAccess,
  })
}

export function writeStdinApprovalRequirement(session, currentPolicy, chars) {
  if (session === undefined || session === null) return undefined
  const input = typeof chars === 'string' ? chars : ''
  if (input.length === 0) return undefined
  if (!session.tty && input === INTERRUPT) return undefined
  const bypassed = session.launchSandboxPermissions === 'require_escalated'
  const launchKey = session.launchPolicyKey ?? terminalPolicyKey(session.launchPolicy)
  const currentKey = terminalPolicyKey(currentPolicy)
  const drifted = !bypassed
    && launchKey !== undefined
    && currentKey !== undefined
    && launchKey !== currentKey
  if (!bypassed && !drifted) return undefined
  if (input.includes('\0')) {
    return { error: 'terminal input contains a NUL byte and cannot be reviewed safely' }
  }
  return {
    reason: bypassed ? WRITE_STDIN_BYPASS_REASON : WRITE_STDIN_DRIFT_REASON,
    sandboxPermissions: 'require_escalated',
  }
}

const SIGNAL_NUMBERS = Object.freeze({
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGKILL: 9,
  SIGTERM: 15,
})

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

function combineAbortSignals(primary, secondary) {
  if (!primary) return { signal: secondary, cleanup: () => {} }
  if (primary.aborted) return { signal: primary, cleanup: () => {} }
  if (secondary.aborted) return { signal: secondary, cleanup: () => {} }
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  primary.addEventListener('abort', onAbort, { once: true })
  secondary.addEventListener('abort', onAbort, { once: true })
  return {
    signal: controller.signal,
    cleanup: () => {
      primary.removeEventListener('abort', onAbort)
      secondary.removeEventListener('abort', onAbort)
    },
  }
}

// Official Codex's default session shell comes from the account's passwd
// entry (not $SHELL), with bash then sh fallbacks on Linux. Keep DSH's
// snapshot-supported shells (bash/sh/dash) and ignore unsupported defaults
// rather than introducing zsh/fish dependencies.
function resolveDefaultSessionShell() {
  let passwdShell
  try {
    passwdShell = userInfo().shell
  } catch {
    passwdShell = undefined
  }
  if (
    typeof passwdShell === 'string'
    && passwdShell.length > 0
    && existsSync(passwdShell)
    && shellSnapshotKind(passwdShell) !== null
  ) {
    return passwdShell
  }
  for (const candidate of ['/bin/bash', '/usr/bin/bash', '/bin/sh']) {
    if (existsSync(candidate)) return candidate
  }
  if (typeof process.env.SHELL === 'string' && process.env.SHELL.length > 0) return process.env.SHELL
  return '/bin/bash'
}

function signalExitCode(signal, tty) {
  if (signal === null || signal === undefined) return undefined
  if (tty) return 1
  const number = SIGNAL_NUMBERS[signal]
  return number === undefined ? 1 : 128 + number
}

function networkDisabledForPolicy(policy) {
  if (policy === undefined || policy === null) return false
  if (policy.networkAccess === 'enabled') return false
  if (policy.networkAccess === 'disabled') return true
  return typeof policy.mode === 'string' && policy.mode !== 'danger-full-access'
}

function clampNumber(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

function approxTokensFromBytes(bytes) {
  return Math.ceil(bytes / 4)
}

function floorCharBoundary(buffer, index) {
  let cursor = Math.min(index, buffer.length)
  while (cursor > 0 && cursor < buffer.length && (buffer[cursor] & 0xc0) === 0x80) cursor -= 1
  return cursor
}

function ceilCharBoundary(buffer, index) {
  let cursor = Math.min(index, buffer.length)
  while (cursor < buffer.length && (buffer[cursor] & 0xc0) === 0x80) cursor += 1
  return cursor
}

function countLines(text) {
  if (text.length === 0) return 0
  const lines = text.split(/\r?\n/)
  if (lines[lines.length - 1] === '') lines.pop()
  return lines.length
}

/**
 * Codex's formatted_truncate_text for a token budget:
 * a warning header, total line count, then the retained head/tail with a
 * token-count marker outside the retained budget.
 */
function truncateWithTokenBudget(text, maxTokens) {
  const bytes = Buffer.from(text, 'utf8')
  const originalTokenCount = approxTokensFromBytes(bytes.length)
  const maxBytes = maxTokens * 4
  if (bytes.length <= maxBytes) return { text, originalTokenCount }
  const leftBudget = Math.floor(maxBytes / 2)
  const rightBudget = maxBytes - leftBudget
  const prefixEnd = floorCharBoundary(bytes, leftBudget)
  const suffixStart = ceilCharBoundary(bytes, Math.max(0, bytes.length - rightBudget))
  const prefix = bytes.subarray(0, prefixEnd).toString('utf8')
  const suffix = bytes.subarray(suffixStart).toString('utf8')
  const removedTokens = approxTokensFromBytes(bytes.length - maxBytes)
  const marker = `…${removedTokens} tokens truncated…`
  const warning = `Warning: truncated output (original token count: ${originalTokenCount})\n`
    + `Total output lines: ${countLines(text)}\n\n`
  return {
    text: `${warning}${prefix}${marker}${suffix}`,
    originalTokenCount,
  }
}

function chunkId() {
  return randomBytes(3).toString('hex')
}

function ownerKey(sessionId) {
  return sessionId === undefined || sessionId === null ? '' : String(sessionId)
}

function truncateMiddleUtf8(text, maxBytes) {
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= maxBytes) return text
  const marker = '…'
  const budget = maxBytes - Buffer.byteLength(marker, 'utf8')
  const left = Math.floor(budget / 2)
  const right = budget - left
  const prefix = buffer.subarray(0, floorCharBoundary(buffer, left)).toString('utf8')
  const suffix = buffer.subarray(ceilCharBoundary(buffer, buffer.length - right)).toString('utf8')
  return `${prefix}${marker}${suffix}`
}

function spawnFailureText(message) {
  return truncateMiddleUtf8(`exec_command failed: ${message}`, EXEC_FAILURE_MAX_BYTES)
}

function formatExecOutput({
  chunk,
  wallTimeSeconds,
  exitCode,
  sessionId,
  originalTokenCount,
  output,
}) {
  const sections = []
  if (chunk !== undefined) sections.push(`Chunk ID: ${chunk}`)
  sections.push(`Wall time: ${wallTimeSeconds.toFixed(4)} seconds`)
  if (exitCode !== undefined) sections.push(`Process exited with code ${exitCode}`)
  if (sessionId !== undefined) sections.push(`Process running with session ID ${sessionId}`)
  if (originalTokenCount !== undefined) sections.push(`Original token count: ${originalTokenCount}`)
  sections.push('Output:')
  return `${sections.join('\n')}\n${output}`
}

function wait(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}

const execSessionManagers = new Set()

// Codex exposes a `<command_sessions>` world-state fragment listing retained
// unified exec sessions (running or exited-but-uncollected). The responses
// transport reads this snapshot for the current session id.
export function takeCompletedExecOrigin(sessionIdValue, agentSessionId) {
  const id = Number(sessionIdValue)
  if (!Number.isFinite(id)) return undefined
  for (const manager of execSessionManagers) {
    const entry = manager.completedOrigins?.get(id)
    if (entry === undefined) continue
    if (agentSessionId !== undefined && entry.sessionId !== agentSessionId) continue
    manager.completedOrigins.delete(id)
    return entry.origin
  }
  return undefined
}

export function commandSessionsSnapshot(sessionId) {
  const out = []
  for (const manager of execSessionManagers) {
    for (const session of manager.sessions.values()) {
      if (sessionId !== undefined && session.sessionId !== sessionId) continue
      out.push({
        sessionId: session.id,
        status: session.exited ? 'exited' : 'running',
        inUse: session.inUse === true,
      })
    }
  }
  out.sort((left, right) => left.sessionId - right.sessionId)
  if (out.length > MAX_SNAPSHOT_SESSIONS) {
    const omitted = out.length - MAX_SNAPSHOT_SESSIONS
    const bounded = out.slice(0, MAX_SNAPSHOT_SESSIONS)
    bounded.omitted = omitted
    return bounded
  }
  return out
}

export class ExecSessionManager {
  constructor(options = {}) {
    /** @type {Map<number, any>} */
    this.sessions = new Map()
    this.locks = new Map()
    this.live = new Set()
    this.completedOrigins = new Map()
    this.pendingByOwner = new Map()
    this.pendingSpawns = 0
    this.shellSnapshots = new Map()
    this.disposed = false
    this.disposeController = new AbortController()
    const configuredShell = options.defaultShell ?? options.sessionShell
    this.defaultShell = typeof configuredShell === 'string' && configuredShell.length > 0
      ? configuredShell
      : resolveDefaultSessionShell()
    this._randomInt = typeof options.randomInt === 'function' ? options.randomInt : randomInt
    execSessionManagers.add(this)
  }

  _allocateProcessId() {
    for (;;) {
      const id = this._randomInt(MIN_PROCESS_ID, MAX_PROCESS_ID + 1)
      if (!this.sessions.has(id)) return id
    }
  }

  async _getLoginShellSnapshot({ shell, cwd, sessionId, signal, confine }) {
    const key = `${ownerKey(sessionId)}\0${shell}\0${resolve(cwd)}`
    let pending = this.shellSnapshots.get(key)
    if (pending === undefined) {
      pending = captureLoginShellEnv({
        shell,
        cwd,
        signal,
        confine,
        isAllowedKey: isSnapshotEnvKeyAllowed,
      }).then((captured) => {
        if (captured === undefined && this.shellSnapshots.get(key) === pending) {
          this.shellSnapshots.delete(key)
        }
        return captured
      }).catch(() => {
        if (this.shellSnapshots.get(key) === pending) this.shellSnapshots.delete(key)
        return undefined
      })
      this.shellSnapshots.set(key, pending)
    }
    return await pending
  }

  async _spawn(command, options, cwd, signal, tty, sessionId, policy) {
    if (this.disposed) throw new Error('exec session manager disposed')
    const sessionShell = this.defaultShell
    const shell = options.shell || sessionShell
    const login = options.login !== false
    const selectionCwd = options.selectionCwd ?? cwd
    const baseEnv = unifiedExecChildEnv({
      sessionId: protocolUuid(sessionId),
      threadId: protocolUuid(options.threadId ?? sessionId),
      toolCallId: options.toolCallId ?? options.origin?.callId,
      permissionProfile: options.permissionProfile ?? policy?.activePermissionProfile?.id,
      networkDisabled: networkDisabledForPolicy(policy),
      extra: options.env ?? {},
    })
    const sandboxNeeded = policy !== undefined && policy.mode !== 'danger-full-access'
    if (sandboxNeeded && (options.sandbox === undefined || typeof options.sandbox.confine !== 'function')) {
      const error = new Error(`SANDBOX_UNAVAILABLE: sandbox mode "${policy.mode}" is requested but no sandbox service is composed`)
      error.code = 'SANDBOX_UNAVAILABLE'
      throw error
    }
    const sandbox = options.sandbox
    const sandboxOptions = sandboxNeeded
      ? {
        mode: policy.mode,
        workspaceRoot: policy.workspaceRoot ?? cwd,
        ...(Array.isArray(policy.additionalWritableRoots)
          ? { additionalWritableRoots: policy.additionalWritableRoots }
          : {}),
        ...(typeof policy.sessionId === 'string' ? { sessionId: policy.sessionId } : {}),
      }
      : undefined
    let env = baseEnv
    let shellArg = login ? '-lc' : '-c'
    // Official v1 snapshots are captured with the session/user shell, while a
    // per-call `shell` only selects the inner `-c` command shell. A requested
    // sh/dash therefore runs `sh -c` under the session snapshot, and a sh
    // session restores /etc/profile, ~/.profile, and $ENV before inner -c.
    if (
      login
      && shellSnapshotKind(sessionShell) !== null
      && shellSnapshotKind(shell) !== null
      && resolve(cwd) === resolve(selectionCwd)
    ) {
      const captureSignal = combineAbortSignals(signal, this.disposeController.signal)
      let captured
      try {
        captured = await this._getLoginShellSnapshot({
          shell: sessionShell,
          cwd,
          sessionId,
          signal: captureSignal.signal,
          confine: sandboxNeeded
            ? async (captureArgv) => {
              const capturePrepared = await sandbox.confine(captureArgv, sandboxOptions)
              if (policy.mode !== 'workspace-write') return capturePrepared
              if (
                !Array.isArray(capturePrepared?.argv)
                || capturePrepared.argv.length === 0
                || capturePrepared.argv.some((part) => typeof part !== 'string')
              ) {
                return capturePrepared
              }
              const protectedCapture = await protectWorkspaceMetadataForExec(capturePrepared.argv, {
                originalArgv: captureArgv,
                policy: sandboxOptions,
                prepared: capturePrepared,
              })
              return { ...capturePrepared, argv: protectedCapture.argv, cleanup: protectedCapture.cleanup }
            }
            : undefined,
        })
      } finally {
        captureSignal.cleanup()
      }
      if (captured !== undefined) {
        env = applySnapshotEnv(baseEnv, captured, { extra: options.env ?? {} })
        // Official snapshot wrapping runs the user script through `<shell> -c`
        // after sourcing the snapshot; the inner shell is therefore non-login.
        shellArg = '-c'
      }
    }
    if (this.disposed) throw new Error('exec session manager disposed')
    const originalArgv = [shell, shellArg, command]
    let argv = originalArgv
    let prepared
    if (sandboxNeeded) {
      prepared = await sandbox.confine(argv, sandboxOptions, signal)
      if (this.disposed) {
        if (typeof prepared?.cleanup === 'function') {
          try { prepared.cleanup() } catch { /* best effort */ }
        }
        throw new Error('exec session manager disposed')
      }
      argv = prepared?.argv
      if (!Array.isArray(argv) || argv.length === 0 || argv.some((part) => typeof part !== 'string')) {
        const error = new Error(`SANDBOX_UNAVAILABLE: sandbox mode "${policy.mode}" returned no confined argv`)
        error.code = 'SANDBOX_UNAVAILABLE'
        throw error
      }
    }
    let carveoutCleanup = () => {}
    if (policy !== undefined && policy.mode === 'workspace-write') {
      const protectedArgv = await protectWorkspaceMetadataForExec(argv, {
        originalArgv,
        policy: sandboxOptions,
        prepared,
      })
      argv = protectedArgv.argv
      carveoutCleanup = protectedArgv.cleanup
    }
    if (this.disposed) {
      carveoutCleanup()
      throw new Error('exec session manager disposed')
    }
    let child
    try {
      if (tty) {
        // `script -qefc <command> /dev/null` runs <command> attached to a fresh
        // PTY and propagates its exit code. The inner shell invocation is
        // quoted for script's /bin/sh wrapper.
        const inner = argv.map((part) => shellQuote(part)).join(' ')
        child = spawn('script', ['-qefc', inner, '/dev/null'], {
          cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: true,
          windowsHide: true,
        })
      } else {
        child = spawn(argv[0], argv.slice(1), {
          cwd,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true,
          windowsHide: true,
        })
      }
    } catch (error) {
      carveoutCleanup()
      throw error
    }
    const session = {
      id: undefined,
      sessionId,
      child,
      tty,
      interrupted: false,
      chunks: [],
      totalLength: 0,
      exited: false,
      exitCode: undefined,
      exitSignal: undefined,
      startedAt: Date.now(),
      waiters: new Set(),
      inUse: false,
      spawnError: undefined,
      launchPolicy: policy === undefined
        ? undefined
        : {
          mode: policy.mode,
          workspaceRoot: policy.workspaceRoot,
          ...(Array.isArray(policy.additionalWritableRoots)
            ? { additionalWritableRoots: [...policy.additionalWritableRoots] }
            : {}),
          ...(policy.networkAccess === undefined ? {} : { networkAccess: policy.networkAccess }),
          ...(policy.approval === undefined ? {} : { approval: policy.approval }),
        },
      launchPolicyKey: terminalPolicyKey(policy),
      launchSandboxPermissions: options.sandboxPermissions === 'require_escalated'
        ? 'require_escalated'
        : 'use_default',
      launchCwd: cwd,
    }
    this.live.add(child)
    let detachAbortListener
    const cleanupAbortListener = () => {
      if (detachAbortListener !== undefined) {
        detachAbortListener()
        detachAbortListener = undefined
      }
    }
    const notify = () => {
      for (const waiter of session.waiters) waiter()
      session.waiters.clear()
    }
    const appendText = (text) => {
      if (!text) return
      session.chunks.push(text)
      session.totalLength += Buffer.byteLength(text, 'utf8')
      while (session.totalLength > MAX_OUTPUT_BYTES) {
        const first = session.chunks[0]
        const firstBytes = Buffer.byteLength(first, 'utf8')
        const excess = session.totalLength - MAX_OUTPUT_BYTES
        if (firstBytes <= excess) {
          session.chunks.shift()
          session.totalLength -= firstBytes
        } else {
          const buffer = Buffer.from(first, 'utf8')
          let start = excess
          while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start += 1
          const trimmed = buffer.subarray(start).toString('utf8')
          session.chunks[0] = trimmed
          session.totalLength = Buffer.byteLength(trimmed, 'utf8') + session.chunks.slice(1)
            .reduce((sum, chunk) => sum + Buffer.byteLength(chunk, 'utf8'), 0)
        }
      }
    }
    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')
    child.stdout?.on('data', (data) => appendText(stdoutDecoder.write(data)))
    child.stderr?.on('data', (data) => appendText(stderrDecoder.write(data)))
    child.on('error', (error) => {
      cleanupAbortListener()
      carveoutCleanup()
      this.live.delete(child)
      session.spawnError = error?.message ?? String(error)
      session.exited = true
      session.exitCode = null
      notify()
    })
    child.on('close', (code, termSignal) => {
      cleanupAbortListener()
      carveoutCleanup()
      this.live.delete(child)
      appendText(stdoutDecoder.end())
      appendText(stderrDecoder.end())
      session.exited = true
      session.exitCode = code ?? signalExitCode(termSignal, tty) ?? 1
      if (tty && session.interrupted && session.exitCode > 128) session.exitCode = 1
      session.exitSignal = termSignal
      notify()
    })
    if (signal) {
      const onAbort = () => {
        cleanupAbortListener()
        if (!session.exited && child.exitCode === null && child.signalCode === null) {
          killProcessGroup(child, 'SIGKILL')
        }
      }
      if (signal.aborted) {
        onAbort()
      } else {
        signal.addEventListener('abort', onAbort, { once: true })
        detachAbortListener = () => signal.removeEventListener('abort', onAbort)
      }
    }
    return session
  }

  _reclaimExited(owner) {
    for (const [id, existing] of this.sessions) {
      if (ownerKey(existing?.sessionId) !== owner) continue
      if (existing.exited && existing.inUse !== true) {
        this.sessions.delete(id)
        return true
      }
    }
    return false
  }

  _reserveSlot(owner) {
    this.pendingByOwner.set(owner, (this.pendingByOwner.get(owner) ?? 0) + 1)
    this.pendingSpawns += 1
  }

  _releaseSlot(owner) {
    const remaining = (this.pendingByOwner.get(owner) ?? 0) - 1
    if (remaining > 0) this.pendingByOwner.set(owner, remaining)
    else this.pendingByOwner.delete(owner)
    this.pendingSpawns = Math.max(0, this.pendingSpawns - 1)
  }

  _interrupt(session) {
    session.interrupted = true
    if (session.tty && session.child.stdin !== null && !session.child.stdin.destroyed) {
      session.child.stdin.write(INTERRUPT)
    } else {
      killProcessGroup(session.child, 'SIGINT')
    }
  }

  _readNewOutput(session, maxOutputTokens) {
    const fresh = session.chunks.join('')
    session.chunks = []
    session.totalLength = 0
    const requested = clampNumber(
      maxOutputTokens,
      DEFAULT_MAX_OUTPUT_TOKENS,
      1,
      MODEL_TRUNCATION_TOKENS,
    )
    const tokenLimit = Math.min(requested, MODEL_TRUNCATION_TOKENS)
    const { text, originalTokenCount } = truncateWithTokenBudget(fresh, tokenLimit)
    return { text, originalTokenCount }
  }

  async _awaitExitOrTimeout(session, ms, signal) {
    if (session.exited) return
    await new Promise((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        session.waiters.delete(done)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      session.waiters.add(done)
      signal?.addEventListener('abort', done, { once: true })
      if (session.exited || signal?.aborted) done()
    })
  }

  async execCommand(args, cwd, signal, sessionId, options = {}) {
    const started = Date.now()
    const owner = ownerKey(sessionId)
    let ownedCount = this.pendingByOwner.get(owner) ?? 0
    for (const existing of this.sessions.values()) {
      if (ownerKey(existing?.sessionId) === owner) ownedCount += 1
    }
    while (ownedCount >= MAX_SESSIONS_PER_SESSION) {
      if (!this._reclaimExited(owner)) {
        return spawnFailureText(`too many active sessions for this session (${MAX_SESSIONS_PER_SESSION})`)
      }
      ownedCount -= 1
    }
    while (this.sessions.size + this.pendingSpawns >= MAX_SESSIONS) {
      if (!this._reclaimExited(owner)) {
        return spawnFailureText(`too many active sessions (${MAX_SESSIONS})`)
      }
    }
    this._reserveSlot(owner)
    try {
      const yieldMs = clampNumber(
        args.yield_time_ms,
        DEFAULT_EXEC_YIELD_MS,
        MIN_EXEC_YIELD_MS,
        MAX_EXEC_YIELD_MS,
      )
      const tty = args.tty === true
      let session
      try {
        session = await this._spawn(String(args.cmd ?? ''), {
          shell: args.shell,
          login: args.login,
          sandbox: options.sandbox,
          sandboxPermissions: options.sandboxPermissions,
          selectionCwd: options.selectionCwd,
          origin: options.origin,
          permissionProfile: options.permissionProfile,
          threadId: options.threadId,
          toolCallId: options.toolCallId,
          env: options.env,
        }, cwd, signal, tty, sessionId, options.policy)
      } catch (error) {
        if (error?.code === 'SANDBOX_UNAVAILABLE') throw error
        if (error?.code === 'SANDBOX_CARVEOUT_FAILED') {
          const wall = (Date.now() - started) / 1000
          const output = typeof error.output === 'string'
            ? error.output
            : `error building bubblewrap command: Fatal error: ${error.message}\n`
          return formatExecOutput({
            chunk: chunkId(),
            wallTimeSeconds: wall,
            exitCode: 1,
            originalTokenCount: approxTokensFromBytes(Buffer.byteLength(output, 'utf8')),
            output,
          })
        }
        return spawnFailureText(error?.message ?? String(error))
      }
      session.origin = options.origin
      await this._awaitExitOrTimeout(session, yieldMs, signal)
      const wall = (Date.now() - started) / 1000
      if (signal?.aborted) {
        if (!session.exited && session.child.exitCode === null && session.child.signalCode === null) {
          killProcessGroup(session.child, 'SIGKILL')
        }
        return `Wall time: ${wall.toFixed(1)} seconds\naborted by user`
      }
      if (session.spawnError !== undefined) return spawnFailureText(session.spawnError)
      const { text, originalTokenCount } = this._readNewOutput(session, args.max_output_tokens)
      if (session.exited) {
        return formatExecOutput({
          chunk: chunkId(),
          wallTimeSeconds: wall,
          exitCode: session.exitCode ?? 1,
          originalTokenCount,
          output: text,
        })
      }
      const id = this._allocateProcessId()
      session.id = id
      this.sessions.set(id, session)
      return formatExecOutput({
        chunk: chunkId(),
        wallTimeSeconds: wall,
        sessionId: id,
        originalTokenCount,
        output: text,
      })
    } finally {
      this._releaseSlot(owner)
    }
  }

  async writeStdin(args, signal, sessionId) {
    const id = Number(args.session_id)
    const previous = this.locks.get(id) ?? Promise.resolve()
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const queued = previous.then(() => gate)
    this.locks.set(id, queued)
    await previous
    try {
      return await this._writeStdinLocked(args, signal, sessionId, id)
    } finally {
      release()
      if (this.locks.get(id) === queued) this.locks.delete(id)
    }
  }

  writeStdinApproval(sessionKey, processId, currentPolicy, chars) {
    const id = Number(processId)
    const session = this.sessions.get(id)
    if (session === undefined || session.sessionId !== sessionKey) return undefined
    const requirement = writeStdinApprovalRequirement(session, currentPolicy, chars)
    if (requirement === undefined) return undefined
    return { ...requirement, session }
  }

  async _writeStdinLocked(args, signal, sessionId, id) {
    const session = this.sessions.get(id)
    if (session === undefined || session.sessionId !== sessionId) {
      return `write_stdin failed: Unknown process id ${args.session_id}`
    }
    if (session.spawnError !== undefined) return spawnFailureText(session.spawnError)
    const started = Date.now()
    const chars = typeof args.chars === 'string' ? args.chars : ''
    const defaultValue = chars.length > 0 ? DEFAULT_WRITE_YIELD_MS : DEFAULT_EMPTY_POLL_YIELD_MS
    const minValue = chars.length > 0 ? DEFAULT_WRITE_YIELD_MS : DEFAULT_EMPTY_POLL_YIELD_MS
    const maxValue = chars.length > 0 ? MAX_EXEC_YIELD_MS : MAX_WRITE_YIELD_MS
    const yieldMs = clampNumber(args.yield_time_ms, defaultValue, minValue, maxValue)
    if (chars.length > 0) {
      if (session.tty) {
        if (chars === INTERRUPT) session.interrupted = true
        if (session.child.stdin !== null && !session.child.stdin.destroyed) {
          session.child.stdin.write(chars)
        }
      } else if (chars === INTERRUPT) {
        this._interrupt(session)
      } else {
        return 'write_stdin failed: stdin is closed for this session; rerun exec_command with tty=true to keep stdin open'
      }
    }
    session.inUse = true
    try {
      await this._awaitExitOrTimeout(session, yieldMs, signal)
      const wall = (Date.now() - started) / 1000
      if (signal?.aborted) {
        return `aborted by user after ${wall.toFixed(1)}s`
      }
      const { text, originalTokenCount } = this._readNewOutput(session, args.max_output_tokens)
      if (session.exited) {
        if (session.origin !== undefined) {
          this.completedOrigins.set(id, { sessionId: session.sessionId, origin: session.origin })
        }
        this.sessions.delete(id)
        return formatExecOutput({
          chunk: chunkId(),
          wallTimeSeconds: wall,
          exitCode: session.exitCode ?? 1,
          originalTokenCount,
          output: text,
        })
      }
      return formatExecOutput({
        chunk: chunkId(),
        wallTimeSeconds: wall,
        sessionId: id,
        originalTokenCount,
        output: text,
      })
    } finally {
      session.inUse = false
    }
  }

  dispose() {
    this.disposed = true
    this.disposeController.abort()
    for (const child of this.live) {
      killProcessGroup(child, 'SIGKILL')
    }
    this.live.clear()
    this.sessions.clear()
    this.locks.clear()
    this.completedOrigins.clear()
    this.pendingByOwner.clear()
    this.pendingSpawns = 0
    this.shellSnapshots.clear()
    execSessionManagers.delete(this)
  }
}

function killProcessGroup(child, signal) {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, signal)
    else child.kill(signal)
  } catch {
    try {
      child.kill(signal)
    } catch {
      // ignore
    }
  }
}

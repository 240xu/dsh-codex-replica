// Login-shell environment capture for Codex v0.179.0's v1 shell snapshot
// behavior.
//
// Official Codex builds a snapshot with a login shell in the session's
// selection cwd, then runs login:true commands through a non-login `bash -c`
// wrapper that sources the snapshot and re-applies runtime-owned variables.
// The wrapper's inner `exec bash -c` means shell functions, aliases, and
// shopt/set options do not survive into the command; only exported variables
// are observable. We therefore capture the login shell's exported environment
// (host env plus /etc/profile, ~/.profile, and the startup script's ~/.bashrc
// source) and merge it into the command env in memory. This avoids writing or
// re-sourcing a snapshot file and keeps DSH's credential scrubbing intact.

import { spawn } from 'node:child_process'
import { snapshotCaptureEnv } from './env.js'

export const SNAPSHOT_ENV_BEGIN = '\0__DSH_LOGIN_SHELL_ENV_BEGIN__\0'
export const SNAPSHOT_CAPTURE_TIMEOUT_MS = 10_000
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024

/**
 * Bash script run by the login shell to export the post-startup environment as
 * NUL-delimited NAME=VALUE records. The marker lets us ignore any output from
 * /etc/profile, ~/.profile, or ~/.bashrc. Sourcing ~/.bashrc only when BASH_ENV
 * is unset mirrors Codex's shell_startup_script for Bash.
 */
export function snapshotCaptureScript() {
  return [
    'if [ -z "${BASH_ENV-}" ] && [ -n "${HOME-}" ] && [ -r "$HOME/.bashrc" ]; then',
    '  . "$HOME/.bashrc"',
    'fi',
    "printf '\\000__DSH_LOGIN_SHELL_ENV_BEGIN__\\000'",
    'while IFS= read -r __dsh_snapshot_name; do',
    '  case "$__dsh_snapshot_name" in',
    '    ""|[0-9]*|*[!A-Za-z0-9_]*|PWD|OLDPWD) continue ;;',
    '  esac',
    "  printf '%s=%s\\000' \"$__dsh_snapshot_name\" \"${!__dsh_snapshot_name}\"",
    'done < <(compgen -e)',
  ].join('\n')
}

function splitNullRecords(buffer) {
  const records = []
  let start = 0
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== 0) continue
    records.push(buffer.subarray(start, index))
    start = index + 1
  }
  if (start < buffer.length) records.push(buffer.subarray(start))
  return records
}

/**
 * Parse capture output into a plain environment object. Returns undefined when
 * the marker is missing (for example when a startup file exited the shell).
 * Sensitive/DSH/non-inheritable and runtime-owned names are filtered by the
 * caller-supplied predicate.
 */
export function parseSnapshotEnvOutput(output, isAllowedKey) {
  const buffer = Buffer.isBuffer(output) ? output : Buffer.from(String(output), 'utf8')
  const marker = Buffer.from(SNAPSHOT_ENV_BEGIN, 'utf8')
  const markerIndex = buffer.indexOf(marker)
  if (markerIndex < 0) return undefined
  const env = {}
  for (const record of splitNullRecords(buffer.subarray(markerIndex + marker.length))) {
    if (record.length === 0) continue
    const equals = record.indexOf(0x3d)
    if (equals <= 0) continue
    const key = record.subarray(0, equals).toString('utf8')
    if (typeof isAllowedKey === 'function' && !isAllowedKey(key)) continue
    env[key] = record.subarray(equals + 1).toString('utf8')
  }
  return env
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

/**
 * Run the login-shell capture and resolve the captured environment, or
 * undefined on any failure/timeout/abort. `confine`, when supplied, receives
 * the capture argv and returns the sandboxed argv (same shape as
 * sandbox.confine), so capture respects the command's filesystem policy.
 */
export async function captureLoginShellEnv({
  shell,
  cwd,
  env = snapshotCaptureEnv(),
  timeoutMs = SNAPSHOT_CAPTURE_TIMEOUT_MS,
  signal,
  confine,
  isAllowedKey,
} = {}) {
  if (typeof shell !== 'string' || shell.length === 0) return undefined
  let argv = [shell, '-lc', snapshotCaptureScript()]
  let externalCleanup = () => {}
  if (typeof confine === 'function') {
    try {
      const prepared = await confine(argv)
      if (typeof prepared?.cleanup === 'function') externalCleanup = prepared.cleanup
      if (!Array.isArray(prepared?.argv) || prepared.argv.length === 0
        || prepared.argv.some((part) => typeof part !== 'string')) {
        externalCleanup()
        return undefined
      }
      argv = prepared.argv
    } catch {
      return undefined
    }
  }
  if (signal?.aborted) {
    externalCleanup()
    return undefined
  }
  return await new Promise((resolve) => {
    let child
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: true,
        windowsHide: true,
      })
    } catch {
      externalCleanup()
      resolve(undefined)
      return
    }
    const chunks = []
    let size = 0
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const finish = (value) => {
      if (settled) return
      settled = true
      cleanup()
      externalCleanup()
      resolve(value)
    }
    const onAbort = () => {
      killProcessGroup(child, 'SIGKILL')
      finish(undefined)
    }
    const timer = setTimeout(() => {
      killProcessGroup(child, 'SIGKILL')
      finish(undefined)
    }, Math.max(1, Number(timeoutMs) || SNAPSHOT_CAPTURE_TIMEOUT_MS))
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    child.stdout?.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_CAPTURE_BYTES) {
        killProcessGroup(child, 'SIGKILL')
        finish(undefined)
        return
      }
      chunks.push(chunk)
    })
    child.on('error', () => finish(undefined))
    child.on('close', () => {
      if (settled) return
      finish(parseSnapshotEnvOutput(Buffer.concat(chunks), isAllowedKey))
    })
  })
}

// Login-shell environment capture for Codex v0.179.0's v1 shell snapshot
// behavior (Bash and POSIX sh/dash).
//
// Official Codex builds a snapshot with a login shell in the session's
// selection cwd using the session/user shell, then runs login:true commands
// through a non-login wrapper that sources the snapshot and re-applies
// runtime-owned variables before inner `exec <command shell> -c`. The inner
// exec means shell functions, aliases, and shopt/set options do not survive
// into the command; only exported variables are observable. We therefore
// capture the login shell's exported environment (host env plus /etc/profile,
// ~/.profile, Bash's startup script ~/.bashrc source when BASH_ENV is unset,
// or POSIX sh's ENV file) and merge it into the command env in memory. This
// avoids writing or re-sourcing a snapshot file and keeps DSH's credential
// scrubbing intact.

import { spawn } from 'node:child_process'
import { snapshotCaptureEnv } from './env.js'

export const SNAPSHOT_ENV_BEGIN = '\0__DSH_LOGIN_SHELL_ENV_BEGIN__\0'
export const SNAPSHOT_CAPTURE_TIMEOUT_MS = 10_000
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024

// Official Codex's non-evaluating POSIX ENV path expansion helper, adapted to
// DSH-prefixed variables. It supports absolute paths, ~/..., $VAR, ${VAR},
// ${VAR:-default}, ${PATH%%:*}, and optional /suffix forms; unsupported shell
// expressions are returned unchanged rather than executed.
const SH_ENV_PATH_EXPANSION = String.raw`__dsh_snapshot_expand_env() (
  set +u
  __dsh_snapshot_getenv() {
    # Preserve the value separately from lookup status and its formatting newline.
    __dsh_env_expanded=$(
      if command -v printenv >/dev/null 2>&1; then
        printenv "$1"
      elif [ "$1" = PATH ]; then
        [ "@@{PATH+x}" = x ] && printf '%s\n' "$PATH"
      else
        command -p printenv "$1"
      fi && printf '.'
    ) || return 1
    __dsh_env_expanded=@@{__dsh_env_expanded%?}
    __dsh_env_expanded=@@{__dsh_env_expanded%?}
  }
  __dsh_env_file=$1
  case "$__dsh_env_file" in
    '~/'*) __dsh_env_file="@@{HOME-}/@@{__dsh_env_file#*/}" ;;
    '@@{PATH%%:*}') __dsh_env_file="@@{PATH%%:*}" ;;
    '@@{PATH%%:*}/'*) __dsh_env_file="@@{PATH%%:*}/@@{__dsh_env_file#*/}" ;;
    '@@{'*)
      __dsh_env_body=@@{__dsh_env_file#\$\{}
      case "$__dsh_env_body" in
        *\}*)
          __dsh_env_name=@@{__dsh_env_body%%\}*}
          __dsh_env_suffix=@@{__dsh_env_body#*\}}
          case "$__dsh_env_name" in
            *:-*)
              __dsh_env_default=@@{__dsh_env_name#*:-}
              __dsh_env_name=@@{__dsh_env_name%%:-*}
              __dsh_env_has_default=1
              ;;
            *) __dsh_env_has_default= ;;
          esac
          case "$__dsh_env_name" in
            ''|[0-9]*|*[!A-Za-z0-9_]*) ;;
            *)
              case "$__dsh_env_suffix" in
                ''|/*)
                  if __dsh_snapshot_getenv "$__dsh_env_name" 2>/dev/null &&
                    { [ -n "$__dsh_env_expanded" ] || [ -z "$__dsh_env_has_default" ]; }; then
                    __dsh_env_file="$__dsh_env_expanded$__dsh_env_suffix"
                  elif [ -n "$__dsh_env_has_default" ]; then
                    __dsh_env_default=$(__dsh_snapshot_expand_env "$__dsh_env_default")
                    __dsh_env_file="$__dsh_env_default$__dsh_env_suffix"
                  fi
                  ;;
              esac
              ;;
          esac
          ;;
      esac
      ;;
    '$'*)
      __dsh_env_name=@@{__dsh_env_file%%/*}
      __dsh_env_name=@@{__dsh_env_name#\$}
      case "$__dsh_env_name" in
        ''|[0-9]*|*[!A-Za-z0-9_]*) ;;
        *)
          if __dsh_snapshot_getenv "$__dsh_env_name" 2>/dev/null; then
            if [ "$__dsh_env_file" = "\$$__dsh_env_name" ]; then
              __dsh_env_file=$__dsh_env_expanded
            else
              __dsh_env_file="$__dsh_env_expanded/@@{__dsh_env_file#*/}"
            fi
          fi
          ;;
      esac
      ;;
  esac
  printf '%s' "$__dsh_env_file"
)`
  .replaceAll('@@{', '${')

/**
 * Identify which login-shell startup/capture rules apply. Official Codex
 * treats sh and Bash-backed/`sh` names as ShellType::Sh; DSH also accepts
 * `dash` directly so /bin/dash can be used without introducing other shells.
 */
export function shellSnapshotKind(shell) {
  if (typeof shell !== 'string' || shell.length === 0 || process.platform === 'win32') return null
  const name = shell.replaceAll('\\', '/').split('/').pop()
  if (name === 'bash') return 'bash'
  if (name === 'sh' || name === 'dash') return 'sh'
  return null
}

/**
 * Bash script run by the login shell to export the post-startup environment as
 * NUL-delimited NAME=VALUE records. The marker lets us ignore any output from
 * /etc/profile, ~/.profile, or ~/.bashrc. Sourcing ~/.bashrc only when BASH_ENV
 * is unset mirrors Codex's shell_startup_script for Bash.
 */
export function bashSnapshotCaptureScript() {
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

/**
 * POSIX sh/dash capture script. Login `sh -lc` handles /etc/profile and
 * ~/.profile; the script then sources $ENV when set and readable, mirroring
 * Codex's ShellType::Sh startup handling. dash ignores BASH_ENV and does not
 * read ENV in non-interactive mode, so the capture script handles ENV
 * explicitly. `env -0` emits the exported environment after startup files.
 */
export function shSnapshotCaptureScript() {
  return [
    SH_ENV_PATH_EXPANSION,
    'if [ -n "${ENV-}" ]; then',
    '  __dsh_env_file=$(__dsh_snapshot_expand_env "$ENV")',
    '  if [ -r "$__dsh_env_file" ] && [ ! -d "$__dsh_env_file" ]; then',
    '    case "$__dsh_env_file" in',
    '      /*) . "$__dsh_env_file" ;;',
    '      *) . "./$__dsh_env_file" ;;',
    '    esac',
    '  fi',
    '  command unset __dsh_env_file',
    'fi',
    'command unset -f __dsh_snapshot_expand_env',
    "printf '\\000__DSH_LOGIN_SHELL_ENV_BEGIN__\\000'",
    'if command -v env >/dev/null 2>&1; then',
    '  env -0',
    'else',
    "  __dsh_env_path=$(PATH=\"$(command -p getconf PATH 2>/dev/null || printf '/usr/bin:/bin')\" command -v env)",
    '  if [ -n "$__dsh_env_path" ]; then "$__dsh_env_path" -0; fi',
    'fi',
  ].join('\n')
}

export function snapshotCaptureScript(shellKind = 'bash') {
  return shellKind === 'sh' ? shSnapshotCaptureScript() : bashSnapshotCaptureScript()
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
  const shellKind = shellSnapshotKind(shell)
  if (shellKind === null) return undefined
  let argv = [shell, '-lc', snapshotCaptureScript(shellKind)]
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

// Read-only protected-metadata carveouts for the host-local bwrap runner.
//
// DSH's workspace-write bwrap profile binds each writable root read-write
// without carving out the repository/agent/cloud metadata directories that
// Codex keeps read-only. This module recognises the DSH bwrap profile,
// appends equivalent read-only mounts before the command separator, and
// cleans up synthetic mount points afterwards. When DSH returns a Landlock
// runner or an unrecognised bwrap layout, it can fall back to a probed
// DSH-equivalent bwrap profile so metadata protection stays fail-closed.
// It is deliberately self-contained (Node builtins + the bundle's policy
// constant).

import { execFile, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { PROTECTED_METADATA_PATHS } from './policy.js'

const BWRAP_PROFILE_PREFIX = [
  '--ro-bind', '/', '/',
  '--dev', '/dev',
  '--unshare-pid',
  '--proc', '/proc',
  '--die-with-parent',
]

const BWRAP_OPTION_ARITY = new Map([
  ['--help', 0],
  ['--version', 0],
  ['--args', 1],
  ['--argv0', 1],
  ['--level-prefix', 0],
  ['--unshare-all', 0],
  ['--share-net', 0],
  ['--unshare-user', 0],
  ['--unshare-user-try', 0],
  ['--unshare-ipc', 0],
  ['--unshare-pid', 0],
  ['--unshare-net', 0],
  ['--unshare-uts', 0],
  ['--unshare-cgroup', 0],
  ['--unshare-cgroup-try', 0],
  ['--userns', 1],
  ['--userns2', 1],
  ['--disable-userns', 0],
  ['--assert-userns-disabled', 0],
  ['--pidns', 1],
  ['--uid', 1],
  ['--gid', 1],
  ['--hostname', 1],
  ['--chdir', 1],
  ['--clearenv', 0],
  ['--setenv', 2],
  ['--unsetenv', 1],
  ['--lock-file', 1],
  ['--sync-fd', 1],
  ['--bind', 2],
  ['--bind-try', 2],
  ['--dev-bind', 2],
  ['--dev-bind-try', 2],
  ['--ro-bind', 2],
  ['--ro-bind-try', 2],
  ['--bind-fd', 2],
  ['--ro-bind-fd', 2],
  ['--remount-ro', 1],
  ['--overlay-src', 1],
  ['--overlay', 3],
  ['--tmp-overlay', 1],
  ['--ro-overlay', 1],
  ['--exec-label', 1],
  ['--file-label', 1],
  ['--proc', 1],
  ['--dev', 1],
  ['--tmpfs', 1],
  ['--mqueue', 1],
  ['--dir', 1],
  ['--file', 2],
  ['--bind-data', 2],
  ['--ro-bind-data', 2],
  ['--symlink', 2],
  ['--seccomp', 1],
  ['--add-seccomp-fd', 1],
  ['--block-fd', 1],
  ['--userns-block-fd', 1],
  ['--info-fd', 1],
  ['--json-status-fd', 1],
  ['--new-session', 0],
  ['--die-with-parent', 0],
  ['--as-pid-1', 0],
  ['--cap-add', 1],
  ['--cap-drop', 1],
  ['--perms', 1],
  ['--size', 1],
  ['--chmod', 2],
])

const BWRAP_UNSUPPORTED_WRITABLE_OPTIONS = new Set([
  '--args',
  '--bind-fd',
  '--bind-data',
  '--dev-bind',
  '--dev-bind-try',
  '--file',
  '--mqueue',
  '--overlay',
  '--tmp-overlay',
])

const BWRAP_EXECUTABLE = 'bwrap'
const FIND_EXECUTABLE = process.platform === 'linux' && existsSync('/usr/bin/find') ? '/usr/bin/find' : 'find'
const FIND_TIMEOUT_MS = 10_000
const FIND_MAX_BUFFER = 16 * 1024 * 1024
const INUM_FILTER_LIMIT = 64
const BWRAP_PROBE_TIMEOUT_MS = 5_000
const LOCK_TIMEOUT_MS = 2_000
const LOCK_STALE_MS = 10_000
const LOCK_EMPTY_STALE_MS = 1_000
const SYNTHETIC_MARKER = 'synthetic'
const GITDIR_POINTER_MAX_BYTES = 1_048_576
const MARKER_VERSION = 1
const EMPTY_FILE_PREFIX = 'empty-file-'

function noop() {}

function isInside(root, target) {
  const rel = relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function pathDepth(path) {
  return path.split(sep).filter((part) => part.length > 0).length
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function hashPath(path) {
  return createHash('sha256').update(path).digest('hex').slice(0, 32)
}

function chooseRegistryRoot(roots) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user'
  for (const base of ['/tmp', '/var/tmp', tmpdir()]) {
    if (!roots.some((root) => isInside(root, base))) {
      return join(base, `.dsh-codex-exec-carveout-${uid}`)
    }
  }
  return join(tmpdir(), `.dsh-codex-exec-carveout-${uid}`)
}

function withRegistryLock(registryRoot, callback) {
  mkdirSync(registryRoot, { recursive: true, mode: 0o700 })
  const lockPath = join(registryRoot, 'lock')
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  let fd
  for (;;) {
    try {
      fd = openSync(lockPath, 'wx', 0o600)
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const inspected = inspectRegistryLock(lockPath)
      if (inspected === undefined) continue
      let stale = inspected.stale
      if (!stale && inspected.info !== undefined) {
        const age = Date.now() - inspected.info.mtimeMs
        if (age > LOCK_STALE_MS) stale = true
        const pid = Number(inspected.raw.split('\n')[0])
        if (Number.isInteger(pid) && pid > 0) {
          if (!pidIsAlive(pid)) stale = true
        } else if (age > LOCK_EMPTY_STALE_MS) {
          stale = true
        }
      }
      if (stale) {
        let removed = false
        try {
          unlinkSync(lockPath)
          removed = true
        } catch (unlinkError) {
          if (unlinkError?.code === 'ENOENT') continue
          if (unlinkError?.code === 'EISDIR' || unlinkError?.code === 'EPERM') {
            try {
              rmdirSync(lockPath)
              removed = true
            } catch {
              // Non-empty or repurposed directory: fall through to timeout.
            }
          } else {
            throw unlinkError
          }
        }
        if (removed) continue
      }
      if (Date.now() > deadline) {
        throw new Error('sandbox read-only carveout registry lock timed out')
      }
      sleepSync(5)
    }
  }
  try {
    writeFileSync(fd, `${process.pid}\n${Date.now()}\n`, 'utf8')
    return callback()
  } finally {
    try {
      closeSync(fd)
    } catch {
      // best effort
    }
    try {
      unlinkSync(lockPath)
    } catch {
      // best effort
    }
  }
}

// Inspect the lock entry without ever opening a symlink/FIFO for reading:
// stale FIFO or symlink lock entries are reclaimed instead of blocking the
// event loop forever.
function inspectRegistryLock(lockPath) {
  let info
  try {
    info = lstatSync(lockPath)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    return { info: undefined, raw: '', stale: false }
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    return { info, raw: '', stale: true }
  }
  let fd
  try {
    fd = openSync(
      lockPath,
      fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | (fsConstants.O_NOFOLLOW ?? 0),
    )
    const openedInfo = fstatSync(fd)
    if (!openedInfo.isFile()) return { info: openedInfo, raw: '', stale: true }
    const buffer = Buffer.alloc(256)
    let length = 0
    try {
      length = readSync(fd, buffer, 0, buffer.length, 0)
    } catch {
      length = 0
    }
    return { info: openedInfo, raw: buffer.toString('utf8', 0, Math.max(0, length)), stale: false }
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    if (error?.code === 'ELOOP' || error?.code === 'EISDIR' || error?.code === 'ENXIO') {
      return { info, raw: '', stale: true }
    }
    return { info, raw: '', stale: false }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // best effort
      }
    }
  }
}

function markerDirFor(registryRoot, targetPath) {
  return join(registryRoot, hashPath(targetPath))
}

function parseMarkerRecord(contents) {
  try {
    const data = JSON.parse(contents)
    if (
      data?.version === MARKER_VERSION
      && data.kind === 'synthetic'
      && typeof data.path === 'string'
      && isAbsolute(data.path)
    ) {
      return data
    }
  } catch {
    // Legacy plain-text markers have no path/identity; prune the marker only.
  }
  return undefined
}

function markerIsSynthetic(contents) {
  return isLegacySyntheticMarker(contents) || parseMarkerRecord(contents) !== undefined
}

function isLegacySyntheticMarker(contents) {
  return contents.trim() === SYNTHETIC_MARKER
}

function writeMarkerFile(markerFile, record) {
  writeFileSync(markerFile, JSON.stringify({ version: MARKER_VERSION, kind: 'synthetic', ...record }), {
    encoding: 'utf8',
    mode: 0o600,
  })
}

function removeStaleSyntheticTarget(record) {
  if (typeof record?.path !== 'string' || !isAbsolute(record.path)) return
  let info
  try {
    info = lstatSync(record.path)
  } catch {
    return
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return
  if (Number.isInteger(record.dev) && Number.isInteger(record.ino)) {
    if (info.dev !== record.dev || info.ino !== record.ino) return
  }
  let entries
  try {
    entries = readdirSync(record.path)
  } catch {
    return
  }
  if (entries.length !== 0) return
  try {
    rmdirSync(record.path)
  } catch {
    // Another process may have removed or repurposed it.
  }
}

function hasActiveMarkerInDir(markerDir) {
  let entries
  try {
    entries = readdirSync(markerDir)
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
  return entries.some((entry) => pidIsAlive(Number(entry.split('-')[0])))
}

function pruneStaleMarkerFile(markerFile) {
  let contents
  try {
    contents = readFileSync(markerFile, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  if (isLegacySyntheticMarker(contents)) return
  const record = parseMarkerRecord(contents)
  try {
    unlinkSync(markerFile)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  if (record !== undefined && !hasActiveMarkerInDir(dirname(markerFile))) {
    removeStaleSyntheticTarget(record)
  }
}

function pruneDeadLegacyMarkers(markerDir) {
  let entries
  try {
    entries = readdirSync(markerDir)
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  for (const entry of entries) {
    const markerPath = join(markerDir, entry)
    const pid = Number(entry.split('-')[0])
    if (pidIsAlive(pid)) continue
    let contents
    try {
      contents = readFileSync(markerPath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    if (!isLegacySyntheticMarker(contents)) continue
    try {
      unlinkSync(markerPath)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  try {
    if (readdirSync(markerDir).length === 0) rmdirSync(markerDir)
  } catch {
    // best effort
  }
}

function scanMarkers(markerDir) {
  let entries
  try {
    entries = readdirSync(markerDir)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { hasActive: false, hasActiveSynthetic: false, hasLegacySynthetic: false }
    }
    throw error
  }
  let hasActive = false
  let hasActiveSynthetic = false
  let hasLegacySynthetic = false
  for (const entry of entries) {
    const markerPath = join(markerDir, entry)
    const pid = Number(entry.split('-')[0])
    let contents
    try {
      contents = readFileSync(markerPath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    const legacy = isLegacySyntheticMarker(contents)
    if (legacy) hasLegacySynthetic = true
    if (!pidIsAlive(pid)) {
      if (!legacy) pruneStaleMarkerFile(markerPath)
      continue
    }
    hasActive = true
    if (markerIsSynthetic(contents)) hasActiveSynthetic = true
  }
  return { hasActive, hasActiveSynthetic, hasLegacySynthetic }
}

function cleanupStaleRegistry(registryRoot) {
  let entries
  try {
    entries = readdirSync(registryRoot)
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry === 'lock') continue
    const fullPath = join(registryRoot, entry)
    let info
    try {
      info = lstatSync(fullPath)
    } catch {
      continue
    }
    if (info.isFile()) {
      const match = new RegExp(`^${EMPTY_FILE_PREFIX}(\\d+)-`).exec(entry)
      if (match !== null && !pidIsAlive(Number(match[1]))) {
        try {
          unlinkSync(fullPath)
        } catch {
          // best effort
        }
      }
      continue
    }
    if (!info.isDirectory()) continue
    let markers
    try {
      markers = readdirSync(fullPath)
    } catch {
      continue
    }
    for (const marker of markers) {
      const pid = Number(marker.split('-')[0])
      if (pidIsAlive(pid)) continue
      const markerPath = join(fullPath, marker)
      let contents
      try {
        contents = readFileSync(markerPath, 'utf8')
      } catch {
        continue
      }
      // Legacy markers carry no path/inode; retain them as tombstones until
      // a later carveout plan reuses the matching markerDir hash.
      if (isLegacySyntheticMarker(contents)) continue
      pruneStaleMarkerFile(markerPath)
    }
    try {
      if (readdirSync(fullPath).length === 0) rmdirSync(fullPath)
    } catch {
      // best effort
    }
  }
}

function carveoutError(message, output) {
  const error = new Error(message)
  error.code = 'SANDBOX_CARVEOUT_FAILED'
  if (typeof output === 'string') error.output = output
  return error
}

function symlinkError(path, link = path) {
  return carveoutError(`cannot enforce sandbox read-only path ${path} because it crosses writable symlink ${link}`)
}

function readGitdirPointer(gitFile) {
  let info
  try {
    info = statSync(gitFile)
  } catch (error) {
    throw carveoutError(`cannot verify sandbox protected metadata hardlinks: cannot inspect gitfile ${gitFile}: ${error?.message ?? error}`)
  }
  if (!info.isFile()) return undefined
  // Empty regular `.git` files are legitimate protected metadata files (bound
  // as empty read-only files), not a gitfile pointer.
  if (info.size === 0) return undefined
  if (info.size > GITDIR_POINTER_MAX_BYTES) {
    throw carveoutError(`cannot verify sandbox protected metadata hardlinks: gitfile ${gitFile} exceeds ${GITDIR_POINTER_MAX_BYTES} bytes`)
  }
  let contents
  try {
    contents = readFileSync(gitFile, 'utf8')
  } catch (error) {
    throw carveoutError(`cannot verify sandbox protected metadata hardlinks: cannot read gitfile ${gitFile}: ${error?.message ?? error}`)
  }
  const trimmed = contents.trim()
  const separator = trimmed.indexOf(':')
  if (separator === -1 || trimmed.slice(0, separator).trim() !== 'gitdir') return undefined
  const raw = trimmed.slice(separator + 1).trim()
  if (raw.length === 0) {
    throw carveoutError(`cannot verify sandbox protected metadata hardlinks: gitfile ${gitFile} has an empty gitdir target`)
  }
  const target = resolve(dirname(gitFile), raw)
  try {
    statSync(target)
  } catch (error) {
    throw carveoutError(`cannot verify sandbox protected metadata hardlinks: cannot resolve gitdir ${target} referenced by ${gitFile}: ${error?.message ?? error}`)
  }
  return target
}

function canonicalExistingDirectory(path, label = path) {
  let canonical
  try {
    canonical = realpathSync.native(path)
  } catch (error) {
    throw carveoutError(`cannot verify sandbox protected metadata hardlinks: cannot resolve ${label}: ${error?.message ?? error}`)
  }
  try {
    if (!statSync(canonical).isDirectory()) {
      throw carveoutError(`cannot verify sandbox protected metadata hardlinks: ${label} is not a directory`)
    }
  } catch (error) {
    if (error?.code === 'SANDBOX_CARVEOUT_FAILED') throw error
    throw carveoutError(`cannot verify sandbox protected metadata hardlinks: cannot inspect ${label}: ${error?.message ?? error}`)
  }
  return canonical
}

function readCommondirTarget(gitDir) {
  const commondirFile = join(gitDir, 'commondir')
  try {
    lstatSync(commondirFile)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return undefined
    throw carveoutError(`cannot verify sandbox protected metadata hardlinks: cannot inspect commondir ${commondirFile}: ${error?.message ?? error}`)
  }
  let info
  try {
    info = statSync(commondirFile)
  } catch (error) {
    throw carveoutError(`cannot verify sandbox protected metadata hardlinks: cannot resolve commondir ${commondirFile}: ${error?.message ?? error}`)
  }
  if (!info.isFile()) {
    throw carveoutError(`cannot verify sandbox protected metadata hardlinks: commondir ${commondirFile} is not a regular file`)
  }
  if (info.size > GITDIR_POINTER_MAX_BYTES) {
    throw carveoutError(`cannot verify sandbox protected metadata hardlinks: commondir ${commondirFile} exceeds ${GITDIR_POINTER_MAX_BYTES} bytes`)
  }
  let contents
  try {
    contents = readFileSync(commondirFile, 'utf8')
  } catch (error) {
    throw carveoutError(`cannot verify sandbox protected metadata hardlinks: cannot read commondir ${commondirFile}: ${error?.message ?? error}`)
  }
  const raw = contents.replace(/[\r\n]+$/, '')
  if (raw.length === 0) {
    throw carveoutError(`cannot verify sandbox protected metadata hardlinks: commondir ${commondirFile} is empty`)
  }
  const resolved = isAbsolute(raw) ? raw : resolve(gitDir, raw)
  return canonicalExistingDirectory(resolved, `commondir target ${resolved} referenced by ${commondirFile}`)
}

// Physical metadata directories a `.git` gitfile refers to: its gitdir
// (validated by HEAD, following symlinks) plus the linked-worktree commondir
// target where config/hooks live.
function gitfileMetadataDirs(gitFile, gitdir = readGitdirPointer(gitFile)) {
  if (gitdir === undefined) return []
  const canonicalGitdir = canonicalExistingDirectory(gitdir, `gitdir ${gitdir} referenced by ${gitFile}`)
  let hasHead = false
  try {
    lstatSync(join(canonicalGitdir, 'HEAD'))
    hasHead = true
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
      throw carveoutError(`cannot verify sandbox protected metadata hardlinks: cannot inspect HEAD in gitdir ${canonicalGitdir}: ${error?.message ?? error}`)
    }
  }
  const commonDir = readCommondirTarget(canonicalGitdir)
  if (!hasHead) {
    if (commonDir !== undefined) {
      throw carveoutError(`cannot verify sandbox protected metadata hardlinks: gitdir ${canonicalGitdir} referenced by ${gitFile} has commondir but no HEAD`)
    }
    return []
  }
  const targets = [canonicalGitdir]
  if (commonDir !== undefined && !targets.includes(commonDir)) targets.push(commonDir)
  return targets
}

// Git reads `$GIT_DIR/commondir` both when `.git` is a gitfile (below the
// worktree gitdir) and when `.git` is itself a directory. Validate and resolve
// that target so linked-worktree main metadata is protected in either layout.
function gitDirectoryCommondirTargets(dotGit) {
  const canonicalDotGit = canonicalExistingDirectory(dotGit, `gitdir ${dotGit}`)
  const commonDir = readCommondirTarget(canonicalDotGit)
  return commonDir === undefined ? [] : [commonDir]
}

function metadataDirsForDotGit(dotGit, info) {
  if (info?.isFile()) return gitfileMetadataDirs(dotGit)
  if (info?.isDirectory()) return gitDirectoryCommondirTargets(dotGit)
  return []
}

function firstSymlinkComponent(root, target) {
  const rel = relative(root, target)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined
  let current = root
  for (const part of rel.split(sep)) {
    current = join(current, part)
    try {
      if (lstatSync(current).isSymbolicLink()) return current
    } catch {
      return undefined
    }
  }
  return undefined
}

function findBwrapProfileStart(argv) {
  if (!Array.isArray(argv) || argv.length < 2) return -1
  for (let start = 1; start + BWRAP_PROFILE_PREFIX.length <= argv.length; start += 1) {
    let matches = true
    for (let index = 0; index < BWRAP_PROFILE_PREFIX.length; index += 1) {
      if (argv[start + index] !== BWRAP_PROFILE_PREFIX[index]) {
        matches = false
        break
      }
    }
    if (matches) return start
  }
  return -1
}

function parseBwrapProfile(argv) {
  if (!Array.isArray(argv) || argv.length < 2) return undefined
  let start
  if (basename(argv[0] ?? '').includes('bwrap')) {
    start = 1
  } else {
    const profileStart = findBwrapProfileStart(argv)
    if (profileStart === -1) return undefined
    start = profileStart
  }
  const roots = []
  const writableFiles = []
  const mounts = []
  let sawReadOnlyRoot = false
  let sawTmpfs = false
  let splitIndex = -1
  let index = start
  while (index < argv.length) {
    const token = argv[index]
    if (token === '--') {
      if (index === start) {
        throw carveoutError('sandbox carveout: unsupported bwrap layout: empty option list')
      }
      if (index + 1 >= argv.length) {
        throw carveoutError('sandbox carveout: unsupported bwrap layout: missing command after --')
      }
      splitIndex = index
      break
    }
    if (typeof token !== 'string' || !token.startsWith('--')) {
      throw carveoutError(`sandbox carveout: unsupported bwrap layout token ${String(token)}`)
    }
    const arity = BWRAP_OPTION_ARITY.get(token)
    if (arity === undefined) {
      throw carveoutError(`sandbox carveout: unsupported bwrap option ${token}; refusing to modify unknown profile`)
    }
    if (index + arity >= argv.length) {
      throw carveoutError(`sandbox carveout: malformed bwrap option ${token}`)
    }
    const optionArgs = argv.slice(index + 1, index + 1 + arity)
    if (optionArgs.length !== arity || optionArgs.some((part) => typeof part !== 'string')) {
      throw carveoutError(`sandbox carveout: malformed bwrap option ${token}`)
    }
    if (
      (token === '--ro-bind' || token === '--ro-bind-try')
      && optionArgs[0] === '/'
      && optionArgs[1] === '/'
    ) {
      sawReadOnlyRoot = true
    }
    if (token === '--bind' || token === '--bind-try') {
      const [source, destination] = optionArgs
      if (!isAbsolute(source) || !isAbsolute(destination)) {
        throw carveoutError(`sandbox carveout: unsupported bwrap bind ${source} -> ${destination}`)
      }
      if (source !== destination) {
        throw carveoutError(`sandbox carveout: unsupported remapped writable bind ${source} -> ${destination}`)
      }
      let info
      try {
        info = lstatSync(source)
      } catch (error) {
        throw carveoutError(`sandbox carveout: cannot inspect writable bwrap bind ${source}: ${error?.message ?? error}`)
      }
      if (info.isSymbolicLink()) {
        throw carveoutError(`sandbox carveout: unsupported symlink writable bwrap bind ${source}`)
      }
      if (info.isDirectory()) {
        let canonical
        try {
          canonical = realpathSync.native(source)
        } catch (error) {
          throw carveoutError(`sandbox carveout: cannot resolve writable bwrap bind ${source}: ${error?.message ?? error}`)
        }
        let canonicalInfo
        try {
          canonicalInfo = statSync(canonical)
        } catch (error) {
          throw carveoutError(`sandbox carveout: cannot inspect writable bwrap bind ${source}: ${error?.message ?? error}`)
        }
        if (!canonicalInfo.isDirectory()) {
          throw carveoutError(`sandbox carveout: unsupported writable bwrap bind type ${source}`)
        }
        if (!roots.includes(canonical)) roots.push(canonical)
        if (!mounts.some((mount) => mount.kind === 'dir' && mount.canonical === canonical && mount.lexical === source)) {
          mounts.push({ kind: 'dir', canonical, lexical: source })
        }
      } else if (info.isFile()) {
        let canonical
        try {
          canonical = realpathSync.native(source)
        } catch (error) {
          throw carveoutError(`sandbox carveout: cannot resolve writable bwrap bind ${source}: ${error?.message ?? error}`)
        }
        let canonicalInfo
        try {
          canonicalInfo = statSync(canonical)
        } catch (error) {
          throw carveoutError(`sandbox carveout: cannot inspect writable bwrap bind ${source}: ${error?.message ?? error}`)
        }
        if (!canonicalInfo.isFile()) {
          throw carveoutError(`sandbox carveout: unsupported writable bwrap bind type ${source}`)
        }
        if (!writableFiles.includes(canonical)) writableFiles.push(canonical)
        if (!mounts.some((mount) => mount.kind === 'file' && mount.canonical === canonical && mount.lexical === source)) {
          mounts.push({ kind: 'file', canonical, lexical: source })
        }
      } else {
        throw carveoutError(`sandbox carveout: unsupported writable bwrap bind type ${source}`)
      }
    } else if (BWRAP_UNSUPPORTED_WRITABLE_OPTIONS.has(token)) {
      const detail = optionArgs.length === 1 ? ` ${optionArgs[0]}` : ''
      throw carveoutError(`sandbox carveout: unsupported writable bwrap option ${token}${detail}`)
    } else if (token === '--tmpfs') {
      if (optionArgs[0] !== '/tmp') {
        throw carveoutError(`sandbox carveout: unsupported writable bwrap option --tmpfs ${optionArgs[0]}`)
      }
      sawTmpfs = true
    } else if (token === '--dev') {
      if (optionArgs[0] !== '/dev') {
        throw carveoutError(`sandbox carveout: unsupported writable bwrap option --dev ${optionArgs[0]}`)
      }
    }
    index += 1 + arity
  }
  if (splitIndex === -1) {
    throw carveoutError('sandbox carveout: unsupported bwrap layout: missing -- separator')
  }
  if (!sawReadOnlyRoot) {
    throw carveoutError('sandbox carveout: unsupported bwrap layout: missing --ro-bind / /')
  }
  if (roots.length === 0) {
    throw carveoutError('sandbox carveout: unsupported bwrap layout: no writable workspace root bind')
  }
  if (!sawTmpfs && !roots.includes('/') && !roots.includes('/tmp')) {
    throw carveoutError('sandbox carveout: unsupported bwrap layout: missing --tmpfs /tmp')
  }
  return { splitIndex, roots, writableFiles, mounts }
}

function isBwrapLikeArgv(argv, prepared) {
  if (!Array.isArray(argv) || argv.length === 0) return false
  if (basename(argv[0] ?? '').includes('bwrap')) return true
  if (argv.includes('--ro-bind') && argv.includes('/') && argv.includes('--die-with-parent')) return true
  const failureRules = Array.isArray(prepared?.runnerFailureRules) ? prepared.runnerFailureRules : []
  return failureRules.some((rule) => Array.isArray(rule?.fatalSignatures)
    && rule.fatalSignatures.some((signature) => typeof signature === 'string' && signature.includes('bwrap')))
}

function isLandlockArgv(argv, prepared) {
  if (!Array.isArray(argv) || argv.length === 0) return false
  const executable = basename(argv[0] ?? '')
  if (executable === 'landlock-run' || executable.startsWith('landlock-run')) return true
  const failureRules = Array.isArray(prepared?.runnerFailureRules) ? prepared.runnerFailureRules : []
  if (failureRules.some((rule) => Array.isArray(rule?.fatalSignatures)
    && rule.fatalSignatures.some((signature) => typeof signature === 'string' && signature.includes('landlock-run')))) {
    return true
  }
  const separator = argv.indexOf('--')
  if (separator <= 1) return false
  let hasReadOnly = false
  let hasReadWrite = false
  for (let index = 1; index < separator; index += 1) {
    const token = argv[index]
    if (token !== '--ro' && token !== '--rw') return false
    const path = argv[index + 1]
    if (typeof path !== 'string' || path === '--') return false
    if (token === '--ro') hasReadOnly = true
    else hasReadWrite = true
    index += 1
  }
  return hasReadOnly && hasReadWrite
}

function rootSlashFailure(roots) {
  if (!roots.includes('/')) return undefined
  for (const name of PROTECTED_METADATA_PATHS) {
    const path = join('/', name)
    try {
      lstatSync(path)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return carveoutError(
          `cannot create root metadata mount point ${path}`,
          `bwrap: Can't mkdir ${path}: Permission denied\n`,
        )
      }
      return carveoutError(`cannot enforce sandbox read-only path ${path}: ${error?.message ?? error}`)
    }
  }
  return undefined
}

function expandPlanningRoots(roots) {
  if (roots.includes('/') && !roots.includes('/tmp')) return [...roots, '/tmp']
  return roots
}

function addCandidate(candidates, path, symlinkLink) {
  if (!candidates.has(path)) candidates.set(path, { path, symlinkLink })
}

function collectCandidates(roots) {
  const candidates = new Map()
  for (const root of [...roots].sort()) {
    const dotGit = join(root, '.git')
    let info
    try {
      info = lstatSync(dotGit)
    } catch {
      info = undefined
    }
    let targets = []
    if (info?.isFile()) {
      const gitdir = readGitdirPointer(dotGit)
      if (gitdir !== undefined && roots.some((candidateRoot) => isInside(candidateRoot, gitdir))) {
        addCandidate(candidates, gitdir, firstSymlinkComponent(root, gitdir))
      }
      targets = gitfileMetadataDirs(dotGit, gitdir)
    } else if (info?.isDirectory()) {
      targets = gitDirectoryCommondirTargets(dotGit)
    }
    for (const target of targets) {
      for (const candidateRoot of roots) {
        if (candidateRoot === target) continue
        if (isInside(candidateRoot, target)) {
          addCandidate(candidates, target, firstSymlinkComponent(candidateRoot, target))
          break
        }
      }
    }
    for (const name of PROTECTED_METADATA_PATHS) {
      addCandidate(candidates, join(root, name))
    }
  }
  return [...candidates.values()]
}

function findFirstSymlinkCandidate(roots) {
  for (const candidate of collectCandidates(roots)) {
    if (candidate.symlinkLink !== undefined) return candidate
    try {
      if (lstatSync(candidate.path).isSymbolicLink()) {
        return { path: candidate.path, symlinkLink: candidate.path }
      }
    } catch {
      // Missing paths are handled by the normal carveout pass.
    }
  }
  return undefined
}

function mountArgsForSpec(spec) {
  const destinations = Array.isArray(spec.destinations) && spec.destinations.length > 0
    ? spec.destinations
    : [spec.path]
  const args = []
  for (const destination of destinations) {
    if (spec.kind === 'ro-bind') args.push('--ro-bind', spec.path, destination)
    else if (spec.kind === 'empty-file') args.push('--ro-bind', spec.source, destination)
    else args.push('--perms', '555', '--tmpfs', destination, '--remount-ro', destination)
  }
  return args
}

function cleanupRegistrations(registrations, temporaryFiles) {
  let cleaned = false
  return () => {
    if (cleaned) return
    cleaned = true
    for (const registration of [...registrations].reverse()) {
      try {
        withRegistryLock(registration.registryRoot, () => {
          let otherActive = false
          let entries = []
          try {
            entries = readdirSync(registration.markerDir)
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error
          }
          for (const entry of entries) {
            if (join(registration.markerDir, entry) === registration.markerFile) continue
            if (pidIsAlive(Number(entry.split('-')[0]))) {
              otherActive = true
              break
            }
          }
          if (!otherActive) {
            try {
              const info = lstatSync(registration.path)
              if (info.isDirectory() && !info.isSymbolicLink()
                && info.dev === registration.dev && info.ino === registration.ino) {
                rmdirSync(registration.path)
              }
            } catch (error) {
              if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR' && error?.code !== 'ENOTEMPTY') {
                // best effort
              }
            }
          }
          try {
            unlinkSync(registration.markerFile)
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error
          }
          const { hasActive } = scanMarkers(registration.markerDir)
          if (!hasActive) {
            pruneDeadLegacyMarkers(registration.markerDir)
            try {
              rmdirSync(registration.markerDir)
            } catch {
              // best effort
            }
          }
        })
      } catch {
        // Cleanup must never break child close/error handling.
      }
    }
    for (const file of temporaryFiles) {
      try {
        unlinkSync(file)
      } catch {
        // best effort
      }
    }
  }
}

function canonicalFallbackRoot(value, label, allowSymlink) {
  if (typeof value !== 'string' || value.length === 0 || !isAbsolute(value)) {
    throw carveoutError(`sandbox fallback: invalid ${label}: ${String(value)}`)
  }
  if (!allowSymlink) {
    try {
      if (lstatSync(value).isSymbolicLink()) {
        throw carveoutError(`sandbox fallback: ${label} must not be a symlink: ${value}`)
      }
    } catch (error) {
      if (error?.code === 'SANDBOX_CARVEOUT_FAILED') throw error
    }
  }
  let physical
  try {
    physical = realpathSync.native(value)
  } catch (error) {
    throw carveoutError(`sandbox fallback: cannot resolve ${label} ${value}: ${error?.message ?? error}`)
  }
  let info
  try {
    info = statSync(physical)
  } catch (error) {
    throw carveoutError(`sandbox fallback: cannot inspect ${label} ${value}: ${error?.message ?? error}`)
  }
  if (!info.isDirectory()) {
    throw carveoutError(`sandbox fallback: ${label} is not a directory: ${value}`)
  }
  return physical
}

function resolveFallbackRoots(policy) {
  const roots = [canonicalFallbackRoot(policy.workspaceRoot, 'workspace root', true)]
  if (Array.isArray(policy.additionalWritableRoots)) {
    for (const root of policy.additionalWritableRoots) {
      const physical = canonicalFallbackRoot(root, 'additional writable root', false)
      if (!roots.includes(physical)) roots.push(physical)
    }
  }
  return roots
}

function parseLandlockGrants(argv) {
  if (!Array.isArray(argv) || argv.length < 2) {
    throw carveoutError('sandbox fallback: malformed Landlock argv')
  }
  const readWrite = []
  let index = 1
  let foundSeparator = false
  while (index < argv.length) {
    const token = argv[index]
    if (token === '--') {
      if (index + 1 >= argv.length) {
        throw carveoutError('sandbox fallback: malformed Landlock argv: missing command after --')
      }
      foundSeparator = true
      break
    }
    if (token !== '--ro' && token !== '--rw') {
      throw carveoutError(`sandbox fallback: unsupported Landlock option ${String(token)}`)
    }
    const path = argv[index + 1]
    if (typeof path !== 'string' || !isAbsolute(path)) {
      throw carveoutError(`sandbox fallback: invalid Landlock ${token} path: ${String(path)}`)
    }
    if (token === '--rw') readWrite.push(path)
    index += 2
  }
  if (!foundSeparator) {
    throw carveoutError('sandbox fallback: malformed Landlock argv: missing -- separator')
  }
  return { readWrite }
}

function resolveLandlockFallbackPlan(argv, policy) {
  const policyRoots = resolveFallbackRoots(policy)
  const grants = parseLandlockGrants(argv)
  const grantedDirs = new Set()
  const extraRoots = []
  const extraFiles = []
  let tmpGranted = false
  for (const grant of grants.readWrite) {
    if (grant === '/dev/null') continue
    let info
    try {
      info = lstatSync(grant)
    } catch (error) {
      throw carveoutError(`sandbox fallback: cannot inspect Landlock read-write grant ${grant}: ${error?.message ?? error}`)
    }
    if (info.isSymbolicLink()) {
      throw carveoutError(`sandbox fallback: unsupported Landlock read-write symlink grant: ${grant}`)
    }
    let physical
    try {
      physical = realpathSync.native(grant)
    } catch (error) {
      throw carveoutError(`sandbox fallback: cannot resolve Landlock read-write grant ${grant}: ${error?.message ?? error}`)
    }
    if (info.isDirectory()) {
      if (physical === '/tmp') {
        tmpGranted = true
        if (policyRoots.includes('/tmp')) grantedDirs.add('/tmp')
        continue
      }
      if (policyRoots.includes(physical)) {
        grantedDirs.add(physical)
        continue
      }
      if (!extraRoots.includes(physical)) extraRoots.push(physical)
    } else if (info.isFile()) {
      if (!extraFiles.includes(physical)) extraFiles.push(physical)
    } else {
      throw carveoutError(`sandbox fallback: unsupported Landlock read-write grant type: ${grant}`)
    }
  }
  if (!tmpGranted) {
    throw carveoutError('sandbox fallback: Landlock read-write grants omit /tmp expected by the DSH bwrap profile')
  }
  for (const root of policyRoots) {
    if (!grantedDirs.has(root)) {
      throw carveoutError(`sandbox fallback: Landlock read-write grants omit policy root ${root}`)
    }
  }
  return { roots: [...policyRoots, ...extraRoots], writableFiles: extraFiles }
}

function buildBwrapWorkspaceArgv(originalArgv, roots, writableFiles = []) {
  return [
    BWRAP_EXECUTABLE,
    ...BWRAP_PROFILE_PREFIX,
    '--tmpfs', '/tmp',
    ...roots.flatMap((root) => ['--bind', root, root]),
    ...writableFiles.flatMap((file) => ['--bind', file, file]),
    '--',
    ...originalArgv,
  ]
}

function probeBwrapProfile(argv, splitIndex) {
  const probeProgram = existsSync('/bin/true') ? '/bin/true' : (existsSync('/usr/bin/true') ? '/usr/bin/true' : 'true')
  const probeArgv = [...argv.slice(0, splitIndex), '--', probeProgram]
  const result = spawnSync(probeArgv[0], probeArgv.slice(1), {
    stdio: 'ignore',
    timeout: BWRAP_PROBE_TIMEOUT_MS,
  })
  return result.status === 0
}

function fallbackBwrapWorkspaceMetadata(argv, options) {
  const { originalArgv, policy } = options
  if (process.platform !== 'linux' || !Array.isArray(originalArgv) || policy?.mode !== 'workspace-write') {
    return { argv, cleanup: noop }
  }
  const plan = resolveLandlockFallbackPlan(argv, policy)
  const baseArgv = buildBwrapWorkspaceArgv(originalArgv, plan.roots, plan.writableFiles)
  const baseProfile = parseBwrapProfile(baseArgv)
  if (baseProfile === undefined) {
    throw carveoutError('sandbox fallback: failed to construct the bwrap workspace profile')
  }
  const carved = carveoutBwrapArgv(baseArgv, baseProfile, options)
  try {
    const inserted = carved.argv.length - baseArgv.length
    const separator = baseProfile.splitIndex + inserted
    if (!probeBwrapProfile(carved.argv, separator)) {
      throw carveoutError('cannot enforce sandbox read-only metadata: bubblewrap is unavailable for the workspace-write fallback')
    }
    return carved
  } catch (error) {
    carved.cleanup()
    throw error
  }
}


function escapeFindPattern(path) {
  return path.replace(/[\\*?[]/g, '\\$&')
}

function runFind(args, label) {
  return new Promise((resolve, reject) => {
    execFile(FIND_EXECUTABLE, args, {
      encoding: 'buffer',
      maxBuffer: FIND_MAX_BUFFER,
      timeout: FIND_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = stderr && stderr.length > 0
          ? `: ${stderr.toString('utf8').trim().slice(0, 240)}`
          : ''
        reject(carveoutError(`cannot verify sandbox protected metadata hardlinks (${label}): ${error.message}${detail}`))
        return
      }
      resolve(stdout)
    })
  })
}

function parseFindInodePaths(buffer, label) {
  const text = buffer.toString('utf8')
  const parts = text.split('\0')
  const entries = []
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const key = parts[index]
    const path = parts[index + 1]
    if (key === '' && path === '') continue
    const match = /^(\d+):(\d+)$/.exec(key)
    if (match === null || path.length === 0) {
      throw carveoutError(`cannot verify sandbox protected metadata hardlinks (${label}): malformed find output`)
    }
    entries.push({ key: `${BigInt(match[1])}:${BigInt(match[2])}`, inode: match[2], path })
  }
  return entries
}

function inodeKeyFromStat(info) {
  return `${info.dev}:${info.ino}`
}

function dedupeContainedPaths(paths, pruneAncestors) {
  const unique = [...new Set(paths)].sort()
  return unique.filter((candidate, index) => !unique.some((other, otherIndex) => otherIndex !== index
    && isInside(other, candidate)
    && (pruneAncestors === undefined || !pruneAncestors.some((pruned) => isInside(other, pruned) && isInside(pruned, candidate)))))
}

async function scanProtectedMetadataHardlinkAliases(bindRoots, writableFiles = []) {
  if (process.platform !== 'linux') return []
  const hostRoots = expandPlanningRoots(bindRoots)
  // Mirror the carveout candidate list, plus valid `.git` gitfile targets
  // outside the writable roots (linked worktrees/submodules), whose inodes are
  // still part of repository metadata protected by the read-only root bind.
  const candidateMap = new Map()
  for (const candidate of collectCandidates(hostRoots)) {
    if (hostRoots.includes(candidate.path)) continue
    candidateMap.set(candidate.path, candidate.symlinkLink)
  }
  for (const root of hostRoots) {
    const dotGit = join(root, '.git')
    let info
    try {
      info = lstatSync(dotGit)
    } catch {
      info = undefined
    }
    for (const target of metadataDirsForDotGit(dotGit, info)) {
      if (candidateMap.has(target)) continue
      // A gitdir/commondir equal to or containing a writable root would turn
      // the whole workspace (or its parent) into protected metadata.
      if (hostRoots.some((candidateRoot) => isInside(target, candidateRoot))) continue
      candidateMap.set(target, undefined)
    }
  }
  const existingCandidates = []
  for (const candidatePath of candidateMap.keys()) {
    let info
    try {
      info = lstatSync(candidatePath)
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue
      throw carveoutError(`cannot verify sandbox protected metadata hardlinks: cannot inspect ${candidatePath}: ${error?.message ?? error}`)
    }
    if (info.isSymbolicLink()) continue
    if (info.isFile() || info.isDirectory()) existingCandidates.push(candidatePath)
  }
  const protectedScanRoots = dedupeContainedPaths(existingCandidates)
  const protectedKeys = new Map()
  for (const candidatePath of protectedScanRoots) {
    const output = await runFind([
      candidatePath, '-xdev', '-type', 'f', '-links', '+1',
      '-printf', '%D:%i\\0%p\\0',
    ], `protected ${candidatePath}`)
    for (const entry of parseFindInodePaths(output, `protected ${candidatePath}`)) {
      protectedKeys.set(entry.key, entry.inode)
    }
  }
  const aliasPaths = new Map()
  const writableFileList = [...new Set(writableFiles)]
    .filter((file) => typeof file === 'string' && isAbsolute(file))
  // A writable file bind/grant aimed directly at protected metadata must be
  // made read-only even when its inode has nlink == 1: the hardlink scan only
  // observes files with nlink > 1.
  for (const file of writableFileList) {
    if (!existingCandidates.some((candidatePath) => isInside(candidatePath, file))) continue
    let info
    try {
      info = lstatSync(file, { bigint: true })
    } catch (error) {
      throw carveoutError(`cannot verify sandbox protected metadata hardlinks: writable file ${file} changed: ${error?.message ?? error}`)
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      throw carveoutError(`cannot verify sandbox protected metadata hardlinks: writable file ${file} is not a regular file`)
    }
    aliasPaths.set(file, { path: file, dev: String(info.dev), ino: String(info.ino) })
  }
  if (protectedKeys.size === 0) return [...aliasPaths.values()]
  if (bindRoots.includes('/')) {
    throw carveoutError('cannot verify sandbox protected metadata hardlinks: root slash bind is unsupported')
  }
  const inodeNumbers = [...new Set([...protectedKeys.values()])]
  const inumFilter = inodeNumbers.length <= INUM_FILTER_LIMIT
    ? ['(', ...inodeNumbers.flatMap((inode, index) => (index === 0 ? ['-inum', inode] : ['-o', '-inum', inode])), ')']
    : []
  const collectAliasEntries = async (target, pruneArgs) => {
    const output = await runFind([
      target, '-xdev', ...pruneArgs,
      '-type', 'f', '-links', '+1', ...inumFilter,
      '-printf', '%D:%i\\0%p\\0',
    ], `writable ${target}`)
    for (const entry of parseFindInodePaths(output, `writable ${target}`)) {
      if (!protectedKeys.has(entry.key)) continue
      let info
      try {
        info = lstatSync(entry.path, { bigint: true })
      } catch (error) {
        throw carveoutError(`cannot verify sandbox protected metadata hardlinks: alias ${entry.path} changed: ${error?.message ?? error}`)
      }
      if (info.isSymbolicLink() || !info.isFile() || inodeKeyFromStat(info) !== entry.key) {
        throw carveoutError(`cannot verify sandbox protected metadata hardlinks: alias ${entry.path} changed during scan`)
      }
      aliasPaths.set(entry.path, { path: entry.path, dev: String(info.dev), ino: String(info.ino) })
    }
  }
  for (const root of dedupeContainedPaths(bindRoots, [...candidateMap.keys()])) {
    const pruned = []
    for (const candidatePath of candidateMap.keys()) {
      if (candidatePath !== root && isInside(root, candidatePath)) pruned.push(candidatePath)
    }
    if (root === '/') pruned.push('/tmp')
    const pruneArgs = []
    for (const candidatePath of dedupeContainedPaths(pruned)) {
      pruneArgs.push('-path', escapeFindPattern(candidatePath), '-prune', '-o')
    }
    await collectAliasEntries(root, pruneArgs)
  }
  for (const file of writableFileList) {
    await collectAliasEntries(file, [])
  }
  return [...aliasPaths.values()]
}

function carveoutBwrapArgv(argv, profile, options = {}) {
  const bindRoots = [...profile.roots]
  const writableFiles = [...(profile.writableFiles ?? [])]
  const mounts = Array.isArray(profile.mounts) && profile.mounts.length > 0
    ? profile.mounts
    : [
        ...bindRoots.map((root) => ({ kind: 'dir', canonical: root, lexical: root })),
        ...writableFiles.map((file) => ({ kind: 'file', canonical: file, lexical: file })),
      ]
  // Map canonical metadata paths back to the lexical path(s) bwrap actually
  // mounted, and keep the canonical spelling too when the two differ.
  const destinationsFor = (canonicalPath) => {
    const destinations = [canonicalPath]
    const seen = new Set(destinations)
    for (const mount of mounts) {
      if (mount.canonical !== canonicalPath && !isInside(mount.canonical, canonicalPath)) continue
      const suffix = relative(mount.canonical, canonicalPath)
      const lexical = suffix.length === 0 ? mount.lexical : join(mount.lexical, suffix)
      if (!seen.has(lexical)) {
        seen.add(lexical)
        destinations.push(lexical)
      }
    }
    return destinations
  }
  const hostRoots = expandPlanningRoots(bindRoots)
  const symlinkCandidate = findFirstSymlinkCandidate(hostRoots)
  if (symlinkCandidate !== undefined) {
    throw symlinkError(symlinkCandidate.path, symlinkCandidate.symlinkLink)
  }
  const rootFailure = rootSlashFailure(bindRoots)
  if (rootFailure !== undefined) throw rootFailure

  const hasSlashTmpRoot = hostRoots.includes('/tmp')
  const registryRoot = chooseRegistryRoot(hostRoots)
  const specifications = []
  const registrations = []
  const temporaryFiles = []
  let emptyFileSource
  const hardlinkAliases = Array.isArray(options?.hardlinkAliases) ? options.hardlinkAliases : []

  const ensureEmptyFileSource = () => {
    if (emptyFileSource !== undefined) return emptyFileSource
    const source = join(registryRoot, `${EMPTY_FILE_PREFIX}${process.pid}-${randomBytes(6).toString('hex')}`)
    writeFileSync(source, '', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    chmodSync(source, 0o600)
    temporaryFiles.push(source)
    emptyFileSource = source
    return source
  }

  const createSyntheticTarget = (path, markerDir) => {
    mkdirSync(markerDir, { recursive: true, mode: 0o700 })
    const markerFile = join(markerDir, `${process.pid}-${randomBytes(6).toString('hex')}`)
    writeMarkerFile(markerFile, { path })
    try {
      mkdirSync(path)
    } catch (mkdirError) {
      try {
        unlinkSync(markerFile)
      } catch {
        // best effort
      }
      if (mkdirError?.code === 'EEXIST') return false
      throw carveoutError(`cannot enforce sandbox read-only path ${path}: ${mkdirError?.message ?? mkdirError}`)
    }
    let created
    try {
      created = lstatSync(path)
    } catch (lstatError) {
      try {
        unlinkSync(markerFile)
      } catch {
        // best effort
      }
      throw carveoutError(`cannot enforce sandbox read-only path ${path}: ${lstatError?.message ?? lstatError}`)
    }
    if (created.isSymbolicLink() || !created.isDirectory()) {
      try {
        unlinkSync(markerFile)
      } catch {
        // best effort
      }
      if (created.isSymbolicLink()) throw symlinkError(path)
      specifications.push({ path, kind: 'ro-bind' })
      return true
    }
    writeMarkerFile(markerFile, { path, dev: created.dev, ino: created.ino })
    registrations.push({
      registryRoot,
      path,
      markerDir,
      markerFile,
      dev: created.dev,
      ino: created.ino,
    })
    specifications.push({ path, kind: 'tmpfs' })
    pruneDeadLegacyMarkers(markerDir)
    return true
  }

  const classifyExisting = (path, info, registryRoot) => {
    if (info.isSymbolicLink()) throw symlinkError(path)
    const protectedName = PROTECTED_METADATA_PATHS.includes(basename(path))
    const markerDir = markerDirFor(registryRoot, path)
    if (info.isDirectory()) {
      if (protectedName) {
        if (readdirSync(path).length === 0) {
          const markers = scanMarkers(markerDir)
          if (markers.hasActiveSynthetic) {
            const markerFile = join(markerDir, `${process.pid}-${randomBytes(6).toString('hex')}`)
            writeMarkerFile(markerFile, { path, dev: info.dev, ino: info.ino })
            registrations.push({
              registryRoot,
              path,
              markerDir,
              markerFile,
              dev: info.dev,
              ino: info.ino,
            })
            specifications.push({ path, kind: 'tmpfs' })
            return
          }
          if (markers.hasLegacySynthetic && !markers.hasActive) {
            try {
              rmdirSync(path)
            } catch (error) {
              if (error?.code !== 'ENOENT') {
                throw carveoutError(`cannot clean legacy synthetic metadata target ${path}: ${error?.message ?? error}`)
              }
            }
            if (!createSyntheticTarget(path, markerDir)) {
              let racedInfo
              try {
                racedInfo = lstatSync(path)
              } catch (error) {
                if (error?.code !== 'ENOENT') {
                  throw carveoutError(`cannot enforce sandbox read-only path ${path}: ${error?.message ?? error}`)
                }
                throw carveoutError(`cannot enforce sandbox read-only path ${path}: target changed while cleaning legacy marker`)
              }
              classifyExisting(path, racedInfo, registryRoot)
              return
            }
            return
          }
          specifications.push({ path, kind: 'tmpfs' })
          return
        }
        pruneDeadLegacyMarkers(markerDir)
        specifications.push({ path, kind: 'ro-bind' })
        return
      }
      specifications.push({ path, kind: 'ro-bind' })
      return
    }
    if (info.isFile() && protectedName && info.size === 0) {
      pruneDeadLegacyMarkers(markerDir)
      specifications.push({ path, kind: 'empty-file', source: ensureEmptyFileSource() })
      return
    }
    if (info.isFile() && protectedName) pruneDeadLegacyMarkers(markerDir)
    specifications.push({ path, kind: 'ro-bind' })
  }

  try {
    withRegistryLock(registryRoot, () => {
      cleanupStaleRegistry(registryRoot)
      const candidates = collectCandidates(hostRoots)
      const containsWritableRoot = (path) => hostRoots.some((root) => isInside(path, root))
      const protectedTargets = new Set()
      for (const candidate of candidates) {
        if (containsWritableRoot(candidate.path)) continue
        protectedTargets.add(candidate.path)
      }
      for (const root of hostRoots) {
        const dotGit = join(root, '.git')
        let dotGitInfo
        try {
          dotGitInfo = lstatSync(dotGit)
        } catch {
          dotGitInfo = undefined
        }
        for (const target of metadataDirsForDotGit(dotGit, dotGitInfo)) {
          if (containsWritableRoot(target)) continue
          protectedTargets.add(target)
        }
      }
      for (const candidate of candidates) {
        const { path, symlinkLink } = candidate
        if (hostRoots.includes(path)) continue
        if (symlinkLink !== undefined) throw symlinkError(path, symlinkLink)
        let info
        try {
          info = lstatSync(path)
        } catch (error) {
          if (error?.code !== 'ENOENT') {
            throw carveoutError(`cannot enforce sandbox read-only path ${path}: ${error?.message ?? error}`)
          }
          const markerDir = markerDirFor(registryRoot, path)
          if (!createSyntheticTarget(path, markerDir)) {
            let existing
            try {
              existing = lstatSync(path)
            } catch (lstatError) {
              throw carveoutError(`cannot enforce sandbox read-only path ${path}: ${lstatError?.message ?? lstatError}`)
            }
            classifyExisting(path, existing, registryRoot)
          }
          continue
        }
        classifyExisting(path, info, registryRoot)
      }

      for (const file of writableFiles) {
        if (typeof file !== 'string' || !isAbsolute(file)) continue
        if (![...protectedTargets].some((target) => isInside(target, file))) continue
        let fileInfo
        try {
          fileInfo = lstatSync(file)
        } catch (error) {
          throw carveoutError(`cannot enforce sandbox read-only path ${file}: ${error?.message ?? error}`)
        }
        if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
          throw carveoutError(`cannot enforce sandbox read-only path ${file}: writable file bind is not a regular file`)
        }
        if (!specifications.some((spec) => spec.path === file)) {
          specifications.push({ path: file, kind: 'ro-bind' })
        }
      }

      for (const alias of hardlinkAliases) {
        const aliasPath = alias?.path
        if (typeof aliasPath !== 'string' || !isAbsolute(aliasPath)) {
          throw carveoutError(`cannot enforce sandbox read-only hardlink alias: invalid path ${String(aliasPath)}`)
        }
        let aliasInfo
        try {
          aliasInfo = lstatSync(aliasPath, { bigint: true })
        } catch (error) {
          throw carveoutError(`cannot enforce sandbox read-only hardlink alias ${aliasPath}: ${error?.message ?? error}`)
        }
        if (aliasInfo.isSymbolicLink() || !aliasInfo.isFile()) {
          throw carveoutError(`cannot enforce sandbox read-only hardlink alias ${aliasPath}: target is not a regular file`)
        }
        if (String(aliasInfo.dev) !== String(alias.dev) || String(aliasInfo.ino) !== String(alias.ino)) {
          throw carveoutError(`cannot enforce sandbox read-only hardlink alias ${aliasPath}: inode changed during scan`)
        }
        if (
          !profile.roots.some((root) => isInside(root, aliasPath))
          && !writableFiles.includes(aliasPath)
        ) {
          throw carveoutError(`cannot enforce sandbox read-only hardlink alias ${aliasPath}: outside writable roots`)
        }
        if (!specifications.some((spec) => spec.path === aliasPath)) {
          specifications.push({ path: aliasPath, kind: 'ro-bind' })
        }
      }

      if (!hasSlashTmpRoot) {
        for (const name of PROTECTED_METADATA_PATHS) {
          const path = join('/tmp', name)
          if (hostRoots.includes(path)) continue
          specifications.push({ path, kind: 'ephemeral-tmpfs' })
        }
      }
    })
  } catch (error) {
    cleanupRegistrations(registrations, temporaryFiles)()
    if (error && typeof error === 'object' && error.code !== 'SANDBOX_CARVEOUT_FAILED') {
      throw carveoutError(error.message ?? String(error))
    }
    throw error
  }

  if (specifications.length === 0) return { argv, cleanup: noop }

  specifications.sort((left, right) => pathDepth(left.path) - pathDepth(right.path))
  const tail = []
  for (const spec of specifications) {
    const destinations = destinationsFor(spec.path)
    if (spec.kind === 'ephemeral-tmpfs') {
      for (const destination of destinations) {
        tail.push('--perms', '555', '--tmpfs', destination, '--remount-ro', destination)
      }
    } else {
      tail.push(...mountArgsForSpec({ ...spec, destinations }))
    }
    const nestedRoots = bindRoots
      .filter((root) => root !== spec.path && isInside(spec.path, root))
      .sort((left, right) => pathDepth(left) - pathDepth(right))
    for (const nestedRoot of nestedRoots) {
      for (const destination of destinationsFor(nestedRoot)) {
        tail.push('--bind', nestedRoot, destination)
      }
    }
  }

  const carvedArgv = [
    ...argv.slice(0, profile.splitIndex),
    ...tail,
    ...argv.slice(profile.splitIndex),
  ]
  return { argv: carvedArgv, cleanup: cleanupRegistrations(registrations, temporaryFiles) }
}


export async function findProtectedMetadataHardlinkAliases(argv, options = {}) {
  if (process.platform !== 'linux') return []
  const profile = parseBwrapProfile(argv)
  let bindRoots
  let writableFiles = []
  if (profile !== undefined) {
    bindRoots = [...profile.roots]
    writableFiles = [...(profile.writableFiles ?? [])]
  } else if (options?.policy?.mode === 'workspace-write') {
    if (isLandlockArgv(argv, options.prepared)) {
      const plan = resolveLandlockFallbackPlan(argv, options.policy)
      bindRoots = plan.roots
      writableFiles = plan.writableFiles ?? []
    } else {
      bindRoots = resolveFallbackRoots(options.policy)
    }
  } else {
    return []
  }
  return await scanProtectedMetadataHardlinkAliases(bindRoots, writableFiles)
}

/**
 * Add workspace metadata read-only carveouts to a DSH bwrap workspace-write
 * argv. Known Landlock runners and unrecognised bwrap layouts can be replaced
 * by a probed DSH-equivalent bwrap profile when originalArgv/policy are given.
 * Other runners and non-workspace-write modes are returned unchanged.
 *
 * @param {string[]} argv confined argv returned by sandbox.confine()
 * @param {object} [options]
 * @param {string[]} [options.originalArgv] pre-confinement argv from _spawn()
 * @param {object} [options.policy] DSH sandbox options (mode/workspaceRoot/...)
 * @param {object} [options.prepared] ConfinedArgv returned by sandbox.confine()
 * @returns {{ argv: string[], cleanup: () => void }}
 */
export function protectWorkspaceMetadata(argv, options = {}) {
  const profile = parseBwrapProfile(argv)
  if (profile !== undefined) return carveoutBwrapArgv(argv, profile, options)
  if (
    options?.policy?.mode === 'workspace-write'
    && Array.isArray(options.originalArgv)
    && isLandlockArgv(argv, options.prepared)
  ) {
    return fallbackBwrapWorkspaceMetadata(argv, options)
  }
  if (isBwrapLikeArgv(argv, options.prepared)) {
    throw carveoutError('sandbox carveout: unsupported bwrap layout; refusing to drop unknown bwrap options')
  }
  return { argv, cleanup: noop }
}

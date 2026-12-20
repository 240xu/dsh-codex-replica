// Read-only protected-metadata carveouts for the host-local bwrap runner.
//
// DSH's workspace-write bwrap profile binds each writable root read-write
// without carving out the repository/agent/cloud metadata directories that
// Codex keeps read-only. This module recognises the exact profile emitted by
// @deepseek-ai/dsh-util-bwrap, appends equivalent read-only mounts before the
// command separator, and cleans up synthetic mount points afterwards. It is
// deliberately self-contained (Node builtins + the bundle's policy constant)
// and leaves any non-bwrap runner argv untouched.

import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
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

const LOCK_TIMEOUT_MS = 2_000
const LOCK_STALE_MS = 10_000
const SYNTHETIC_MARKER = 'synthetic'
const GITDIR_POINTER_MAX_BYTES = 1_048_576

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
      let stale = false
      try {
        const info = statSync(lockPath)
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) stale = true
        const raw = readFileSync(lockPath, 'utf8')
        const pid = Number(raw.split('\n')[0])
        if (Number.isInteger(pid) && pid > 0 && !pidIsAlive(pid)) stale = true
      } catch (readError) {
        if (readError?.code === 'ENOENT') continue
      }
      if (stale) {
        try {
          unlinkSync(lockPath)
        } catch (unlinkError) {
          if (unlinkError?.code !== 'ENOENT') throw unlinkError
        }
        continue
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

function markerDirFor(registryRoot, targetPath) {
  return join(registryRoot, hashPath(targetPath))
}

function scanMarkers(markerDir) {
  let entries
  try {
    entries = readdirSync(markerDir)
  } catch (error) {
    if (error?.code === 'ENOENT') return { hasActive: false, hasActiveSynthetic: false }
    throw error
  }
  let hasActive = false
  let hasActiveSynthetic = false
  for (const entry of entries) {
    const markerPath = join(markerDir, entry)
    const pidText = entry.split('-')[0]
    const pid = Number(pidText)
    if (!pidIsAlive(pid)) {
      try {
        unlinkSync(markerPath)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
      continue
    }
    hasActive = true
    try {
      if (readFileSync(markerPath, 'utf8') === SYNTHETIC_MARKER) hasActiveSynthetic = true
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  return { hasActive, hasActiveSynthetic }
}

function carveoutError(message) {
  const error = new Error(message)
  error.code = 'SANDBOX_CARVEOUT_FAILED'
  return error
}

function symlinkError(path, link = path) {
  return carveoutError(`cannot enforce sandbox read-only path ${path} because it crosses writable symlink ${link}`)
}

function readGitdirPointer(gitFile) {
  let info
  try {
    info = statSync(gitFile)
  } catch {
    return undefined
  }
  if (!info.isFile() || info.size > GITDIR_POINTER_MAX_BYTES) return undefined
  let contents
  try {
    contents = readFileSync(gitFile, 'utf8')
  } catch {
    return undefined
  }
  const trimmed = contents.trim()
  const separator = trimmed.indexOf(':')
  if (separator === -1 || trimmed.slice(0, separator).trim() !== 'gitdir') return undefined
  const raw = trimmed.slice(separator + 1).trim()
  if (raw.length === 0) return undefined
  const target = resolve(dirname(gitFile), raw)
  try {
    if (!statSync(target)) return undefined
  } catch {
    return undefined
  }
  return target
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

function parseDshBwrapProfile(argv) {
  if (!Array.isArray(argv) || argv.length < 2) return undefined
  for (let index = 0; index < BWRAP_PROFILE_PREFIX.length; index += 1) {
    if (argv[1 + index] !== BWRAP_PROFILE_PREFIX[index]) return undefined
  }
  let index = 1 + BWRAP_PROFILE_PREFIX.length
  if (argv[index] !== '--tmpfs' || argv[index + 1] !== '/tmp') return undefined
  index += 2
  const roots = []
  while (index < argv.length && argv[index] !== '--') {
    if (argv[index] !== '--bind') return undefined
    const source = argv[index + 1]
    const destination = argv[index + 2]
    if (typeof source !== 'string' || typeof destination !== 'string' || source !== destination || !isAbsolute(source)) {
      return undefined
    }
    roots.push(source)
    index += 3
  }
  if (index >= argv.length || argv[index] !== '--' || roots.length === 0) return undefined
  return { splitIndex: index, roots: [...new Set(roots)] }
}

function addCandidate(candidates, path) {
  if (!candidates.has(path)) candidates.set(path, path)
}

function collectCandidates(roots) {
  const candidates = new Map()
  for (const root of roots) {
    for (const name of PROTECTED_METADATA_PATHS) {
      addCandidate(candidates, join(root, name))
    }
    const dotGit = join(root, '.git')
    let info
    try {
      info = lstatSync(dotGit)
    } catch {
      continue
    }
    if (!info.isFile()) continue
    const gitdir = readGitdirPointer(dotGit)
    if (gitdir === undefined) continue
    if (!roots.some((candidateRoot) => isInside(candidateRoot, gitdir))) continue
    if (firstSymlinkComponent(dotGit, gitdir) !== undefined) continue
    addCandidate(candidates, gitdir)
  }
  return [...candidates.values()]
}

function mountArgsForSpec(spec) {
  if (spec.kind === 'ro-bind') return ['--ro-bind', spec.path, spec.path]
  return ['--perms', '555', '--tmpfs', spec.path, '--remount-ro', spec.path]
}

function cleanupRegistrations(registrations) {
  let cleaned = false
  return () => {
    if (cleaned) return
    cleaned = true
    for (const registration of [...registrations].reverse()) {
      try {
        withRegistryLock(registration.registryRoot, () => {
          try {
            unlinkSync(registration.markerFile)
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error
          }
          const { hasActive } = scanMarkers(registration.markerDir)
          if (hasActive) return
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
          try {
            rmdirSync(registration.markerDir)
          } catch {
            // best effort
          }
        })
      } catch {
        // Cleanup must never break child close/error handling.
      }
    }
  }
}

/**
 * Add workspace metadata read-only carveouts to a DSH bwrap workspace-write
 * argv. Non-bwrap argv and unrecognised bwrap layouts are returned unchanged.
 *
 * @param {string[]} argv confined argv returned by sandbox.confine()
 * @returns {{ argv: string[], cleanup: () => void }}
 */
export function protectWorkspaceMetadata(argv) {
  const profile = parseDshBwrapProfile(argv)
  if (profile === undefined) return { argv, cleanup: noop }
  const roots = profile.roots
  // A writable filesystem root cannot safely host synthetic metadata mount
  // points; leave it untouched rather than creating directories at /.
  if (roots.includes('/')) return { argv, cleanup: noop }

  const hostRoots = [...roots]
  const hasSlashTmpRoot = hostRoots.includes('/tmp')
  const registryRoot = chooseRegistryRoot(hostRoots)
  const specifications = []
  const registrations = []

  try {
    withRegistryLock(registryRoot, () => {
      for (const path of collectCandidates(hostRoots)) {
        if (hostRoots.includes(path)) continue
        let info
        try {
          info = lstatSync(path)
        } catch (error) {
          if (error?.code !== 'ENOENT') {
            throw carveoutError(`cannot enforce sandbox read-only path ${path}: ${error?.message ?? error}`)
          }
          // Missing metadata path: create a synthetic empty mount point guarded
          // by registry markers so concurrent runs never remove each other's mount.
          const markerDir = markerDirFor(registryRoot, path)
          mkdirSync(markerDir, { recursive: true, mode: 0o700 })
          const markerFile = join(markerDir, `${process.pid}-${randomBytes(6).toString('hex')}`)
          writeFileSync(markerFile, SYNTHETIC_MARKER, { encoding: 'utf8', mode: 0o600 })
          try {
            mkdirSync(path)
          } catch (mkdirError) {
            if (mkdirError?.code !== 'EEXIST') {
              try {
                unlinkSync(markerFile)
              } catch {
                // best effort
              }
              throw carveoutError(`cannot enforce sandbox read-only path ${path}: ${mkdirError?.message ?? mkdirError}`)
            }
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
            continue
          }
          registrations.push({
            registryRoot,
            path,
            markerDir,
            markerFile,
            dev: created.dev,
            ino: created.ino,
          })
          specifications.push({ path, kind: 'tmpfs' })
          continue
        }

        if (info.isSymbolicLink()) throw symlinkError(path)
        if (info.isDirectory() && PROTECTED_METADATA_PATHS.includes(basename(path)) && readdirSync(path).length === 0) {
          const markerDir = markerDirFor(registryRoot, path)
          const markers = scanMarkers(markerDir)
          if (markers.hasActiveSynthetic) {
            const markerFile = join(markerDir, `${process.pid}-${randomBytes(6).toString('hex')}`)
            writeFileSync(markerFile, SYNTHETIC_MARKER, { encoding: 'utf8', mode: 0o600 })
            registrations.push({
              registryRoot,
              path,
              markerDir,
              markerFile,
              dev: info.dev,
              ino: info.ino,
            })
          }
          specifications.push({ path, kind: 'tmpfs' })
          continue
        }
        specifications.push({ path, kind: 'ro-bind' })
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
    cleanupRegistrations(registrations)()
    if (error && typeof error === 'object' && error.code !== 'SANDBOX_CARVEOUT_FAILED') {
      throw carveoutError(error.message ?? String(error))
    }
    throw error
  }

  if (specifications.length === 0) return { argv, cleanup: noop }

  specifications.sort((left, right) => pathDepth(left.path) - pathDepth(right.path))
  const tail = []
  for (const spec of specifications) {
    if (spec.kind === 'ephemeral-tmpfs') {
      tail.push('--perms', '555', '--tmpfs', spec.path, '--remount-ro', spec.path)
    } else {
      tail.push(...mountArgsForSpec(spec))
    }
    const nestedRoots = hostRoots
      .filter((root) => root !== spec.path && isInside(spec.path, root))
      .sort((left, right) => pathDepth(left) - pathDepth(right))
    for (const nestedRoot of nestedRoots) tail.push('--bind', nestedRoot, nestedRoot)
  }

  const carvedArgv = [
    ...argv.slice(0, profile.splitIndex),
    ...tail,
    ...argv.slice(profile.splitIndex),
  ]
  return { argv: carvedArgv, cleanup: cleanupRegistrations(registrations) }
}

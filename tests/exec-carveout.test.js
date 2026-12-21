import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ExecSessionManager } from '../src/exec-sessions.js'
import { protectWorkspaceMetadata } from '../src/exec-carveout.js'

function tempRoot(prefix = 'codex-exec-carveout-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function dshBwrapArgv(commandArgv, roots) {
  return [
    'bwrap',
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--unshare-pid',
    '--proc', '/proc',
    '--die-with-parent',
    '--tmpfs', '/tmp',
    ...roots.flatMap((root) => ['--bind', root, root]),
    '--',
    ...commandArgv,
  ]
}

function bwrapSandbox(roots) {
  return {
    async confine(argv) {
      return {
        argv: dshBwrapArgv(argv, roots),
        enforcement: 'full',
        denialSignatures: ['read-only file system'],
        runnerFailureRules: [{ fatalSignatures: ['bwrap: '] }],
      }
    },
  }
}

function bwrapAvailable() {
  try {
    execFileSync('bwrap', [
      '--ro-bind', '/', '/',
      '--dev', '/dev',
      '--unshare-pid',
      '--proc', '/proc',
      '--die-with-parent',
      '--', 'true',
    ], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function scriptAvailable() {
  try {
    execFileSync('sh', ['-c', 'command -v script'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function landlockArgv(commandArgv, roots) {
  return [
    '/opt/dsh-0300rc/node_modules/@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run',
    '--ro', '/',
    '--rw', '/dev/null',
    '--rw', '/tmp',
    ...roots.flatMap((root) => ['--rw', root]),
    '--',
    ...commandArgv,
  ]
}

function landlockSandbox(roots) {
  return {
    async confine(argv) {
      return {
        argv: landlockArgv(argv, roots),
        enforcement: 'full',
        denialSignatures: ['permission denied'],
        runnerFailureRules: [{
          allowedExitCodes: [125],
          fatalSignatures: ['landlock-run: '],
          informationalLines: ['landlock-run: partial enforcement (older Landlock ABI)'],
        }],
      }
    },
  }
}

function registryRoot() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user'
  return join('/tmp', `.dsh-codex-exec-carveout-${uid}`)
}

function markerDirFor(targetPath) {
  return join(registryRoot(), createHash('sha256').update(targetPath).digest('hex').slice(0, 32))
}

function hasArgSequence(args, sequence) {
  if (sequence.length === 0) return true
  for (let index = 0; index + sequence.length <= args.length; index += 1) {
    if (sequence.every((value, offset) => args[index + offset] === value)) return true
  }
  return false
}

test('protectWorkspaceMetadata appends bwrap carveouts for existing and missing metadata', () => {
  const root = tempRoot()
  try {
    const ws = join(root, 'ws')
    const extra = join(root, 'extra')
    mkdirSync(join(ws, '.git'), { recursive: true })
    writeFileSync(join(ws, '.git', 'config'), '[core]\n')
    mkdirSync(join(ws, '.agents'), { recursive: true })
    writeFileSync(join(ws, '.agents', 'note'), 'agents\n')
    writeFileSync(join(ws, '.aws'), 'aws-file\n')
    mkdirSync(join(extra, '.codex'), { recursive: true })
    writeFileSync(join(extra, '.codex', 'config.toml'), 'codex\n')
    const physicalWs = realpathSync(ws)
    const physicalExtra = realpathSync(extra)
    const original = dshBwrapArgv(['/bin/bash', '-lc', 'printf ok'], [physicalWs, physicalExtra])
    const prepared = protectWorkspaceMetadata(original)
    try {
      const args = prepared.argv
      assert.ok(args.includes('--'))
      assert.deepEqual(args.slice(args.indexOf('--') + 1), ['/bin/bash', '-lc', 'printf ok'])
      assert.ok(hasArgSequence(args, ['--ro-bind', `${physicalWs}/.git`, `${physicalWs}/.git`]))
      assert.ok(hasArgSequence(args, ['--ro-bind', `${physicalWs}/.agents`, `${physicalWs}/.agents`]))
      assert.ok(hasArgSequence(args, ['--ro-bind', `${physicalWs}/.aws`, `${physicalWs}/.aws`]))
      assert.ok(hasArgSequence(args, ['--perms', '555', '--tmpfs', `${physicalWs}/.codex`, '--remount-ro', `${physicalWs}/.codex`]))
      assert.ok(hasArgSequence(args, ['--ro-bind', `${physicalExtra}/.codex`, `${physicalExtra}/.codex`]))
      assert.ok(hasArgSequence(args, ['--perms', '555', '--tmpfs', `${physicalExtra}/.git`, '--remount-ro', `${physicalExtra}/.git`]))
      assert.ok(hasArgSequence(args, ['--perms', '555', '--tmpfs', `${physicalExtra}/.agents`, '--remount-ro', `${physicalExtra}/.agents`]))
      assert.ok(hasArgSequence(args, ['--perms', '555', '--tmpfs', `${physicalExtra}/.aws`, '--remount-ro', `${physicalExtra}/.aws`]))
      assert.ok(hasArgSequence(args, ['--perms', '555', '--tmpfs', '/tmp/.git', '--remount-ro', '/tmp/.git']))
      // Missing targets are materialized only for the duration of the bwrap run.
      assert.equal(existsSync(join(physicalWs, '.codex')), true)
      assert.equal(existsSync(join(physicalExtra, '.git')), true)
    } finally {
      prepared.cleanup()
    }
    assert.equal(existsSync(join(physicalWs, '.codex')), false)
    assert.equal(existsSync(join(physicalExtra, '.git')), false)
    assert.equal(existsSync(join(physicalWs, '.git')), true)
    assert.equal(readFileSync(join(physicalWs, '.git', 'config'), 'utf8'), '[core]\n')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('protectWorkspaceMetadata leaves non-bwrap runners unchanged', () => {
  const original = ['landlock-run', '--read-only', '/', '--read-write', '/tmp', '--', '/bin/bash', '-lc', 'true']
  const prepared = protectWorkspaceMetadata(original)
  assert.deepEqual(prepared.argv, original)
  prepared.cleanup()
})

test('protectWorkspaceMetadata fails closed on symlinked metadata paths', () => {
  const root = tempRoot()
  try {
    const ws = join(root, 'ws')
    mkdirSync(join(ws, 'realgit'), { recursive: true })
    symlinkSync('realgit', join(ws, '.git'))
    const argv = dshBwrapArgv(['/bin/bash', '-lc', 'true'], [realpathSync(ws)])
    assert.throws(
      () => protectWorkspaceMetadata(argv),
      /cannot enforce sandbox read-only path .*\.git because it crosses writable symlink .*\.git/,
    )
    assert.equal(existsSync(join(ws, '.codex')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspace-write exec_command protects missing, existing, nested, and additional-root metadata', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    const extraAbsent = join(root, 'extra-absent')
    const extraExisting = join(root, 'extra-existing')
    mkdirSync(join(ws, '.git', 'hooks'), { recursive: true })
    mkdirSync(join(ws, 'sub', '.git'), { recursive: true })
    mkdirSync(join(extraAbsent), { recursive: true })
    mkdirSync(join(extraExisting, '.git'), { recursive: true })
    mkdirSync(join(extraExisting, '.agents'), { recursive: true })
    writeFileSync(join(ws, '.git', 'config'), 'root-config\n')
    writeFileSync(join(ws, '.git', 'hooks', 'pre-commit'), 'hook\n')
    writeFileSync(join(ws, 'sub', '.git', 'config'), 'sub-config\n')
    writeFileSync(join(extraAbsent, 'allowed.txt'), 'allowed\n')
    writeFileSync(join(extraExisting, '.git', 'config'), 'extra-config\n')
    writeFileSync(join(extraExisting, '.agents', 'note'), 'extra-agents\n')
    writeFileSync(join(extraExisting, '.aws'), 'aws-file\n')
    const physicalWs = realpathSync(ws)
    const physicalExtraAbsent = realpathSync(extraAbsent)
    const physicalExtraExisting = realpathSync(extraExisting)
    const policy = {
      mode: 'workspace-write',
      workspaceRoot: physicalWs,
      additionalWritableRoots: [physicalExtraAbsent, physicalExtraExisting],
    }
    const sandbox = bwrapSandbox([physicalWs, physicalExtraAbsent, physicalExtraExisting])
    const result = await manager.execCommand({
      cmd: [
        'set +e',
        'for n in .git .agents .codex .aws; do stat -c "%A %a %F" "$n"; touch "$n/new" 2>&1; echo "touch=$?"; done',
        'cat .git/config',
        'printf changed > .git/config 2>&1; echo "write=$?"',
        'rm .git/config 2>&1; echo "rm=$?"',
        'mv .git/config .git/config2 2>&1; echo "rename=$?"',
        'chmod 600 .git/config 2>&1; echo "chmod=$?"',
        'mv .git .git-moved 2>&1; echo "mvdir=$?"',
        'printf ok > .gitignore; echo "normal=$?"',
        'printf ok > .GIT; echo "upper=$?"',
      ].join('\n'),
      login: false,
    }, physicalWs, undefined, 'sess-carveout', { policy, sandbox })
    assert.match(result, /dr-xr-xr-x 555 directory\n/)
    assert.match(result, /touch: cannot touch '\.git\/new': Read-only file system\n/)
    assert.match(result, /touch: cannot touch '\.agents\/new': Read-only file system\n/)
    assert.match(result, /touch: cannot touch '\.codex\/new': Read-only file system\n/)
    assert.match(result, /touch: cannot touch '\.aws\/new': Read-only file system\n/)
    assert.match(result, /root-config\n/)
    assert.match(result, /bash: line \d+: \.git\/config: Read-only file system/)
    assert.match(result, /rm: cannot remove '\.git\/config': Read-only file system/)
    assert.match(result, /mv: cannot move '\.git\/config' to '\.git\/config2': Read-only file system/)
    assert.match(result, /chmod: changing permissions of '\.git\/config': Read-only file system/)
    assert.match(result, /mv: cannot move '\.git' to '\.git-moved': Device or resource busy/)
    assert.match(result, /normal=0/)
    assert.match(result, /upper=0/)
    assert.equal(readFileSync(join(ws, '.git', 'config'), 'utf8'), 'root-config\n')
    assert.equal(readFileSync(join(ws, '.git', 'hooks', 'pre-commit'), 'utf8'), 'hook\n')
    assert.equal(existsSync(join(ws, '.git', 'new')), false)
    assert.equal(existsSync(join(ws, '.codex')), false)
    assert.equal(existsSync(join(ws, '.aws')), false)
    assert.equal(existsSync(join(extraAbsent, '.git')), false)
    assert.equal(existsSync(join(extraAbsent, '.agents')), false)
    assert.equal(existsSync(join(extraAbsent, '.codex')), false)
    assert.equal(existsSync(join(extraAbsent, '.aws')), false)
    assert.equal(existsSync(join(extraExisting, '.codex')), false)

    const nested = await manager.execCommand({
      cmd: [
        'set +e',
        'touch .git/new; echo "nested-git=$?"',
        'printf changed > .git/config; echo "nested-write=$?"',
        'cat .git/config',
        'touch ../.git/new 2>&1; echo "root-git=$?"',
        'touch ../.codex/new 2>&1; echo "root-codex=$?"',
        'touch .codex/new 2>&1; echo "nested-codex=$?"',
      ].join('\n'),
      workdir: 'sub',
      login: false,
    }, join(physicalWs, 'sub'), undefined, 'sess-carveout', { policy, sandbox })
    assert.match(nested, /nested-git=0/)
    assert.match(nested, /nested-write=0/)
    assert.match(nested, /changed/)
    assert.match(nested, /touch: cannot touch '\.\.\/\.git\/new': Read-only file system/)
    assert.match(nested, /touch: cannot touch '\.\.\/\.codex\/new': Read-only file system/)
    assert.match(nested, /touch: cannot touch '\.codex\/new': No such file or directory/)
    assert.equal(readFileSync(join(ws, 'sub', '.git', 'config'), 'utf8'), 'changed')
    assert.equal(existsSync(join(ws, 'sub', '.git', 'new')), true)
    assert.equal(existsSync(join(ws, 'sub', '.codex')), false)

    const extraResult = await manager.execCommand({
      cmd: [
        `cd ${JSON.stringify(physicalExtraAbsent)}`,
        'set +e',
        'for n in .git .agents .codex .aws; do stat -c "%A %a %F" "$n"; touch "$n/new" 2>&1; echo "touch=$?"; done',
        'printf ok > allowed.txt; echo "allowed=$?"',
        `cd ${JSON.stringify(physicalExtraExisting)}`,
        'cat .git/config',
        'cat .agents/note',
        'cat .aws',
        'printf changed > .git/config 2>&1; echo "git-write=$?"',
        'printf changed > .aws 2>&1; echo "aws-write=$?"',
        'rm .aws 2>&1; echo "aws-rm=$?"',
      ].join('\n'),
      login: false,
    }, physicalWs, undefined, 'sess-carveout', { policy, sandbox })
    assert.match(extraResult, /extra-config\n/)
    assert.match(extraResult, /extra-agents\n/)
    assert.match(extraResult, /aws-file\n/)
    assert.match(extraResult, /git-write=1/)
    assert.match(extraResult, /aws-write=1/)
    assert.match(extraResult, /aws-rm=1/)
    assert.match(extraResult, /touch: cannot touch '\.git\/new': Read-only file system/)
    assert.equal(readFileSync(join(extraExisting, '.git', 'config'), 'utf8'), 'extra-config\n')
    assert.equal(readFileSync(join(extraExisting, '.aws'), 'utf8'), 'aws-file\n')

    const tmpResult = await manager.execCommand({
      cmd: 'set +e; for n in .git .agents .codex .aws; do stat -c "%A %a %F" "/tmp/$n"; touch "/tmp/$n/new" 2>&1; echo "tmp=$?"; done',
      login: false,
    }, physicalWs, undefined, 'sess-carveout', { policy, sandbox })
    assert.match(tmpResult, /dr-xr-xr-x 555 directory/)
    assert.match(tmpResult, /touch: cannot touch '\/tmp\/\.git\/new': Read-only file system/)
    assert.match(tmpResult, /tmp=1/)
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspace-write exec_command preserves pre-existing empty metadata dirs and cleans synthetic targets', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    mkdirSync(join(ws, '.codex'), { recursive: true })
    const physicalWs = realpathSync(ws)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const sandbox = bwrapSandbox([physicalWs])
    const result = await manager.execCommand({
      cmd: 'stat -c "%A %a %F" .codex; touch .codex/x 2>&1; echo rc:$?',
      login: false,
    }, physicalWs, undefined, 'sess-empty', { policy, sandbox })
    assert.match(result, /dr-xr-xr-x 555 directory/)
    assert.match(result, /touch: cannot touch '\.codex\/x': Read-only file system/)
    assert.equal(existsSync(join(ws, '.codex')), true)
    assert.equal(statSync(join(ws, '.codex')).mode & 0o7777, 0o755)
    assert.equal(existsSync(join(ws, '.git')), false)
    assert.equal(existsSync(join(ws, '.agents')), false)
    assert.equal(existsSync(join(ws, '.aws')), false)
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspace-write exec_command protects a gitfile target gitdir', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    const gitdir = join(ws, 'realgit')
    mkdirSync(join(gitdir, 'hooks'), { recursive: true })
    writeFileSync(join(gitdir, 'hooks', 'pre-commit'), 'hook\n')
    writeFileSync(join(ws, '.git'), `gitdir: ${gitdir}\n`)
    const physicalWs = realpathSync(ws)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const sandbox = bwrapSandbox([physicalWs])
    const result = await manager.execCommand({
      cmd: 'set +e; cat .git; printf changed > .git 2>&1; echo "gitfile=$?"; printf changed > realgit/hooks/pre-commit 2>&1; echo "hook=$?"; touch realgit/new 2>&1; echo "new=$?"',
      login: false,
    }, physicalWs, undefined, 'sess-gitfile', { policy, sandbox })
    assert.match(result, /gitdir: /)
    assert.match(result, /gitfile=1/)
    assert.match(result, /hook=1/)
    assert.match(result, /new=1/)
    assert.equal(readFileSync(join(ws, '.git'), 'utf8'), `gitdir: ${gitdir}\n`)
    assert.equal(readFileSync(join(gitdir, 'hooks', 'pre-commit'), 'utf8'), 'hook\n')
    assert.equal(existsSync(join(gitdir, 'new')), false)
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspace-write exec_command fails closed on a symlinked gitfile gitdir component', () => {
  const root = tempRoot()
  try {
    const ws = join(root, 'ws')
    mkdirSync(join(ws, 'realdir', 'gitdir'), { recursive: true })
    writeFileSync(join(ws, 'realdir', 'gitdir', 'keep'), 'keep\n')
    symlinkSync('realdir', join(ws, 'linkdir'))
    writeFileSync(join(ws, '.git'), 'gitdir: linkdir/gitdir\n')
    const physicalWs = realpathSync(ws)
    assert.throws(
      () => protectWorkspaceMetadata(dshBwrapArgv(['/bin/bash', '-lc', 'true'], [physicalWs])),
      new RegExp(`cannot enforce sandbox read-only path ${physicalWs}/linkdir/gitdir because it crosses writable symlink ${physicalWs}/linkdir`),
    )
    assert.equal(existsSync(join(ws, '.codex')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspace-write exec_command fails closed on symlinked metadata without running the command', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    mkdirSync(join(ws, 'realgit'), { recursive: true })
    symlinkSync('realgit', join(ws, '.git'))
    const physicalWs = realpathSync(ws)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const sandbox = bwrapSandbox([physicalWs])
    const result = await manager.execCommand({
      cmd: 'printf ran > marker',
      login: false,
    }, physicalWs, undefined, 'sess-symlink', { policy, sandbox })
    const linkPath = join(physicalWs, '.git')
    const expectedOutput = `error building bubblewrap command: Fatal error: cannot enforce sandbox read-only path ${linkPath} because it crosses writable symlink ${linkPath}\n`
    assert.match(result, /^Chunk ID: [0-9a-f]{6}\nWall time: \d+\.\d{4} seconds\nProcess exited with code 1\nOriginal token count: \d+\nOutput:\n/)
    assert.ok(result.endsWith(`Output:\n${expectedOutput}`))
    assert.ok(result.includes(`Original token count: ${Math.ceil(Buffer.byteLength(expectedOutput, 'utf8') / 4)}\n`))
    assert.equal(existsSync(join(ws, 'marker')), false)
    assert.equal(existsSync(join(ws, '.codex')), false)
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspace-write exec_command keeps missing metadata protected for concurrent commands and cleans up after the last one', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    mkdirSync(ws)
    const physicalWs = realpathSync(ws)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const sandbox = bwrapSandbox([physicalWs])
    const first = manager.execCommand({
      cmd: 'sleep 0.4; echo first-done',
      login: false,
      yield_time_ms: 5000,
    }, physicalWs, undefined, 'sess-a', { policy, sandbox })
    const second = manager.execCommand({
      cmd: 'stat -c "%A %a %F" .codex; sleep 1; stat -c "%A %a %F" .codex; touch .codex/x 2>&1; echo rc:$?',
      login: false,
      yield_time_ms: 5000,
    }, physicalWs, undefined, 'sess-b', { policy, sandbox })
    const [firstResult, secondResult] = await Promise.all([first, second])
    assert.match(firstResult, /first-done/)
    assert.match(secondResult, /dr-xr-xr-x 555 directory/)
    assert.match(secondResult, /touch: cannot touch '\.codex\/x': Read-only file system/)
    assert.equal(existsSync(join(ws, '.codex')), false)
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspace-write tty exec_command uses carveouts and write_stdin still works', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  if (!scriptAvailable()) {
    t.skip('script utility unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    mkdirSync(ws)
    const physicalWs = realpathSync(ws)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const sandbox = bwrapSandbox([physicalWs])
    const started = await manager.execCommand({
      cmd: 'touch .codex/new 2>&1; echo "rc=$?"; read x; echo "got:$x"',
      tty: true,
      login: false,
      yield_time_ms: 300,
    }, physicalWs, undefined, 'sess-tty', { policy, sandbox })
    assert.match(started, /Read-only file system/)
    assert.match(started, /rc=1/)
    assert.match(started, /Process running with session ID (\d+)/)
    const id = Number(/session ID (\d+)/.exec(started)[1])
    const finished = await manager.writeStdin({ session_id: id, chars: 'hello\n', yield_time_ms: 5000 }, undefined, 'sess-tty')
    assert.match(finished, /got:hello/)
    assert.equal(existsSync(join(ws, '.codex')), false)
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspace-write exec_command cleans up synthetic metadata targets on dispose', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    mkdirSync(ws)
    const physicalWs = realpathSync(ws)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const sandbox = bwrapSandbox([physicalWs])
    const started = await manager.execCommand({
      cmd: 'sleep 30',
      login: false,
      yield_time_ms: 250,
    }, physicalWs, undefined, 'sess-dispose', { policy, sandbox })
    assert.match(started, /Process running with session ID/)
    assert.equal(existsSync(join(ws, '.codex')), true)
    manager.dispose()
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(existsSync(join(ws, '.codex')), false)
    assert.equal(existsSync(join(ws, '.git')), false)
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspace-write exec_command leaves non-bwrap runners unchanged', async () => {
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    mkdirSync(ws)
    const policy = { mode: 'workspace-write', workspaceRoot: ws }
    const sandbox = {
      async confine(argv) {
        return { argv: ['/bin/bash', '-c', `${argv[2]}; echo non-bwrap`], enforcement: 'full', denialSignatures: [], runnerFailureRules: [] }
      },
    }
    const result = await manager.execCommand({ cmd: 'printf ok', login: false }, ws, undefined, 'sess-nonbwrap', { policy, sandbox })
    assert.match(result, /Output:\noknon-bwrap/)
    assert.equal(existsSync(join(ws, '.codex')), false)
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspace-write exec_command self-wraps a Landlock runner with bwrap carveouts', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    mkdirSync(join(ws, '.git'), { recursive: true })
    writeFileSync(join(ws, '.git', 'config'), 'root-config\n')
    const physicalWs = realpathSync(ws)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const sandbox = landlockSandbox([physicalWs])
    const result = await manager.execCommand({
      cmd: 'set +e; touch .git/new .codex/new 2>&1; echo "touch=$?"; stat -c "%A %a %F" .codex; printf ok > normal.txt; echo "normal=$?"',
      login: false,
    }, physicalWs, undefined, 'sess-landlock', { policy, sandbox })
    assert.match(result, /touch: cannot touch '\.git\/new': Read-only file system/)
    assert.match(result, /touch: cannot touch '\.codex\/new': Read-only file system/)
    assert.match(result, /dr-xr-xr-x 555 directory/)
    assert.match(result, /normal=0/)
    assert.equal(readFileSync(join(ws, '.git', 'config'), 'utf8'), 'root-config\n')
    assert.equal(readFileSync(join(ws, 'normal.txt'), 'utf8'), 'ok')
    assert.equal(existsSync(join(ws, '.codex')), false)
    assert.equal(existsSync(join(ws, '.git', 'new')), false)
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('protectWorkspaceMetadata builds bwrap fallback args for a Landlock runner', () => {
  const root = tempRoot()
  try {
    const ws = join(root, 'ws')
    const extra = join(root, 'extra')
    mkdirSync(join(ws, '.git'), { recursive: true })
    mkdirSync(join(extra, '.git'), { recursive: true })
    writeFileSync(join(ws, '.git', 'config'), '[core]\n')
    writeFileSync(join(extra, '.git', 'config'), 'extra\n')
    const physicalWs = realpathSync(ws)
    const physicalExtra = realpathSync(extra)
    const originalArgv = ['/bin/bash', '-lc', 'printf ok']
    const prepared = protectWorkspaceMetadata(landlockArgv(originalArgv, [physicalWs, physicalExtra]), {
      originalArgv,
      policy: {
        mode: 'workspace-write',
        workspaceRoot: physicalWs,
        additionalWritableRoots: [physicalExtra],
      },
    })
    try {
      assert.equal(prepared.argv[0], 'bwrap')
      assert.deepEqual(prepared.argv.slice(prepared.argv.indexOf('--') + 1), originalArgv)
      assert.ok(hasArgSequence(prepared.argv, ['--bind', physicalWs, physicalWs]))
      assert.ok(hasArgSequence(prepared.argv, ['--bind', physicalExtra, physicalExtra]))
      assert.ok(hasArgSequence(prepared.argv, ['--ro-bind', `${physicalWs}/.git`, `${physicalWs}/.git`]))
      assert.ok(hasArgSequence(prepared.argv, ['--ro-bind', `${physicalExtra}/.git`, `${physicalExtra}/.git`]))
      assert.ok(hasArgSequence(prepared.argv, ['--perms', '555', '--tmpfs', `${physicalWs}/.codex`, '--remount-ro', `${physicalWs}/.codex`]))
    } finally {
      prepared.cleanup()
    }
    assert.equal(existsSync(join(extra, '.codex')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('protectWorkspaceMetadata preserves a bwrap-compatible custom runner prefix', () => {
  const root = tempRoot()
  try {
    const ws = join(root, 'ws')
    mkdirSync(ws)
    const physicalWs = realpathSync(ws)
    const argv = [
      '/usr/local/bin/custom-runner',
      '--wrapper-arg',
      '--ro-bind', '/', '/',
      '--dev', '/dev',
      '--unshare-pid',
      '--proc', '/proc',
      '--die-with-parent',
      '--tmpfs', '/tmp',
      '--bind', physicalWs, physicalWs,
      '--',
      '/bin/bash', '-lc', 'true',
    ]
    const prepared = protectWorkspaceMetadata(argv)
    try {
      assert.equal(prepared.argv[0], '/usr/local/bin/custom-runner')
      assert.equal(prepared.argv[1], '--wrapper-arg')
      assert.ok(hasArgSequence(prepared.argv, ['--bind', physicalWs, physicalWs]))
      assert.ok(hasArgSequence(prepared.argv, ['--perms', '555', '--tmpfs', `${physicalWs}/.codex`, '--remount-ro', `${physicalWs}/.codex`]))
      assert.deepEqual(prepared.argv.slice(prepared.argv.indexOf('--') + 1), ['/bin/bash', '-lc', 'true'])
    } finally {
      prepared.cleanup()
    }
    assert.equal(existsSync(join(ws, '.codex')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('protectWorkspaceMetadata preserves extra bwrap options and writable roots', () => {
  const root = tempRoot()
  try {
    const ws = join(root, 'ws')
    const extra = join(root, 'extra')
    mkdirSync(join(ws, '.git'), { recursive: true })
    mkdirSync(join(extra, '.git'), { recursive: true })
    writeFileSync(join(ws, '.git', 'config'), '[core]\n')
    writeFileSync(join(extra, '.git', 'config'), 'extra\n')
    const physicalWs = realpathSync(ws)
    const physicalExtra = realpathSync(extra)
    const commandArgv = ['/bin/bash', '-lc', 'echo', '--']
    const argv = [
      'bwrap',
      '--unshare-ipc',
      '--ro-bind', '/', '/',
      '--dev', '/dev',
      '--unshare-pid',
      '--proc', '/proc',
      '--die-with-parent',
      '--tmpfs', '/tmp',
      '--setenv', 'CUSTOM_VALUE', '--',
      '--ro-bind', '/opt/tool', '/opt/tool',
      '--bind', physicalWs, physicalWs,
      '--bind', physicalExtra, physicalExtra,
      '--',
      ...commandArgv,
    ]
    const prepared = protectWorkspaceMetadata(argv)
    try {
      assert.equal(prepared.argv[0], 'bwrap')
      assert.ok(hasArgSequence(prepared.argv, ['--unshare-ipc', '--ro-bind', '/', '/']))
      assert.ok(hasArgSequence(prepared.argv, ['--setenv', 'CUSTOM_VALUE', '--']))
      assert.ok(hasArgSequence(prepared.argv, ['--ro-bind', '/opt/tool', '/opt/tool']))
      assert.deepEqual(prepared.argv.slice(-commandArgv.length), commandArgv)
      const separator = prepared.argv.length - commandArgv.length - 1
      assert.equal(prepared.argv[separator], '--')
      assert.ok(hasArgSequence(prepared.argv.slice(0, separator), ['--ro-bind', `${physicalWs}/.git`, `${physicalWs}/.git`]))
      assert.ok(hasArgSequence(prepared.argv.slice(0, separator), ['--ro-bind', `${physicalExtra}/.git`, `${physicalExtra}/.git`]))
    } finally {
      prepared.cleanup()
    }
    assert.equal(existsSync(join(ws, '.codex')), false)
    assert.equal(existsSync(join(extra, '.codex')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('protectWorkspaceMetadata rejects unknown bwrap options explicitly', async (t) => {
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    mkdirSync(ws)
    const physicalWs = realpathSync(ws)
    const marker = join(ws, 'marker')
    const argv = [
      'bwrap',
      '--unshare-ipc',
      '--future-hardening-flag',
      '--ro-bind', '/', '/',
      '--dev', '/dev',
      '--unshare-pid',
      '--proc', '/proc',
      '--die-with-parent',
      '--tmpfs', '/tmp',
      '--bind', physicalWs, physicalWs,
      '--',
      '/bin/bash', '-lc', `printf ran > ${JSON.stringify(marker)}`,
    ]
    assert.throws(
      () => protectWorkspaceMetadata(argv),
      /unsupported bwrap option --future-hardening-flag/,
    )
    const sandbox = {
      async confine(commandArgv) {
        return {
          argv: [
            'bwrap',
            '--unshare-ipc',
            '--future-hardening-flag',
            '--ro-bind', '/', '/',
            '--dev', '/dev',
            '--unshare-pid',
            '--proc', '/proc',
            '--die-with-parent',
            '--tmpfs', '/tmp',
            '--bind', physicalWs, physicalWs,
            '--',
            ...commandArgv,
          ],
          enforcement: 'full',
          denialSignatures: ['read-only file system'],
          runnerFailureRules: [{ fatalSignatures: ['bwrap: '] }],
        }
      },
    }
    const result = await manager.execCommand({
      cmd: `set +e; printf ran > ${JSON.stringify(marker)}`,
      login: false,
    }, physicalWs, undefined, 'sess-unknown-bwrap-option', {
      policy: { mode: 'workspace-write', workspaceRoot: physicalWs },
      sandbox,
    })
    assert.match(result, /error building bubblewrap command: Fatal error: .*unsupported bwrap option --future-hardening-flag/)
    assert.equal(existsSync(marker), false)
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('protectWorkspaceMetadata rejects unsupported writable bwrap layouts explicitly', () => {
  const root = tempRoot()
  try {
    const ws = join(root, 'ws')
    mkdirSync(join(ws, '.git'), { recursive: true })
    writeFileSync(join(ws, '.git', 'config'), '[core]\n')
    const physicalWs = realpathSync(ws)
    const base = [
      'bwrap',
      '--ro-bind', '/', '/',
      '--dev', '/dev',
      '--unshare-pid',
      '--proc', '/proc',
      '--die-with-parent',
      '--tmpfs', '/tmp',
      '--bind', physicalWs, physicalWs,
    ]
    const cases = [
      { extra: ['--bind', root, '/mnt/alias'], pattern: /remapped writable bind/ },
      { extra: ['--dev-bind', '/dev', '/dev'], pattern: /unsupported writable bwrap option --dev-bind/ },
      { extra: ['--tmpfs', '/dev/shm'], pattern: /unsupported writable bwrap option --tmpfs \/dev\/shm/ },
      { extra: ['--args', '3'], pattern: /unsupported writable bwrap option --args/ },
      { extra: [], replacePrefix: true, pattern: /missing --ro-bind \/ \// },
    ]
    for (const testCase of cases) {
      const argv = testCase.replacePrefix
        ? [
          'bwrap',
          '--dev', '/dev',
          '--unshare-pid',
          '--proc', '/proc',
          '--die-with-parent',
          '--tmpfs', '/tmp',
          '--bind', physicalWs, physicalWs,
          '--',
          '/bin/bash', '-lc', 'true',
        ]
        : [...base, ...testCase.extra, '--', '/bin/bash', '-lc', 'true']
      assert.throws(() => protectWorkspaceMetadata(argv), testCase.pattern)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('protectWorkspaceMetadata preserves Landlock extra read-only and read-write grants', () => {
  const root = tempRoot()
  try {
    const ws = join(root, 'ws')
    const extra = join(root, 'extra')
    mkdirSync(join(ws, '.git'), { recursive: true })
    mkdirSync(join(extra, '.git'), { recursive: true })
    writeFileSync(join(ws, '.git', 'config'), '[core]\n')
    writeFileSync(join(extra, '.git', 'config'), 'extra\n')
    const extraFile = join(root, 'extra.txt')
    writeFileSync(extraFile, 'extra\n')
    const physicalWs = realpathSync(ws)
    const physicalExtra = realpathSync(extra)
    const physicalFile = realpathSync(extraFile)
    const originalArgv = ['/bin/bash', '-lc', 'printf ok']
    const argv = [
      '/opt/dsh-0300rc/node_modules/@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run',
      '--ro', '/',
      '--ro', '/etc',
      '--rw', '/dev/null',
      '--rw', '/tmp',
      '--rw', physicalWs,
      '--rw', physicalExtra,
      '--rw', physicalFile,
      '--',
      ...originalArgv,
    ]
    const prepared = protectWorkspaceMetadata(argv, {
      originalArgv,
      policy: { mode: 'workspace-write', workspaceRoot: physicalWs },
      prepared: {
        runnerFailureRules: [{
          allowedExitCodes: [125],
          fatalSignatures: ['landlock-run: '],
          informationalLines: [],
        }],
      },
    })
    try {
      assert.equal(prepared.argv[0], 'bwrap')
      assert.deepEqual(prepared.argv.slice(prepared.argv.indexOf('--') + 1), originalArgv)
      assert.ok(hasArgSequence(prepared.argv, ['--bind', physicalWs, physicalWs]))
      assert.ok(hasArgSequence(prepared.argv, ['--bind', physicalExtra, physicalExtra]))
      assert.ok(hasArgSequence(prepared.argv, ['--bind', physicalFile, physicalFile]))
      assert.ok(hasArgSequence(prepared.argv, ['--ro-bind', `${physicalWs}/.git`, `${physicalWs}/.git`]))
      assert.ok(hasArgSequence(prepared.argv, ['--ro-bind', `${physicalExtra}/.git`, `${physicalExtra}/.git`]))
    } finally {
      prepared.cleanup()
    }
    assert.equal(existsSync(join(ws, '.codex')), false)
    assert.equal(existsSync(join(extra, '.codex')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('protectWorkspaceMetadata fails closed on unsupported or incomplete Landlock grants', () => {
  const root = tempRoot()
  try {
    const ws = join(root, 'ws')
    mkdirSync(ws)
    const physicalWs = realpathSync(ws)
    const originalArgv = ['/bin/bash', '-lc', 'true']
    const options = {
      originalArgv,
      policy: { mode: 'workspace-write', workspaceRoot: physicalWs },
      prepared: {
        runnerFailureRules: [{
          allowedExitCodes: [125],
          fatalSignatures: ['landlock-run: '],
          informationalLines: [],
        }],
      },
    }
    const argvFor = (grants) => [
      '/opt/dsh-0300rc/node_modules/@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run',
      ...grants,
      '--',
      ...originalArgv,
    ]
    const cases = [
      {
        grants: ['--ro', '/', '--rw', '/dev/null', '--rw', '/tmp'],
        pattern: /Landlock read-write grants omit policy root/,
      },
      {
        grants: ['--ro', '/', '--rw', '/dev/null', '--rw', physicalWs],
        pattern: /Landlock read-write grants omit \/tmp/,
      },
      {
        grants: ['--ro', '/', '--best-effort', '--rw', '/dev/null', '--rw', '/tmp', '--rw', physicalWs],
        pattern: /unsupported Landlock option --best-effort/,
      },
      {
        grants: ['--ro', '/', '--rw', '/dev/null', '--rw', '/tmp', '--rw', physicalWs, '--rw', 'relative'],
        pattern: /invalid Landlock --rw path/,
      },
    ]
    for (const testCase of cases) {
      assert.throws(() => protectWorkspaceMetadata(argvFor(testCase.grants), options), testCase.pattern)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspace-write fallback fails closed when the bwrap probe is unavailable', async () => {
  const root = tempRoot()
  const manager = new ExecSessionManager()
  const originalPath = process.env.PATH
  try {
    const ws = join(root, 'ws')
    const emptyBin = join(root, 'empty-bin')
    mkdirSync(ws)
    mkdirSync(emptyBin)
    const physicalWs = realpathSync(ws)
    const marker = join(ws, 'marker')
    process.env.PATH = emptyBin
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const sandbox = landlockSandbox([physicalWs])
    const result = await manager.execCommand({
      cmd: `printf ran > ${JSON.stringify(marker)}`,
      login: false,
    }, physicalWs, undefined, 'sess-landlock-probe', { policy, sandbox })
    assert.match(result, /^Chunk ID: [0-9a-f]{6}\nWall time: \d+\.\d{4} seconds\nProcess exited with code 1\nOriginal token count: \d+\nOutput:\nerror building bubblewrap command: Fatal error: .*bubblewrap/i)
    assert.equal(existsSync(marker), false)
    assert.equal(existsSync(join(ws, '.codex')), false)
  } finally {
    process.env.PATH = originalPath
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspace-write exec_command self-wraps an unrecognised bwrap profile', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    mkdirSync(ws)
    const physicalWs = realpathSync(ws)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const sandbox = {
      async confine(argv) {
        return {
          argv: [
            'bwrap',
            '--ro-bind', '/', '/',
            '--dev', '/dev',
            '--unshare-pid',
            '--unshare-ipc',
            '--proc', '/proc',
            '--die-with-parent',
            '--tmpfs', '/tmp',
            '--bind', physicalWs, physicalWs,
            '--',
            ...argv,
          ],
          enforcement: 'full',
          denialSignatures: ['read-only file system'],
          runnerFailureRules: [{ fatalSignatures: ['bwrap: '] }],
        }
      },
    }
    const result = await manager.execCommand({
      cmd: 'set +e; touch .codex/new 2>&1; echo "touch=$?"; stat -c "%A %a %F" .codex',
      login: false,
    }, physicalWs, undefined, 'sess-bwrap-unknown', { policy, sandbox })
    assert.match(result, /touch: cannot touch '\.codex\/new': Read-only file system/)
    assert.match(result, /dr-xr-xr-x 555 directory/)
    assert.equal(existsSync(join(ws, '.codex')), false)
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspace-write root slash fails closed with the official bwrap mkdir error', async (t) => {
  if (existsSync('/.git')) {
    t.skip('host /.git already exists')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    mkdirSync(ws)
    const physicalWs = realpathSync(ws)
    const marker = join(ws, 'marker')
    const cases = [
      { workspaceRoot: '/', additionalWritableRoots: undefined, roots: ['/'] },
      { workspaceRoot: physicalWs, additionalWritableRoots: ['/'], roots: [physicalWs, '/'] },
    ]
    for (const testCase of cases) {
      const policy = {
        mode: 'workspace-write',
        workspaceRoot: testCase.workspaceRoot,
        ...(testCase.additionalWritableRoots ? { additionalWritableRoots: testCase.additionalWritableRoots } : {}),
      }
      const sandbox = bwrapSandbox(testCase.roots)
      const result = await manager.execCommand({
        cmd: `printf ran > ${JSON.stringify(marker)}`,
        login: false,
      }, physicalWs, undefined, 'sess-root-slash', { policy, sandbox })
      assert.equal(
        result.replace(/^Chunk ID: [0-9a-f]{6}\nWall time: \d+\.\d{4} seconds\n/, ''),
        'Process exited with code 1\nOriginal token count: 11\nOutput:\nbwrap: Can\'t mkdir /.git: Permission denied\n',
      )
      assert.equal(existsSync(marker), false)
    }
    const landlockPolicy = { mode: 'workspace-write', workspaceRoot: '/' }
    const landlockResult = await manager.execCommand({
      cmd: `printf ran > ${JSON.stringify(marker)}`,
      login: false,
    }, physicalWs, undefined, 'sess-root-slash-landlock', { policy: landlockPolicy, sandbox: landlockSandbox(['/']) })
    assert.equal(
      landlockResult.replace(/^Chunk ID: [0-9a-f]{6}\nWall time: \d+\.\d{4} seconds\n/, ''),
      'Process exited with code 1\nOriginal token count: 11\nOutput:\nbwrap: Can\'t mkdir /.git: Permission denied\n',
    )
    assert.equal(existsSync(marker), false)
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspace-write root slash carves out existing root metadata entries', (t) => {
  if (process.platform !== 'linux') {
    t.skip('Linux bwrap fake-root test')
    return
  }
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  try {
    const fixture = join(root, 'fixture')
    mkdirSync(join(fixture, 'git'), { recursive: true })
    mkdirSync(join(fixture, 'agents'), { recursive: true })
    mkdirSync(join(fixture, 'codex'), { recursive: true })
    writeFileSync(join(fixture, 'git', 'config'), '[core]\n')
    writeFileSync(join(fixture, 'agents', 'note.txt'), 'agents\n')
    writeFileSync(join(fixture, 'aws'), 'aws\n')
    const repoRoot = realpathSync(fileURLToPath(new URL('..', import.meta.url))).replace(/\/$/, '')
    const script = `
      import { protectWorkspaceMetadata } from 'file:///repo/src/exec-carveout.js';
      const argv = [
        'bwrap',
        '--ro-bind', '/', '/',
        '--dev', '/dev',
        '--unshare-pid',
        '--proc', '/proc',
        '--die-with-parent',
        '--tmpfs', '/tmp',
        '--bind', '/', '/',
        '--',
        '/bin/bash', '-lc', 'true',
      ];
      const prepared = protectWorkspaceMetadata(argv);
      const has = (sequence) => prepared.argv.some((_, index) =>
        sequence.every((value, offset) => prepared.argv[index + offset] === value));
      const expected = [
        ['--ro-bind', '/.git', '/.git'],
        ['--ro-bind', '/.agents', '/.agents'],
        ['--perms', '555', '--tmpfs', '/.codex', '--remount-ro', '/.codex'],
        ['--ro-bind', '/.aws', '/.aws'],
      ];
      for (const sequence of expected) {
        if (!has(sequence)) {
          console.error('MISSING', sequence.join(' '), JSON.stringify(prepared.argv));
          process.exit(2);
        }
      }
      prepared.cleanup();
      console.log('ROOT_EXISTING_OK');
    `
    let output
    try {
      output = execFileSync('bwrap', [
        '--unshare-user', '--uid', '0', '--gid', '0', '--die-with-parent',
        '--tmpfs', '/',
        '--ro-bind', '/usr', '/usr',
        '--symlink', 'usr/bin', '/bin',
        '--symlink', 'usr/lib', '/lib',
        '--symlink', 'usr/lib64', '/lib64',
        '--ro-bind', '/etc', '/etc',
        '--ro-bind', '/opt', '/opt',
        '--ro-bind', repoRoot, '/repo',
        '--ro-bind', join(fixture, 'git'), '/.git',
        '--ro-bind', join(fixture, 'agents'), '/.agents',
        '--ro-bind', join(fixture, 'codex'), '/.codex',
        '--ro-bind', join(fixture, 'aws'), '/.aws',
        '--dir', '/tmp',
        '--tmpfs', '/run',
        '--proc', '/proc',
        '--dev', '/dev',
        '--',
        process.execPath, '--input-type=module', '-e', script,
      ], {
        env: { ...process.env, TMPDIR: '/run', TMP: '/run', TEMP: '/run' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      const stderr = String(error.stderr ?? '')
      if (
        stderr.includes('Creating new namespace failed')
        || stderr.includes('No permissions to create a new namespace')
        || stderr.includes('setting up uid map')
      ) {
        t.skip(`user namespace unavailable: ${stderr}`)
        return
      }
      throw new Error(`fake-root bwrap failed: ${stderr || error.message}`)
    }
    assert.match(output, /ROOT_EXISTING_OK/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspace-write empty regular metadata files are bound as mode 600 empty files', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    mkdirSync(ws)
    writeFileSync(join(ws, '.git'), '', { mode: 0o644 })
    chmodSync(join(ws, '.git'), 0o644)
    writeFileSync(join(ws, '.aws'), '', { mode: 0o600 })
    chmodSync(join(ws, '.aws'), 0o600)
    writeFileSync(join(ws, '.agents'), 'agents-file\n')
    chmodSync(join(ws, '.agents'), 0o640)
    const physicalWs = realpathSync(ws)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const sandbox = bwrapSandbox([physicalWs])

    const prepared = protectWorkspaceMetadata(dshBwrapArgv(['/bin/bash', '-lc', 'true'], [physicalWs]))
    try {
      const gitTarget = `${physicalWs}/.git`
      const args = prepared.argv
      const index = args.findIndex((part, i) => part === '--ro-bind' && args[i + 2] === gitTarget)
      assert.ok(index > 0)
      const source = args[index + 1]
      assert.notEqual(source, gitTarget)
      assert.equal(existsSync(source), true)
      assert.equal(statSync(source).mode & 0o7777, 0o600)
      assert.equal(statSync(source).size, 0)
      assert.equal(statSync(gitTarget).mode & 0o7777, 0o644)
    } finally {
      prepared.cleanup()
    }
    const result = await manager.execCommand({
      cmd: 'set +e; for n in .git .aws .agents; do stat -c "%A %a %F %s" "$n"; done; cat .git; echo "cat=$?"; printf x > .git 2>&1; echo "write=$?"; rm .git 2>&1; echo "rm=$?"',
      login: false,
    }, physicalWs, undefined, 'sess-empty-file', { policy, sandbox })
    assert.match(result, /-rw------- 600 regular empty file 0/)
    assert.match(result, /-rw-r----- 640 regular file 12/)
    assert.match(result, /cat=0/)
    assert.match(result, /write=1/)
    assert.match(result, /rm: cannot remove '\.git': Device or resource busy/)
    assert.equal(statSync(join(ws, '.git')).mode & 0o7777, 0o644)
    assert.equal(statSync(join(ws, '.git')).size, 0)
    assert.equal(statSync(join(ws, '.aws')).mode & 0o7777, 0o600)
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('symlink metadata failures follow official root and name ordering', () => {
  const root = tempRoot()
  try {
    const ws = join(root, 'ws')
    const extra = join(root, 'extra')
    mkdirSync(join(ws, 'realgit'), { recursive: true })
    mkdirSync(join(extra, 'realgit'), { recursive: true })
    symlinkSync('realgit', join(ws, '.git'))
    symlinkSync('realgit', join(extra, '.git'))
    const physicalWs = realpathSync(ws)
    const physicalExtra = realpathSync(extra)
    assert.throws(
      () => protectWorkspaceMetadata(dshBwrapArgv(['/bin/bash', '-lc', 'true'], [physicalWs, physicalExtra])),
      new RegExp(`cannot enforce sandbox read-only path ${physicalExtra}/\\.git because it crosses writable symlink ${physicalExtra}/\\.git`),
    )
    symlinkSync('realgit', join(ws, '.agents'))
    symlinkSync('realgit', join(ws, '.aws'))
    symlinkSync('realgit', join(ws, '.codex'))
    assert.throws(
      () => protectWorkspaceMetadata(dshBwrapArgv(['/bin/bash', '-lc', 'true'], [physicalWs])),
      new RegExp(`cannot enforce sandbox read-only path ${physicalWs}/\\.git because it crosses writable symlink ${physicalWs}/\\.git`),
    )
    rmSync(join(ws, '.git'))
    rmSync(join(ws, '.agents'))
    assert.throws(
      () => protectWorkspaceMetadata(dshBwrapArgv(['/bin/bash', '-lc', 'true'], [physicalWs])),
      new RegExp(`cannot enforce sandbox read-only path ${physicalWs}/\\.codex because it crosses writable symlink ${physicalWs}/\\.codex`),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('stale carveout markers and synthetic mount points are cleaned after a SIGKILL', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  let child
  try {
    const ws = join(root, 'ws')
    mkdirSync(ws)
    writeFileSync(join(ws, '.aws'), '')
    const physicalWs = realpathSync(ws)
    const moduleUrl = new URL('../src/exec-carveout.js', import.meta.url).href
    const childScript = `
      import { protectWorkspaceMetadata } from ${JSON.stringify(moduleUrl)}
      const ws = ${JSON.stringify(physicalWs)}
      const argv = ['bwrap','--ro-bind','/','/','--dev','/dev','--unshare-pid','--proc','/proc','--die-with-parent','--tmpfs','/tmp','--bind',ws,ws,'--','/bin/bash','-lc','sleep 30']
      protectWorkspaceMetadata(argv)
      process.stdout.write('READY\\n')
      setInterval(() => {}, 1000)
    `
    child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
      cwd: physicalWs,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const ready = await new Promise((resolve, reject) => {
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        stdout += chunk
        if (stdout.includes('READY\n')) resolve(undefined)
      })
      child.stderr.on('data', (chunk) => { stderr += chunk })
      child.once('error', reject)
      child.once('exit', (code, signal) => reject(new Error(`stale-marker child exited early: ${code}/${signal}\n${stderr}`)))
    })
    void ready
    const target = join(physicalWs, '.codex')
    const markerDir = markerDirFor(target)
    assert.equal(existsSync(target), true)
    assert.equal(existsSync(markerDir), true)
    const childEmptySourcePrefix = `empty-file-${child.pid}-`
    assert.equal(readdirSync(registryRoot()).some((entry) => entry.startsWith(childEmptySourcePrefix)), true)

    // A stale dead marker must not remove a target that a live owner still uses.
    const deadMarker = join(markerDir, '999999-dead')
    const targetInfo = lstatSync(target)
    writeFileSync(deadMarker, JSON.stringify({
      version: 1,
      kind: 'synthetic',
      path: target,
      dev: targetInfo.dev,
      ino: targetInfo.ino,
    }))
    const overlapping = protectWorkspaceMetadata(dshBwrapArgv(['/bin/bash', '-lc', 'true'], [physicalWs]))
    try {
      assert.equal(existsSync(target), true)
      const entries = readdirSync(markerDir)
      assert.equal(entries.includes('999999-dead'), false)
      assert.equal(entries.length, 2)
      assert.equal(entries.some((entry) => entry.startsWith(`${process.pid}-`)), true)
      assert.equal(entries.some((entry) => entry.startsWith(`${child.pid}-`)), true)
    } finally {
      overlapping.cleanup()
    }
    assert.equal(existsSync(target), true)
    assert.equal(existsSync(markerDir), true)

    child.kill('SIGKILL')
    await new Promise((resolve) => child.once('close', resolve))
    child = undefined
    assert.equal(existsSync(target), true)
    assert.equal(existsSync(markerDir), true)

    // The next launch cleans the dead owner's synthetic target and marker,
    // then creates its own protected mount for the duration of its run.
    const prepared = protectWorkspaceMetadata(dshBwrapArgv(['/bin/bash', '-lc', 'true'], [physicalWs]))
    try {
      assert.equal(existsSync(target), true)
      assert.equal(existsSync(markerDir), true)
      const records = readdirSync(markerDir)
      assert.equal(records.length, 1)
      assert.equal(records[0].startsWith(`${process.pid}-`), true)
      assert.equal(readdirSync(registryRoot()).some((entry) => entry.startsWith(childEmptySourcePrefix)), false)
    } finally {
      prepared.cleanup()
    }
    assert.equal(existsSync(target), false)
    assert.equal(existsSync(markerDir), false)
    assert.equal(readdirSync(registryRoot()).some((entry) => entry.startsWith(childEmptySourcePrefix)), false)
  } finally {
    if (child !== undefined) {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('legacy plain-text synthetic markers clean leftover empty synthetic dirs', () => {
  const root = tempRoot()
  try {
    const ws = join(root, 'ws')
    mkdirSync(join(ws, '.codex'), { recursive: true })
    const physicalWs = realpathSync(ws)
    const target = join(physicalWs, '.codex')
    const markerDir = markerDirFor(target)
    mkdirSync(markerDir, { recursive: true })
    const legacyMarker = join(markerDir, '999999-dead')
    writeFileSync(legacyMarker, 'synthetic')
    const prepared = protectWorkspaceMetadata(dshBwrapArgv(['/bin/bash', '-lc', 'true'], [physicalWs]))
    try {
      assert.equal(existsSync(legacyMarker), false)
      assert.equal(existsSync(target), true)
      const entries = readdirSync(markerDir)
      assert.equal(entries.length, 1)
      assert.equal(entries[0].startsWith(`${process.pid}-`), true)
      const record = JSON.parse(readFileSync(join(markerDir, entries[0]), 'utf8'))
      assert.equal(record.version, 1)
      assert.equal(record.kind, 'synthetic')
      assert.equal(record.path, target)
      assert.ok(hasArgSequence(prepared.argv, ['--perms', '555', '--tmpfs', target, '--remount-ro', target]))
    } finally {
      prepared.cleanup()
    }
    assert.equal(existsSync(target), false)
    assert.equal(existsSync(markerDir), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('legacy plain-text markers do not remove targets owned by live or non-empty paths', () => {
  const root = tempRoot()
  try {
    const ws = join(root, 'ws')
    mkdirSync(join(ws, '.codex'), { recursive: true })
    mkdirSync(join(ws, '.agents'), { recursive: true })
    writeFileSync(join(ws, '.agents', 'keep.txt'), 'keep\n')
    const physicalWs = realpathSync(ws)
    const liveTarget = join(physicalWs, '.codex')
    const liveMarkerDir = markerDirFor(liveTarget)
    mkdirSync(liveMarkerDir, { recursive: true })
    const liveLegacy = join(liveMarkerDir, `${process.pid}-live`)
    writeFileSync(liveLegacy, 'synthetic')
    const livePrepared = protectWorkspaceMetadata(dshBwrapArgv(['/bin/bash', '-lc', 'true'], [physicalWs]))
    try {
      assert.equal(existsSync(liveTarget), true)
      assert.equal(existsSync(liveLegacy), true)
      assert.equal(readdirSync(liveMarkerDir).some((entry) => entry.startsWith(`${process.pid}-`) && entry !== `${process.pid}-live`), true)
    } finally {
      livePrepared.cleanup()
    }
    assert.equal(existsSync(liveTarget), true)

    const repurposedTarget = join(physicalWs, '.agents')
    const repurposedMarkerDir = markerDirFor(repurposedTarget)
    mkdirSync(repurposedMarkerDir, { recursive: true })
    const staleLegacy = join(repurposedMarkerDir, '999999-dead')
    writeFileSync(staleLegacy, 'synthetic')
    const repurposedPrepared = protectWorkspaceMetadata(dshBwrapArgv(['/bin/bash', '-lc', 'true'], [physicalWs]))
    try {
      assert.equal(existsSync(staleLegacy), false)
      assert.equal(existsSync(join(repurposedTarget, 'keep.txt')), true)
      assert.ok(hasArgSequence(repurposedPrepared.argv, ['--ro-bind', repurposedTarget, repurposedTarget]))
    } finally {
      repurposedPrepared.cleanup()
    }
    assert.equal(existsSync(join(ws, '.agents', 'keep.txt')), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('legacy plain-text markers with missing targets are pruned on reuse', () => {
  const root = tempRoot()
  try {
    const ws = join(root, 'ws')
    mkdirSync(ws)
    const physicalWs = realpathSync(ws)
    const target = join(physicalWs, '.codex')
    const markerDir = markerDirFor(target)
    mkdirSync(markerDir, { recursive: true })
    const legacyMarker = join(markerDir, '999999-dead')
    writeFileSync(legacyMarker, 'synthetic')
    const prepared = protectWorkspaceMetadata(dshBwrapArgv(['/bin/bash', '-lc', 'true'], [physicalWs]))
    try {
      assert.equal(existsSync(legacyMarker), false)
      const entries = readdirSync(markerDir)
      assert.equal(entries.length, 1)
      assert.equal(entries[0].startsWith(`${process.pid}-`), true)
    } finally {
      prepared.cleanup()
    }
    assert.equal(existsSync(target), false)
    assert.equal(existsSync(markerDir), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('legacy markers do not remove targets with a live unrecognized marker', () => {
  const root = tempRoot()
  try {
    const ws = join(root, 'ws')
    mkdirSync(join(ws, '.aws'), { recursive: true })
    const physicalWs = realpathSync(ws)
    const target = join(physicalWs, '.aws')
    const markerDir = markerDirFor(target)
    mkdirSync(markerDir, { recursive: true })
    const deadLegacy = join(markerDir, '999999-dead')
    const liveUnknown = join(markerDir, `${process.pid}-live`)
    writeFileSync(deadLegacy, 'synthetic')
    writeFileSync(liveUnknown, 'unknown-marker')
    const prepared = protectWorkspaceMetadata(dshBwrapArgv(['/bin/bash', '-lc', 'true'], [physicalWs]))
    try {
      assert.equal(existsSync(target), true)
      assert.equal(existsSync(deadLegacy), true)
      assert.equal(existsSync(liveUnknown), true)
      assert.deepEqual(readdirSync(markerDir).sort(), ['999999-dead', `${process.pid}-live`].sort())
    } finally {
      prepared.cleanup()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('stale carveout registry lock files are reclaimed', () => {
  const root = tempRoot()
  try {
    const ws = join(root, 'ws')
    mkdirSync(ws)
    const physicalWs = realpathSync(ws)
    const registry = registryRoot()
    mkdirSync(registry, { recursive: true, mode: 0o700 })
    const lockPath = join(registry, 'lock')
    writeFileSync(lockPath, '')
    const old = new Date(Date.now() - 60_000)
    utimesSync(lockPath, old, old)
    const prepared = protectWorkspaceMetadata(dshBwrapArgv(['/bin/bash', '-lc', 'true'], [physicalWs]))
    try {
      assert.equal(existsSync(lockPath), false)
    } finally {
      prepared.cleanup()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('read-only exec_command does not create carveout mount points', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    mkdirSync(join(ws, '.git'), { recursive: true })
    writeFileSync(join(ws, '.git', 'config'), '[core]\n')
    const physicalWs = realpathSync(ws)
    const policy = { mode: 'read-only', workspaceRoot: physicalWs }
    const sandbox = {
      async confine(argv) {
        return {
          argv: [
            'bwrap',
            '--ro-bind', '/', '/',
            '--dev', '/dev',
            '--unshare-pid',
            '--proc', '/proc',
            '--die-with-parent',
            '--',
            ...argv,
          ],
          enforcement: 'full',
          denialSignatures: ['read-only file system'],
          runnerFailureRules: [{ fatalSignatures: ['bwrap: '] }],
        }
      },
    }
    const result = await manager.execCommand({
      cmd: 'set +e; stat -c "%A %a %F" .git; cat .git/config; touch .codex 2>&1; echo "touch=$?"',
      login: false,
    }, physicalWs, undefined, 'sess-readonly', { policy, sandbox })
    assert.match(result, /drwxr-xr-x 755 directory/)
    assert.match(result, /\[core\]/)
    assert.match(result, /touch: cannot touch '\.codex': Read-only file system/)
    assert.equal(existsSync(join(ws, '.codex')), false)
    assert.equal(statSync(join(ws, '.git')).mode & 0o7777, 0o755)
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

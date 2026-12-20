import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

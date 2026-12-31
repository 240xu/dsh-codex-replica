import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ExecSessionManager } from '../src/exec-sessions.js'
import { findProtectedMetadataHardlinkAliases } from '../src/exec-carveout.js'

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

function bwrapSandbox(roots) {
  return {
    async confine(argv) {
      return {
        argv: [
          'bwrap',
          '--ro-bind', '/', '/',
          '--dev', '/dev',
          '--unshare-pid',
          '--proc', '/proc',
          '--die-with-parent',
          '--tmpfs', '/tmp',
          ...roots.flatMap((root) => ['--bind', root, root]),
          '--',
          ...argv,
        ],
        enforcement: 'full',
        denialSignatures: ['read-only file system'],
        runnerFailureRules: [{ fatalSignatures: ['bwrap: '] }],
      }
    },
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

function tempRoot(prefix = 'codex-r9-hardlink-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('r9 exec_command blocks writes through hardlinks to protected metadata and additional-root metadata', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    const extra = join(root, 'extra')
    mkdirSync(join(ws, '.git', 'hooks'), { recursive: true })
    mkdirSync(join(ws, '.agents'), { recursive: true })
    mkdirSync(join(ws, '.codex'), { recursive: true })
    mkdirSync(join(ws, '.aws'), { recursive: true })
    mkdirSync(join(ws, 'sub'), { recursive: true })
    mkdirSync(join(extra, '.agents'), { recursive: true })
    writeFileSync(join(ws, '.git', 'config'), 'PROTECTED-GIT-CONFIG\n')
    writeFileSync(join(ws, '.git', 'hooks', 'pre-commit'), 'PROTECTED-HOOK\n')
    writeFileSync(join(ws, '.agents', 'note'), 'PROTECTED-AGENTS\n')
    writeFileSync(join(ws, '.codex', 'config.toml'), 'PROTECTED-CODEX\n')
    writeFileSync(join(ws, '.aws', 'credentials'), 'PROTECTED-AWS\n')
    writeFileSync(join(extra, '.agents', 'note'), 'PROTECTED-EXTRA\n')
    linkSync(join(ws, '.git', 'config'), join(ws, 'alias-config'))
    linkSync(join(ws, '.git', 'hooks', 'pre-commit'), join(ws, 'alias-hook'))
    linkSync(join(ws, '.agents', 'note'), join(ws, 'alias-agents'))
    linkSync(join(ws, '.codex', 'config.toml'), join(ws, 'alias-codex'))
    linkSync(join(ws, '.aws', 'credentials'), join(ws, 'alias-aws'))
    linkSync(join(ws, '.git', 'config'), join(ws, 'sub', 'alias-deep'))
    linkSync(join(extra, '.agents', 'note'), join(extra, 'alias-extra'))
    const physicalWs = realpathSync(ws)
    const physicalExtra = realpathSync(extra)
    const policy = {
      mode: 'workspace-write',
      workspaceRoot: physicalWs,
      additionalWritableRoots: [physicalExtra],
    }
    const result = await manager.execCommand({
      cmd: [
        'set +e',
        'printf PWN > alias-config; echo "config=$?"',
        'printf PWN > alias-hook; echo "hook=$?"',
        'printf PWN > alias-agents; echo "agents=$?"',
        'printf PWN > alias-codex; echo "codex=$?"',
        'printf PWN > alias-aws; echo "aws=$?"',
        'printf PWN > sub/alias-deep; echo "deep=$?"',
        `printf PWN > ${JSON.stringify(join(physicalExtra, 'alias-extra'))}; echo "extra=$?"`,
        'printf ok > normal.txt; echo "normal=$?"',
      ].join('\n'),
      login: false,
    }, physicalWs, undefined, 'sess-r9-hardlink-main', { policy, sandbox: bwrapSandbox([physicalWs, physicalExtra]) })
    for (const name of ['config', 'hook', 'agents', 'codex', 'aws', 'deep', 'extra']) {
      assert.match(result, new RegExp(`${name}=1`), `${name} alias write should fail`)
    }
    assert.match(result, /Read-only file system/)
    assert.match(result, /normal=0/)
    assert.equal(readFileSync(join(ws, '.git', 'config'), 'utf8'), 'PROTECTED-GIT-CONFIG\n')
    assert.equal(readFileSync(join(ws, '.git', 'hooks', 'pre-commit'), 'utf8'), 'PROTECTED-HOOK\n')
    assert.equal(readFileSync(join(ws, '.agents', 'note'), 'utf8'), 'PROTECTED-AGENTS\n')
    assert.equal(readFileSync(join(ws, '.codex', 'config.toml'), 'utf8'), 'PROTECTED-CODEX\n')
    assert.equal(readFileSync(join(ws, '.aws', 'credentials'), 'utf8'), 'PROTECTED-AWS\n')
    assert.equal(readFileSync(join(extra, '.agents', 'note'), 'utf8'), 'PROTECTED-EXTRA\n')
    assert.equal(readFileSync(join(ws, 'normal.txt'), 'utf8'), 'ok')
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('r9 exec_command blocks hardlinks to a gitfile pointer and external gitdir metadata', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    const gitdir = join(root, 'external-gitdir')
    mkdirSync(ws, { recursive: true })
    mkdirSync(gitdir, { recursive: true })
    writeFileSync(join(gitdir, 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(gitdir, 'config'), 'PROTECTED-GITDIR\n')
    writeFileSync(join(ws, '.git'), `gitdir: ${gitdir}\n`)
    linkSync(join(ws, '.git'), join(ws, 'alias-gitfile'))
    linkSync(join(gitdir, 'config'), join(ws, 'alias-config'))
    const physicalWs = realpathSync(ws)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const argv = ['bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent', '--tmpfs', '/tmp', '--bind', physicalWs, physicalWs, '--', '/bin/true']
    const aliases = await findProtectedMetadataHardlinkAliases(argv)
    assert.deepEqual(new Set(aliases.map((alias) => alias.path)), new Set([join(physicalWs, 'alias-gitfile'), join(physicalWs, 'alias-config')]))
    const result = await manager.execCommand({
      cmd: [
        'set +e',
        'printf PWN > alias-gitfile; echo "gitfile=$?"',
        'printf PWN > alias-config; echo "gitdir=$?"',
        'printf ok > normal.txt; echo "normal=$?"',
      ].join('\n'),
      login: false,
    }, physicalWs, undefined, 'sess-r9-hardlink-gitdir', { policy, sandbox: bwrapSandbox([physicalWs]) })
    assert.match(result, /gitfile=(1|2)/)
    assert.match(result, /gitdir=(1|2)/)
    assert.match(result, /Read-only file system/)
    assert.match(result, /normal=0/)
    assert.equal(readFileSync(join(ws, '.git'), 'utf8'), `gitdir: ${gitdir}\n`)
    assert.equal(readFileSync(join(gitdir, 'config'), 'utf8'), 'PROTECTED-GITDIR\n')
    assert.equal(readFileSync(join(ws, 'normal.txt'), 'utf8'), 'ok')
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('r9 exec_command keeps ordinary workspace hardlinks and protected-internal hardlinks writable-or-safe', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    mkdirSync(join(ws, '.git'), { recursive: true })
    writeFileSync(join(ws, '.git', 'x'), 'protected\n')
    linkSync(join(ws, '.git', 'x'), join(ws, '.git', 'y'))
    writeFileSync(join(ws, 'a.txt'), 'one\n')
    linkSync(join(ws, 'a.txt'), join(ws, 'b.txt'))
    const physicalWs = realpathSync(ws)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    // Protected-internal hardlinks must not taint ordinary workspace hardlinks.
    const aliases = await findProtectedMetadataHardlinkAliases([
      'bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent',
      '--tmpfs', '/tmp', '--bind', physicalWs, physicalWs, '--', '/bin/true',
    ])
    assert.deepEqual(aliases, [])
    const result = await manager.execCommand({
      cmd: 'set +e; printf two > a.txt; echo "a=$?"; printf three > b.txt; echo "b=$?"; cat a.txt',
      login: false,
    }, physicalWs, undefined, 'sess-r9-hardlink-normal', { policy, sandbox: bwrapSandbox([physicalWs]) })
    assert.match(result, /a=0/)
    assert.match(result, /b=0/)
    assert.match(result, /three/)
    assert.equal(readFileSync(join(ws, 'a.txt'), 'utf8'), 'three')
    assert.equal(readFileSync(join(ws, 'b.txt'), 'utf8'), 'three')
    assert.equal(readFileSync(join(ws, '.git', 'y'), 'utf8'), 'protected\n')
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('r9 exec_command fails closed when protected metadata cannot be scanned', { skip: process.platform !== 'linux' || process.getuid?.() === 0 }, async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  const secret = join(root, 'ws', '.git', 'secret')
  try {
    const ws = join(root, 'ws')
    mkdirSync(secret, { recursive: true })
    writeFileSync(join(secret, 'file'), 'x\n')
    linkSync(join(secret, 'file'), join(ws, 'alias'))
    chmodSync(secret, 0o000)
    const physicalWs = realpathSync(ws)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const result = await manager.execCommand({
      cmd: `printf ran > ${JSON.stringify(join(physicalWs, 'marker'))}`,
      login: false,
    }, physicalWs, undefined, 'sess-r9-hardlink-failclosed', { policy, sandbox: bwrapSandbox([physicalWs]) })
    assert.match(result, /cannot verify sandbox protected metadata hardlinks/)
    assert.equal(existsSync(join(physicalWs, 'marker')), false)
  } finally {
    try { chmodSync(secret, 0o700) } catch { /* ignore */ }
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('r9 Landlock-fallback exec_command blocks hardlinks to protected metadata', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    mkdirSync(join(ws, '.git'), { recursive: true })
    writeFileSync(join(ws, '.git', 'config'), 'PROTECTED\n')
    linkSync(join(ws, '.git', 'config'), join(ws, 'alias'))
    const physicalWs = realpathSync(ws)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const result = await manager.execCommand({
      cmd: 'set +e; printf PWN > alias; echo "alias=$?"; printf ok > normal.txt; echo "normal=$?"',
      login: false,
    }, physicalWs, undefined, 'sess-r9-hardlink-landlock', { policy, sandbox: landlockSandbox([physicalWs]) })
    assert.match(result, /alias=1/)
    assert.match(result, /Read-only file system/)
    assert.match(result, /normal=0/)
    assert.equal(readFileSync(join(ws, '.git', 'config'), 'utf8'), 'PROTECTED\n')
    assert.equal(readFileSync(join(ws, 'normal.txt'), 'utf8'), 'ok')
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

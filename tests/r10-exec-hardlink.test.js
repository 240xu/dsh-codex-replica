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
  symlinkSync,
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

function bwrapArgv(commandArgv, roots, files = []) {
  return [
    'bwrap',
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--unshare-pid',
    '--proc', '/proc',
    '--die-with-parent',
    '--tmpfs', '/tmp',
    ...roots.flatMap((root) => ['--bind', root, root]),
    ...files.flatMap((file) => ['--bind', file, file]),
    '--',
    ...commandArgv,
  ]
}

function bwrapSandbox(roots, files = []) {
  return {
    async confine(argv) {
      return {
        argv: bwrapArgv(argv, roots, files),
        enforcement: 'full',
        denialSignatures: ['read-only file system'],
        runnerFailureRules: [{ fatalSignatures: ['bwrap: '] }],
      }
    },
  }
}

const LANDLOCK_RUN = '/opt/dsh-0300rc/node_modules/@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run'

function landlockArgv(commandArgv, grants) {
  return [
    LANDLOCK_RUN,
    '--ro', '/',
    '--rw', '/dev/null',
    '--rw', '/tmp',
    ...grants.flatMap((grant) => ['--rw', grant]),
    '--',
    ...commandArgv,
  ]
}

function landlockSandbox(grants) {
  return {
    async confine(argv) {
      return {
        argv: landlockArgv(argv, grants),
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

function tempRoot(prefix = 'codex-r10-hardlink-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function landlockPrepared() {
  return {
    runnerFailureRules: [{
      allowedExitCodes: [125],
      fatalSignatures: ['landlock-run: '],
      informationalLines: [],
    }],
  }
}

test('r10 exec_command blocks hardlinks to linked-worktree commondir main repo metadata', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const repo = join(root, 'repo')
    const mainGit = join(repo, '.git')
    const worktreeGit = join(mainGit, 'worktrees', 'wt')
    const ws = join(root, 'wt')
    mkdirSync(join(mainGit, 'hooks'), { recursive: true })
    mkdirSync(worktreeGit, { recursive: true })
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(mainGit, 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(mainGit, 'config'), 'PROTECTED-MAIN-CONFIG\n')
    writeFileSync(join(mainGit, 'hooks', 'pre-commit'), 'PROTECTED-MAIN-HOOK\n')
    writeFileSync(join(worktreeGit, 'HEAD'), 'ref: refs/heads/wt\n')
    writeFileSync(join(worktreeGit, 'commondir'), '../..\n')
    writeFileSync(join(worktreeGit, 'index'), 'PROTECTED-WT-INDEX\n')
    writeFileSync(join(ws, '.git'), `gitdir: ${worktreeGit}\n`)
    linkSync(join(mainGit, 'config'), join(ws, 'alias-main-config'))
    linkSync(join(mainGit, 'hooks', 'pre-commit'), join(ws, 'alias-main-hook'))
    linkSync(join(worktreeGit, 'index'), join(ws, 'alias-wt-index'))
    const physicalWs = realpathSync(ws)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const argv = bwrapArgv(['/bin/true'], [physicalWs])
    const aliases = await findProtectedMetadataHardlinkAliases(argv)
    assert.deepEqual(
      new Set(aliases.map((alias) => alias.path)),
      new Set([
        join(physicalWs, 'alias-main-config'),
        join(physicalWs, 'alias-main-hook'),
        join(physicalWs, 'alias-wt-index'),
      ]),
    )
    const result = await manager.execCommand({
      cmd: [
        'set +e',
        'printf PWN > alias-main-config; echo "config=$?"',
        'printf PWN > alias-main-hook; echo "hook=$?"',
        'printf PWN > alias-wt-index; echo "index=$?"',
        'printf ok > normal.txt; echo "normal=$?"',
      ].join('\n'),
      login: false,
    }, physicalWs, undefined, 'sess-r10-commondir', { policy, sandbox: bwrapSandbox([physicalWs]) })
    assert.match(result, /config=1/)
    assert.match(result, /hook=1/)
    assert.match(result, /index=1/)
    assert.match(result, /normal=0/)
    assert.match(result, /Read-only file system/)
    assert.equal(readFileSync(join(mainGit, 'config'), 'utf8'), 'PROTECTED-MAIN-CONFIG\n')
    assert.equal(readFileSync(join(mainGit, 'hooks', 'pre-commit'), 'utf8'), 'PROTECTED-MAIN-HOOK\n')
    assert.equal(readFileSync(join(worktreeGit, 'index'), 'utf8'), 'PROTECTED-WT-INDEX\n')
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('r10 exec_command protects a commondir target that lives inside the workspace', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    const externalGitDir = join(root, 'extgit')
    const common = join(ws, 'common')
    mkdirSync(common, { recursive: true })
    mkdirSync(externalGitDir, { recursive: true })
    writeFileSync(join(externalGitDir, 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(externalGitDir, 'commondir'), '../ws/common\n')
    writeFileSync(join(common, 'config'), 'PROTECTED-COMMON\n')
    writeFileSync(join(ws, '.git'), `gitdir: ${externalGitDir}\n`)
    linkSync(join(common, 'config'), join(ws, 'alias'))
    const physicalWs = realpathSync(ws)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const aliases = await findProtectedMetadataHardlinkAliases(bwrapArgv(['/bin/true'], [physicalWs]))
    assert.deepEqual(new Set(aliases.map((alias) => alias.path)), new Set([join(physicalWs, 'alias')]))
    const result = await manager.execCommand({
      cmd: [
        'set +e',
        'printf PWN > common/config; echo "direct=$?"',
        'printf PWN > alias; echo "alias=$?"',
        'printf ok > normal.txt; echo "normal=$?"',
      ].join('\n'),
      login: false,
    }, physicalWs, undefined, 'sess-r10-commondir-inside', { policy, sandbox: bwrapSandbox([physicalWs]) })
    assert.match(result, /direct=1/)
    assert.match(result, /alias=1/)
    assert.match(result, /normal=0/)
    assert.match(result, /Read-only file system/)
    assert.equal(readFileSync(join(common, 'config'), 'utf8'), 'PROTECTED-COMMON\n')
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('r10 exec_command blocks hardlinks when external gitdir is reached through a symlink', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    const realGitDir = join(root, 'realgit')
    const linkGitDir = join(root, 'linkgit')
    mkdirSync(ws, { recursive: true })
    mkdirSync(realGitDir, { recursive: true })
    writeFileSync(join(realGitDir, 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(realGitDir, 'config'), 'PROTECTED-REALGIT\n')
    symlinkSync(realGitDir, linkGitDir)
    writeFileSync(join(ws, '.git'), `gitdir: ${linkGitDir}\n`)
    linkSync(join(realGitDir, 'config'), join(ws, 'alias'))
    const physicalWs = realpathSync(ws)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const aliases = await findProtectedMetadataHardlinkAliases(bwrapArgv(['/bin/true'], [physicalWs]))
    assert.deepEqual(new Set(aliases.map((alias) => alias.path)), new Set([join(physicalWs, 'alias')]))
    const result = await manager.execCommand({
      cmd: 'set +e; printf PWN > alias; echo "alias=$?"; printf ok > normal.txt; echo "normal=$?"',
      login: false,
    }, physicalWs, undefined, 'sess-r10-gitdir-symlink', { policy, sandbox: bwrapSandbox([physicalWs]) })
    assert.match(result, /alias=1/)
    assert.match(result, /normal=0/)
    assert.match(result, /Read-only file system/)
    assert.equal(readFileSync(join(realGitDir, 'config'), 'utf8'), 'PROTECTED-REALGIT\n')
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('r10 Landlock fallback blocks hardlink aliases in extra writable directory grants', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    const extra = join(root, 'extra')
    mkdirSync(join(ws, '.git'), { recursive: true })
    mkdirSync(extra, { recursive: true })
    writeFileSync(join(ws, '.git', 'config'), 'PROTECTED-WS\n')
    linkSync(join(ws, '.git', 'config'), join(extra, 'alias'))
    const physicalWs = realpathSync(ws)
    const physicalExtra = realpathSync(extra)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const prepared = landlockPrepared()
    const aliases = await findProtectedMetadataHardlinkAliases(
      landlockArgv(['/bin/true'], [physicalWs, physicalExtra]),
      { policy, prepared },
    )
    assert.deepEqual(new Set(aliases.map((alias) => alias.path)), new Set([join(physicalExtra, 'alias')]))
    const result = await manager.execCommand({
      cmd: [
        'set +e',
        `printf PWN > ${JSON.stringify(join(physicalExtra, 'alias'))}; echo "alias=$?"`,
        `printf ok > ${JSON.stringify(join(physicalExtra, 'normal'))}; echo "normal=$?"`,
      ].join('\n'),
      login: false,
    }, physicalWs, undefined, 'sess-r10-landlock-dir', { policy, sandbox: landlockSandbox([physicalWs, physicalExtra]) })
    assert.match(result, /alias=1/)
    assert.match(result, /normal=0/)
    assert.match(result, /Read-only file system/)
    assert.equal(readFileSync(join(ws, '.git', 'config'), 'utf8'), 'PROTECTED-WS\n')
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('r10 Landlock fallback blocks hardlink aliases in extra writable file grants', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    const other = join(root, 'other')
    mkdirSync(join(ws, '.git'), { recursive: true })
    mkdirSync(other, { recursive: true })
    writeFileSync(join(ws, '.git', 'config'), 'PROTECTED-WS\n')
    const aliasFile = join(other, 'alias-file')
    linkSync(join(ws, '.git', 'config'), aliasFile)
    const physicalWs = realpathSync(ws)
    const physicalAlias = realpathSync(aliasFile)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const prepared = landlockPrepared()
    const aliases = await findProtectedMetadataHardlinkAliases(
      landlockArgv(['/bin/true'], [physicalWs, physicalAlias]),
      { policy, prepared },
    )
    assert.deepEqual(new Set(aliases.map((alias) => alias.path)), new Set([physicalAlias]))
    const result = await manager.execCommand({
      cmd: [
        'set +e',
        `printf PWN > ${JSON.stringify(physicalAlias)}; echo "alias=$?"`,
        'printf ok > normal.txt; echo "normal=$?"',
      ].join('\n'),
      login: false,
    }, physicalWs, undefined, 'sess-r10-landlock-file', { policy, sandbox: landlockSandbox([physicalWs, physicalAlias]) })
    assert.match(result, /alias=1/)
    assert.match(result, /normal=0/)
    assert.match(result, /Read-only file system/)
    assert.equal(readFileSync(join(ws, '.git', 'config'), 'utf8'), 'PROTECTED-WS\n')
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('r10 bwrap writable file bind cannot alias protected metadata', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    const other = join(root, 'other')
    mkdirSync(join(ws, '.git'), { recursive: true })
    mkdirSync(other, { recursive: true })
    writeFileSync(join(ws, '.git', 'config'), 'PROTECTED-WS\n')
    const aliasFile = join(other, 'alias-file')
    const normalFile = join(other, 'normal-file')
    linkSync(join(ws, '.git', 'config'), aliasFile)
    writeFileSync(normalFile, 'normal\n')
    const physicalWs = realpathSync(ws)
    const physicalAlias = realpathSync(aliasFile)
    const physicalNormal = realpathSync(normalFile)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const sandbox = bwrapSandbox([physicalWs], [physicalAlias, physicalNormal])
    const aliases = await findProtectedMetadataHardlinkAliases(bwrapArgv(['/bin/true'], [physicalWs], [physicalAlias, physicalNormal]))
    assert.deepEqual(new Set(aliases.map((alias) => alias.path)), new Set([physicalAlias]))
    const result = await manager.execCommand({
      cmd: [
        'set +e',
        `printf PWN > ${JSON.stringify(physicalAlias)}; echo "alias=$?"`,
        `printf ok > ${JSON.stringify(physicalNormal)}; echo "normal-file=$?"`,
        'printf ok > normal.txt; echo "normal=$?"',
      ].join('\n'),
      login: false,
    }, physicalWs, undefined, 'sess-r10-bwrap-file', { policy, sandbox })
    assert.match(result, /alias=1/)
    assert.match(result, /normal-file=0/)
    assert.match(result, /normal=0/)
    assert.match(result, /Read-only file system/)
    assert.equal(readFileSync(join(ws, '.git', 'config'), 'utf8'), 'PROTECTED-WS\n')
    assert.equal(readFileSync(normalFile, 'utf8'), 'ok')
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('r10 gitdir dot or ancestor does not treat the workspace as protected metadata', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    mkdirSync(join(ws, 'secret'), { recursive: true })
    writeFileSync(join(ws, 'secret', 'file'), 'secret\n')
    writeFileSync(join(ws, '.git'), 'gitdir: .\n')
    writeFileSync(join(ws, 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(ws, 'a'), 'one\n')
    linkSync(join(ws, 'a'), join(ws, 'b'))
    const physicalWs = realpathSync(ws)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    chmodSync(join(ws, 'secret'), 0o000)
    let result
    try {
      const aliases = await findProtectedMetadataHardlinkAliases(bwrapArgv(['/bin/true'], [physicalWs]))
      assert.deepEqual(aliases, [])
      result = await manager.execCommand({
        cmd: 'set +e; printf two > a; echo "a=$?"; printf three > b; echo "b=$?"; printf ok > normal.txt; echo "normal=$?"',
        login: false,
      }, physicalWs, undefined, 'sess-r10-gitdir-dot', { policy, sandbox: bwrapSandbox([physicalWs]) })
    } finally {
      chmodSync(join(ws, 'secret'), 0o700)
    }
    assert.match(result, /a=0/)
    assert.match(result, /b=0/)
    assert.match(result, /normal=0/)
    assert.equal(readFileSync(join(ws, 'a'), 'utf8'), 'three')
    assert.equal(readFileSync(join(ws, 'b'), 'utf8'), 'three')
    assert.equal(existsSync(join(ws, 'normal.txt')), true)
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('r10 gitdir pointing to an ancestor containing the workspace is ignored', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(root, 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(ws, '.git'), 'gitdir: ..\n')
    writeFileSync(join(ws, 'a'), 'one\n')
    linkSync(join(ws, 'a'), join(ws, 'b'))
    const physicalWs = realpathSync(ws)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const aliases = await findProtectedMetadataHardlinkAliases(bwrapArgv(['/bin/true'], [physicalWs]))
    assert.deepEqual(aliases, [])
    const result = await manager.execCommand({
      cmd: 'set +e; printf two > a; echo "a=$?"; printf three > b; echo "b=$?"',
      login: false,
    }, physicalWs, undefined, 'sess-r10-gitdir-parent', { policy, sandbox: bwrapSandbox([physicalWs]) })
    assert.match(result, /a=0/)
    assert.match(result, /b=0/)
    assert.equal(readFileSync(join(ws, 'a'), 'utf8'), 'three')
    assert.equal(readFileSync(join(ws, 'b'), 'utf8'), 'three')
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

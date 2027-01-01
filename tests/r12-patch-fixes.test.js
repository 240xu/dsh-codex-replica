import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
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
import { fileURLToPath } from 'node:url'
import { applyCodexPatch } from '../src/apply-patch.js'
import { protectWorkspaceMetadata } from '../src/exec-carveout.js'
import { assertPathAllowed, isProtectedMetadataPath } from '../src/policy.js'

const DENIED = /apply_patch verification failed: .*sandbox: file access denied under workspace-write mode/
const EXEC_CARVEOUT_URL = new URL('../src/exec-carveout.js', import.meta.url).href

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

function hasRoBind(argv, source, destination) {
  for (let index = 0; index + 2 < argv.length; index += 1) {
    if (argv[index] === '--ro-bind' && argv[index + 1] === source && argv[index + 2] === destination) {
      return true
    }
  }
  return false
}

async function writeGitdir(dir) {
  mkdirSync(join(dir, 'hooks'), { recursive: true })
  writeFileSync(join(dir, 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(dir, 'config'), '[core]\n')
}

function patchUpdateConfigAndAddHook(configPath, hookPath) {
  return [
    '*** Begin Patch',
    `*** Update File: ${configPath}`,
    '@@',
    '-[core]',
    '+[core] pwn',
    `*** Add File: ${hookPath}`,
    '+#!/bin/sh',
    '+echo pwn',
    '*** End Patch',
  ].join('\n')
}

// B-PATCH-3: nested repositories under /tmp and tmpdir() (including gitdir
// indirection) must be protected, while normal files in a /tmp workspace stay
// writable.
test('r12 temp-root nested repositories and gitdir targets are protected', async () => {
  const ws = mkdtempSync(join('/tmp', 'r12-patch-bp3-ws-'))
  const repo = mkdtempSync(join('/tmp', 'r12-patch-bp3-repo-'))
  const linked = mkdtempSync(join('/tmp', 'r12-patch-bp3-linked-'))
  try {
    await writeGitdir(join(repo, '.git'))
    await writeGitdir(join(linked, 'gd'))
    mkdirSync(join(linked, 'sub'), { recursive: true })
    writeFileSync(join(linked, 'sub', '.git'), 'gitdir: ../gd\n')
    writeFileSync(join(linked, 'normal.txt'), 'ok\n')
    writeFileSync(join(ws, 'normal.txt'), 'old\n')
    const policy = { mode: 'workspace-write', workspaceRoot: ws, approval: 'never' }

    // Nested repo with a .git directory under literal /tmp.
    assert.equal(await isProtectedMetadataPath(policy, join(repo, '.git', 'config')), true)
    assert.equal(await isProtectedMetadataPath(policy, join(repo, '.git', 'hooks', 'pre-commit')), true)
    assert.equal(await isProtectedMetadataPath(policy, join(repo, 'normal.txt')), false)
    await assert.rejects(() => assertPathAllowed(policy, join(repo, '.git', 'config')), /sandbox: file access denied/)
    await assert.rejects(
      () => applyCodexPatch(
        patchUpdateConfigAndAddHook(join(repo, '.git', 'config'), join(repo, '.git', 'hooks', 'pre-commit')),
        ws,
        { policy },
      ),
      DENIED,
    )
    assert.equal(readFileSync(join(repo, '.git', 'config'), 'utf8'), '[core]\n')
    assert.equal(existsSync(join(repo, '.git', 'hooks', 'pre-commit')), false)

    // Nested repo under /tmp whose .git file points at a sibling non-.git dir.
    assert.equal(await isProtectedMetadataPath(policy, join(linked, 'gd', 'config')), true)
    assert.equal(await isProtectedMetadataPath(policy, join(linked, 'gd', 'hooks', 'pre-commit')), true)
    assert.equal(await isProtectedMetadataPath(policy, join(linked, 'sub', '.git')), true)
    assert.equal(await isProtectedMetadataPath(policy, join(linked, 'normal.txt')), false)
    // The target is outside the workspace but inside the /tmp writable root.
    await assert.rejects(
      () => applyCodexPatch(
        patchUpdateConfigAndAddHook(join(linked, 'gd', 'config'), join(linked, 'gd', 'hooks', 'pre-commit')),
        ws,
        { policy },
      ),
      DENIED,
    )
    assert.equal(readFileSync(join(linked, 'gd', 'config'), 'utf8'), '[core]\n')
    assert.equal(existsSync(join(linked, 'gd', 'hooks', 'pre-commit')), false)

    // A workspace under /tmp keeps normal files writable.
    assert.equal(await isProtectedMetadataPath(policy, join(ws, 'normal.txt')), false)
    await applyCodexPatch(
      '*** Begin Patch\n*** Update File: normal.txt\n@@\n-old\n+new\n*** End Patch\n',
      ws,
      { policy },
    )
    assert.equal(readFileSync(join(ws, 'normal.txt'), 'utf8'), 'new\n')
  } finally {
    rmSync(ws, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
    rmSync(linked, { recursive: true, force: true })
  }
})

test('r12 custom TMPDIR nested repositories and gitdir targets are protected', async () => {
  const previousTmpdir = process.env.TMPDIR
  const tempBase = mkdtempSync(join('/var/tmp', 'r12-patch-bp3-tmp-'))
  const otherBase = mkdtempSync(join('/var/tmp', 'r12-patch-bp3-ws-'))
  try {
    const ws = join(otherBase, 'ws')
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(ws, 'normal.txt'), 'ok\n')
    const repo = join(tempBase, 'repo')
    mkdirSync(join(repo, 'sub'), { recursive: true })
    await writeGitdir(join(repo, '.git'))
    await writeGitdir(join(repo, 'gd'))
    writeFileSync(join(repo, 'sub', '.git'), 'gitdir: ../gd\n')
    writeFileSync(join(repo, 'normal.txt'), 'ok\n')
    process.env.TMPDIR = tempBase
    try {
      const policy = { mode: 'workspace-write', workspaceRoot: ws, approval: 'never' }
      assert.equal(await isProtectedMetadataPath(policy, join(repo, '.git', 'config')), true)
      assert.equal(await isProtectedMetadataPath(policy, join(repo, 'gd', 'config')), true)
      assert.equal(await isProtectedMetadataPath(policy, join(repo, 'normal.txt')), false)
      await assert.rejects(
        () => applyCodexPatch(
          patchUpdateConfigAndAddHook(join(repo, 'gd', 'config'), join(repo, 'gd', 'hooks', 'pre-commit')),
          ws,
          { policy },
        ),
        DENIED,
      )
      assert.equal(readFileSync(join(repo, 'gd', 'config'), 'utf8'), '[core]\n')
      assert.equal(existsSync(join(repo, 'gd', 'hooks', 'pre-commit')), false)
    } finally {
      if (previousTmpdir === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previousTmpdir
    }
    void tempBase
    void otherBase
  } finally {
    if (previousTmpdir === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previousTmpdir
    rmSync(tempBase, { recursive: true, force: true })
    rmSync(otherBase, { recursive: true, force: true })
  }
})

test('r12 temp-root gitdir directly under /tmp is protected from a sibling worktree', async () => {
  const worktree = mkdtempSync(join('/tmp', 'r12-patch-bp3-wt-'))
  const gitdir = mkdtempSync(join('/tmp', 'r12-patch-bp3-gd-'))
  const ws = mkdtempSync(join('/tmp', 'r12-patch-bp3-ws2-'))
  try {
    await writeGitdir(gitdir)
    writeFileSync(join(worktree, '.git'), `gitdir: ${gitdir}\n`)
    const policy = { mode: 'workspace-write', workspaceRoot: ws, approval: 'never' }
    assert.equal(await isProtectedMetadataPath(policy, join(gitdir, 'config')), true)
    await assert.rejects(
      () => applyCodexPatch(
        patchUpdateConfigAndAddHook(join(gitdir, 'config'), join(gitdir, 'hooks', 'pre-commit')),
        ws,
        { policy },
      ),
      DENIED,
    )
    assert.equal(readFileSync(join(gitdir, 'config'), 'utf8'), '[core]\n')
    assert.equal(existsSync(join(gitdir, 'hooks', 'pre-commit')), false)
  } finally {
    rmSync(worktree, { recursive: true, force: true })
    rmSync(gitdir, { recursive: true, force: true })
    rmSync(ws, { recursive: true, force: true })
  }
})

// B-PATCH-2: nested .git scan must not silently fail open on large directories,
// depth, or additional roots.
test('r12 nested git scan survives 1030 filler entries', async () => {
  const base = mkdtempSync(join(tmpdir(), 'r12-patch-bp2-fill-'))
  try {
    const ws = join(base, 'ws')
    mkdirSync(join(ws, 'sub'), { recursive: true })
    mkdirSync(join(ws, 'gd'), { recursive: true })
    writeFileSync(join(ws, 'sub', '.git'), 'gitdir: ../gd\n')
    writeFileSync(join(ws, 'gd', 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(ws, 'gd', 'config'), '[core]\n')
    writeFileSync(join(ws, 'normal.txt'), 'ok\n')
    for (let index = 0; index < 1030; index += 1) {
      writeFileSync(join(ws, `f${String(index).padStart(5, '0')}`), '')
    }
    const policy = { mode: 'workspace-write', workspaceRoot: ws, approval: 'never' }
    assert.equal(await isProtectedMetadataPath(policy, join(ws, 'gd', 'config')), true)
    await assert.rejects(
      () => applyCodexPatch(
        patchUpdateConfigAndAddHook('gd/config', 'gd/hooks/pre-commit'),
        ws,
        { policy },
      ),
      DENIED,
    )
    assert.equal(readFileSync(join(ws, 'gd', 'config'), 'utf8'), '[core]\n')
    assert.equal(existsSync(join(ws, 'gd', 'hooks', 'pre-commit')), false)
    await applyCodexPatch(
      '*** Begin Patch\n*** Update File: normal.txt\n@@\n-ok\n+fine\n*** End Patch\n',
      ws,
      { policy },
    )
    assert.equal(readFileSync(join(ws, 'normal.txt'), 'utf8'), 'fine\n')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('r12 nested git scan protects .git at depth 12 and 13', async () => {
  const base = mkdtempSync(join(tmpdir(), 'r12-patch-bp2-depth-'))
  try {
    for (const depth of [12, 13]) {
      const ws = join(base, `ws-${depth}`)
      let current = ws
      for (let index = 1; index <= depth; index += 1) {
        current = join(current, `d${index}`)
      }
      mkdirSync(current, { recursive: true })
      await writeGitdir(join(ws, 'gd'))
      writeFileSync(join(current, '.git'), `gitdir: ${join(ws, 'gd')}\n`)
      const policy = { mode: 'workspace-write', workspaceRoot: ws, approval: 'never' }
      assert.equal(await isProtectedMetadataPath(policy, join(ws, 'gd', 'config')), true, `depth ${depth}`)
      await assert.rejects(
        () => applyCodexPatch(
          patchUpdateConfigAndAddHook('gd/config', 'gd/hooks/pre-commit'),
          ws,
          { policy },
        ),
        DENIED,
        `depth ${depth}`,
      )
      assert.equal(readFileSync(join(ws, 'gd', 'config'), 'utf8'), '[core]\n')
      assert.equal(existsSync(join(ws, 'gd', 'hooks', 'pre-commit')), false)
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('r12 nested git scan covers additional writable roots after a large root', async () => {
  const base = mkdtempSync(join(tmpdir(), 'r12-patch-bp2-additional-'))
  try {
    const ws1 = join(base, 'ws1')
    const ws2 = join(base, 'ws2')
    mkdirSync(ws1, { recursive: true })
    for (let index = 0; index < 1030; index += 1) {
      writeFileSync(join(ws1, `f${String(index).padStart(5, '0')}`), '')
    }
    mkdirSync(join(ws2, 'sub'), { recursive: true })
    mkdirSync(join(ws2, 'gd'), { recursive: true })
    writeFileSync(join(ws2, 'sub', '.git'), 'gitdir: ../gd\n')
    writeFileSync(join(ws2, 'gd', 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(ws2, 'gd', 'config'), '[core]\n')
    const policy = {
      mode: 'workspace-write',
      workspaceRoot: ws1,
      additionalWritableRoots: [ws2],
      approval: 'never',
    }
    assert.equal(await isProtectedMetadataPath(policy, join(ws2, 'gd', 'config')), true)
    await assert.rejects(
      () => applyCodexPatch(
        patchUpdateConfigAndAddHook(join(ws2, 'gd', 'config'), join(ws2, 'gd', 'hooks', 'pre-commit')),
        ws1,
        { policy },
      ),
      DENIED,
    )
    assert.equal(readFileSync(join(ws2, 'gd', 'config'), 'utf8'), '[core]\n')
    assert.equal(existsSync(join(ws2, 'gd', 'hooks', 'pre-commit')), false)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('r12 nested git scan truncation fails closed for directory-heavy workspaces', async () => {
  const base = mkdtempSync(join(tmpdir(), 'r12-patch-bp2-dirs-'))
  try {
    const ws = join(base, 'ws')
    mkdirSync(join(ws, 'sub'), { recursive: true })
    mkdirSync(join(ws, 'gd'), { recursive: true })
    writeFileSync(join(ws, 'sub', '.git'), 'gitdir: ../gd\n')
    writeFileSync(join(ws, 'gd', 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(ws, 'gd', 'config'), '[core]\n')
    for (let index = 0; index < 1030; index += 1) {
      mkdirSync(join(ws, `d${String(index).padStart(5, '0')}`))
    }
    const policy = { mode: 'workspace-write', workspaceRoot: ws, approval: 'never' }
    assert.equal(await isProtectedMetadataPath(policy, join(ws, 'gd', 'config')), true)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// B-PATCH-1: custom bwrap profiles with lexical bind roots under /tmp must
// receive carveouts at the lexical mount destination (and canonical spelling
// when distinct).
test('r12 symlinked workspace root under /tmp gets lexical and canonical ro-bind carveouts', (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = mkdtempSync(join('/tmp', 'r12-patch-bp1-'))
  try {
    const realdir = join(root, 'real')
    const linkdir = join(root, 'lnk')
    const wsReal = join(realdir, 'ws')
    mkdirSync(join(wsReal, '.git'), { recursive: true })
    writeFileSync(join(wsReal, '.git', 'config'), 'original\n')
    symlinkSync('real', linkdir)
    const wsLex = join(linkdir, 'ws')
    assert.equal(realpathSync.native(wsLex), wsReal)

    const argv = bwrapArgv([
      '/bin/sh', '-c', `set +e; printf hacked > ${JSON.stringify(join(wsLex, '.git', 'config'))}; printf 'write_rc=%s' $?`,
    ], [wsLex])
    const prepared = protectWorkspaceMetadata(argv, {
      policy: { mode: 'workspace-write', workspaceRoot: wsLex, approval: 'never' },
    })
    try {
      assert.ok(
        hasRoBind(prepared.argv, join(wsReal, '.git'), join(wsLex, '.git')),
        `expected lexical ro-bind destination, argv=${JSON.stringify(prepared.argv)}`,
      )
      assert.ok(
        hasRoBind(prepared.argv, join(wsReal, '.git'), join(wsReal, '.git')),
        `expected canonical ro-bind destination, argv=${JSON.stringify(prepared.argv)}`,
      )
      const run = spawnSync(prepared.argv[0], prepared.argv.slice(1), { encoding: 'utf8' })
      assert.equal(run.status, 0, `bwrap failed: ${run.stderr}`)
      assert.match(run.stdout, /write_rc=[12]/)
      assert.equal(readFileSync(join(wsReal, '.git', 'config'), 'utf8'), 'original\n')
    } finally {
      prepared.cleanup()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('r12 symlinked workspace root under /tmp exec_command stays read-only for metadata', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = mkdtempSync(join('/tmp', 'r12-patch-bp1-exec-'))
  const manager = new (await import('../src/exec-sessions.js')).ExecSessionManager()
  try {
    const realdir = join(root, 'real')
    const linkdir = join(root, 'lnk')
    const wsReal = join(realdir, 'ws')
    mkdirSync(join(wsReal, '.git'), { recursive: true })
    writeFileSync(join(wsReal, '.git', 'config'), 'original\n')
    symlinkSync('real', linkdir)
    const wsLex = join(linkdir, 'ws')
    const sandbox = {
      async confine(commandArgv) {
        return {
          argv: bwrapArgv(commandArgv, [wsLex]),
          enforcement: 'full',
          denialSignatures: ['read-only file system'],
          runnerFailureRules: [{ fatalSignatures: ['bwrap: '] }],
        }
      },
    }
    const policy = { mode: 'workspace-write', workspaceRoot: wsLex }
    const result = await manager.execCommand({
      cmd: [
        'set +e',
        `printf PWN > ${JSON.stringify(join(wsLex, '.git', 'config'))}; echo "lex=$?"`,
        'printf ok > normal; echo "normal=$?"',
      ].join('\n'),
      login: false,
    }, wsLex, undefined, 'sess-r12-symlink-tmp-root', { policy, sandbox })
    assert.match(result, /Read-only file system/)
    assert.match(result, /lex=1/)
    assert.match(result, /normal=0/)
    assert.equal(readFileSync(join(wsReal, '.git', 'config'), 'utf8'), 'original\n')
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

// Residual from r12-v10-state: a stale FIFO at the exec-carveout registry lock
// must not block the main thread.
test('r12 exec-carveout registry lock does not block on a stale FIFO', (t) => {
  if (process.platform !== 'linux') {
    t.skip('mkfifo is Linux-only')
    return
  }
  try {
    execFileSync('mkfifo', ['--version'], { stdio: 'ignore' })
  } catch {
    t.skip('mkfifo unavailable')
    return
  }
  const fakeUid = 50000 + (process.pid % 10000)
  const registry = join('/tmp', `.dsh-codex-exec-carveout-${fakeUid}`)
  const root = mkdtempSync(join(tmpdir(), 'r12-patch-fifo-'))
  try {
    const ws = join(root, 'ws')
    mkdirSync(join(ws, '.git'), { recursive: true })
    writeFileSync(join(ws, '.git', 'config'), '[core]\n')
    const physicalWs = realpathSync(ws)
    mkdirSync(registry, { recursive: true, mode: 0o700 })
    const lockPath = join(registry, 'lock')
    execFileSync('mkfifo', [lockPath])
    chmodSync(lockPath, 0o600)
    const script = [
      `Object.defineProperty(process, 'getuid', { value: () => ${fakeUid}, configurable: true })`,
      `const { protectWorkspaceMetadata } = await import(${JSON.stringify(EXEC_CARVEOUT_URL)})`,
      `const ws = ${JSON.stringify(physicalWs)}`,
      `const argv = ['bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent', '--tmpfs', '/tmp', '--bind', ws, ws, '--', '/bin/true']`,
      `const prepared = protectWorkspaceMetadata(argv)`,
      `prepared.cleanup()`,
    ].join('\n')
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 3000,
    })
    assert.equal(child.error, undefined, `lock FIFO blocked or crashed: ${child.error?.code ?? ''}`)
    assert.equal(child.status, 0, `child failed: status=${child.status} stderr=${child.stderr}`)
    assert.equal(existsSync(lockPath), false)
  } finally {
    rmSync(registry, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})

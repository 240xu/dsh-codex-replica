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
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ExecSessionManager } from '../src/exec-sessions.js'
import {
  findProtectedMetadataHardlinkAliases,
  protectWorkspaceMetadata,
} from '../src/exec-carveout.js'

const LANDLOCK_RUN = '/opt/dsh-0300rc/node_modules/@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run'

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

function landlockPrepared() {
  return {
    runnerFailureRules: [{
      allowedExitCodes: [125],
      fatalSignatures: ['landlock-run: '],
      informationalLines: [],
    }],
  }
}

function tempRoot(prefix = 'codex-r11-exec-hardlink-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function assertCarveoutFailure(error, pattern = /commondir|gitdir|gitfile/) {
  assert.equal(error?.code, 'SANDBOX_CARVEOUT_FAILED', `expected SANDBOX_CARVEOUT_FAILED, got ${error?.code}: ${error?.message}`)
  assert.match(String(error.message), pattern)
  return true
}

function createCommondirFixture(root, setup) {
  const ws = join(root, 'ws')
  const gitdir = join(ws, 'gitdir')
  const mainGit = join(root, 'mainrepo', '.git')
  mkdirSync(gitdir, { recursive: true })
  mkdirSync(join(mainGit, 'hooks'), { recursive: true })
  writeFileSync(join(mainGit, 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(mainGit, 'config'), 'PROTECTED-MAIN-CONFIG\n')
  writeFileSync(join(mainGit, 'hooks', 'pre-commit'), 'PROTECTED-MAIN-HOOK\n')
  writeFileSync(join(gitdir, 'HEAD'), 'ref: refs/heads/wt\n')
  setup(join(gitdir, 'commondir'), mainGit, root)
  writeFileSync(join(ws, '.git'), `gitdir: ${gitdir}\n`)
  linkSync(join(mainGit, 'config'), join(ws, 'alias-main-config'))
  linkSync(join(mainGit, 'hooks', 'pre-commit'), join(ws, 'alias-main-hook'))
  return { ws, gitdir, mainGit, physicalWs: realpathSync(ws) }
}

test('r11 commondir unreadable fails closed and never runs the command (A1)', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const fixture = createCommondirFixture(root, (commondir, mainGit) => {
      writeFileSync(commondir, `${mainGit}\n`)
    })
    const { ws, physicalWs, mainGit, gitdir } = fixture
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const argv = bwrapArgv(['/bin/true'], [physicalWs])
    chmodSync(join(gitdir, 'commondir'), 0o000)
    try {
      await assert.rejects(findProtectedMetadataHardlinkAliases(argv), (error) => assertCarveoutFailure(error, /commondir/))
      const result = await manager.execCommand({
        cmd: 'printf ran > marker; printf PWN > alias-main-config; printf PWN > alias-main-hook; echo done',
        login: false,
      }, physicalWs, undefined, 'sess-r11-commondir-unreadable', { policy, sandbox: bwrapSandbox([physicalWs]) })
      assert.match(result, /Process exited with code 1/)
      assert.match(result, /commondir/)
      assert.equal(existsSync(join(physicalWs, 'marker')), false)
      assert.equal(readFileSync(join(mainGit, 'config'), 'utf8'), 'PROTECTED-MAIN-CONFIG\n')
      assert.equal(readFileSync(join(mainGit, 'hooks', 'pre-commit'), 'utf8'), 'PROTECTED-MAIN-HOOK\n')
    } finally {
      chmodSync(join(gitdir, 'commondir'), 0o600)
    }
    // Control: a readable commondir is scanned and its hardlink aliases are read-only.
    const aliases = await findProtectedMetadataHardlinkAliases(argv)
    assert.deepEqual(
      new Set(aliases.map((alias) => alias.path)),
      new Set([join(physicalWs, 'alias-main-config'), join(physicalWs, 'alias-main-hook')]),
    )
    const control = await manager.execCommand({
      cmd: 'set +e; printf PWN > alias-main-config; echo "cfg=$?"; printf ok > normal; echo "normal=$?"',
      login: false,
    }, physicalWs, undefined, 'sess-r11-commondir-control', { policy, sandbox: bwrapSandbox([physicalWs]) })
    assert.match(control, /Read-only file system/)
    assert.match(control, /cfg=1/)
    assert.match(control, /normal=0/)
    assert.equal(readFileSync(join(mainGit, 'config'), 'utf8'), 'PROTECTED-MAIN-CONFIG\n')
    assert.equal(existsSync(join(ws, 'alias-main-config')), true)
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('r11 commondir must be a non-empty regular file resolving to a directory (A2)', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const manager = new ExecSessionManager()
  const variants = [
    ['unreadable', (commondir, mainGit) => {
      writeFileSync(commondir, `${mainGit}\n`)
      chmodSync(commondir, 0o000)
      return () => chmodSync(commondir, 0o600)
    }],
    ['directory', (commondir) => { mkdirSync(commondir) }],
    ['empty', (commondir) => { writeFileSync(commondir, '\n') }],
    ['oversized', (commondir, mainGit) => {
      writeFileSync(commondir, `${' '.repeat(1_048_577)}${mainGit}\n`)
    }],
    ['dangling-symlink', (commondir, _mainGit, root) => {
      symlinkSync(join(root, 'missing-commondir-target'), commondir)
    }],
    ['target-file', (commondir, _mainGit, root) => {
      const plain = join(root, 'plain-file')
      writeFileSync(plain, 'not a directory\n')
      writeFileSync(commondir, `${plain}\n`)
    }],
    ['target-missing', (commondir, _mainGit, root) => {
      writeFileSync(commondir, `${join(root, 'no-such-commondir-dir')}\n`)
    }],
  ]
  try {
    for (const [name, setup] of variants) {
      const root = tempRoot(`codex-r11-commondir-${name}-`)
      let restore
      try {
        const { physicalWs } = createCommondirFixture(root, (...args) => {
          restore = setup(...args)
        })
        const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
        await assert.rejects(
          findProtectedMetadataHardlinkAliases(bwrapArgv(['/bin/true'], [physicalWs])),
          (error) => assertCarveoutFailure(error, /commondir/),
          `variant ${name} must fail closed in scanner`,
        )
        const result = await manager.execCommand({
          cmd: 'printf ran > marker',
          login: false,
        }, physicalWs, undefined, `sess-r11-commondir-${name}`, { policy, sandbox: bwrapSandbox([physicalWs]) })
        assert.match(result, /Process exited with code 1/, `variant ${name} must refuse execution`)
        assert.match(result, /commondir/, `variant ${name} error should mention commondir`)
        assert.equal(existsSync(join(physicalWs, 'marker')), false, `variant ${name} command must not run`)
      } finally {
        if (restore !== undefined) restore()
        rmSync(root, { recursive: true, force: true })
      }
    }
  } finally {
    manager.dispose()
  }
})

test('r11 gitfile pointer validation failures fail closed', async () => {
  const manager = new ExecSessionManager()
  const cases = [
    ['missing-target', (root, ws) => {
      writeFileSync(join(ws, '.git'), `gitdir: ${join(root, 'missing-gitdir')}\n`)
    }],
    ['non-directory-target', (root, ws) => {
      const plain = join(root, 'plain.gitdir')
      writeFileSync(plain, 'not a directory\n')
      writeFileSync(join(ws, '.git'), `gitdir: ${plain}\n`)
    }],
    ['dangling-symlink-target', (root, ws) => {
      const link = join(root, 'dangling-gitdir')
      symlinkSync(join(root, 'missing-symlink-target'), link)
      writeFileSync(join(ws, '.git'), `gitdir: ${link}\n`)
    }],
    ['empty-gitdir-target', (_root, ws) => {
      writeFileSync(join(ws, '.git'), 'gitdir:   \n')
    }],
    ['unreadable-gitfile', (root, ws) => {
      const gitdir = join(ws, 'realgit')
      mkdirSync(gitdir)
      writeFileSync(join(gitdir, 'HEAD'), 'ref: refs/heads/main\n')
      writeFileSync(join(ws, '.git'), `gitdir: ${gitdir}\n`)
      chmodSync(join(ws, '.git'), 0o000)
    }],
    ['oversized-gitfile', (_root, ws) => {
      const gitdir = join(ws, 'realgit')
      mkdirSync(gitdir)
      writeFileSync(join(gitdir, 'HEAD'), 'ref: refs/heads/main\n')
      writeFileSync(join(ws, '.git'), `gitdir: ${gitdir}\n${' '.repeat(1_048_577)}`)
    }],
  ]
  try {
    for (const [name, setup] of cases) {
      const root = tempRoot(`codex-r11-gitfile-${name}-`)
      try {
        const ws = join(root, 'ws')
        mkdirSync(ws)
        setup(root, ws)
        const physicalWs = realpathSync(ws)
        try {
          await assert.rejects(
            findProtectedMetadataHardlinkAliases(bwrapArgv(['/bin/true'], [physicalWs])),
            (error) => assertCarveoutFailure(error),
            `gitfile variant ${name} must fail closed`,
          )
          const result = await manager.execCommand({
            cmd: 'printf ran > marker',
            login: false,
          }, physicalWs, undefined, `sess-r11-gitfile-${name}`, {
            policy: { mode: 'workspace-write', workspaceRoot: physicalWs },
            sandbox: bwrapSandbox([physicalWs]),
          })
          assert.match(result, /Process exited with code 1/, `variant ${name} must refuse execution`)
          assert.equal(existsSync(join(physicalWs, 'marker')), false, `variant ${name} command must not run`)
        } finally {
          try { chmodSync(join(ws, '.git'), 0o644) } catch { /* best effort */ }
        }
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  } finally {
    manager.dispose()
  }
})

test('r11 missing commondir is normal for repositories and gitfile worktrees', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    mkdirSync(join(ws, '.git', 'hooks'), { recursive: true })
    writeFileSync(join(ws, '.git', 'config'), 'PROTECTED-REPO-CONFIG\n')
    linkSync(join(ws, '.git', 'config'), join(ws, 'alias-config'))
    const physicalWs = realpathSync(ws)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const aliases = await findProtectedMetadataHardlinkAliases(bwrapArgv(['/bin/true'], [physicalWs]))
    assert.deepEqual(new Set(aliases.map((alias) => alias.path)), new Set([join(physicalWs, 'alias-config')]))
    const repoResult = await manager.execCommand({
      cmd: 'set +e; printf PWN > alias-config; echo "alias=$?"; printf ok > normal; echo "normal=$?"',
      login: false,
    }, physicalWs, undefined, 'sess-r11-no-commondir-repo', { policy, sandbox: bwrapSandbox([physicalWs]) })
    assert.match(repoResult, /Read-only file system/)
    assert.match(repoResult, /alias=1/)
    assert.match(repoResult, /normal=0/)
    assert.equal(readFileSync(join(ws, '.git', 'config'), 'utf8'), 'PROTECTED-REPO-CONFIG\n')

    // A gitfile gitdir with HEAD but no commondir is also accepted (no over-fail).
    const wtRoot = join(root, 'wt')
    const wtGit = join(wtRoot, 'gitdir')
    const wtWs = join(wtRoot, 'ws')
    mkdirSync(wtGit, { recursive: true })
    mkdirSync(wtWs, { recursive: true })
    writeFileSync(join(wtGit, 'HEAD'), 'ref: refs/heads/wt\n')
    writeFileSync(join(wtGit, 'config'), 'PROTECTED-WT-CONFIG\n')
    writeFileSync(join(wtWs, '.git'), `gitdir: ${wtGit}\n`)
    linkSync(join(wtGit, 'config'), join(wtWs, 'alias-gitdir'))
    const wtReal = realpathSync(wtWs)
    const wtAliases = await findProtectedMetadataHardlinkAliases(bwrapArgv(['/bin/true'], [wtReal]))
    assert.deepEqual(new Set(wtAliases.map((alias) => alias.path)), new Set([join(wtReal, 'alias-gitdir')]))
    const wtResult = await manager.execCommand({
      cmd: 'set +e; printf PWN > alias-gitdir; echo "alias=$?"; printf ok > normal; echo "normal=$?"',
      login: false,
    }, wtReal, undefined, 'sess-r11-no-commondir-gitfile', {
      policy: { mode: 'workspace-write', workspaceRoot: wtReal },
      sandbox: bwrapSandbox([wtReal]),
    })
    assert.match(wtResult, /Read-only file system/)
    assert.match(wtResult, /alias=1/)
    assert.match(wtResult, /normal=0/)
    assert.equal(readFileSync(join(wtGit, 'config'), 'utf8'), 'PROTECTED-WT-CONFIG\n')
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('r11 bwrap writable file bind directly to external protected metadata is read-only (B1)', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    const mainGit = join(root, 'mainrepo', '.git')
    mkdirSync(ws, { recursive: true })
    mkdirSync(join(mainGit, 'hooks'), { recursive: true })
    writeFileSync(join(mainGit, 'HEAD'), 'ref: refs/heads/main\n')
    const config = join(mainGit, 'config')
    writeFileSync(config, 'PROTECTED-MAIN-CONFIG\n')
    writeFileSync(join(mainGit, 'hooks', 'pre-commit'), 'PROTECTED-MAIN-HOOK\n')
    writeFileSync(join(ws, '.git'), `gitdir: ${mainGit}\n`)
    const physicalWs = realpathSync(ws)
    const physicalConfig = realpathSync(config)
    assert.equal(statSync(config).nlink, 1)
    const argv = bwrapArgv(['/bin/true'], [physicalWs], [physicalConfig])
    const aliases = await findProtectedMetadataHardlinkAliases(argv)
    assert.ok(aliases.some((alias) => alias.path === physicalConfig), `expected direct writable file ${physicalConfig} in aliases`)
    // Direct protectWorkspaceMetadata callers get the same ro-bind without needing scan output.
    const direct = protectWorkspaceMetadata(argv)
    try {
      const index = direct.argv.findIndex((part, i) => part === '--ro-bind' && direct.argv[i + 1] === physicalConfig && direct.argv[i + 2] === physicalConfig)
      assert.ok(index > 0, 'expected --ro-bind for the directly bound protected metadata file')
    } finally {
      direct.cleanup()
    }
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const result = await manager.execCommand({
      cmd: `set +e; printf PWN > ${JSON.stringify(physicalConfig)}; echo "cfg=$?"; printf ok > normal; echo "normal=$?"`,
      login: false,
    }, physicalWs, undefined, 'sess-r11-bwrap-file-direct', { policy, sandbox: bwrapSandbox([physicalWs], [physicalConfig]) })
    assert.match(result, /Read-only file system/)
    assert.match(result, /cfg=1/)
    assert.match(result, /normal=0/)
    assert.equal(readFileSync(config, 'utf8'), 'PROTECTED-MAIN-CONFIG\n')
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('r11 Landlock extra writable file grant directly to external protected metadata is read-only (B2)', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    const mainGit = join(root, 'mainrepo', '.git')
    mkdirSync(ws, { recursive: true })
    mkdirSync(mainGit, { recursive: true })
    writeFileSync(join(mainGit, 'HEAD'), 'ref: refs/heads/main\n')
    const config = join(mainGit, 'config')
    writeFileSync(config, 'PROTECTED-MAIN-CONFIG\n')
    writeFileSync(join(ws, '.git'), `gitdir: ${mainGit}\n`)
    const physicalWs = realpathSync(ws)
    const physicalConfig = realpathSync(config)
    assert.equal(statSync(config).nlink, 1)
    const policy = { mode: 'workspace-write', workspaceRoot: physicalWs }
    const prepared = landlockPrepared()
    const aliases = await findProtectedMetadataHardlinkAliases(
      landlockArgv(['/bin/true'], [physicalWs, physicalConfig]),
      { policy, prepared },
    )
    assert.ok(aliases.some((alias) => alias.path === physicalConfig), `expected direct writable file grant ${physicalConfig} in aliases`)
    const result = await manager.execCommand({
      cmd: `set +e; printf PWN > ${JSON.stringify(physicalConfig)}; echo "cfg=$?"; printf ok > normal; echo "normal=$?"`,
      login: false,
    }, physicalWs, undefined, 'sess-r11-landlock-file-direct', {
      policy,
      sandbox: landlockSandbox([physicalWs, physicalConfig]),
    })
    assert.match(result, /Read-only file system/)
    assert.match(result, /cfg=1/)
    assert.match(result, /normal=0/)
    assert.equal(readFileSync(config, 'utf8'), 'PROTECTED-MAIN-CONFIG\n')
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('r11 canonical gitfile target under a symlinked-parent workspace root is protected (F3)', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const realdir = join(root, 'realdir')
    const linkdir = join(root, 'linkdir')
    const wsReal = join(realdir, 'ws')
    const gitdir = join(wsReal, 'gitdir')
    mkdirSync(gitdir, { recursive: true })
    symlinkSync('realdir', linkdir)
    const ws = join(linkdir, 'ws')
    writeFileSync(join(gitdir, 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(gitdir, 'config'), 'PROTECTED-GITDIR\n')
    // Canonical absolute gitdir target while the workspace root is passed through a symlinked parent.
    writeFileSync(join(wsReal, '.git'), `gitdir: ${gitdir}\n`)
    const argv = bwrapArgv(['/bin/true'], [ws])
    const aliases = await findProtectedMetadataHardlinkAliases(argv)
    assert.deepEqual(aliases, [])
    const prepared = protectWorkspaceMetadata(argv)
    try {
      assert.ok(
        prepared.argv.some((part, index) => part === '--ro-bind'
          && prepared.argv[index + 1] === gitdir
          && prepared.argv[index + 2] === gitdir),
        'expected --ro-bind for the canonical in-workspace gitdir',
      )
    } finally {
      prepared.cleanup()
    }
    const policy = { mode: 'workspace-write', workspaceRoot: ws }
    const result = await manager.execCommand({
      cmd: [
        'set +e',
        `printf PWN > ${JSON.stringify(join(gitdir, 'config'))}; echo "canon=$?"`,
        `printf PWN > ${JSON.stringify(join(ws, 'gitdir', 'config'))}; echo "lex=$?"`,
        'printf ok > normal; echo "normal=$?"',
      ].join('\n'),
      login: false,
    }, ws, undefined, 'sess-r11-symlink-root-gitdir', { policy, sandbox: bwrapSandbox([ws]) })
    assert.match(result, /Read-only file system/)
    assert.match(result, /canon=1/)
    assert.match(result, /lex=1/)
    assert.match(result, /normal=0/)
    assert.equal(readFileSync(join(gitdir, 'config'), 'utf8'), 'PROTECTED-GITDIR\n')
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('r11 gitdir dot and ancestor under a symlinked-parent workspace root do not overprotect (F3)', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const manager = new ExecSessionManager()
  for (const [name, gitfileTarget] of [['dot', '.'], ['ancestor', '..']]) {
    const root = tempRoot(`codex-r11-symlink-${name}-`)
    try {
      const realdir = join(root, 'realdir')
      const linkdir = join(root, 'linkdir')
      const wsReal = join(realdir, 'ws')
      mkdirSync(join(wsReal, 'secret'), { recursive: true })
      symlinkSync('realdir', linkdir)
      const ws = join(linkdir, 'ws')
      writeFileSync(join(realdir, 'HEAD'), 'ref: refs/heads/main\n')
      writeFileSync(join(wsReal, 'HEAD'), 'ref: refs/heads/main\n')
      writeFileSync(join(wsReal, '.git'), `gitdir: ${gitfileTarget}\n`)
      writeFileSync(join(wsReal, 'a'), 'one\n')
      linkSync(join(wsReal, 'a'), join(wsReal, 'b'))
      writeFileSync(join(wsReal, 'secret', 'file'), 'secret\n')
      chmodSync(join(wsReal, 'secret'), 0o000)
      try {
        const argv = bwrapArgv(['/bin/true'], [ws])
        const aliases = await findProtectedMetadataHardlinkAliases(argv)
        assert.deepEqual(aliases, [], `${name}: ordinary hardlinks must not be protected metadata aliases`)
        const result = await manager.execCommand({
          cmd: 'set +e; printf two > a; echo "a=$?"; printf three > b; echo "b=$?"; printf ok > normal; echo "normal=$?"',
          login: false,
        }, ws, undefined, `sess-r11-symlink-${name}`, {
          policy: { mode: 'workspace-write', workspaceRoot: ws },
          sandbox: bwrapSandbox([ws]),
        })
        assert.match(result, /a=0/, `${name}: ordinary hardlink a must stay writable`)
        assert.match(result, /b=0/, `${name}: ordinary hardlink b must stay writable`)
        assert.match(result, /normal=0/, `${name}: unreadable workspace dir must not fail exec`)
        assert.equal(readFileSync(join(wsReal, 'a'), 'utf8'), 'three')
        assert.equal(readFileSync(join(wsReal, 'b'), 'utf8'), 'three')
      } finally {
        chmodSync(join(wsReal, 'secret'), 0o700)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
  manager.dispose()
})

test('r11 .git directory commondir protects external linked-worktree main metadata (P1)', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'wt')
    const dotGit = join(ws, '.git')
    const mainGit = join(root, 'mainrepo', '.git')
    mkdirSync(dotGit, { recursive: true })
    mkdirSync(join(mainGit, 'hooks'), { recursive: true })
    writeFileSync(join(mainGit, 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(mainGit, 'config'), 'PROTECTED-MAIN-CONFIG\n')
    writeFileSync(join(mainGit, 'hooks', 'pre-commit'), 'PROTECTED-MAIN-HOOK\n')
    writeFileSync(join(dotGit, 'HEAD'), 'ref: refs/heads/wt\n')
    writeFileSync(join(dotGit, 'commondir'), '../../mainrepo/.git\n')
    linkSync(join(mainGit, 'config'), join(ws, 'alias-main-config'))
    linkSync(join(mainGit, 'hooks', 'pre-commit'), join(ws, 'alias-main-hook'))
    const physicalWs = realpathSync(ws)
    const argv = bwrapArgv(['/bin/true'], [physicalWs])
    const aliases = await findProtectedMetadataHardlinkAliases(argv)
    assert.deepEqual(
      new Set(aliases.map((alias) => alias.path)),
      new Set([join(physicalWs, 'alias-main-config'), join(physicalWs, 'alias-main-hook')]),
    )
    const result = await manager.execCommand({
      cmd: [
        'set +e',
        'printf PWN > alias-main-config; echo "cfg=$?"',
        'printf PWN > alias-main-hook; echo "hook=$?"',
        'printf ok > normal; echo "normal=$?"',
      ].join('\n'),
      login: false,
    }, physicalWs, undefined, 'sess-r11-dotgit-dir-commondir', {
      policy: { mode: 'workspace-write', workspaceRoot: physicalWs },
      sandbox: bwrapSandbox([physicalWs]),
    })
    assert.match(result, /Read-only file system/)
    assert.match(result, /cfg=1/)
    assert.match(result, /hook=1/)
    assert.match(result, /normal=0/)
    assert.equal(readFileSync(join(mainGit, 'config'), 'utf8'), 'PROTECTED-MAIN-CONFIG\n')
    assert.equal(readFileSync(join(mainGit, 'hooks', 'pre-commit'), 'utf8'), 'PROTECTED-MAIN-HOOK\n')
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('r11 .git directory commondir target inside the workspace is protected and scanned (P1)', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    const dotGit = join(ws, '.git')
    const common = join(ws, 'common')
    mkdirSync(dotGit, { recursive: true })
    mkdirSync(common, { recursive: true })
    writeFileSync(join(dotGit, 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(common, 'config'), 'PROTECTED-COMMON-CONFIG\n')
    writeFileSync(join(dotGit, 'commondir'), '../common\n')
    linkSync(join(common, 'config'), join(ws, 'alias-common-config'))
    const physicalWs = realpathSync(ws)
    const argv = bwrapArgv(['/bin/true'], [physicalWs])
    const aliases = await findProtectedMetadataHardlinkAliases(argv)
    assert.deepEqual(
      new Set(aliases.map((alias) => alias.path)),
      new Set([join(physicalWs, 'alias-common-config')]),
    )
    const result = await manager.execCommand({
      cmd: [
        'set +e',
        'printf PWN > common/config; echo "direct=$?"',
        'printf PWN > alias-common-config; echo "alias=$?"',
        'printf ok > normal; echo "normal=$?"',
      ].join('\n'),
      login: false,
    }, physicalWs, undefined, 'sess-r11-dotgit-dir-commondir-inside', {
      policy: { mode: 'workspace-write', workspaceRoot: physicalWs },
      sandbox: bwrapSandbox([physicalWs]),
    })
    assert.match(result, /Read-only file system/)
    assert.match(result, /direct=1/)
    assert.match(result, /alias=1/)
    assert.match(result, /normal=0/)
    assert.equal(readFileSync(join(common, 'config'), 'utf8'), 'PROTECTED-COMMON-CONFIG\n')
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('r11 .git directory commondir validation failures fail closed (P1)', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const manager = new ExecSessionManager()
  const variants = [
    ['unreadable', (commondir, mainGit) => {
      writeFileSync(commondir, `${mainGit}\n`)
      chmodSync(commondir, 0o000)
      return () => chmodSync(commondir, 0o600)
    }],
    ['non-regular', (commondir) => { mkdirSync(commondir) }],
    ['empty', (commondir) => { writeFileSync(commondir, '\n') }],
    ['dangling-symlink', (commondir, _mainGit, root) => {
      symlinkSync(join(root, 'missing-commondir'), commondir)
    }],
    ['target-file', (commondir, _mainGit, root) => {
      const plain = join(root, 'plain-file')
      writeFileSync(plain, 'not a directory\n')
      writeFileSync(commondir, `${plain}\n`)
    }],
  ]
  try {
    for (const [name, setup] of variants) {
      const root = tempRoot(`codex-r11-dotgit-commondir-${name}-`)
      let restore
      try {
        const ws = join(root, 'ws')
        const dotGit = join(ws, '.git')
        const mainGit = join(root, 'mainrepo', '.git')
        mkdirSync(dotGit, { recursive: true })
        mkdirSync(mainGit, { recursive: true })
        writeFileSync(join(dotGit, 'HEAD'), 'ref: refs/heads/main\n')
        writeFileSync(join(mainGit, 'HEAD'), 'ref: refs/heads/main\n')
        writeFileSync(join(mainGit, 'config'), 'PROTECTED-MAIN-CONFIG\n')
        linkSync(join(mainGit, 'config'), join(ws, 'alias-main-config'))
        restore = setup(join(dotGit, 'commondir'), mainGit, root)
        const physicalWs = realpathSync(ws)
        try {
          await assert.rejects(
            findProtectedMetadataHardlinkAliases(bwrapArgv(['/bin/true'], [physicalWs])),
            (error) => assertCarveoutFailure(error, /commondir/),
            `variant ${name} must fail closed in scanner`,
          )
          const result = await manager.execCommand({
            cmd: 'printf ran > marker; printf PWN > alias-main-config',
            login: false,
          }, physicalWs, undefined, `sess-r11-dotgit-commondir-${name}`, {
            policy: { mode: 'workspace-write', workspaceRoot: physicalWs },
            sandbox: bwrapSandbox([physicalWs]),
          })
          assert.match(result, /Process exited with code 1/, `variant ${name} must refuse execution`)
          assert.match(result, /commondir/, `variant ${name} error should mention commondir`)
          assert.equal(existsSync(join(physicalWs, 'marker')), false, `variant ${name} command must not run`)
          assert.equal(readFileSync(join(mainGit, 'config'), 'utf8'), 'PROTECTED-MAIN-CONFIG\n')
        } finally {
          if (restore !== undefined) restore()
        }
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  } finally {
    manager.dispose()
  }
})

test('r11 .git directory without commondir stays a normal repository (P1)', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    mkdirSync(join(ws, '.git', 'hooks'), { recursive: true })
    writeFileSync(join(ws, '.git', 'config'), 'PROTECTED-REPO-CONFIG\n')
    writeFileSync(join(ws, '.git', 'hooks', 'pre-commit'), 'PROTECTED-REPO-HOOK\n')
    writeFileSync(join(ws, 'a'), 'one\n')
    linkSync(join(ws, 'a'), join(ws, 'b'))
    linkSync(join(ws, '.git', 'config'), join(ws, 'alias-config'))
    const physicalWs = realpathSync(ws)
    const argv = bwrapArgv(['/bin/true'], [physicalWs])
    const aliases = await findProtectedMetadataHardlinkAliases(argv)
    assert.deepEqual(
      new Set(aliases.map((alias) => alias.path)),
      new Set([join(physicalWs, 'alias-config')]),
      'normal .git directory and ordinary workspace hardlinks must not be treated as commondir aliases',
    )
    const result = await manager.execCommand({
      cmd: [
        'set +e',
        'printf PWN > alias-config; echo "alias=$?"',
        'printf two > a; echo "a=$?"',
        'printf three > b; echo "b=$?"',
        'printf ok > normal; echo "normal=$?"',
      ].join('\n'),
      login: false,
    }, physicalWs, undefined, 'sess-r11-dotgit-dir-no-commondir', {
      policy: { mode: 'workspace-write', workspaceRoot: physicalWs },
      sandbox: bwrapSandbox([physicalWs]),
    })
    assert.match(result, /Read-only file system/)
    assert.match(result, /alias=1/)
    assert.match(result, /a=0/)
    assert.match(result, /b=0/)
    assert.match(result, /normal=0/)
    assert.equal(readFileSync(join(ws, '.git', 'config'), 'utf8'), 'PROTECTED-REPO-CONFIG\n')
    assert.equal(readFileSync(join(ws, '.git', 'hooks', 'pre-commit'), 'utf8'), 'PROTECTED-REPO-HOOK\n')
    assert.equal(readFileSync(join(ws, 'a'), 'utf8'), 'three')
    assert.equal(readFileSync(join(ws, 'b'), 'utf8'), 'three')
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('r11 .git directory commondir pointing at the workspace ancestor does not overprotect (P1)', async (t) => {
  if (!bwrapAvailable()) {
    t.skip('bwrap unavailable')
    return
  }
  const root = tempRoot()
  const manager = new ExecSessionManager()
  try {
    const ws = join(root, 'ws')
    mkdirSync(join(ws, '.git'), { recursive: true })
    writeFileSync(join(ws, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(ws, '.git', 'commondir'), '..\n')
    writeFileSync(join(ws, 'a'), 'one\n')
    linkSync(join(ws, 'a'), join(ws, 'b'))
    const physicalWs = realpathSync(ws)
    const aliases = await findProtectedMetadataHardlinkAliases(bwrapArgv(['/bin/true'], [physicalWs]))
    assert.deepEqual(aliases, [])
    const result = await manager.execCommand({
      cmd: 'set +e; printf two > a; echo "a=$?"; printf three > b; echo "b=$?"; printf ok > normal; echo "normal=$?"',
      login: false,
    }, physicalWs, undefined, 'sess-r11-dotgit-dir-commondir-parent', {
      policy: { mode: 'workspace-write', workspaceRoot: physicalWs },
      sandbox: bwrapSandbox([physicalWs]),
    })
    assert.match(result, /a=0/)
    assert.match(result, /b=0/)
    assert.match(result, /normal=0/)
    assert.equal(readFileSync(join(ws, 'a'), 'utf8'), 'three')
    assert.equal(readFileSync(join(ws, 'b'), 'utf8'), 'three')
  } finally {
    manager.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyCodexPatch } from '../src/apply-patch.js'
import { assertPathAllowed, isProtectedMetadataPath } from '../src/policy.js'
import { registerTools } from '../src/tools.js'

const DENIED = /apply_patch verification failed: .*sandbox: file access denied under workspace-write mode/

function makeToolHarness({ cwd, policy, approval }) {
  const tools = new Map()
  const services = {
    workingDirectory: { async ensure() { return cwd } },
    sandboxPolicy: { resolve: () => policy },
    ...(approval === undefined ? {} : { approval }),
  }
  const ctx = {
    tools: {
      register(definition) { tools.set(definition.name, definition); return () => tools.delete(definition.name) },
      getAll() { return [...tools.values()] },
    },
    get(name) { return services[name] },
    workingDirectory: services.workingDirectory,
    on() { return () => {} },
  }
  const dispose = registerTools(ctx, { enableExecTool: true, imageGeneration: false })
  return { ctx, tools, dispose }
}

async function writeGitdir(dir, extra = {}) {
  await mkdir(join(dir, 'objects'), { recursive: true })
  await mkdir(join(dir, 'refs'), { recursive: true })
  await mkdir(join(dir, 'hooks'), { recursive: true })
  await writeFile(join(dir, 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(join(dir, 'config'), '[core]\n')
  for (const [path, content] of Object.entries(extra)) {
    await writeFile(join(dir, path), content)
  }
}

test('r11 linked-worktree commondir and absolute commondir metadata are protected', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-r11-common-'))
  const dir2 = await mkdtemp(join(tmpdir(), 'codex-r11-common-abs-'))
  const dir3 = await mkdtemp(join(tmpdir(), 'codex-r11-common-root-'))
  const dir4 = await mkdtemp(join(tmpdir(), 'codex-r11-common-dir-'))
  try {
    // Relative commondir: .git file -> gd/wt, gd/wt/commondir = ..
    await mkdir(join(dir, 'gd', 'wt'), { recursive: true })
    await mkdir(join(dir, 'gd', 'hooks'), { recursive: true })
    await writeFile(join(dir, '.git'), 'gitdir: gd/wt\n')
    await writeFile(join(dir, 'gd', 'wt', 'HEAD'), 'ref: refs/heads/main\n')
    await writeFile(join(dir, 'gd', 'wt', 'config'), '[core]\n')
    await writeFile(join(dir, 'gd', 'wt', 'commondir'), '..\n')
    await writeFile(join(dir, 'gd', 'config'), '[core]\n')
    await writeFile(join(dir, 'normal.txt'), 'ok\n')
    const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'never' }

    assert.equal(await isProtectedMetadataPath(policy, join(dir, 'gd', 'wt', 'config')), true)
    assert.equal(await isProtectedMetadataPath(policy, join(dir, 'gd', 'config')), true)
    assert.equal(await isProtectedMetadataPath(policy, join(dir, 'gd', 'hooks', 'pre-commit')), true)
    await assert.rejects(() => assertPathAllowed(policy, join(dir, 'gd', 'config')), /sandbox: file access denied/)
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Update File: gd/config\n@@\n [core]\n+\thooksPath = /tmp/evil\n*** End Patch\n',
        dir,
        { policy },
      ),
      DENIED,
    )
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Add File: gd/hooks/pre-commit\n+#!/bin/sh\n+echo pwn\n*** End Patch\n',
        dir,
        { policy },
      ),
      DENIED,
    )
    assert.equal(await readFile(join(dir, 'gd', 'config'), 'utf8'), '[core]\n')
    assert.equal(existsSync(join(dir, 'gd', 'hooks', 'pre-commit')), false)
    await applyCodexPatch(
      '*** Begin Patch\n*** Update File: normal.txt\n@@\n-ok\n+fine\n*** End Patch\n',
      dir,
      { policy },
    )
    assert.equal(await readFile(join(dir, 'normal.txt'), 'utf8'), 'fine\n')

    // Absolute commondir target inside the workspace.
    await mkdir(join(dir2, 'gd', 'wt'), { recursive: true })
    await writeFile(join(dir2, '.git'), 'gitdir: gd/wt\n')
    await writeFile(join(dir2, 'gd', 'wt', 'HEAD'), 'ref: refs/heads/main\n')
    await writeFile(join(dir2, 'gd', 'wt', 'commondir'), `${join(dir2, 'gd')}\n`)
    await writeFile(join(dir2, 'gd', 'config'), '[core]\n')
    const policy2 = { mode: 'workspace-write', workspaceRoot: dir2, approval: 'never' }
    assert.equal(await isProtectedMetadataPath(policy2, join(dir2, 'gd', 'config')), true)
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Update File: gd/config\n@@\n-[core]\n+[core] pwn\n*** End Patch\n',
        dir2,
        { policy: policy2 },
      ),
      DENIED,
    )
    assert.equal(await readFile(join(dir2, 'gd', 'config'), 'utf8'), '[core]\n')

    // A malformed commondir pointing at the workspace root must not protect everything.
    await mkdir(join(dir3, 'gd', 'wt'), { recursive: true })
    await writeFile(join(dir3, '.git'), 'gitdir: gd/wt\n')
    await writeFile(join(dir3, 'gd', 'wt', 'HEAD'), 'ref: refs/heads/main\n')
    await writeFile(join(dir3, 'gd', 'wt', 'commondir'), '../..\n')
    await writeFile(join(dir3, 'normal.txt'), 'old\n')
    const policy3 = { mode: 'workspace-write', workspaceRoot: dir3, approval: 'never' }
    assert.equal(await isProtectedMetadataPath(policy3, join(dir3, 'normal.txt')), false)
    await applyCodexPatch(
      '*** Begin Patch\n*** Update File: normal.txt\n@@\n-old\n+new\n*** End Patch\n',
      dir3,
      { policy: policy3 },
    )
    assert.equal(await readFile(join(dir3, 'normal.txt'), 'utf8'), 'new\n')

    // A .git directory with its own commondir file is protected too.
    await mkdir(join(dir4, '.git'), { recursive: true })
    await mkdir(join(dir4, 'common'), { recursive: true })
    await writeFile(join(dir4, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    await writeFile(join(dir4, '.git', 'commondir'), '../common\n')
    await writeFile(join(dir4, 'common', 'config'), '[core]\n')
    const policy4 = { mode: 'workspace-write', workspaceRoot: dir4, approval: 'never' }
    assert.equal(await isProtectedMetadataPath(policy4, join(dir4, 'common', 'config')), true)
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Update File: common/config\n@@\n-[core]\n+[core] pwn\n*** End Patch\n',
        dir4,
        { policy: policy4 },
      ),
      DENIED,
    )
    assert.equal(await readFile(join(dir4, 'common', 'config'), 'utf8'), '[core]\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(dir2, { recursive: true, force: true })
    await rm(dir3, { recursive: true, force: true })
    await rm(dir4, { recursive: true, force: true })
  }
})

test('r11 .git symlink to gitfile resolves a relative gitdir from the worktree directory', async () => {
  const base = await mkdtemp(join(tmpdir(), 'codex-r11-gitfile-symlink-'))
  try {
    const ws = join(base, 'ws')
    const other = join(base, 'other')
    await mkdir(ws, { recursive: true })
    await mkdir(other, { recursive: true })
    await writeGitdir(join(ws, 'gdrel'))
    await writeGitdir(join(other, 'gdrel'))
    await writeFile(join(other, 'gitfile'), 'gitdir: gdrel\n')
    await symlink('../other/gitfile', join(ws, '.git'))
    await writeFile(join(ws, 'normal.txt'), 'ok\n')
    const policy = { mode: 'workspace-write', workspaceRoot: ws, approval: 'never' }

    assert.equal(await isProtectedMetadataPath(policy, join(ws, 'gdrel', 'config')), true)
    assert.equal(await isProtectedMetadataPath(policy, join(ws, 'gdrel', 'hooks', 'pre-commit')), true)
    assert.equal(await isProtectedMetadataPath(policy, join(other, 'gdrel', 'config')), false)
    await assert.rejects(() => assertPathAllowed(policy, join(ws, 'gdrel', 'config')), /sandbox: file access denied/)
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Update File: gdrel/config\n@@\n [core]\n+\thooksPath = /tmp/evil\n*** End Patch\n',
        ws,
        { policy },
      ),
      DENIED,
    )
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Add File: gdrel/hooks/pre-commit\n+#!/bin/sh\n+echo pwn\n*** End Patch\n',
        ws,
        { policy },
      ),
      DENIED,
    )
    assert.equal(await readFile(join(ws, 'gdrel', 'config'), 'utf8'), '[core]\n')
    assert.equal(existsSync(join(ws, 'gdrel', 'hooks', 'pre-commit')), false)
    await applyCodexPatch(
      '*** Begin Patch\n*** Update File: normal.txt\n@@\n-ok\n+fine\n*** End Patch\n',
      ws,
      { policy },
    )
    assert.equal(await readFile(join(ws, 'normal.txt'), 'utf8'), 'fine\n')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('r11 temp-root metadata names and temp-root gitdir targets are protected', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'codex-r11-temp-meta-ws-'))
  const gitdir = await mkdtemp(join('/tmp', 'codex-r11-tmp-gitdir-'))
  const tmpWs = await mkdtemp(join('/tmp', 'codex-r11-tmp-workspace-'))
  const isolatedTemp = tmpdir()
  const isolatedGit = join(isolatedTemp, '.git')
  const hadIsolatedGit = existsSync(isolatedGit)
  try {
    const policy = { mode: 'workspace-write', workspaceRoot: ws, approval: 'never' }
    // Literal /tmp metadata names are protected even when absent on disk.
    assert.equal(await isProtectedMetadataPath(policy, '/tmp/.git/config'), true)
    assert.equal(await isProtectedMetadataPath(policy, '/tmp/.agents/x'), true)
    assert.equal(await isProtectedMetadataPath(policy, '/tmp/.codex/config.toml'), true)
    assert.equal(await isProtectedMetadataPath(policy, '/tmp/.aws/credentials'), true)
    await assert.rejects(() => assertPathAllowed(policy, '/tmp/.git/config'), /sandbox: file access denied/)
    assert.equal(await isProtectedMetadataPath(policy, '/tmp/.gitignore'), false)
    assert.equal(await isProtectedMetadataPath(policy, join(tmpdir(), 'normal.txt')), false)

    // Isolated tmpdir() root metadata is protected and unwritable through apply_patch.
    if (!hadIsolatedGit) await mkdir(isolatedGit, { recursive: true })
    await writeFile(join(isolatedGit, 'config'), '[core]\n')
    assert.equal(await isProtectedMetadataPath(policy, join(isolatedGit, 'config')), true)
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Update File: ' + join(isolatedGit, 'config') + '\n@@\n-[core]\n+[core] pwn\n*** End Patch\n',
        ws,
        { policy },
      ),
      DENIED,
    )
    assert.equal(await readFile(join(isolatedGit, 'config'), 'utf8'), '[core]\n')

    // A workspace .git file pointing at a gitdir under literal /tmp protects config/hooks.
    await writeGitdir(gitdir)
    await writeFile(join(gitdir, 'config'), '[core]\n')
    await writeFile(join(ws, '.git'), `gitdir: ${gitdir}\n`)
    await writeFile(join(ws, 'normal.txt'), 'ok\n')
    assert.equal(await isProtectedMetadataPath(policy, join(gitdir, 'config')), true)
    assert.equal(await isProtectedMetadataPath(policy, join(gitdir, 'hooks', 'pre-commit')), true)
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Update File: ' + join(gitdir, 'config') + '\n@@\n-[core]\n+[core] pwn\n*** End Patch\n',
        ws,
        { policy },
      ),
      DENIED,
    )
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Add File: ' + join(gitdir, 'hooks', 'pre-commit') + '\n+#!/bin/sh\n+echo pwn\n*** End Patch\n',
        ws,
        { policy },
      ),
      DENIED,
    )
    assert.equal(await readFile(join(gitdir, 'config'), 'utf8'), '[core]\n')
    assert.equal(existsSync(join(gitdir, 'hooks', 'pre-commit')), false)

    // Normal files in a workspace located under /tmp remain writable.
    await writeFile(join(tmpWs, '.git'), `gitdir: ${gitdir}\n`)
    await writeFile(join(tmpWs, 'normal.txt'), 'old\n')
    await writeFile(join(tmpWs, '.gitignore'), 'ignored\n')
    await writeFile(join(tmpWs, 'sub.txt'), 'keep\n')
    const tmpPolicy = { mode: 'workspace-write', workspaceRoot: tmpWs, approval: 'never' }
    await applyCodexPatch(
      '*** Begin Patch\n*** Update File: normal.txt\n@@\n-old\n+new\n*** Update File: .gitignore\n@@\n-ignored\n+ignored2\n*** End Patch\n',
      tmpWs,
      { policy: tmpPolicy },
    )
    assert.equal(await readFile(join(tmpWs, 'normal.txt'), 'utf8'), 'new\n')
    assert.equal(await readFile(join(tmpWs, '.gitignore'), 'utf8'), 'ignored2\n')
    assert.equal(await isProtectedMetadataPath(tmpPolicy, join(tmpWs, 'normal.txt')), false)
    assert.equal(await isProtectedMetadataPath(tmpPolicy, join(gitdir, 'config')), true)
  } finally {
    if (!hadIsolatedGit) await rm(isolatedGit, { recursive: true, force: true }).catch(() => {})
    await rm(ws, { recursive: true, force: true })
    await rm(gitdir, { recursive: true, force: true })
    await rm(tmpWs, { recursive: true, force: true })
  }
})

test('r11 nested .git directories and nested gitfile gitdir targets are protected', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-r11-nested-git-'))
  try {
    await mkdir(join(dir, 'sub', '.git', 'hooks'), { recursive: true })
    await writeFile(join(dir, 'sub', '.git', 'config'), '[core]\n')
    await mkdir(join(dir, 'a', 'b', '.git'), { recursive: true })
    await writeFile(join(dir, 'a', 'b', '.git', 'config'), '[core]\n')
    await mkdir(join(dir, 'sub2'), { recursive: true })
    await writeGitdir(join(dir, 'nestedgd'))
    await writeFile(join(dir, 'sub2', '.git'), 'gitdir: ../nestedgd\n')
    await writeFile(join(dir, 'sub', '.gitignore'), 'x\n')
    await writeFile(join(dir, 'sub', 'notes.txt'), 'old\n')
    const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'never' }

    assert.equal(await isProtectedMetadataPath(policy, join(dir, 'sub', '.git', 'config')), true)
    assert.equal(await isProtectedMetadataPath(policy, join(dir, 'a', 'b', '.git', 'config')), true)
    assert.equal(await isProtectedMetadataPath(policy, join(dir, 'sub2', '.git')), true)
    assert.equal(await isProtectedMetadataPath(policy, join(dir, 'nestedgd', 'config')), true)
    assert.equal(await isProtectedMetadataPath(policy, join(dir, 'sub', '.gitignore')), false)
    assert.equal(await isProtectedMetadataPath(policy, join(dir, 'sub', 'notes.txt')), false)
    await assert.rejects(() => assertPathAllowed(policy, join(dir, 'sub', '.git', 'config')), /sandbox: file access denied/)
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Update File: sub/.git/config\n@@\n-[core]\n+[core] pwn\n*** End Patch\n',
        dir,
        { policy },
      ),
      DENIED,
    )
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Add File: sub/.git/hooks/pre-commit\n+#!/bin/sh\n+echo pwn\n*** End Patch\n',
        dir,
        { policy },
      ),
      DENIED,
    )
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Update File: sub2/.git\n@@\n-gitdir: ../nestedgd\n+gitdir: /tmp/evil-nested\n*** End Patch\n',
        dir,
        { policy },
      ),
      DENIED,
    )
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Update File: nestedgd/config\n@@\n-[core]\n+[core] pwn\n*** End Patch\n',
        dir,
        { policy },
      ),
      DENIED,
    )
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Add File: nestedgd/hooks/pre-commit\n+#!/bin/sh\n+echo pwn\n*** End Patch\n',
        dir,
        { policy },
      ),
      DENIED,
    )
    assert.equal(await readFile(join(dir, 'sub', '.git', 'config'), 'utf8'), '[core]\n')
    assert.equal(await readFile(join(dir, 'nestedgd', 'config'), 'utf8'), '[core]\n')
    assert.equal(existsSync(join(dir, 'sub', '.git', 'hooks', 'pre-commit')), false)
    assert.equal(existsSync(join(dir, 'nestedgd', 'hooks', 'pre-commit')), false)
    await applyCodexPatch(
      '*** Begin Patch\n*** Update File: sub/notes.txt\n@@\n-old\n+new\n*** End Patch\n',
      dir,
      { policy },
    )
    assert.equal(await readFile(join(dir, 'sub', 'notes.txt'), 'utf8'), 'new\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('r11 .GIT is an ordinary directory on case-sensitive Linux', { skip: process.platform !== 'linux' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-r11-upper-git-'))
  try {
    await mkdir(join(dir, '.GIT', 'hooks'), { recursive: true })
    await writeFile(join(dir, '.GIT', 'notes.txt'), 'old\n')
    const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'never' }
    assert.equal(await isProtectedMetadataPath(policy, join(dir, '.GIT', 'notes.txt')), false)
    await assertPathAllowed(policy, join(dir, '.GIT', 'notes.txt'))
    await applyCodexPatch(
      '*** Begin Patch\n*** Update File: .GIT/notes.txt\n@@\n-old\n+new\n*** Add File: .GIT/new.txt\n+fresh\n*** End Patch\n',
      dir,
      { policy },
    )
    assert.equal(await readFile(join(dir, '.GIT', 'notes.txt'), 'utf8'), 'new\n')
    assert.equal(await readFile(join(dir, '.GIT', 'new.txt'), 'utf8'), 'fresh\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('r11 overlong path names stay ENAMETOOLONG, not a sandbox denial or approval request', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-r11-enametoolong-'))
  const approvalCalls = []
  const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'ask' }
  const approval = {
    effectivePolicy: () => 'ask',
    async request(request) { approvalCalls.push(request); return 'allowed-once' },
  }
  const { tools, dispose } = makeToolHarness({ cwd: dir, policy, approval })
  try {
    const name = 'a'.repeat(256)
    const target = join(dir, name)
    let assertError
    try {
      await assertPathAllowed(policy, target)
    } catch (error) {
      assertError = error
    }
    assert.ok(assertError)
    assert.equal(assertError.code, 'ENAMETOOLONG')
    assert.match(assertError.message, /ENAMETOOLONG/)
    assert.doesNotMatch(assertError.message, /sandbox: file access denied/)

    const patch = `*** Begin Patch\n*** Add File: ${name}\n+hi\n*** End Patch\n`
    await assert.rejects(
      () => applyCodexPatch(patch, dir, { policy }),
      (error) => {
        assert.match(error.message, /ENAMETOOLONG/)
        assert.doesNotMatch(error.message, /\[sandbox:/)
        return true
      },
    )
    await assert.rejects(
      () => tools.get('apply_patch').execute({ input: patch }, {
        agent: { id: 'r11', session: { id: 'r11-s' } },
        callId: 'call-r11-long',
        signal: undefined,
      }),
      /ENAMETOOLONG/,
    )
    assert.equal(approvalCalls.length, 0)
    assert.deepEqual(await readdir(dir), [])
  } finally {
    dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('r11 non-Linux fallback revalidates parent identity before rename', { skip: process.platform === 'win32' }, async () => {
  const base = await mkdtemp(join(dirname(tmpdir()), 'codex-r11-fallback-race-'))
  const applyPath = fileURLToPath(new URL('../src/apply-patch.js', import.meta.url))
  const script = `
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    const { spawn } = await import('node:child_process')
    const { lstat, mkdir, readFile, readdir, rename, unlink } = await import('node:fs/promises')
    const { join } = await import('node:path')
    const { applyCodexPatch } = await import(${JSON.stringify(applyPath)} + '?r11-fallback-race')
    const base = ${JSON.stringify(base)}
    const ws = join(base, 'ws')
    const d = join(ws, 'd')
    const outD = join(base, 'out', 'd')
    await mkdir(d, { recursive: true })
    await mkdir(outD, { recursive: true })
    const swapperCode = \`
      const fs = require('fs')
      const d = process.argv[1]
      const outD = process.argv[2]
      process.stdout.write('ready\\\\n')
      const deadline = Date.now() + 15000
      while (Date.now() < deadline) {
        let names = []
        try { names = fs.readdirSync(d) } catch {}
        const temp = names.find((name) => name.startsWith('.crb-'))
        if (temp !== undefined) {
          try {
            // An attacker able to watch the parent can pre-create the random
            // temp name in the outside directory before redirecting the parent.
            fs.writeFileSync(outD + '/' + temp, 'pwn' + String.fromCharCode(10))
            fs.renameSync(d, d + '.aside')
            fs.symlinkSync(outD, d)
            break
          } catch {}
        }
      }
      setTimeout(() => {}, 2000)
    \`
    const swapper = spawn(process.execPath, ['-e', swapperCode, d, outD], { stdio: ['ignore', 'pipe', 'inherit'] })
    await new Promise((resolve) => swapper.stdout.once('data', resolve))
    const content = 'x'.repeat(8 * 1024 * 1024)
    const patch = '*** Begin Patch\\n*** Add File: d/newfile.txt\\n+' + content + '\\n*** End Patch\\n'
    let outcome = 'SUCCESS'
    try {
      await applyCodexPatch(patch, ws, { policy: { mode: 'workspace-write', workspaceRoot: ws, approval: 'never' } })
    } catch (error) {
      outcome = 'THROW ' + error.message
    }
    swapper.kill('SIGKILL')
    await new Promise((resolve) => setTimeout(resolve, 50))
    try {
      const info = await lstat(d)
      if (info.isSymbolicLink()) await unlink(d)
    } catch {}
    try { await rename(d + '.aside', d) } catch {}
    const outside = await readFile(join(outD, 'newfile.txt'), 'utf8').then((text) => 'EXISTS ' + text.length, () => 'none')
    const real = await readFile(join(d, 'newfile.txt'), 'utf8').then((text) => 'EXISTS ' + text.length, () => 'none')
    console.log(JSON.stringify({ outcome, outside, real }))
  `
  try {
    const { stdout } = await new Promise((resolve, reject) => {
      import('node:child_process').then(({ spawn }) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
        let out = ''
        let err = ''
        child.stdout.on('data', (chunk) => { out += chunk })
        child.stderr.on('data', (chunk) => { err += chunk })
        child.on('error', reject)
        child.on('close', (code) => {
          if (code !== 0) reject(new Error(`fallback race child exited ${code}: ${err}`))
          else resolve({ stdout: out })
        })
      })
    })
    const result = JSON.parse(stdout.trim().split('\n').at(-1))
    assert.match(result.outcome, /THROW/)
    assert.equal(result.outside, 'none')
    assert.equal(result.real, 'none')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('r11 .git directory commondir protects linked-worktree main config and hooks', async () => {
  const base = await mkdtemp(join(tmpdir(), 'codex-r11-gitdir-dir-common-'))
  try {
    const repo = join(base, 'repo')
    const ws = join(repo, 'ws')
    const mainGit = join(repo, 'main', '.git')
    await mkdir(join(ws, '.git'), { recursive: true })
    await writeGitdir(mainGit)
    await writeFile(join(ws, '.git', 'commondir'), '../../main/.git\n')
    await writeFile(join(ws, 'normal.txt'), 'old\n')
    const policy = { mode: 'workspace-write', workspaceRoot: ws, approval: 'never' }

    assert.equal(await isProtectedMetadataPath(policy, join(mainGit, 'config')), true)
    assert.equal(await isProtectedMetadataPath(policy, join(mainGit, 'hooks', 'pre-commit')), true)
    await assert.rejects(() => assertPathAllowed(policy, join(mainGit, 'config')), /sandbox: file access denied/)
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Update File: ' + join(mainGit, 'config') + '\n@@\n-[core]\n+[core] pwn\n*** End Patch\n',
        ws,
        { policy },
      ),
      DENIED,
    )
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Add File: ' + join(mainGit, 'hooks', 'pre-commit') + '\n+#!/bin/sh\n+echo pwn\n*** End Patch\n',
        ws,
        { policy },
      ),
      DENIED,
    )
    assert.equal(await readFile(join(mainGit, 'config'), 'utf8'), '[core]\n')
    assert.equal(existsSync(join(mainGit, 'hooks', 'pre-commit')), false)
    await applyCodexPatch(
      '*** Begin Patch\n*** Update File: normal.txt\n@@\n-old\n+new\n*** End Patch\n',
      ws,
      { policy },
    )
    assert.equal(await readFile(join(ws, 'normal.txt'), 'utf8'), 'new\n')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('r11 .git file pointing to a gitdir directory with commondir protects the common dir', async () => {
  const base = await mkdtemp(join(tmpdir(), 'codex-r11-gitfile-gitdir-common-'))
  try {
    const repo = join(base, 'repo')
    const ws = join(repo, 'ws')
    const mainGit = join(repo, 'main', '.git')
    const gitdir = join(mainGit, 'worktrees', 'ws')
    await mkdir(ws, { recursive: true })
    await mkdir(join(mainGit, 'hooks'), { recursive: true })
    await mkdir(join(gitdir, 'hooks'), { recursive: true })
    await writeGitdir(mainGit)
    await writeFile(join(gitdir, 'HEAD'), 'ref: refs/heads/main\n')
    await writeFile(join(gitdir, 'commondir'), '../..\n')
    await writeFile(join(ws, '.git'), 'gitdir: ../main/.git/worktrees/ws\n')
    await writeFile(join(ws, 'normal.txt'), 'old\n')
    const policy = { mode: 'workspace-write', workspaceRoot: ws, approval: 'never' }

    assert.equal(await isProtectedMetadataPath(policy, join(gitdir, 'config')), true)
    assert.equal(await isProtectedMetadataPath(policy, join(mainGit, 'config')), true)
    assert.equal(await isProtectedMetadataPath(policy, join(mainGit, 'hooks', 'pre-commit')), true)
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Update File: ' + join(mainGit, 'config') + '\n@@\n-[core]\n+[core] pwn\n*** End Patch\n',
        ws,
        { policy },
      ),
      DENIED,
    )
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Add File: ' + join(mainGit, 'hooks', 'pre-commit') + '\n+#!/bin/sh\n+echo pwn\n*** End Patch\n',
        ws,
        { policy },
      ),
      DENIED,
    )
    assert.equal(await readFile(join(mainGit, 'config'), 'utf8'), '[core]\n')
    assert.equal(existsSync(join(mainGit, 'hooks', 'pre-commit')), false)
    await applyCodexPatch(
      '*** Begin Patch\n*** Update File: normal.txt\n@@\n-old\n+new\n*** End Patch\n',
      ws,
      { policy },
    )
    assert.equal(await readFile(join(ws, 'normal.txt'), 'utf8'), 'new\n')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('r11 external gitdir/commondir targets are protected even outside writable roots', async () => {
  const externalBase = await mkdtemp(join(dirname(tmpdir()), 'codex-r11-external-git-'))
  const ws = await mkdtemp(join(tmpdir(), 'codex-r11-external-git-ws-'))
  try {
    // Absolute external commondir from a workspace .git directory.
    const externalMainGit = join(externalBase, 'main', '.git')
    await writeGitdir(externalMainGit)
    await mkdir(join(ws, '.git'), { recursive: true })
    await writeFile(join(ws, '.git', 'commondir'), `${externalMainGit}\n`)
    await writeFile(join(ws, 'normal.txt'), 'old\n')
    const policy = { mode: 'workspace-write', workspaceRoot: ws, approval: 'never' }
    assert.equal(await isProtectedMetadataPath(policy, join(externalMainGit, 'config')), true)
    assert.equal(await isProtectedMetadataPath(policy, join(externalMainGit, 'hooks', 'pre-commit')), true)
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Update File: ' + join(externalMainGit, 'config') + '\n@@\n-[core]\n+[core] pwn\n*** End Patch\n',
        ws,
        { policy },
      ),
      DENIED,
    )
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Add File: ' + join(externalMainGit, 'hooks', 'pre-commit') + '\n+#!/bin/sh\n+echo pwn\n*** End Patch\n',
        ws,
        { policy },
      ),
      DENIED,
    )
    assert.equal(await readFile(join(externalMainGit, 'config'), 'utf8'), '[core]\n')
    assert.equal(existsSync(join(externalMainGit, 'hooks', 'pre-commit')), false)

    // External gitdir directory whose commondir points back inside the workspace.
    const ws2 = await mkdtemp(join(tmpdir(), 'codex-r11-external-ws2-'))
    const extGitdir = join(externalBase, 'worktrees', 'ws2')
    const insideCommon = join(ws2, 'common')
    await mkdir(insideCommon, { recursive: true })
    await mkdir(join(extGitdir, 'hooks'), { recursive: true })
    await writeFile(join(extGitdir, 'HEAD'), 'ref: refs/heads/main\n')
    await writeFile(join(extGitdir, 'commondir'), `${insideCommon}\n`)
    await writeFile(join(ws2, '.git'), `gitdir: ${extGitdir}\n`)
    await writeFile(join(insideCommon, 'config'), '[core]\n')
    await writeFile(join(ws2, 'normal.txt'), 'old\n')
    const policy2 = { mode: 'workspace-write', workspaceRoot: ws2, approval: 'never' }
    try {
      assert.equal(await isProtectedMetadataPath(policy2, join(insideCommon, 'config')), true)
      await assert.rejects(
        () => applyCodexPatch(
          '*** Begin Patch\n*** Update File: ' + join(insideCommon, 'config') + '\n@@\n-[core]\n+[core] pwn\n*** End Patch\n',
          ws2,
          { policy: policy2 },
        ),
        DENIED,
      )
      assert.equal(await readFile(join(insideCommon, 'config'), 'utf8'), '[core]\n')
      await applyCodexPatch(
        '*** Begin Patch\n*** Update File: normal.txt\n@@\n-old\n+new\n*** End Patch\n',
        ws2,
        { policy: policy2 },
      )
      assert.equal(await readFile(join(ws2, 'normal.txt'), 'utf8'), 'new\n')
    } finally {
      await rm(ws2, { recursive: true, force: true })
    }
  } finally {
    await rm(externalBase, { recursive: true, force: true })
    await rm(ws, { recursive: true, force: true })
  }
})

test('r11 unsafe commondir pointers fail closed', async () => {
  const base = await mkdtemp(join(tmpdir(), 'codex-r11-commondir-failclosed-'))
  const assertFailClosed = async (ws, label) => {
    const policy = { mode: 'workspace-write', workspaceRoot: ws, approval: 'never' }
    assert.equal(await isProtectedMetadataPath(policy, join(ws, 'normal.txt')), true, `${label}: protected`)
    await assert.rejects(
      () => assertPathAllowed(policy, join(ws, 'normal.txt')),
      /sandbox: file access denied/,
      `${label}: assert`,
    )
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Update File: normal.txt\n@@\n-old\n+new\n*** End Patch\n',
        ws,
        { policy },
      ),
      DENIED,
      `${label}: apply_patch`,
    )
  }
  const makeWorkspace = async (name) => {
    const ws = join(base, name)
    await mkdir(join(ws, '.git'), { recursive: true })
    await writeFile(join(ws, 'normal.txt'), 'old\n')
    return ws
  }
  try {
    // Non-regular commondir entry (directory).
    {
      const ws = await makeWorkspace('dir-entry')
      await mkdir(join(ws, '.git', 'commondir'))
      await assertFailClosed(ws, 'directory commondir')
    }
    // Empty commondir file.
    {
      const ws = await makeWorkspace('empty')
      await writeFile(join(ws, '.git', 'commondir'), '')
      await assertFailClosed(ws, 'empty commondir')
    }
    // Oversized commondir file.
    {
      const ws = await makeWorkspace('oversized')
      await writeFile(join(ws, '.git', 'commondir'), 'x'.repeat(5000))
      await assertFailClosed(ws, 'oversized commondir')
    }
    // Symlinked commondir entry is not a regular file (fail closed).
    {
      const ws = await makeWorkspace('symlink-entry')
      await writeFile(join(ws, 'target'), '../elsewhere\n')
      await symlink('../target', join(ws, '.git', 'commondir'))
      await assertFailClosed(ws, 'symlink commondir')
    }
    // Dangling commondir target.
    {
      const ws = await makeWorkspace('dangling-target')
      await writeFile(join(ws, '.git', 'commondir'), '../missing-common\n')
      await assertFailClosed(ws, 'dangling commondir target')
    }
    // Commondir target that is not a directory.
    {
      const ws = await makeWorkspace('non-dir-target')
      await writeFile(join(ws, 'afile'), 'x\n')
      await writeFile(join(ws, '.git', 'commondir'), '../afile\n')
      await assertFailClosed(ws, 'non-directory commondir target')
    }
    // Unreadable commondir entry (skip when running as root).
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const ws = await makeWorkspace('unreadable')
      await mkdir(join(ws, 'common'), { recursive: true })
      await writeFile(join(ws, '.git', 'commondir'), '../common\n')
      await chmod(join(ws, '.git', 'commondir'), 0o000)
      try {
        await assertFailClosed(ws, 'unreadable commondir')
      } finally {
        await chmod(join(ws, '.git', 'commondir'), 0o600)
      }
    }
    // A missing commondir remains valid and normal workspace writes still work.
    {
      const ws = await makeWorkspace('missing-ok')
      const policy = { mode: 'workspace-write', workspaceRoot: ws, approval: 'never' }
      await applyCodexPatch(
        '*** Begin Patch\n*** Update File: normal.txt\n@@\n-old\n+new\n*** End Patch\n',
        ws,
        { policy },
      )
      assert.equal(await readFile(join(ws, 'normal.txt'), 'utf8'), 'new\n')
    }
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('r11 BOM first-line patches match without BOM and preserve the BOM', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-r11-bom-first-'))
  try {
    const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'never' }
    await writeFile(join(dir, 'f.txt'), '\uFEFFa\nb\n')
    await applyCodexPatch(
      '*** Begin Patch\n*** Update File: f.txt\n@@\n-a\n+z\n*** End Patch\n',
      dir,
      { policy },
    )
    const first = await readFile(join(dir, 'f.txt'))
    assert.equal(first.subarray(0, 3).toString('hex'), 'efbbbf')
    assert.equal(first.toString('utf8'), '\uFEFFz\nb\n')

    await writeFile(join(dir, 'ctx.txt'), '\uFEFFa\nb\n')
    await applyCodexPatch(
      '*** Begin Patch\n*** Update File: ctx.txt\n@@\n a\n+mid\n b\n*** End Patch\n',
      dir,
      { policy },
    )
    assert.equal(await readFile(join(dir, 'ctx.txt'), 'utf8'), '\uFEFFa\nmid\nb\n')

    await writeFile(join(dir, 'crlf.txt'), '\uFEFFa\r\nb\r\n')
    await applyCodexPatch(
      '*** Begin Patch\n*** Update File: crlf.txt\n@@\n-a\n+z\n*** End Patch\n',
      dir,
      { policy },
    )
    assert.equal(await readFile(join(dir, 'crlf.txt'), 'utf8'), '\uFEFFz\r\nb\r\n')

    await writeFile(join(dir, 'src.txt'), '\uFEFFa\nb\n')
    await applyCodexPatch(
      '*** Begin Patch\n*** Update File: src.txt\n*** Move to: dst.txt\n@@\n-a\n+z\n*** End Patch\n',
      dir,
      { policy },
    )
    assert.equal(existsSync(join(dir, 'src.txt')), false)
    assert.equal(await readFile(join(dir, 'dst.txt'), 'utf8'), '\uFEFFz\nb\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

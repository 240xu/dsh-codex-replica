import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { link, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { applyCodexPatch } from '../src/apply-patch.js'
import { assertPathAllowed, isProtectedMetadataPath } from '../src/policy.js'
import { registerTools } from '../src/tools.js'

const DENIED = /\[sandbox: file access denied under workspace-write mode\]/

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

test('r8 apply_patch rejects hardlinks to protected metadata without touching it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-r8-hardlink-'))
  try {
    await mkdir(join(dir, '.git'), { recursive: true })
    await writeFile(join(dir, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n')
    await link(join(dir, '.git', 'config'), join(dir, 'alias.txt'))
    const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'never' }

    assert.equal(await isProtectedMetadataPath(policy, join(dir, 'alias.txt')), true)
    await assert.rejects(() => assertPathAllowed(policy, join(dir, 'alias.txt')), DENIED)
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Update File: alias.txt\n@@\n-[core]\n+[core] pwned\n*** End Patch\n',
        dir,
        { policy },
      ),
      /apply_patch verification failed: .*sandbox: file access denied under workspace-write mode/,
    )
    assert.equal(
      await readFile(join(dir, '.git', 'config'), 'utf8'),
      '[core]\n\trepositoryformatversion = 0\n',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('r8 protected-metadata hardlink denial is not approval-retryable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-r8-approved-'))
  const approvalCalls = []
  const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'ask' }
  const approval = {
    effectivePolicy: () => 'ask',
    async request(request) {
      approvalCalls.push(request)
      return 'allowed-once'
    },
  }
  const { tools, dispose } = makeToolHarness({ cwd: dir, policy, approval })
  try {
    await mkdir(join(dir, '.git'), { recursive: true })
    await writeFile(join(dir, '.git', 'config'), '[core]\n')
    await link(join(dir, '.git', 'config'), join(dir, 'alias.txt'))
    const patch = '*** Begin Patch\n*** Update File: alias.txt\n@@\n-[core]\n+[core] pwned\n*** End Patch\n'
    await assert.rejects(
      () => tools.get('apply_patch').execute({ input: patch }, {
        agent: { id: 'r8', session: { id: 'r8-s' } },
        callId: 'call-r8-hardlink',
        signal: undefined,
      }),
      /patch rejected: writing outside of the project; rejected by user approval settings/,
    )
    assert.equal(approvalCalls.length, 0)
    assert.equal(await readFile(join(dir, '.git', 'config'), 'utf8'), '[core]\n')

    // Read-only mode must also reject the protected hardlink without asking.
    const roHarness = makeToolHarness({
      cwd: dir,
      policy: { ...policy, mode: 'read-only' },
      approval,
    })
    try {
      await assert.rejects(
        () => roHarness.tools.get('apply_patch').execute({ input: patch }, {
          agent: { id: 'r8', session: { id: 'r8-ro' } },
          callId: 'call-r8-ro',
          signal: undefined,
        }),
        /patch rejected: writing is blocked by read-only sandbox; rejected by user approval settings/,
      )
    } finally {
      roHarness.dispose()
    }
    assert.equal(approvalCalls.length, 0)
    assert.equal(await readFile(join(dir, '.git', 'config'), 'utf8'), '[core]\n')
  } finally {
    dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('r8 protected hardlink scan fails closed when the protected tree exceeds the scan budget', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-r8-budget-'))
  try {
    const agents = join(dir, '.agents')
    mkdirSync(agents, { recursive: true })
    const filler = join(agents, 'filler')
    writeFileSync(filler, 'x')
    for (let index = 0; index < 10050; index++) linkSync(filler, join(agents, `f${index}`))
    await writeFile(join(dir, 'a.txt'), 'a\n')
    await link(join(dir, 'a.txt'), join(dir, 'b.txt'))
    await writeFile(join(dir, 'normal.txt'), 'n\n')
    const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'never' }

    // A multiply-linked target cannot be proven safe once the scan hits its cap.
    await assert.rejects(() => assertPathAllowed(policy, join(dir, 'b.txt')), DENIED)
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Update File: b.txt\n@@\n-a\n+b\n*** End Patch\n',
        dir,
        { policy },
      ),
      /apply_patch verification failed: .*sandbox: file access denied under workspace-write mode/,
    )
    assert.equal(await readFile(join(dir, 'b.txt'), 'utf8'), 'a\n')
    assert.equal(await readFile(join(dir, 'a.txt'), 'utf8'), 'a\n')

    // Single-link files are unaffected by the inode scan.
    await applyCodexPatch(
      '*** Begin Patch\n*** Update File: normal.txt\n@@\n-n\n+N\n*** End Patch\n',
      dir,
      { policy },
    )
    assert.equal(await readFile(join(dir, 'normal.txt'), 'utf8'), 'N\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('r8 protected hardlink scan fails closed when protected metadata is unreadable', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-r8-unreadable-'))
  const metadata = join(dir, '.agents')
  try {
    await mkdir(metadata, { recursive: true })
    await writeFile(join(dir, 'a.txt'), 'a\n')
    await link(join(dir, 'a.txt'), join(dir, 'b.txt'))
    chmodSync(metadata, 0o000)
    const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'never' }
    await assert.rejects(() => assertPathAllowed(policy, join(dir, 'b.txt')), DENIED)
  } finally {
    chmodSync(metadata, 0o700)
    await rm(dir, { recursive: true, force: true })
  }
})

test('r8 .git gitfile gitdir pointer is protected like exec carveout metadata', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-r8-gitdir-'))
  try {
    await writeFile(join(dir, '.git'), 'gitdir: realgit\n')
    await mkdir(join(dir, 'realgit', 'hooks'), { recursive: true })
    await writeFile(join(dir, 'realgit', 'config'), '[core]\n')
    const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'never' }

    assert.equal(await isProtectedMetadataPath(policy, join(dir, 'realgit', 'config')), true)
    await assert.rejects(() => assertPathAllowed(policy, join(dir, 'realgit', 'config')), DENIED)
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Update File: realgit/config\n@@\n-[core]\n+[core] pwned\n*** End Patch\n',
        dir,
        { policy },
      ),
      /apply_patch verification failed: .*sandbox: file access denied under workspace-write mode/,
    )
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Add File: realgit/hooks/evil.sh\n+#!/bin/sh\n*** End Patch\n',
        dir,
        { policy },
      ),
      /apply_patch verification failed: .*sandbox: file access denied under workspace-write mode/,
    )
    assert.equal(await readFile(join(dir, 'realgit', 'config'), 'utf8'), '[core]\n')
    assert.equal(existsSync(join(dir, 'realgit', 'hooks', 'evil.sh')), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('r8 move onto the same directory entry through a symlinked directory keeps the file', async () => {
  for (const mode of ['workspace-write', 'danger-full-access']) {
    const dir = await mkdtemp(join(tmpdir(), 'codex-r8-move-alias-'))
    try {
      await mkdir(join(dir, 'real'))
      await symlink('real', join(dir, 'aliasdir'))
      await writeFile(join(dir, 'real', 'a.txt'), 'one\n')
      const policy = { mode, workspaceRoot: dir, approval: 'never' }
      const result = await applyCodexPatch(
        '*** Begin Patch\n*** Update File: real/a.txt\n*** Move to: aliasdir/a.txt\n@@\n-one\n+two\n*** End Patch\n',
        dir,
        { policy },
      )
      assert.equal(result, 'Success. Updated the following files:\nM aliasdir/a.txt')
      assert.equal(await readFile(join(dir, 'real', 'a.txt'), 'utf8'), 'two\n')
      assert.equal(await readFile(join(dir, 'aliasdir', 'a.txt'), 'utf8'), 'two\n')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

async function makeOutsideWritableRootDir() {
  const temp = tmpdir()
  const tempPrefix = temp.endsWith('/') ? temp : `${temp}/`
  for (const candidate of [dirname(temp), '/var/tmp']) {
    let dir
    try {
      dir = await mkdtemp(join(candidate, 'codex-r8-outside-'))
    } catch {
      continue
    }
    if (!dir.startsWith('/tmp/') && dir !== '/tmp' && !dir.startsWith(tempPrefix)) return dir
    await rm(dir, { recursive: true, force: true })
  }
  throw new Error('unable to create a temp dir outside the default writable roots')
}

test('r8 POSIX backslash path component is not treated as a directory separator', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-r8-backslash-'))
  const outside = await makeOutsideWritableRootDir()
  try {
    await symlink(outside, join(dir, 'a\\b'))
    const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'never' }

    await assert.rejects(() => assertPathAllowed(policy, join(dir, 'a\\b', 'pwn.txt')), DENIED)
    await assert.rejects(() => assertPathAllowed(policy, 'a\\b/pwn.txt'), DENIED)
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Add File: a\\b/pwn.txt\n+owned\n*** End Patch\n',
        dir,
        { policy },
      ),
      /apply_patch verification failed: .*sandbox: file access denied under workspace-write mode/,
    )
    assert.equal(existsSync(join(outside, 'pwn.txt')), false)
    assert.equal(existsSync(join(dir, 'a\\b', 'pwn.txt')), false)

    // A normal filename containing a literal backslash remains editable.
    await writeFile(join(dir, 'x\\y.txt'), 'old\n')
    await applyCodexPatch(
      '*** Begin Patch\n*** Update File: x\\y.txt\n@@\n-old\n+new\n*** End Patch\n',
      dir,
      { policy },
    )
    assert.equal(await readFile(join(dir, 'x\\y.txt'), 'utf8'), 'new\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('r8 UTF-8 BOM is preserved when a patch updates the file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-r8-bom-'))
  try {
    const file = join(dir, 'bom.txt')
    await writeFile(file, '\uFEFFa\nb\n', 'utf8')
    const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'never' }
    await applyCodexPatch(
      '*** Begin Patch\n*** Update File: bom.txt\n@@\n-b\n+c\n*** End Patch\n',
      dir,
      { policy },
    )
    const after = await readFile(file, 'utf8')
    assert.equal(after.charCodeAt(0), 0xFEFF)
    assert.equal(after, '\uFEFFa\nc\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('r8 hardlink update replaces the workspace entry without writing through to the external inode', async () => {
  const base = await mkdtemp(join(tmpdir(), 'codex-r8-hardlink-outside-'))
  const dir = join(base, 'ws')
  const outside = join(base, 'outside')
  try {
    await mkdir(dir, { recursive: true })
    await mkdir(outside, { recursive: true })
    const secret = join(outside, 'secret.txt')
    await writeFile(secret, 'outside-original\n')
    await link(secret, join(dir, 'alias.txt'))
    const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'never' }
    await applyCodexPatch(
      '*** Begin Patch\n*** Update File: alias.txt\n@@\n-outside-original\n+alias-updated\n*** End Patch\n',
      dir,
      { policy },
    )
    assert.equal(await readFile(secret, 'utf8'), 'outside-original\n')
    assert.equal(await readFile(join(dir, 'alias.txt'), 'utf8'), 'alias-updated\n')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('r8 normal patch operations, mode preservation and full-access symlink behavior', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-r8-normal-'))
  try {
    const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'never' }
    let result = await applyCodexPatch(
      '*** Begin Patch\n*** Add File: hello.txt\n+hello\n*** End Patch\n',
      dir,
      { policy },
    )
    assert.equal(result, 'Success. Updated the following files:\nA hello.txt')
    assert.equal(await readFile(join(dir, 'hello.txt'), 'utf8'), 'hello\n')

    await writeFile(join(dir, 'secret.txt'), 'old\n', { mode: 0o600 })
    result = await applyCodexPatch(
      '*** Begin Patch\n*** Update File: secret.txt\n@@\n-old\n+new\n*** Update File: hello.txt\n*** Move to: moved/hello.txt\n@@\n-hello\n+hi\n*** End Patch\n',
      dir,
      { policy },
    )
    assert.equal(result, 'Success. Updated the following files:\nM secret.txt\nM moved/hello.txt')
    assert.equal(await readFile(join(dir, 'secret.txt'), 'utf8'), 'new\n')
    assert.equal((await stat(join(dir, 'secret.txt'))).mode & 0o777, 0o600)
    assert.equal(await readFile(join(dir, 'moved', 'hello.txt'), 'utf8'), 'hi\n')
    assert.equal(existsSync(join(dir, 'hello.txt')), false)

    result = await applyCodexPatch(
      '*** Begin Patch\n*** Delete File: secret.txt\n*** End Patch\n',
      dir,
      { policy },
    )
    assert.equal(result, 'Success. Updated the following files:\nD secret.txt')
    assert.equal(existsSync(join(dir, 'secret.txt')), false)

    // Full access keeps the legacy writeFile semantics: a final symlink is followed.
    await writeFile(join(dir, 'real.txt'), 'one\n')
    await symlink('real.txt', join(dir, 'link.txt'))
    result = await applyCodexPatch(
      '*** Begin Patch\n*** Update File: link.txt\n@@\n-one\n+two\n*** End Patch\n',
      dir,
      { policy: { ...policy, mode: 'danger-full-access' } },
    )
    assert.equal(result, 'Success. Updated the following files:\nM link.txt')
    assert.equal(lstatSync(join(dir, 'link.txt')).isSymbolicLink(), true)
    assert.equal(await readFile(join(dir, 'real.txt'), 'utf8'), 'two\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

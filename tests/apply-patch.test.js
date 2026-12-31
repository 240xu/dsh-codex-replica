import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, mkdir, symlink, access, chmod, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyCodexPatch, formatApplyPatchExecOutput } from '../src/apply-patch.js'

test('apply_patch adds, updates and deletes files with Codex result text', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-patch-'))
  try {
    let result = await applyCodexPatch(
      '*** Begin Patch\n*** Add File: hello.txt\n+hello\n*** End Patch\n',
      dir,
    )
    assert.equal(result, 'Success. Updated the following files:\nA hello.txt')
    assert.equal(await readFile(join(dir, 'hello.txt'), 'utf8'), 'hello\n')

    result = await applyCodexPatch(
      '*** Begin Patch\n*** Update File: hello.txt\n@@\n-hello\n+hello world\n*** End Patch\n',
      dir,
    )
    assert.equal(result, 'Success. Updated the following files:\nM hello.txt')
    assert.equal(await readFile(join(dir, 'hello.txt'), 'utf8'), 'hello world\n')

    result = await applyCodexPatch(
      '*** Begin Patch\n*** Delete File: hello.txt\n*** End Patch\n',
      dir,
    )
    assert.equal(result, 'Success. Updated the following files:\nD hello.txt')
    await assert.rejects(() => readFile(join(dir, 'hello.txt'), 'utf8'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('apply_patch rejects a mismatched hunk before changing the file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-patch-'))
  try {
    await writeFile(join(dir, 'a.txt'), 'alpha\n', 'utf8')
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Update File: a.txt\n@@\n-beta\n+gamma\n*** End Patch\n',
        dir,
      ),
      /Failed to find expected lines/,
    )
    assert.equal(await readFile(join(dir, 'a.txt'), 'utf8'), 'alpha\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('apply_patch enforces the resolved sandbox policy on all touched paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-patch-'))
  const outside = '/etc'
  try {
    await writeFile(join(dir, 'a.txt'), 'alpha\n', 'utf8')
    const readOnly = { mode: 'read-only', workspaceRoot: dir, approval: 'never' }
    await assert.rejects(
      () => applyCodexPatch('*** Begin Patch\n*** Update File: a.txt\n@@\n-alpha\n+beta\n*** End Patch\n', dir, { policy: readOnly }),
      /apply_patch verification failed: .*sandbox: file access denied under read-only mode/,
    )
    assert.equal(await readFile(join(dir, 'a.txt'), 'utf8'), 'alpha\n')
    const workspace = { mode: 'workspace-write', workspaceRoot: dir, approval: 'never' }
    await assert.rejects(
      () => applyCodexPatch(`*** Begin Patch\n*** Add File: ${join(outside, 'evil.txt')}\n+x\n*** End Patch\n`, dir, { policy: workspace }),
      /apply_patch verification failed: .*sandbox: file access denied under workspace-write mode/,
    )
    await applyCodexPatch('*** Begin Patch\n*** Update File: a.txt\n@@\n-alpha\n+beta\n*** End Patch\n', dir, { policy: workspace })
    assert.equal(await readFile(join(dir, 'a.txt'), 'utf8'), 'beta\n')
    await assert.rejects(
      () => applyCodexPatch(`*** Begin Patch\n*** Update File: a.txt\n*** Move to: ${join(outside, 'moved.txt')}\n@@\n-beta\n+gamma\n*** End Patch\n`, dir, { policy: workspace }),
      /apply_patch verification failed: .*sandbox: file access denied under workspace-write mode/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('apply_patch reports Codex errors for empty patches, missing files and duplicate targets', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-patch-'))
  try {
    await writeFile(join(dir, 'a.txt'), 'alpha\n', 'utf8')
    await assert.rejects(
      () => applyCodexPatch('*** Begin Patch\n*** End Patch\n', dir),
      /apply_patch verification failed: No files were modified\./,
    )
    await assert.rejects(
      () => applyCodexPatch('*** Begin Patch\n*** Update File: missing.txt\n@@\n-a\n+b\n*** End Patch\n', dir),
      /apply_patch verification failed: Failed to read file to update .*missing\.txt: No such file or directory \(os error 2\)/,
    )
    const multi = await applyCodexPatch('*** Begin Patch\n*** Update File: a.txt\n@@\n-alpha\n+beta\n*** Update File: a.txt\n@@\n-beta\n+gamma\n*** End Patch\n', dir)
    assert.equal(multi, 'Success. Updated the following files:\nM a.txt\nM a.txt')
    assert.equal(await readFile(join(dir, 'a.txt'), 'utf8'), 'gamma\n')
    await writeFile(join(dir, 'a.txt'), 'alpha\n', 'utf8')
    await mkdir(join(dir, 'folder'))
    await assert.rejects(
      () => applyCodexPatch('*** Begin Patch\n*** Delete File: folder\n*** End Patch\n', dir),
      /apply_patch verification failed: Failed to read .*folder: path `.*folder` is not a file/,
    )
    await applyCodexPatch('*** Begin Patch\n*** Update File: a.txt\n@@\n-alpha\n+alpha2\n*** End Patch\n', dir)
    assert.match(await readFile(join(dir, 'a.txt'), 'utf8'), /alpha2/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('apply_patch overwrites Add File targets and accepts Environment ID headers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-patch-'))
  try {
    await writeFile(join(dir, 'hello.txt'), 'old\n', 'utf8')
    const result = await applyCodexPatch(
      '*** Begin Patch\n*** Environment ID: env-1\n*** Add File: hello.txt\n+new\n*** End Patch\n',
      dir,
    )
    assert.equal(result, 'Success. Updated the following files:\nA hello.txt')
    assert.equal(await readFile(join(dir, 'hello.txt'), 'utf8'), 'new\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('apply_patch preserves mixed line endings and reports unmatched lines with context', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-patch-'))
  try {
    await writeFile(join(dir, 'mixed.txt'), 'a\r\nb\nc\rd\r\n', 'utf8')
    await applyCodexPatch(
      '*** Begin Patch\n*** Update File: mixed.txt\n@@\n-b\n+B\n*** End Patch\n',
      dir,
    )
    assert.equal(await readFile(join(dir, 'mixed.txt'), 'utf8'), 'a\r\nB\nc\rd\r\n')
    await assert.rejects(
      () => applyCodexPatch('*** Begin Patch\n*** Update File: mixed.txt\n@@\n-nope\n+x\n*** End Patch\n', dir),
      /apply_patch verification failed: Failed to find expected lines in mixed\.txt:\nnope/,
    )
    assert.equal(await readFile(join(dir, 'mixed.txt'), 'utf8'), 'a\r\nB\nc\rd\r\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('apply_patch supports move operations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-patch-'))
  try {
    await mkdir(join(dir, 'nested'), { recursive: true })
    await writeFile(join(dir, 'a.txt'), 'one\n', 'utf8')
    const result = await applyCodexPatch(
      '*** Begin Patch\n*** Update File: a.txt\n*** Move to: nested/b.txt\n@@\n-one\n+two\n*** End Patch\n',
      dir,
    )
    assert.equal(result, 'Success. Updated the following files:\nM nested/b.txt')
    assert.equal(await readFile(join(dir, 'nested', 'b.txt'), 'utf8'), 'two\n')
    await assert.rejects(() => readFile(join(dir, 'a.txt'), 'utf8'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('apply_patch rejects moving a file onto itself without deleting it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-patch-'))
  try {
    await writeFile(join(dir, 'same.txt'), 'one\n', 'utf8')
    for (const target of ['same.txt', './same.txt']) {
      await assert.rejects(
        () => applyCodexPatch(
          `*** Begin Patch\n*** Update File: same.txt\n*** Move to: ${target}\n@@\n-one\n+two\n*** End Patch\n`,
          dir,
        ),
        /apply_patch verification failed: Move destination is the same as source path same\.txt/,
      )
      assert.equal(await readFile(join(dir, 'same.txt'), 'utf8'), 'one\n')
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('apply_patch rejects workspace-write through a dangling symlink to outside', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-patch-link-'))
  try {
    const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'never' }
    const target = '/etc/codex-patch-pwned'
    await symlink(target, join(dir, 'link.txt'))
    await assert.rejects(
      () => applyCodexPatch('*** Begin Patch\n*** Add File: link.txt\n+owned\n*** End Patch\n', dir, { policy }),
      /sandbox: file access denied under workspace-write mode/,
    )
    let exists = true
    try { await access(target) } catch { exists = false }
    assert.equal(exists, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('apply_patch rejects updating non-UTF-8 source files without corrupting bytes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-patch-bin-'))
  try {
    const original = Buffer.from([0x61, 0x0a, 0xff, 0xfe, 0x0a, 0x62, 0x0a])
    await writeFile(join(dir, 'bin.dat'), original)
    await assert.rejects(
      () => applyCodexPatch('*** Begin Patch\n*** Update File: bin.dat\n@@\n-b\n+B\n*** End Patch\n', dir),
      /Failed to read file to update .*bin\.dat: invalid UTF-8/,
    )
    assert.deepEqual(await readFile(join(dir, 'bin.dat')), original)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})


test('apply_patch success output uses Codex exec-style header and trailing newline', () => {
  assert.equal(
    formatApplyPatchExecOutput('Success. Updated the following files:\nA hello.txt', 120),
    'Exit code: 0\nWall time: 0.1 seconds\nOutput:\nSuccess. Updated the following files:\nA hello.txt\n',
  )
  assert.equal(
    formatApplyPatchExecOutput('Success. Updated the following files:\nA hello.txt\n', 0),
    'Exit code: 0\nWall time: 0 seconds\nOutput:\nSuccess. Updated the following files:\nA hello.txt\n',
  )
})


test('apply_patch matches Codex file read errors for delete/update edge cases', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-patch-errors-'))
  try {
    await writeFile(join(dir, 'a.txt'), 'alpha\n', 'utf8')
    await mkdir(join(dir, 'folder'))
    await writeFile(join(dir, 'secret.txt'), 'secret\n', 'utf8')
    await chmod(join(dir, 'secret.txt'), 0)
    const missing = join(dir, 'missing.txt')
    const folder = join(dir, 'folder')
    const parentFileChild = join(dir, 'a.txt', 'child')
    await assert.rejects(
      () => applyCodexPatch('*** Begin Patch\n*** Delete File: missing.txt\n*** End Patch\n', dir),
      { message: `apply_patch verification failed: Failed to read ${missing}: No such file or directory (os error 2)` },
    )
    await assert.rejects(
      () => applyCodexPatch('*** Begin Patch\n*** Delete File: folder\n*** End Patch\n', dir),
      { message: `apply_patch verification failed: Failed to read ${folder}: path \`${folder}\` is not a file` },
    )
    await assert.rejects(
      () => applyCodexPatch('*** Begin Patch\n*** Update File: folder\n@@\n-a\n+b\n*** End Patch\n', dir),
      { message: `apply_patch verification failed: Failed to read file to update ${folder}: path \`${folder}\` is not a file` },
    )
    await assert.rejects(
      () => applyCodexPatch('*** Begin Patch\n*** Update File: a.txt/child\n@@\n-a\n+b\n*** End Patch\n', dir),
      { message: `apply_patch verification failed: Failed to read file to update ${parentFileChild}: Not a directory (os error 20)` },
    )
    await assert.rejects(
      () => applyCodexPatch('*** Begin Patch\n*** Delete File: a.txt/child\n*** End Patch\n', dir),
      { message: `apply_patch verification failed: Failed to read ${parentFileChild}: Not a directory (os error 20)` },
    )
    if (process.getuid?.() !== 0) {
      const secret = join(dir, 'secret.txt')
      await assert.rejects(
        () => applyCodexPatch('*** Begin Patch\n*** Update File: secret.txt\n@@\n-secret\n+changed\n*** End Patch\n', dir),
        { message: `apply_patch verification failed: Failed to read file to update ${secret}: Permission denied (os error 13)` },
      )
      await assert.rejects(
        () => applyCodexPatch('*** Begin Patch\n*** Delete File: secret.txt\n*** End Patch\n', dir),
        { message: `apply_patch verification failed: Failed to read ${secret}: Permission denied (os error 13)` },
      )
    }
    await assert.rejects(
      () => applyCodexPatch('*** Begin Patch\n*** Add File: folder\n+x\n*** End Patch\n', dir),
      { message: `Failed to write file ${folder}` },
    )
    await assert.rejects(
      () => applyCodexPatch('*** Begin Patch\n*** Update File: a.txt\n*** Move to: folder\n@@\n-alpha\n+beta\n*** End Patch\n', dir),
      { message: `Failed to write file ${folder}` },
    )
    assert.equal(await readFile(join(dir, 'a.txt'), 'utf8'), 'alpha\n')
  } finally {
    await chmod(join(dir, 'secret.txt'), 0o600).catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})

test('apply_patch rejects protected metadata writes, moves and deletes canonically', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-patch-meta-'))
  try {
    await mkdir(join(dir, '.git', 'hooks'), { recursive: true })
    await mkdir(join(dir, '.agents'), { recursive: true })
    await mkdir(join(dir, '.codex'), { recursive: true })
    await mkdir(join(dir, '.aws'), { recursive: true })
    await mkdir(join(dir, '.GIT', 'hooks'), { recursive: true })
    await writeFile(join(dir, '.git', 'config'), '[core]\n', 'utf8')
    await writeFile(join(dir, 'a.txt'), 'alpha\n', 'utf8')
    await symlink('.git', join(dir, '.linkgit'))
    await symlink('.git/newfile', join(dir, '.dangling'))
    const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'never' }
    const denied = /apply_patch verification failed: .*sandbox: file access denied under workspace-write mode/
    const caseInsensitiveMetadata = process.platform === 'win32' || process.platform === 'darwin'
    await assert.rejects(
      () => applyCodexPatch('*** Begin Patch\n*** Add File: .git/hooks/evil.sh\n+#!/bin/sh\n+echo pwned\n*** End Patch\n', dir, { policy }),
      denied,
    )
    await assert.rejects(() => stat(join(dir, '.git', 'hooks', 'evil.sh')))
    await assert.rejects(
      () => applyCodexPatch('*** Begin Patch\n*** Update File: .git/config\n@@\n-[core]\n+[core] changed\n*** End Patch\n', dir, { policy }),
      denied,
    )
    assert.equal(await readFile(join(dir, '.git', 'config'), 'utf8'), '[core]\n')
    await assert.rejects(
      () => applyCodexPatch('*** Begin Patch\n*** Delete File: .git/config\n*** End Patch\n', dir, { policy }),
      denied,
    )
    await assert.equal(await readFile(join(dir, '.git', 'config'), 'utf8'), '[core]\n')
    await assert.rejects(
      () => applyCodexPatch('*** Begin Patch\n*** Update File: a.txt\n*** Move to: .git/moved.txt\n@@\n-alpha\n+beta\n*** End Patch\n', dir, { policy }),
      denied,
    )
    assert.equal(await readFile(join(dir, 'a.txt'), 'utf8'), 'alpha\n')
    await assert.rejects(() => stat(join(dir, '.git', 'moved.txt')))
    await assert.rejects(
      () => applyCodexPatch('*** Begin Patch\n*** Update File: .git/config\n*** Move to: moved.txt\n@@\n-[core]\n+[core] changed\n*** End Patch\n', dir, { policy }),
      denied,
    )
    assert.equal(await readFile(join(dir, '.git', 'config'), 'utf8'), '[core]\n')
    for (const [path, content] of [
      ['.agents/x', 'x'],
      ['.codex/config.toml', 'x'],
      ['.aws/credentials', 'x'],
      ...(caseInsensitiveMetadata ? [['.GIT/hooks/evil.sh', 'x']] : []),
      ['.linkgit/evil.sh', 'x'],
      ['.dangling', 'x'],
    ]) {
      await assert.rejects(
        () => applyCodexPatch(`*** Begin Patch\n*** Add File: ${path}\n+${content}\n*** End Patch\n`, dir, { policy }),
        denied,
        path,
      )
    }
    if (!caseInsensitiveMetadata) {
      // `.GIT` is an ordinary directory on case-sensitive platforms.
      await applyCodexPatch('*** Begin Patch\n*** Add File: .GIT/hooks/visible.sh\n+ok\n*** End Patch\n', dir, { policy })
      assert.equal(await readFile(join(dir, '.GIT', 'hooks', 'visible.sh'), 'utf8'), 'ok\n')
    }
    await applyCodexPatch('*** Begin Patch\n*** Add File: ok.txt\n+ok\n*** End Patch\n', dir, { policy })
    assert.equal(await readFile(join(dir, 'ok.txt'), 'utf8'), 'ok\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

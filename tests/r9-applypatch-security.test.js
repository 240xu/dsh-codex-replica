import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyCodexPatch } from '../src/apply-patch.js'
import { assertPathAllowed, isProtectedMetadataPath } from '../src/policy.js'
import { registerTools } from '../src/tools.js'

const DENIED = /\[sandbox: file access denied under workspace-write mode\]/
const PROTECTED_DENIED = /protected metadata policy|sandbox: file access denied under workspace-write mode/

async function makeOutsideDir() {
  const temp = tmpdir()
  const tempPrefix = temp.endsWith('/') ? temp : `${temp}/`
  for (const candidate of [dirname(temp), '/var/tmp']) {
    let dir
    try {
      dir = await mkdtemp(join(candidate, 'codex-r9-outside-'))
    } catch {
      continue
    }
    if (!dir.startsWith('/tmp/') && dir !== '/tmp' && !dir.startsWith(tempPrefix)) return dir
    await rm(dir, { recursive: true, force: true })
  }
  throw new Error('unable to create a temp dir outside the default writable roots')
}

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

test('r9 symlink entries in outside or protected parents are rejected for update/add/delete', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-r9-f1-ws-'))
  const outside = await makeOutsideDir()
  try {
    await writeFile(join(dir, 'notes.txt'), 'old\n')
    // Outside symlink entry whose target is inside the workspace.
    await symlink(join(dir, 'notes.txt'), join(outside, 'dotfile'))
    const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'never' }
    const outsidePath = join(outside, 'dotfile')
    await assert.rejects(
      () => applyCodexPatch(`*** Begin Patch\n*** Update File: ${outsidePath}\n@@\n-old\n+new\n*** End Patch\n`, dir, { policy }),
      DENIED,
    )
    assert.equal(lstatSync(outsidePath).isSymbolicLink(), true)
    assert.equal(await readFile(outsidePath, 'utf8'), 'old\n')
    assert.equal(await readFile(join(dir, 'notes.txt'), 'utf8'), 'old\n')

    // Outside dangling symlink entry pointing to a nonexistent workspace path.
    await symlink(join(dir, 'newfile.txt'), join(outside, 'newlink'))
    await assert.rejects(
      () => applyCodexPatch(`*** Begin Patch\n*** Add File: ${join(outside, 'newlink')}\n+pwned\n*** End Patch\n`, dir, { policy }),
      DENIED,
    )
    assert.equal(lstatSync(join(outside, 'newlink')).isSymbolicLink(), true)
    assert.equal(existsSync(join(dir, 'newfile.txt')), false)

    // Protected metadata symlink entries pointing into the workspace.
    await mkdir(join(dir, '.agents'), { recursive: true })
    await symlink('../notes.txt', join(dir, '.agents', 'link'))
    await assert.rejects(
      () => applyCodexPatch('*** Begin Patch\n*** Update File: .agents/link\n@@\n-old\n+new\n*** End Patch\n', dir, { policy }),
      DENIED,
    )
    await assert.rejects(
      () => applyCodexPatch('*** Begin Patch\n*** Delete File: .agents/link\n*** End Patch\n', dir, { policy }),
      DENIED,
    )
    assert.equal(lstatSync(join(dir, '.agents', 'link')).isSymbolicLink(), true)
    assert.equal(await readFile(join(dir, 'notes.txt'), 'utf8'), 'old\n')

    await mkdir(join(dir, '.git'), { recursive: true })
    await symlink('../notes.txt', join(dir, '.git', 'cfg-link'))
    await assert.rejects(
      () => applyCodexPatch('*** Begin Patch\n*** Update File: .git/cfg-link\n@@\n-old\n+new\n*** End Patch\n', dir, { policy }),
      DENIED,
    )
    assert.equal(lstatSync(join(dir, '.git', 'cfg-link')).isSymbolicLink(), true)
    assert.equal(await readFile(join(dir, 'notes.txt'), 'utf8'), 'old\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('r9 approval retry still rejects protected metadata after the approved path is swapped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-r9-f2-ws-'))
  const outside = await makeOutsideDir()
  try {
    await mkdir(join(dir, '.git'), { recursive: true })
    const config = '[core]\n'
    await writeFile(join(dir, '.git', 'config'), config)
    await writeFile(join(dir, 'x.txt'), config)
    await writeFile(join(outside, 'victim.txt'), config)
    const approvalCalls = []
    const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'ask' }
    const approval = {
      effectivePolicy: () => 'ask',
      async request(request) {
        approvalCalls.push(request)
        // A model-spawned process swaps the in-workspace path during approval latency.
        await unlink(join(dir, 'x.txt'))
        await symlink(join(dir, '.git', 'config'), join(dir, 'x.txt'))
        return 'allowed-once'
      },
    }
    const { tools, dispose } = makeToolHarness({ cwd: dir, policy, approval })
    try {
      await assert.rejects(
        () => tools.get('apply_patch').execute({
          input: `*** Begin Patch\n*** Update File: x.txt\n@@\n-[core]\n+[core] pwned\n*** Delete File: ${join(outside, 'victim.txt')}\n*** End Patch\n`,
        }, {
          agent: { id: 'r9', session: { id: 'r9-f2' } },
          callId: 'r9-f2-swap',
          signal: undefined,
        }),
        PROTECTED_DENIED,
      )
      assert.equal(approvalCalls.length, 1)
      assert.equal(await readFile(join(dir, '.git', 'config'), 'utf8'), config)
      assert.equal(lstatSync(join(outside, 'victim.txt')).isFile(), true)
      assert.equal(existsSync(join(dir, '.git', 'config')), true)
    } finally {
      dispose()
    }

    // A legitimate approved outside write still works and writes the new content.
    await writeFile(join(outside, 'legit.txt'), 'old\n')
    const calls = []
    const legitApproval = {
      effectivePolicy: () => 'ask',
      async request(request) { calls.push(request); return 'allowed-once' },
    }
    const { tools: legitTools, dispose: disposeLegit } = makeToolHarness({ cwd: dir, policy, approval: legitApproval })
    try {
      const result = await legitTools.get('apply_patch').execute({
        input: `*** Begin Patch\n*** Update File: ${join(outside, 'legit.txt')}\n@@\n-old\n+new\n*** End Patch\n`,
      }, {
        agent: { id: 'r9', session: { id: 'r9-f2-legit' } },
        callId: 'r9-f2-legit',
        signal: undefined,
      })
      assert.match(result, /Success\. Updated the following files/)
      assert.equal(calls.length, 1)
      assert.equal(await readFile(join(outside, 'legit.txt'), 'utf8'), 'new\n')
    } finally {
      disposeLegit()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('r9 .git gitdir pointer protects realgit metadata but gitdir "." does not protect the workspace', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-r9-gitdir-'))
  const dir2 = await mkdtemp(join(tmpdir(), 'codex-r9-gitdir-dot-'))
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
      DENIED,
    )
    await assert.rejects(
      () => applyCodexPatch(
        '*** Begin Patch\n*** Add File: realgit/hooks/evil.sh\n+#!/bin/sh\n*** End Patch\n',
        dir,
        { policy },
      ),
      DENIED,
    )
    assert.equal(await readFile(join(dir, 'realgit', 'config'), 'utf8'), '[core]\n')
    assert.equal(existsSync(join(dir, 'realgit', 'hooks', 'evil.sh')), false)

    await writeFile(join(dir2, '.git'), 'gitdir: .\n')
    await writeFile(join(dir2, 'normal.txt'), 'old\n')
    const dotPolicy = { mode: 'workspace-write', workspaceRoot: dir2, approval: 'never' }
    assert.equal(await isProtectedMetadataPath(dotPolicy, join(dir2, 'normal.txt')), false)
    await applyCodexPatch(
      '*** Begin Patch\n*** Update File: normal.txt\n@@\n-old\n+new\n*** End Patch\n',
      dir2,
      { policy: dotPolicy },
    )
    assert.equal(await readFile(join(dir2, 'normal.txt'), 'utf8'), 'new\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(dir2, { recursive: true, force: true })
  }
})

test('r9 non-Linux fallback keeps parent checks and normal confined writes', { skip: process.platform === 'win32' }, async () => {
  const insideBase = await mkdtemp(join(tmpdir(), 'codex-r9-f3-in-'))
  const outsideBase = await makeOutsideDir()
  try {
    const applyPath = fileURLToPath(new URL('../src/apply-patch.js', import.meta.url))
    const script = `
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
      const { mkdir, readFile, lstat, rm, symlink, writeFile } = await import('node:fs/promises')
      const { join } = await import('node:path')
      const { applyCodexPatch } = await import(${JSON.stringify(applyPath)} + '?darwin-fallback')
      const inside = process.argv[1]
      const outsideBase = process.argv[2]
      const ws = join(inside, 'ws')
      const outside = join(outsideBase, 'outside')
      await rm(ws, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
      await mkdir(ws, { recursive: true })
      await mkdir(outside, { recursive: true })
      const policy = { mode: 'workspace-write', workspaceRoot: ws, approval: 'never' }
      let r = await applyCodexPatch('*** Begin Patch\\n*** Add File: a.txt\\n+one\\n*** End Patch\\n', ws, { policy })
      if (!/A a\\.txt/.test(r)) throw new Error('add failed: ' + r)
      r = await applyCodexPatch('*** Begin Patch\\n*** Update File: a.txt\\n@@\\n-one\\n+two\\n*** End Patch\\n', ws, { policy })
      if (!/M a\\.txt/.test(r)) throw new Error('update failed: ' + r)
      if ((await readFile(join(ws, 'a.txt'), 'utf8')) !== 'two\\n') throw new Error('bad content')
      await writeFile(join(ws, 'notes.txt'), 'old\\n')
      await symlink(join(ws, 'notes.txt'), join(outside, 'dotfile'))
      let denied = false
      try {
        await applyCodexPatch('*** Begin Patch\\n*** Update File: ' + join(outside, 'dotfile') + '\\n@@\\n-old\\n+new\\n*** End Patch\\n', ws, { policy })
      } catch (e) { denied = /sandbox: file access denied under workspace-write mode/.test(e.message) }
      if (!denied) throw new Error('outside symlink update was not denied')
      if (!(await lstat(join(outside, 'dotfile'))).isSymbolicLink()) throw new Error('outside symlink replaced')
      if ((await readFile(join(ws, 'notes.txt'), 'utf8')) !== 'old\\n') throw new Error('workspace target changed')
      await symlink(join(ws, 'newfile.txt'), join(outside, 'newlink'))
      denied = false
      try {
        await applyCodexPatch('*** Begin Patch\\n*** Add File: ' + join(outside, 'newlink') + '\\n+pwn\\n*** End Patch\\n', ws, { policy })
      } catch (e) { denied = /sandbox: file access denied under workspace-write mode/.test(e.message) }
      if (!denied) throw new Error('outside dangling symlink add was not denied')
      if (!(await lstat(join(outside, 'newlink'))).isSymbolicLink()) throw new Error('outside dangling symlink replaced')
      console.log('fallback-ok')
    `
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script, insideBase, outsideBase], {
      encoding: 'utf8',
      env: { ...process.env },
    })
    assert.match(out, /fallback-ok/)
  } finally {
    await rm(insideBase, { recursive: true, force: true })
    await rm(outsideBase, { recursive: true, force: true })
  }
})

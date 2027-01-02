import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isProtectedMetadataPath, assertPathAllowed } from '../src/policy.js'

function makeBase(t) {
  const base = mkdtempSync(join(tmpdir(), 'r16-policy-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  return base
}

function makeRepoWorktree(base) {
  const ws = join(base, 'ws')
  const gd = join(ws, 'gd')
  mkdirSync(join(gd, 'hooks'), { recursive: true })
  writeFileSync(join(gd, 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(gd, 'config'), '[core]\n')
  return { ws, gd }
}

test('policy temp-root worktree gitdir pointing into workspace is protected (no symlink in workspace)', async (t) => {
  const base = makeBase(t)
  const { ws, gd } = makeRepoWorktree(base)
  const wt = join(base, 'wt')
  mkdirSync(wt, { recursive: true })
  writeFileSync(join(wt, '.git'), `gitdir: ${gd}\n`)
  const policy = { mode: 'workspace-write', workspaceRoot: ws, approval: 'never' }
  assert.equal(await isProtectedMetadataPath(policy, join(gd, 'config')), true)
  assert.equal(await isProtectedMetadataPath(policy, join(gd, 'HEAD')), true)
  await assert.rejects(() => assertPathAllowed(policy, join(gd, 'config')), /file access denied/)
})

test('policy temp-root worktree gitdir stays protected with workspace symlink to temp root', async (t) => {
  const base = makeBase(t)
  const { ws, gd } = makeRepoWorktree(base)
  const wt = join(base, 'wt')
  mkdirSync(wt, { recursive: true })
  writeFileSync(join(wt, '.git'), `gitdir: ${gd}\n`)
  symlinkSync(tmpdir(), join(ws, 'tmplink'))
  const policy = { mode: 'workspace-write', workspaceRoot: ws, approval: 'never' }
  assert.equal(await isProtectedMetadataPath(policy, join(gd, 'config')), true)
})

test('policy benign large external symlink target does not lock the whole workspace', async (t) => {
  const base = makeBase(t)
  const ws = join(base, 'ws')
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(ws, 'normal.txt'), 'ok\n')
  const big = join(base, 'big')
  mkdirSync(big, { recursive: true })
  for (let i = 0; i < 1030; i += 1) mkdirSync(join(big, `d${i}`))
  symlinkSync(big, join(ws, 'link'))
  const policy = { mode: 'workspace-write', workspaceRoot: ws, approval: 'never' }
  assert.equal(await isProtectedMetadataPath(policy, join(ws, 'normal.txt')), false)
  await assertPathAllowed(policy, join(ws, 'normal.txt'))
})

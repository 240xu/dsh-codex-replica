import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { applyCodexPatch } from '../src/apply-patch.js'
import {
  IMAGE_PROCESSING_PLACEHOLDER,
  inspectImageBytes,
  prepareImageDataUrl,
} from '../src/image-history.js'
import { assertPathAllowed, isProtectedMetadataPath } from '../src/policy.js'

const WORKSPACE_DENIED = /sandbox: file access denied under workspace-write mode/
const PATCH_DENIED = /apply_patch verification failed: .*sandbox: file access denied under workspace-write mode/

async function writeGitdir(dir) {
  await mkdir(join(dir, 'hooks'), { recursive: true })
  await writeFile(join(dir, 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(join(dir, 'config'), '[core]\n')
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value >>> 1) ^ (0xedb88320 & -(value & 1))
    }
    table[index] = value >>> 0
  }
  return table
})()

function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc = CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 'ascii')
  data.copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
  return out
}

function pngWithRaw({
  width,
  height,
  colorType = 6,
  bitDepth = 8,
  interlace = 0,
  raw,
}) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = bitDepth
  ihdr[9] = colorType
  ihdr[12] = interlace
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

test('r16 workspace-write denies symlinked nested repository gitdir metadata', async () => {
  const base = await mkdtemp(join(tmpdir(), 'codex-r16-policy-symlink-'))
  try {
    const ws = join(base, 'ws')
    const externalRepo = join(base, 'external-repo')
    const gitdir = join(ws, 'gd')
    await writeGitdir(gitdir)
    await mkdir(externalRepo, { recursive: true })
    await writeFile(join(externalRepo, '.git'), `gitdir: ${gitdir}\n`)
    await symlink('../external-repo', join(ws, 'alias'))
    await writeFile(join(ws, 'normal.txt'), 'ok\n')
    const policy = { mode: 'workspace-write', workspaceRoot: ws, approval: 'never' }

    assert.equal(await isProtectedMetadataPath(policy, join(gitdir, 'config')), true)
    await assert.rejects(() => assertPathAllowed(policy, join(gitdir, 'config')), WORKSPACE_DENIED)
    await assert.rejects(
      () => applyCodexPatch(
        [
          '*** Begin Patch',
          '*** Update File: gd/config',
          '@@',
          '-[core]',
          '+[core] pwn = true',
          '*** Add File: gd/hooks/pre-commit',
          '+#!/bin/sh',
          '+echo pwn',
          '*** End Patch',
        ].join('\n'),
        ws,
        { policy },
      ),
      PATCH_DENIED,
    )
    assert.equal(await readFile(join(gitdir, 'config'), 'utf8'), '[core]\n')
    await assert.rejects(() => readFile(join(gitdir, 'hooks', 'pre-commit'), 'utf8'), /ENOENT/)
    assert.equal(await isProtectedMetadataPath(policy, join(ws, 'normal.txt')), false)
    await assertPathAllowed(policy, join(ws, 'normal.txt'))
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('r16 symlinked nested git traversal handles relative gitdirs, cycles, and non-symlink controls', async () => {
  const base = await mkdtemp(join(tmpdir(), 'codex-r16-policy-relative-'))
  try {
    const ws = join(base, 'ws')
    const repo = join(base, 'repo')
    const gitdir = join(ws, 'gd')
    await writeGitdir(gitdir)
    await mkdir(repo, { recursive: true })
    // Relative gitdir pointers resolve against the physical directory
    // containing the `.git` file, not the lexical symlink path.
    await writeFile(join(repo, '.git'), 'gitdir: ../ws/gd\n')
    await symlink('../repo', join(ws, 'alias'))
    await symlink('.', join(ws, 'self-loop'))

    const plainGitdir = join(ws, 'plain-gd')
    await writeGitdir(plainGitdir)
    await mkdir(join(ws, 'plain-repo'), { recursive: true })
    await writeFile(join(ws, 'plain-repo', '.git'), 'gitdir: ../plain-gd\n')
    await writeFile(join(ws, 'normal.txt'), 'ok\n')
    const policy = { mode: 'workspace-write', workspaceRoot: ws, approval: 'never' }

    assert.equal(await isProtectedMetadataPath(policy, join(gitdir, 'config')), true)
    assert.equal(await isProtectedMetadataPath(policy, join(plainGitdir, 'config')), true)
    assert.equal(await isProtectedMetadataPath(policy, join(ws, 'normal.txt')), false)
    await assertPathAllowed(policy, join(ws, 'normal.txt'))
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('r16 temp-root sibling worktree symlinks still protect their gitdir', async () => {
  const ws = await mkdtemp('/tmp/codex-r16-policy-ws-')
  const gitdir = await mkdtemp('/tmp/codex-r16-policy-gd-')
  const outsideBase = await mkdtemp(join(tmpdir(), 'codex-r16-policy-outside-'))
  const linkPath = await mkdtemp('/tmp/codex-r16-policy-link-')
  try {
    await writeGitdir(gitdir)
    await writeFile(join(gitdir, 'config'), '[core]\n')
    const worktree = join(outsideBase, 'worktree')
    await mkdir(worktree, { recursive: true })
    await writeFile(join(worktree, '.git'), `gitdir: ${gitdir}\n`)
    await rm(linkPath, { recursive: true, force: true })
    await symlink(worktree, linkPath)
    const policy = { mode: 'workspace-write', workspaceRoot: ws, approval: 'never' }

    assert.equal(await isProtectedMetadataPath(policy, join(gitdir, 'config')), true)
    await assert.rejects(() => assertPathAllowed(policy, join(gitdir, 'config')), WORKSPACE_DENIED)
  } finally {
    await rm(ws, { recursive: true, force: true })
    await rm(gitdir, { recursive: true, force: true })
    await rm(outsideBase, { recursive: true, force: true })
    await rm(linkPath, { recursive: true, force: true })
  }
})

test('r16 inspectPng rejects over-limit dimensions before inflating', () => {
  const width = 100_000
  const height = 1
  const raw = Buffer.alloc((width * 4 + 1) * height)
  const bytes = pngWithRaw({ width, height, raw })
  assert.equal(inspectImageBytes(bytes), undefined)
  assert.deepEqual(
    prepareImageDataUrl(`data:image/png;base64,${bytes.toString('base64')}`, { resizeLimits: null }),
    { type: 'text', text: IMAGE_PROCESSING_PLACEHOLDER },
  )
})

test('r16 inspectPng bounds interlaced decompression and rejects compressed bombs', () => {
  // A 1x1 interlaced RGBA PNG should inflate to exactly one Adam7 scanline
  // (1 filter byte + 4 pixel bytes). A tiny deflate stream expanding to
  // megabytes must be rejected by the output bound instead of being inflated.
  const bomb = pngWithRaw({
    width: 1,
    height: 1,
    interlace: 1,
    raw: Buffer.alloc(8 * 1024 * 1024),
  })
  assert.ok(bomb.length < 32 * 1024, `bomb fixture should stay small (${bomb.length} bytes)`)
  assert.equal(inspectImageBytes(bomb), undefined)
  assert.deepEqual(
    prepareImageDataUrl(`data:image/png;base64,${bomb.toString('base64')}`, { resizeLimits: null }),
    { type: 'text', text: IMAGE_PROCESSING_PLACEHOLDER },
  )

  // A non-interlaced bomb with a small declared raw size is likewise bounded.
  const flatBomb = pngWithRaw({
    width: 4,
    height: 4,
    interlace: 0,
    raw: Buffer.alloc(4 * 1024 * 1024),
  })
  assert.ok(flatBomb.length < 16 * 1024, `flat bomb fixture should stay small (${flatBomb.length} bytes)`)
  assert.equal(inspectImageBytes(flatBomb), undefined)

  // Valid interlaced 2x2 RGBA data: Adam7 passes 1, 6, and 7 contribute
  // 5 + 5 + 9 = 19 raw bytes. This must still inspect successfully.
  const validInterlaced = pngWithRaw({
    width: 2,
    height: 2,
    interlace: 1,
    raw: Buffer.alloc(19),
  })
  assert.deepEqual(inspectImageBytes(validInterlaced), {
    format: 'png',
    mime: 'image/png',
    width: 2,
    height: 2,
  })
})

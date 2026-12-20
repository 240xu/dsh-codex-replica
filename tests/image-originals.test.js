import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  recallImageOriginal,
  recallImageRecord,
  rememberImageName,
  rememberImageOriginal,
  rememberImageUnprocessable,
} from '../src/image-originals.js'

function refFor(id) {
  return { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', bytes: 4, width: 1, height: 1, ...id }
}

function sidecarPath(attachmentId) {
  const name = createHash('sha256').update(String(attachmentId)).digest('hex')
  return join(process.env.DSH_HOME, 'cache', 'codex-replica-image-originals', `${name}.json`)
}

test('image sidecar retains raw client path alongside original bytes and media type', async () => {
  const ref = refFor({ attachmentId: `sha256:${'1'.repeat(64)}`, name: `a&"<b>.png` })
  rememberImageOriginal(ref, Buffer.from('png-bytes'), 'image/png', { name: '/tmp/absolute/a&"<b>.png' })
  const record = recallImageRecord(ref)
  assert.equal(record.mediaType, 'image/png')
  assert.equal(record.name, '/tmp/absolute/a&"<b>.png')
  assert.equal(record.data.toString(), 'png-bytes')
  assert.equal(record.unprocessable, undefined)
  const original = recallImageOriginal(ref)
  assert.equal(original.name, '/tmp/absolute/a&"<b>.png')
  assert.equal(original.data.toString(), 'png-bytes')
  const file = sidecarPath(ref.attachmentId)
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  const persisted = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(persisted.name, '/tmp/absolute/a&"<b>.png')
  assert.equal(persisted.mediaType, 'image/png')
  assert.equal(Buffer.from(persisted.data, 'base64').toString(), 'png-bytes')
})

test('name metadata merges without discarding remembered original bytes', async () => {
  const ref = refFor({ attachmentId: `sha256:${'2'.repeat(64)}` })
  rememberImageOriginal(ref, Buffer.from('original'), 'image/jpeg')
  rememberImageName(ref, './relative/photo.jpg')
  const record = recallImageRecord(ref)
  assert.equal(record.name, './relative/photo.jpg')
  assert.equal(record.mediaType, 'image/jpeg')
  assert.equal(record.data.toString(), 'original')
})

test('raw paths are kept per sanitized display name when identical bytes share an attachment id', () => {
  const attachmentId = `sha256:${'5'.repeat(64)}`
  const first = refFor({ attachmentId, name: 'red.png' })
  const second = refFor({ attachmentId, name: 'copy.png' })
  rememberImageOriginal(first, Buffer.from('same'), 'image/png', { name: '/tmp/a/red.png' })
  rememberImageOriginal(second, Buffer.from('same'), 'image/png', { name: '/tmp/b/copy.png' })
  assert.equal(recallImageRecord(first).name, '/tmp/a/red.png')
  assert.equal(recallImageRecord(second).name, '/tmp/b/copy.png')
  assert.equal(recallImageRecord({ ...first, name: 'unknown.png' }).name, '/tmp/b/copy.png')
})

test('ref identity fields separate same-bytes paths and distinct originals sharing an attachment id', async () => {
  const attachmentId = `sha256:${'6'.repeat(64)}`
  const first = {
    ...refFor({ attachmentId, name: 'red.png' }),
    codexClientPath: '/a/red.png',
    codexImageKey: `sha256:${'a1'.repeat(32)}`,
  }
  const second = {
    ...refFor({ attachmentId, name: 'red.png' }),
    codexClientPath: '/b/red.png',
    codexImageKey: `sha256:${'b2'.repeat(32)}`,
  }
  rememberImageOriginal(first, Buffer.from('first-original'), 'image/png', { name: '/a/red.png' })
  rememberImageOriginal(second, Buffer.from('second-original'), 'image/png', { name: '/b/red.png' })
  assert.equal(recallImageOriginal(first).data.toString(), 'first-original')
  assert.equal(recallImageOriginal(second).data.toString(), 'second-original')
  assert.equal(recallImageOriginal(first).name, '/a/red.png')
  assert.equal(recallImageOriginal(second).name, '/b/red.png')
  assert.equal(recallImageRecord(first).name, '/a/red.png')
  assert.equal(recallImageRecord(second).name, '/b/red.png')
  assert.equal((await stat(sidecarPath(first.codexImageKey))).mode & 0o777, 0o600)
  assert.equal((await stat(sidecarPath(second.codexImageKey))).mode & 0o777, 0o600)
})

test('recallImageRecord exposes the ref path when sidecar metadata is unavailable', () => {
  const ref = {
    ...refFor({ attachmentId: `sha256:${'7'.repeat(64)}`, name: 'red.png' }),
    codexClientPath: '/missing-sidecar/red.png',
    codexImageKey: `sha256:${'c3'.repeat(32)}`,
  }
  const record = recallImageRecord(ref)
  assert.equal(record.name, '/missing-sidecar/red.png')
  assert.equal(record.data, undefined)
  assert.equal(recallImageOriginal(ref), undefined)
})

test('unprocessable images keep a path marker and hide stale original bytes', () => {
  const ref = refFor({ attachmentId: `sha256:${'3'.repeat(64)}` })
  rememberImageOriginal(ref, Buffer.from('old'), 'image/png')
  rememberImageUnprocessable(ref, { name: 'broken.png' })
  const record = recallImageRecord(ref)
  assert.equal(record.unprocessable, true)
  assert.equal(record.name, 'broken.png')
  assert.equal(record.data, undefined)
  assert.equal(recallImageOriginal(ref), undefined)
})

test('sidecar metadata is readable from a fresh process', async () => {
  const ref = refFor({ attachmentId: `sha256:${'4'.repeat(64)}` })
  rememberImageOriginal(ref, Buffer.from('persisted'), 'image/webp', { name: 'sub/../raw.webp' })
  const moduleUrl = new URL('../src/image-originals.js', import.meta.url).href
  const script = `
    import { recallImageRecord } from ${JSON.stringify(moduleUrl)}
    const record = recallImageRecord(${JSON.stringify(ref)})
    process.stdout.write(JSON.stringify({
      name: record?.name,
      mediaType: record?.mediaType,
      data: record?.data?.toString(),
    }))
  `
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: process.env,
    encoding: 'utf8',
  })
  assert.deepEqual(JSON.parse(output), {
    name: 'sub/../raw.webp',
    mediaType: 'image/webp',
    data: 'persisted',
  })
})

import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (name) => readFile(new URL(`../${name}`, import.meta.url), 'utf8')

test('bundle metadata follows the DSH display and detail-document rules', async () => {
  const pkg = JSON.parse(await read('package.json'))
  assert.equal(pkg.name, '@local/dsh-codex-replica')
  assert.equal(pkg.engines.dsh, '^0.3.0-rc.3 || ^0.4.0-rc.1')
  assert.ok(pkg.exports['./client'])
  assert.ok(pkg.exports['./icon'])
  assert.ok(pkg.exports['./locale/*.json'])
  assert.ok(pkg.files.includes('client.js'))
  assert.ok(pkg.files.includes('docs'))
  for (const locale of ['en', 'zh']) {
    const meta = JSON.parse(await read(`locale/${locale}.json`)).meta
    assert.ok(meta.title.length > 0)
    assert.ok(meta.description.length > 0)
    assert.equal(meta.detail, undefined)
  }
  await assert.rejects(stat(new URL('../docs/DETAIL.md', import.meta.url)))
})

test('bundle icon is a square PNG mascot icon and is packed for publication', async () => {
  const pkg = JSON.parse(await read('package.json'))
  assert.equal(pkg.icon, './icon.png')
  assert.equal(pkg.exports['./icon'], './icon.png')
  assert.ok(pkg.files.includes('icon.png'))
  const png = await readFile(new URL('../icon.png', import.meta.url))
  assert.ok(png.length > 1024 && png.length <= 512 * 1024)
  assert.equal(png.subarray(1, 4).toString('ascii'), 'PNG')
  assert.equal(png.readUInt32BE(16), 256)
  assert.equal(png.readUInt32BE(20), 256)
})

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
  assert.equal(pkg.engines.dsh, '^0.3.0-rc.3 || ^0.4.0-rc.1 || ^0.4.1-alpha.2')
  assert.ok(pkg.exports['./client'])
  assert.ok(pkg.exports['./icon'])
  assert.ok(pkg.exports['./locale/*.json'])
  assert.equal(pkg.exports['./provider/icon'], './icon-provider.png')
  assert.equal(pkg.exports['./provider/locale/*.json'], './locale/provider/*.json')
  assert.equal(pkg.exports['./preset'], './src/preset-entry.js')
  assert.equal(pkg.exports['./preset/icon'], './icon-preset.png')
  assert.equal(pkg.exports['./preset/locale/*.json'], './locale/preset/*.json')
  assert.ok(pkg.files.includes('client.js'))
  assert.ok(pkg.files.includes('docs'))
  assert.ok(pkg.files.includes('icon-provider.png'))
  assert.ok(pkg.files.includes('icon-preset.png'))
  for (const locale of ['en', 'zh']) {
    const meta = JSON.parse(await read(`locale/${locale}.json`)).meta
    assert.ok(meta.title.length > 0)
    assert.ok(meta.description.length > 0)
    assert.equal(meta.detail, undefined)
  }
  await assert.rejects(stat(new URL('../docs/DETAIL.md', import.meta.url)))

  const patch = await read('cordis.patch.yml')
  assert.match(patch, /- id: preset-codex\n\s+name: '@local\/dsh-codex-replica\/preset'/)
  for (const component of ['provider', 'preset']) {
    for (const locale of ['en', 'zh']) {
      const meta = JSON.parse(await read(`locale/${component}/${locale}.json`)).meta
      assert.ok(meta.title.length > 0)
      assert.ok(meta.description.length > 0)
    }
  }
})

test('bundle icon and per-component icons are square PNGs packed for publication', async () => {
  const pkg = JSON.parse(await read('package.json'))
  assert.equal(pkg.icon, './icon.png')
  assert.equal(pkg.exports['./icon'], './icon.png')
  assert.ok(pkg.files.includes('icon.png'))
  assert.ok(pkg.files.includes('icon-provider.png'))
  assert.ok(pkg.files.includes('icon-preset.png'))
  for (const name of ['icon.png', 'icon-provider.png', 'icon-preset.png']) {
    const png = await readFile(new URL(`../${name}`, import.meta.url))
    assert.ok(png.length > 1024 && png.length <= 256 * 1024, `${name} must fit DSH's 256 KiB icon limit`)
    assert.equal(png.subarray(1, 4).toString('ascii'), 'PNG', `${name} must be a PNG`)
    assert.equal(png.readUInt32BE(16), 256, `${name} width`)
    assert.equal(png.readUInt32BE(20), 256, `${name} height`)
  }
})

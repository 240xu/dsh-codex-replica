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
  assert.equal(pkg.engines.dsh, '^0.3.0-rc.3')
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

test('bundle icon is a self-contained 36x36 SVG without a tile or text', async () => {
  const svg = await read('icon.svg')
  assert.ok(svg.length <= 256 * 1024)
  assert.match(svg, /viewBox="0 0 36 36"/)
  assert.match(svg, /width="36"/)
  assert.match(svg, /height="36"/)
  for (const forbidden of ['<style', '<text', '<script', '<image', '<foreignObject', '<rect']) {
    assert.equal(svg.includes(forbidden), false, `icon must not contain ${forbidden}`)
  }
})

import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = new URL('..', import.meta.url)
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

test('dsh.client.inject lists only real installed client package rows', () => {
  const inject = pkg.dsh?.client?.inject
  assert.ok(Array.isArray(inject), 'dsh.client.inject must be an array')
  assert.equal(inject.includes('@deepseek-ai/dsh-client-runtime'), false, 'stale nonexistent @deepseek-ai/dsh-client-runtime must not be listed')
  assert.ok(inject.includes('@deepseek-ai/dsh-client-locale'), 'locale service provider must be listed')
  assert.ok(inject.includes('@deepseek-ai/dsh-client-ui-settings'), 'settings slot/service provider must be listed')
  const dshRoot = '/opt/node24.22.3/lib/node_modules/@deepseek-ai/dsh/node_modules'
  if (existsSync(dshRoot)) {
    for (const name of inject) {
      assert.ok(existsSync(join(dshRoot, name, 'package.json')), `dsh.client.inject target must exist in DSH 0.4.1-alpha.2: ${name}`)
    }
  }
})

test('README host verification and subscription version notes stay current', () => {
  for (const file of ['README.md', 'README.en.md']) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
    assert.match(text, /0\.4\.0-rc\.1/, `${file} should mention verified 0.4.0-rc.1`)
    assert.doesNotMatch(text, /dsh-codex-subscription@3\.6\.5/, `${file} install example must not pin 3.6.5`)
    assert.match(text, /dsh-codex-subscription@3\.7\.4/, `${file} should reference current 3.7.4`)
  }
})

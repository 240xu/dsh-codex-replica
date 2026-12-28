import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { hostAttributionUserAgent, mergeUserAgentAttribution } from '../src/host-attribution.js'

test('host attribution resolves the dsh-llm attribution header from a host anchor', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'host-attribution-'))
  try {
    const pkg = join(dir, 'node_modules', '@deepseek-ai', 'dsh-llm')
    await mkdir(join(pkg, 'lib'), { recursive: true })
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-llm', version: '9.9.9', main: 'lib/index.js' }))
    await writeFile(join(pkg, 'lib', 'index.js'), "exports.attributionHeaders = () => ({ 'user-agent': 'deepseek-harness/9.9.9 (+https://example.test)' });\n")
    const anchor = join(dir, 'host-bin.js')
    await writeFile(anchor, '')
    assert.equal(
      hostAttributionUserAgent({ anchor }),
      'deepseek-harness/9.9.9 (+https://example.test)',
    )
    const empty = await mkdtemp(join(tmpdir(), 'host-attribution-empty-'))
    try {
      assert.equal(hostAttributionUserAgent({ anchor: join(empty, 'bin.js') }), undefined)
      assert.equal(hostAttributionUserAgent({ anchor: '' }), undefined)
    } finally {
      await rm(empty, { recursive: true, force: true })
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('mergeUserAgentAttribution preserves the Codex product token and avoids duplicate attribution', () => {
  const codex = 'codex_exec/0.179.0 (codex_exec; 0.179.0)'
  const attribution = 'deepseek-harness/0.4.0-rc.1 (+https://github.com/deepseek-ai/deepseek-harness)'
  assert.equal(mergeUserAgentAttribution(codex, attribution), `${codex} ${attribution}`)
  assert.equal(mergeUserAgentAttribution(codex, undefined), codex)
  assert.equal(mergeUserAgentAttribution(undefined, attribution), attribution)
  assert.equal(mergeUserAgentAttribution(`${codex} ${attribution}`, attribution), `${codex} ${attribution}`)
})

// DSH 0.4.1-alpha.2 compatibility guards.
// Cordis 4.3.1+ treats function-plugin return values as effects; a thenable
// resolving to a plain object fails the plugin fiber with Invalid effect.
import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const root = new URL('..', import.meta.url)
const indexUrl = new URL('../index.js', import.meta.url)

function findHostDir() {
  const candidates = [
    process.env.DSH_INSTALL_DIR,
    '/var/tmp/dsh-0410/rt-npm/node_modules/@deepseek-ai/dsh',
    '/var/tmp/dsh-0402/rt-npm/node_modules/@deepseek-ai/dsh',
    '/var/tmp/dsh-0400/rt-npm/node_modules/@deepseek-ai/dsh',
    '/usr/local/lib/node_modules/@deepseek-ai/dsh',
  ].filter((value) => typeof value === 'string' && value.length > 0)
  return candidates.find((dir) => existsSync(join(dir, 'package.json')))
}

function resolveCordis(hostDir) {
  if (hostDir === undefined) return undefined
  try {
    const hostRequire = createRequire(join(hostDir, 'package.json'))
    return hostRequire.resolve('@deepseek-ai/cordis')
  } catch {
    return undefined
  }
}

test('package declares DSH 0.4.1-alpha.2 support alongside 0.3/0.4.0', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.match(pkg.engines.dsh, /\^0\.4\.1-alpha\.2/)
  assert.match(pkg.engines.dsh, /\^0\.3\.0-rc\.3/)
  assert.match(pkg.engines.dsh, /\^0\.4\.0-rc\.1/)
})

test('plugin main apply() stays ACTIVE under Cordis 4.3.1+ (no Promise<object> effect)', async (t) => {
  const hostDir = findHostDir()
  const cordisEntry = resolveCordis(hostDir)
  if (hostDir === undefined || cordisEntry === undefined) {
    t.skip('no installed DSH Cordis host found')
    return
  }
  const { Context } = await import(pathToFileURL(cordisEntry).href)
  const previousInstallDir = process.env.DSH_INSTALL_DIR
  process.env.DSH_INSTALL_DIR = hostDir
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const rootCtx = new Context()
  try {
    rootCtx.plugin({
      name: 'r13-stubs',
      apply(ctx) {
        ctx.provide('tools', {
          setRoot() { return () => {} },
          register() { return () => {} },
          getAll() { return [] },
          get() {},
        })
        ctx.provide('workingDirectory', { ensure: async () => '/tmp' })
        ctx.provide('commands', { register() { return () => {} } })
      },
    })
    await sleep(50)
    const plugin = await import(indexUrl.href)
    const fiber = rootCtx.plugin({ name: plugin.name, inject: plugin.inject, apply: plugin.apply })
    await sleep(300)
    const snapshot = fiber.snapshot
    const state = snapshot?.state ?? fiber.state
    assert.notEqual(state, 3, `main plugin fiber FAILED: ${String(snapshot?.reason?.message ?? snapshot?.reason ?? '')}`)
    assert.equal(state, 2, 'main plugin fiber should be ACTIVE')
    if (snapshot !== undefined) assert.equal(snapshot.reason, undefined)
  } finally {
    if (previousInstallDir === undefined) delete process.env.DSH_INSTALL_DIR
    else process.env.DSH_INSTALL_DIR = previousInstallDir
    try { await rootCtx.dispose?.() } catch {}
  }
})

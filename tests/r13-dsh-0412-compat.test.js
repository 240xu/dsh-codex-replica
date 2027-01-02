// DSH 0.4.1-alpha.2 compatibility guards.
// Cordis 4.3.1+ treats function-plugin return values as effects; a thenable
// resolving to a plain object fails the plugin fiber with Invalid effect.
import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const indexUrl = new URL('../index.js', import.meta.url)

// Numeric FiberState values shared by Cordis 4.2.x and 4.3.x
// (PENDING=0, LOADING=1, ACTIVE=2, FAILED=3, DISPOSED=4, UNLOADING=5).
const FIBER_STATE = Object.freeze({
  PENDING: 0,
  LOADING: 1,
  ACTIVE: 2,
  FAILED: 3,
  DISPOSED: 4,
  UNLOADING: 5,
})
const FIBER_STATE_NAMES = Object.freeze(Object.fromEntries(
  Object.entries(FIBER_STATE).map(([name, value]) => [value, name]),
))
const SETTLE_TIMEOUT_MS = 15000
const POLL_INTERVAL_MS = 10

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function readPackage(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  } catch {
    return undefined
  }
}

function readCordis(hostDir) {
  try {
    const hostRequire = createRequire(join(hostDir, 'package.json'))
    const entry = hostRequire.resolve('@deepseek-ai/cordis')
    let pkg
    try {
      pkg = readPackage(dirname(hostRequire.resolve('@deepseek-ai/cordis/package.json')))
    } catch {
      pkg = readPackage(join(dirname(entry), '..'))
    }
    return { entry, version: typeof pkg?.version === 'string' ? pkg.version : undefined }
  } catch {
    return undefined
  }
}

function parseSemverCore(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? ''))
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined
}

function isCordis431OrNewer(version) {
  const parsed = parseSemverCore(version)
  if (!parsed) return false
  const [major, minor, patch] = parsed
  // Treat prerelease tags such as 4.3.1-alpha.3 as the 4.3.1 line.
  return major > 4 || (major === 4 && (minor > 3 || (minor === 3 && patch >= 1)))
}

// Candidate DSH install dirs. DSH_INSTALL_DIR is authoritative when set;
// otherwise the `dsh` binary on PATH and standard global-install locations
// are probed. Temporary runtimes (for example 0.4.1-alpha.2 under /var/tmp)
// are never hardcoded: put one on PATH or point DSH_INSTALL_DIR at it.
function hostDirFromDshOnPath() {
  const pathEntries = String(process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':')
  for (const entry of pathEntries) {
    if (!entry) continue
    const binPath = join(entry, process.platform === 'win32' ? 'dsh.cmd' : 'dsh')
    if (!existsSync(binPath)) continue
    try {
      let dir = dirname(realpathSync(binPath))
      for (let depth = 0; depth < 4; depth += 1) {
        if (readPackage(dir)?.name === '@deepseek-ai/dsh') return dir
        dir = dirname(dir)
      }
    } catch {
      // Ignore broken symlinks / unreadable PATH entries and keep probing.
    }
  }
  return undefined
}

function findHostDirs() {
  const candidates = []
  if (typeof process.env.DSH_INSTALL_DIR === 'string' && process.env.DSH_INSTALL_DIR.length > 0) {
    candidates.push(process.env.DSH_INSTALL_DIR)
  } else {
    const fromPath = hostDirFromDshOnPath()
    if (fromPath !== undefined) candidates.push(fromPath)
    candidates.push(join(dirname(process.execPath), '..', 'lib', 'node_modules', '@deepseek-ai', 'dsh'))
    candidates.push('/usr/local/lib/node_modules/@deepseek-ai/dsh')
  }
  return [...new Set(candidates)].filter((dir) => existsSync(join(dir, 'package.json')))
}

function hostDescription(hostDir, hostPkg, cordis) {
  return `DSH ${hostPkg?.version ?? 'unknown'} (Cordis ${cordis?.version ?? 'unknown'}) at ${hostDir}`
}

function fiberSnapshot(fiber) {
  if (fiber === undefined || fiber === null) {
    return { state: undefined, reason: undefined, snapshot: undefined }
  }
  const snapshot = fiber.snapshot
  const state = snapshot?.state ?? fiber.state
  const reason = snapshot?.reason ?? fiber._failure?.reason ?? fiber._error
  return { state, reason, snapshot }
}

async function waitForFiberState(fiber, { accept, timeoutMs = SETTLE_TIMEOUT_MS, label = 'fiber' }) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const current = fiberSnapshot(fiber)
    if (accept(current.state)) return current
    if (Date.now() >= deadline) {
      const name = FIBER_STATE_NAMES[current.state] ?? String(current.state)
      const detail = current.reason !== undefined ? `; reason: ${current.reason?.message ?? current.reason}` : ''
      throw new Error(`${label} did not reach a settled state within ${timeoutMs}ms (last state: ${name}${detail})`)
    }
    await sleep(POLL_INTERVAL_MS)
  }
}

test('package declares DSH 0.4.1-alpha.2 support alongside 0.3/0.4.0', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.match(pkg.engines.dsh, /\^0\.4\.1-alpha\.2/)
  assert.match(pkg.engines.dsh, /\^0\.3\.0-rc\.3/)
  assert.match(pkg.engines.dsh, /\^0\.4\.0-rc\.1/)
})

test('plugin main apply() stays ACTIVE under Cordis 4.3.1+ (no Promise<object> effect)', async (t) => {
  const hostDirs = findHostDirs()
  const hosts = hostDirs.map((hostDir) => ({
    hostDir,
    hostPkg: readPackage(hostDir),
    cordis: readCordis(hostDir),
  }))
  const host = hosts.find((candidate) => candidate.cordis?.entry !== undefined)
  if (host === undefined) {
    t.skip(`no installed DSH Cordis host found (checked: ${hostDirs.join(', ') || 'none'}); set DSH_INSTALL_DIR to a DSH install`)
    return
  }
  if (!isCordis431OrNewer(host.cordis.version)) {
    t.skip(`${hostDescription(host.hostDir, host.hostPkg, host.cordis)} is older than Cordis 4.3.1; set DSH_INSTALL_DIR to a DSH 0.4.1-alpha.2+ install to exercise the Cordis 4.3.1+ effect-return guard`)
    return
  }
  const hostLabel = hostDescription(host.hostDir, host.hostPkg, host.cordis)
  const { Context } = await import(pathToFileURL(host.cordis.entry).href)
  const previousInstallDir = process.env.DSH_INSTALL_DIR
  process.env.DSH_INSTALL_DIR = host.hostDir
  const rootCtx = new Context()
  try {
    const stubFiber = rootCtx.plugin({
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
    const stub = await waitForFiberState(stubFiber, {
      accept: (state) => state === FIBER_STATE.ACTIVE || state === FIBER_STATE.FAILED,
      label: 'stub plugin fiber',
    })
    assert.equal(stub.state, FIBER_STATE.ACTIVE, `stub plugin fiber failed: ${String(stub.reason?.message ?? stub.reason ?? '')}`)
    const plugin = await import(indexUrl.href)
    const fiber = rootCtx.plugin({ name: plugin.name, inject: plugin.inject, apply: plugin.apply })
    const settled = await waitForFiberState(fiber, {
      accept: (state) => state === FIBER_STATE.ACTIVE || state === FIBER_STATE.FAILED,
      label: 'main plugin fiber',
    })
    assert.notEqual(settled.state, FIBER_STATE.FAILED, `main plugin fiber FAILED on ${hostLabel}: ${String(settled.reason?.message ?? settled.reason ?? '')}`)
    assert.equal(settled.state, FIBER_STATE.ACTIVE, `main plugin fiber should be ACTIVE on ${hostLabel}`)
    if (settled.snapshot !== undefined) assert.equal(settled.snapshot.reason, undefined)
  } finally {
    if (previousInstallDir === undefined) delete process.env.DSH_INSTALL_DIR
    else process.env.DSH_INSTALL_DIR = previousInstallDir
    try { await rootCtx.dispose?.() } catch {}
  }
})

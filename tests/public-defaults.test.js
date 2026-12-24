import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { normalizeBindings } from '../src/bridge-config.js'
import { getPresetTransportConfig, resetPresetTransportConfig } from '../src/preset-config.js'
import { apply as applyHostPlugin } from '../index.js'

const execFileAsync = promisify(execFile)
const root = fileURLToPath(new URL('..', import.meta.url))

function hostContext(cwd = process.cwd()) {
  const listeners = new Map()
  const ctx = {
    tools: { register() { return () => {} } },
    effect(callback) { return callback() },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(handler)
      return () => {}
    },
    get() { return undefined },
    workingDirectory: { async ensure() { return cwd } },
  }
  return { ctx, listeners }
}

test('distributed and generated preset patch ship only the standard subscription bridge', async () => {
  const distributed = await readFile(join(root, 'cordis.patch.yml'), 'utf8')
  const syncScript = join(root, 'scripts', 'sync-codex-assets.py')
  const probe = [
    'import importlib.util, sys',
    `spec = importlib.util.spec_from_file_location('sync_codex_assets', ${JSON.stringify(syncScript)})`,
    'module = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(module)',
    'sys.stdout.write(module.render_cordis_patch())',
  ].join('\n')
  const { stdout: generated } = await execFileAsync('python3', ['-c', probe], {
    cwd: root,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  })
  assert.equal(generated, distributed)
  const providers = [...distributed.matchAll(/^\s*-\s+provider:\s*(\S+)\s*$/gm)].map((match) => match[1])
  assert.deepEqual(providers, ['codex-replica-subscription'])
  assert.match(distributed, /upstreamProvider: openai-codex/)
  assert.match(distributed, /auth: subscription/)
  assert.match(distributed, /baseURL: https:\/\/chatgpt\.com\/backend-api/)
  assert.match(distributed, /enableExecTool: true/)
  assert.match(distributed, /hooksBypassTrust: false/)
  assert.doesNotMatch(distributed, /workbuddy|WBCN_API_KEY|wbcn/i)
  assert.doesNotMatch(distributed, /auth: api-key/)
})

test('API-key bindings require explicit base URL and key reference while explicit legacy bindings still work', () => {
  assert.throws(
    () => normalizeBindings({ bindings: [{ provider: 'codex-replica', upstreamProvider: 'wbcn' }] }),
    /baseURL is required/,
  )
  assert.throws(
    () => normalizeBindings({ bindings: [{ provider: 'codex-replica', upstreamProvider: 'wbcn', baseURL: 'https://gateway.example/v1' }] }),
    /apiKeyEnv is required for api-key auth/,
  )
  const explicit = normalizeBindings({
    bindings: [{
      provider: 'custom-route',
      upstreamProvider: 'wbcn',
      baseURL: 'https://gateway.example/v1',
      apiKeyEnv: 'GATEWAY_KEY',
    }],
  })[0]
  assert.equal(explicit.auth, 'api-key')
  assert.equal(explicit.baseURL, 'https://gateway.example/v1')
  assert.equal(explicit.apiKeyEnv, 'GATEWAY_KEY')
  const subscription = normalizeBindings({
    bindings: [{ provider: 'codex-replica-subscription', upstreamProvider: 'openai-codex', auth: 'subscription' }],
  })[0]
  assert.equal(subscription.baseURL, 'https://chatgpt.com/backend-api')
  assert.equal(Object.hasOwn(subscription, 'apiKeyEnv'), false)
})

test('client source carries no implicit third-party gateway or key reference', async () => {
  const source = await readFile(join(root, 'client.js'), 'utf8')
  assert.doesNotMatch(source, /workbuddy|WBCN_API_KEY|wbcn/i)
})

test('npm staging excludes docs/superpowers and private working state', async () => {
  const staging = await mkdtemp(join(tmpdir(), 'codex-public-defaults-stage-'))
  try {
    const { stdout } = await execFileAsync(process.execPath, [join(root, 'scripts', 'pack-npm.mjs'), staging], {
      cwd: root,
      env: process.env,
    })
    assert.equal(stdout.trim(), staging)
    await assert.rejects(stat(join(staging, 'docs', 'superpowers')), { code: 'ENOENT' })
    await assert.rejects(stat(join(staging, '.superpowers')), { code: 'ENOENT' })
    const stagedPackage = JSON.parse(await readFile(join(staging, 'package.json'), 'utf8'))
    assert.equal(stagedPackage.name, '@240xu/dsh-codex-replica')
    assert.equal(Object.hasOwn(stagedPackage, 'private'), false)
    const stagedPatch = await readFile(join(staging, 'cordis.patch.yml'), 'utf8')
    assert.doesNotMatch(stagedPatch, /workbuddy|WBCN_API_KEY|wbcn/i)
    assert.match(stagedPatch, /provider: codex-replica-subscription/)
    assert.match(stagedPatch, /name: '@240xu\/dsh-codex-replica\/provider'/)
    assert.match(await readFile(join(staging, 'docs', 'SUBSCRIPTION.md'), 'utf8'), /ChatGPT subscription bridge/)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
})

test('preset hook switches disable the hook bridge for hooks:false or hooksEnabled:false', async () => {
  resetPresetTransportConfig()
  const codexHome = process.env.CODEX_HOME
  for (const config of [
    { hooks: false },
    { hooksEnabled: false },
    { hooks: false, hooksEnabled: true },
    { hooks: true, hooksEnabled: false },
  ]) {
    const { ctx, listeners } = hostContext()
    await applyHostPlugin(ctx, { codexHome, ...config })
    assert.equal(getPresetTransportConfig().hooksEnabled, false, JSON.stringify(config))
    assert.equal(listeners.has('approval/request'), false, JSON.stringify(config))
    assert.equal(listeners.has('tools/pre-execute'), false, JSON.stringify(config))
  }
  const { ctx, listeners } = hostContext()
  await applyHostPlugin(ctx, { codexHome })
  assert.equal(getPresetTransportConfig().hooksEnabled, true)
  assert.equal(listeners.has('approval/request'), true)
  assert.equal(listeners.has('tools/pre-execute'), true)
  resetPresetTransportConfig()
})

test('preset entry only bypasses hook trust for explicit hooksBypassTrust:true', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-entry-hook-trust-'))
  const home = join(dir, 'codex-home')
  const cwd = join(dir, 'workspace')
  const previousCodexHome = process.env.CODEX_HOME
  try {
    await mkdir(home, { recursive: true })
    await mkdir(cwd, { recursive: true })
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        SessionStart: [{
          hooks: [{
            type: 'command',
            command: `printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"ENTRY-TRUST-CTX"}}'`,
          }],
        }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const cases = [
      { config: {}, allowed: false },
      { config: { hooksBypassTrust: false }, allowed: false },
      { config: { hooksBypassTrust: 'true' }, allowed: false },
      { config: { hooksBypassTrust: true }, allowed: true },
    ]
    let index = 0
    for (const { config, allowed } of cases) {
      const { ctx, listeners } = hostContext(cwd)
      await applyHostPlugin(ctx, { codexHome: home, hooksTrustProject: false, ...config })
      assert.equal(getPresetTransportConfig().hooksBypassTrust, allowed, JSON.stringify(config))
      const injected = []
      const agent = {
        id: `agent-trust-${index}`,
        session: { id: `session-trust-${index}`, header: {} },
        inject(message) { injected.push(message) },
      }
      index += 1
      for (const listener of listeners.get('agent/created') ?? []) {
        await listener({ agent, source: 'startup', signal: undefined })
      }
      assert.equal(injected.length, allowed ? 1 : 0, JSON.stringify(config))
      if (allowed) assert.equal(injected[0].content[0].text, 'ENTRY-TRUST-CTX')
    }
  } finally {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousCodexHome
    resetPresetTransportConfig()
    await rm(dir, { recursive: true, force: true })
  }
})

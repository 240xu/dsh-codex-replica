import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = new URL('..', import.meta.url).pathname
const fileUrl = (rel) => pathToFileURL(join(root, rel)).href

function tempDir(name) {
  return mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `${name}-`))
}

function writePluginVersion(codexHome, marketplace, plugin, version, command) {
  const pluginBase = join(codexHome, 'plugins', 'cache', marketplace, plugin)
  const pluginRoot = join(pluginBase, version)
  mkdirSync(join(pluginRoot, '.codex-plugin'), { recursive: true })
  mkdirSync(join(pluginRoot, 'hooks'), { recursive: true })
  writeFileSync(join(pluginRoot, '.codex-plugin', 'plugin.json'), JSON.stringify({
    name: plugin,
    version,
    hooks: './hooks/hooks.json',
  }), 'utf8')
  writeFileSync(join(pluginRoot, 'hooks', 'hooks.json'), JSON.stringify({
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] },
  }), 'utf8')
  return { pluginBase, pluginRoot }
}

function hookCommand(source) {
  return source.hooks.SessionStart[0].hooks[0].command
}

// ---------------------------------------------------------------- B-SKILLS-1

test('B-SKILLS-1 agent/created cold resume restores role settings, skills filtering, and features after root teardown', async () => {
  const { apply } = await import(fileUrl('index.js'))
  const { registerSkillsTools } = await import(fileUrl('src/skills-tools.js'))
  const {
    rememberSpawnedAgentSettings,
    spawnedAgentSettings,
    resetSpawnedAgentSettingsForTest,
  } = await import(fileUrl('src/multi-agent-runtime.js'))
  resetSpawnedAgentSettingsForTest()
  try {
    const listeners = new Map()
    const ctx = {
      tools: { register() { return () => {} }, getAll() { return [] } },
      effect(callback) { return callback() },
      on(event, handler) {
        if (!listeners.has(event)) listeners.set(event, [])
        listeners.get(event).push(handler)
        return () => {}
      },
      get() { return undefined },
      workingDirectory: { async ensure() { return process.cwd() }, host() { return undefined } },
    }
    await apply(ctx, {
      codexHome: process.env.CODEX_HOME,
      hooks: false,
      hooksEnabled: false,
      environmentTimezone: 'UTC',
      includeDshSkills: false,
    })
    const created = listeners.get('agent/created') ?? []
    const disposed = listeners.get('agent/disposed') ?? []
    assert.ok(created.length > 0, 'apply must subscribe to agent/created')
    assert.ok(disposed.length > 0, 'apply must subscribe to agent/disposed')

    rememberSpawnedAgentSettings(['root-agent', 'root-session'], { roleName: 'root' })
    rememberSpawnedAgentSettings(['child-agent', 'child-session'], {
      roleName: 'worker',
      developerInstructions: 'RESTORED-ROLE-DEV',
      features: { shell_tool: false, request_permissions_tool: false },
      skills: { disabledNames: ['secret'] },
      environmentIds: [],
    }, { rootId: 'root-session' })

    const rootAgent = { id: 'root-agent', session: { id: 'root-session', header: { id: 'root-session' } } }
    for (const handler of disposed) await handler({ agent: rootAgent })
    // Existing r10 contract: root teardown clears descendant memory immediately.
    assert.equal(spawnedAgentSettings('child-session'), undefined)
    assert.equal(spawnedAgentSettings('child-agent'), undefined)

    const skillTools = new Map()
    const serviceSkills = [
      { name: 'keep', description: 'Keep skill', enabled: true, path: '/skills/keep/SKILL.md', invocation: { modelInvocable: true } },
      { name: 'secret', description: 'Secret skill', enabled: true, path: '/skills/secret/SKILL.md', invocation: { modelInvocable: true } },
    ]
    registerSkillsTools({
      tools: { register(definition) { skillTools.set(definition.name, definition); return () => {} } },
      get(name) {
        if (name !== 'skills') return undefined
        return {
          async snapshot() { return { complete: true, skills: serviceSkills } },
          async get(skillName) {
            const found = serviceSkills.find((skill) => skill.name === skillName)
            if (found === undefined) return undefined
            return { ...found, content: `${skillName} skill body` }
          },
        }
      },
      workingDirectory: { async ensure() { return process.cwd() }, host() { return undefined } },
    }, {})

    const childHeader = {
      id: 'child-session',
      origin: 'subagent',
      parentSession: 'root-session',
      delegationDepth: 1,
    }
    const childAgent = { id: 'child-agent', session: { id: 'child-session', header: childHeader } }
    for (const handler of created) await handler({ agent: childAgent, source: 'resume' })

    const restored = spawnedAgentSettings('child-session')
    assert.equal(restored?.roleName, 'worker')
    assert.equal(restored?.developerInstructions, 'RESTORED-ROLE-DEV')
    assert.deepEqual(restored?.features, { shell_tool: false, request_permissions_tool: false })
    assert.deepEqual(restored?.environmentIds, [])
    assert.equal(spawnedAgentSettings('child-agent')?.roleName, 'worker')

    const listed = await skillTools.get('skills__list').execute({}, { agent: childAgent, signal: undefined })
    const names = (listed.skills ?? []).map((skill) => skill.name)
    assert.equal(names.includes('keep'), true, `expected keep skill in ${JSON.stringify(names)}`)
    assert.equal(names.includes('secret'), false, `role-disabled secret skill must be hidden: ${JSON.stringify(names)}`)
    await assert.rejects(
      () => skillTools.get('skills__read').execute({ package: 'secret' }, { agent: childAgent, signal: undefined }),
      /unknown or no longer available/,
    )
    const read = await skillTools.get('skills__read').execute({ package: 'keep' }, { agent: childAgent, signal: undefined })
    assert.equal(read.contents, 'keep skill body')
  } finally {
    resetSpawnedAgentSettingsForTest()
  }
})

// ---------------------------------------------------------------- B-HOOKS-2

test('B-HOOKS-2 hook discovery selects 1.10.0 over lexicographically later 1.2.0', async () => {
  const { discoverPluginHookSources } = await import(fileUrl('src/hook-config.js'))
  const dir = tempDir('r12-hooks-semver')
  try {
    const codexHome = join(dir, 'codex')
    mkdirSync(codexHome, { recursive: true })
    writePluginVersion(codexHome, 'local', 'demo', '1.2.0', 'echo FROM_1_2_0')
    writePluginVersion(codexHome, 'local', 'demo', '1.10.0', 'echo FROM_1_10_0')
    const sources = discoverPluginHookSources(codexHome, { 'demo@local': { enabled: true } })
    assert.equal(sources.length, 1)
    assert.equal(basename(sources[0].pluginRoot), '1.10.0')
    assert.equal(sources[0].env.PLUGIN_ROOT, sources[0].pluginRoot)
    assert.equal(hookCommand(sources[0]), 'echo FROM_1_10_0')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('B-HOOKS-2 hook discovery prefers final release 1.0.0 over prerelease 1.0.0-beta', async () => {
  const { discoverPluginHookSources } = await import(fileUrl('src/hook-config.js'))
  const dir = tempDir('r12-hooks-prerelease')
  try {
    const codexHome = join(dir, 'codex')
    mkdirSync(codexHome, { recursive: true })
    writePluginVersion(codexHome, 'local', 'demo', '1.0.0-beta', 'echo FROM_1_0_0_BETA')
    writePluginVersion(codexHome, 'local', 'demo', '1.0.0', 'echo FROM_1_0_0')
    const sources = discoverPluginHookSources(codexHome, { 'demo@local': { enabled: true } })
    assert.equal(sources.length, 1)
    assert.equal(basename(sources[0].pluginRoot), '1.0.0')
    assert.equal(hookCommand(sources[0]), 'echo FROM_1_0_0')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('B-HOOKS-2 hook discovery ignores stray non-directory entries sorting after version dirs', async () => {
  const { discoverPluginHookSources } = await import(fileUrl('src/hook-config.js'))
  const dir = tempDir('r12-hooks-stray')
  try {
    const codexHome = join(dir, 'codex')
    mkdirSync(codexHome, { recursive: true })
    const { pluginBase } = writePluginVersion(codexHome, 'local', 'demo', '1.0.0', 'echo FROM_1_0_0')
    writeFileSync(join(pluginBase, 'zzz-note.txt'), 'stray note\n', 'utf8')
    const sources = discoverPluginHookSources(codexHome, { 'demo@local': { enabled: true } })
    assert.equal(sources.length, 1)
    assert.equal(basename(sources[0].pluginRoot), '1.0.0')
    assert.equal(hookCommand(sources[0]), 'echo FROM_1_0_0')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('B-HOOKS-2 hook discovery keeps local plugin preference over higher semver', async () => {
  const { discoverPluginHookSources } = await import(fileUrl('src/hook-config.js'))
  const dir = tempDir('r12-hooks-local')
  try {
    const codexHome = join(dir, 'codex')
    mkdirSync(codexHome, { recursive: true })
    writePluginVersion(codexHome, 'local', 'demo', '2.0.0', 'echo FROM_2_0_0')
    writePluginVersion(codexHome, 'local', 'demo', 'local', 'echo FROM_LOCAL')
    const sources = discoverPluginHookSources(codexHome, { 'demo@local': { enabled: true } })
    assert.equal(sources.length, 1)
    assert.equal(basename(sources[0].pluginRoot), 'local')
    assert.equal(hookCommand(sources[0]), 'echo FROM_LOCAL')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

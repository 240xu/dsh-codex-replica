import './helpers/isolated-env.js'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { createFilteredToolRoot, CODEX_STATIC_TOOLS } from '../src/tool-root.js'
import { presetConfigOverrides, registerBridgeExtraTools, resetPresetTransportConfig, setPresetTransportConfig } from '../src/preset-config.js'
import { apply as applyHostPlugin } from '../index.js'

function tool(name) {
  return { name, description: name, parameters: { type: 'object', properties: {} } }
}

test('filtered tool root admits Codex tools, MCP tools, resource tools, and opts-in plugin tools only', () => {
  const included = [
    ...CODEX_STATIC_TOOLS.map(tool),
    tool('mcp__open-design__get_file'),
    tool('mcp__open-design__load_tools'),
    tool('list_mcp_resources'),
    tool('read_mcp_resource'),
    tool('skills__list'),
    tool('skills__read'),
    tool('subagent'),
    tool('plugin_manager'),
    tool('team_task_list'),
  ]
  const root = createFilteredToolRoot({ extraTools: ['present'] })
  root.include({ get: (name) => included.find((item) => item.name === name), getAll: () => included })
  const names = root.getAll({ id: 'agent' }).map((item) => item.name)
  assert.ok(names.includes('exec_command'))
  assert.ok(names.includes('mcp__open-design__get_file'))
  assert.ok(names.includes('list_mcp_resources'))
  assert.ok(names.includes('skills__list'))
  assert.ok(names.includes('skills__read'))
  assert.equal(names.includes('mcp__open-design__load_tools'), false)
  assert.equal(names.includes('subagent'), false)
  assert.equal(names.includes('plugin_manager'), false)
  assert.equal(names.includes('team_task_list'), false)
  assert.equal(names.includes('present'), false)
  assert.equal(root.get('mcp__open-design__get_file', { id: 'agent' })?.name, 'mcp__open-design__get_file')
  assert.equal(root.get('plugin_manager', { id: 'agent' }), undefined)
})

test('filtered tool root picks up newly registered MCP tools and honours mcpTools off/direct', () => {
  const included = [tool('mcp__server__one')]
  const registry = { get: (name) => included.find((item) => item.name === name), getAll: () => included }
  const root = createFilteredToolRoot({})
  root.include(registry)
  assert.deepEqual(root.getAll({ id: 'a' }).map((item) => item.name), ['mcp__server__one'])
  included.push(tool('mcp__server__two'))
  assert.deepEqual(root.getAll({ id: 'a' }).map((item) => item.name), ['mcp__server__one', 'mcp__server__two'])
  const off = createFilteredToolRoot({ mcpTools: 'off' })
  off.include(registry)
  assert.deepEqual(off.getAll({ id: 'a' }), [])
})

test('filtered tool root keeps own registrations, removals, and include disposal local', () => {
  const root = createFilteredToolRoot({ extraTools: ['custom'] })
  const disposeOwn = root.register(tool('custom'))
  assert.equal(root.get('custom', {}).name, 'custom')
  const disposeInclude = root.include({ get: (name) => (name === 'mcp__s__t' ? tool(name) : undefined), getAll: () => [tool('mcp__s__t')] })
  assert.equal(root.get('mcp__s__t', {}).name, 'mcp__s__t')
  disposeOwn()
  assert.equal(root.get('custom', {}), undefined)
  disposeInclude()
  assert.equal(root.get('mcp__s__t', {}), undefined)
})


test('filtered tool root preserves duplicate candidates for DSH conflict resolution', () => {
  const root = createFilteredToolRoot({})
  root.include({ get: () => { throw new Error('conflict') }, getAll: () => [tool('mcp__s__t'), tool('mcp__s__t')] })
  assert.equal(root.getAll({}).length, 2)
})

test('filtered tool root admits configured DSH plugin tools while keeping DSH-native internals hidden', () => {
  const included = [
    tool('timeline_tree'),
    tool('timeline_tasks'),
    tool('timeline_pull'),
    tool('timeline_read'),
    tool('timeline_reply'),
    tool('sidebar_open'),
    tool('codex_subscription_preferences'),
    tool('codex_sketch'),
    tool('chatgpt_connectors_search'),
    tool('web_fetch'),
    tool('subagent'),
    tool('plugin_manager'),
    tool('team_task_list'),
    tool('todo_write'),
  ]
  const root = createFilteredToolRoot({})
  root.include({ get: (name) => included.find((item) => item.name === name), getAll: () => included })
  const names = root.getAll({ id: 'agent' }).map((item) => item.name)
  for (const name of ['timeline_tree', 'timeline_tasks', 'timeline_pull', 'timeline_read', 'timeline_reply', 'sidebar_open', 'codex_subscription_preferences', 'codex_sketch', 'chatgpt_connectors_search', 'web_fetch']) {
    assert.ok(names.includes(name), name)
  }
  for (const name of ['subagent', 'plugin_manager', 'team_task_list', 'todo_write']) {
    assert.equal(names.includes(name), false, name)
  }
  const registry = { get: (name) => included.find((item) => item.name === name), getAll: () => included }
  const gated = createFilteredToolRoot({
    admitTool: (name, _scope, admission) => name !== 'web_fetch' || admission?.explicit === true,
  })
  gated.include(registry)
  assert.equal(gated.isAdmitted('web_fetch'), false)
  const optedIn = createFilteredToolRoot({
    extraTools: ['web_fetch'],
    admitTool: (name, _scope, admission) => name !== 'web_fetch' || admission?.explicit === true,
  })
  optedIn.include(registry)
  assert.equal(optedIn.isAdmitted('web_fetch'), true)
})

test('binding-level extraTools are admitted by the filtered root and merged with preset extras', () => {
  resetPresetTransportConfig()
  setPresetTransportConfig({ extraTools: [] })
  try {
    const bindingConfig = presetConfigOverrides({ extraTools: ['web_fetch'] })
    assert.deepEqual(bindingConfig.extraTools, ['web_fetch'])
    const registry = {
      get(name) { return this.getAll().find((item) => item.name === name) },
      getAll() {
        return ['web_fetch', 'codex_image_generate', 'image_gen__imagegen', 'timeline_pull', 'exec_command'].map(tool)
      },
    }
    const admitTool = (name, _scope, admission) => name !== 'web_fetch' || admission?.explicit === true
    const bridgeScope = { id: 'agent-bridge', model: { current: () => ({ provider: 'custom-bridge' }) } }
    const before = createFilteredToolRoot({ admitTool })
    before.include(registry)
    assert.equal(before.isAdmitted('web_fetch', bridgeScope), false)
    const dispose = registerBridgeExtraTools('custom-bridge', ['web_fetch', 'codex_image_generate'])
    try {
      const after = createFilteredToolRoot({ admitTool })
      after.include(registry)
      assert.equal(after.isAdmitted('web_fetch', bridgeScope), true)
      // Explicit extraTools wins over the default codex_image_generate dedupe.
      assert.equal(after.isAdmitted('codex_image_generate', bridgeScope), true)
      // Binding-level extraTools are scoped to their own provider.
      const otherScope = { id: 'agent-other', model: { current: () => ({ provider: 'other-bridge' }) } }
      assert.equal(after.isAdmitted('web_fetch', otherScope), false)
      assert.equal(after.isAdmitted('codex_image_generate', otherScope), false)
    } finally {
      dispose()
    }
    const disposed = createFilteredToolRoot({ admitTool })
    disposed.include(registry)
    assert.equal(disposed.isAdmitted('web_fetch', bridgeScope), false)
  } finally {
    resetPresetTransportConfig()
  }
})

test('web_fetch is admitted by default when a fetch provider is configured, and remains opt-in otherwise', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-web-fetch-gate-'))
  resetPresetTransportConfig()
  try {
    const run = async (config) => {
      let captureRoot
      let providers = []
      const ctx = {
        tools: {
          register() { return () => {} },
          getAll() { return [] },
          get() { return undefined },
          setRoot(root) { captureRoot = root; return () => {} },
        },
        effect(callback) { return callback() },
        on() { return () => {} },
        get(name) {
          if (name === 'web') {
            return {
              listProviders() { return { search: [], fetch: providers } },
              async fetch() { throw new Error('not executed') },
            }
          }
          return undefined
        },
        workingDirectory: { async ensure() { return dir } },
      }
      await applyHostPlugin(ctx, { codexHome: dir, hooks: false, ...config })
      assert.ok(captureRoot)
      return { root: captureRoot, setProviders(next) { providers = next } }
    }
    const gated = await run({})
    assert.equal(gated.root.isAdmitted('web_fetch', { id: 'agent' }), false)
    gated.setProviders([{ id: 'unified-fetch' }])
    assert.equal(gated.root.isAdmitted('web_fetch', { id: 'agent' }), true)
    const disabled = await run({ webFetch: false })
    disabled.setProviders([{ id: 'unified-fetch' }])
    assert.equal(disabled.root.isAdmitted('web_fetch', { id: 'agent' }), false)
    const explicit = await run({ extraTools: ['web_fetch'] })
    assert.equal(explicit.root.isAdmitted('web_fetch', { id: 'agent' }), true)
  } finally {
    resetPresetTransportConfig()
    await rm(dir, { recursive: true, force: true })
  }
})

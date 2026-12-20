import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createFilteredToolRoot, CODEX_STATIC_TOOLS } from '../src/tool-root.js'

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

import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  isMcpToolName,
  parseMcpToolName,
  mcpNamespaceDescription,
  mcpToolSearchText,
  formatMcpToolSpecs,
  namespaceForFlatTool,
  itemNameForFlatTool,
} from '../src/mcp-tools.js'

test('MCP tool names parse into Codex namespace and member while excluding on-demand loaders', () => {
  assert.equal(isMcpToolName('mcp__open-design__get_file'), true)
  assert.equal(isMcpToolName('mcp__open-design__load_tools'), false)
  assert.equal(isMcpToolName('mcp__server__nested__tool'), true)
  assert.equal(isMcpToolName('web_search'), false)
  assert.deepEqual(parseMcpToolName('mcp__open-design__get_file'), {
    server: 'open-design', namespace: 'mcp__open-design', member: 'get_file',
  })
  assert.deepEqual(parseMcpToolName('mcp__server__nested__tool'), {
    server: 'server', namespace: 'mcp__server', member: 'nested__tool',
  })
  assert.deepEqual(parseMcpToolName('mcp__my__server__tool', ['my__server']), {
    server: 'my__server', namespace: 'mcp__my__server', member: 'tool',
  })
  assert.equal(parseMcpToolName('mcp__justserver'), undefined)
  assert.equal(parseMcpToolName('exec_command'), undefined)
})

test('MCP namespace descriptions and search text follow Codex conventions', () => {
  assert.equal(mcpNamespaceDescription('mcp__open-design'), 'Tools in the mcp__open-design namespace.')
  const text = mcpToolSearchText({ name: 'mcp__open-design__get_file', description: 'Read a design file', parameters: { properties: { file_id: { type: 'string' } } } })
  assert.match(text, /mcp__open-design__get_file/)
  assert.match(text, /get_file/)
  assert.match(text, /open-design/)
  assert.match(text, /Read a design file/)
  assert.match(text, /file_id/)
  const loader = mcpToolSearchText({ name: 'mcp__open-design__load_tools', description: 'Load tools' })
  assert.equal(loader, '')
})

test('MCP tool specs group into namespace declarations and map flat DSH names', () => {
  const specs = formatMcpToolSpecs([
    { name: 'mcp__alpha__one', description: 'One', parameters: { type: 'object', properties: {} } },
    { name: 'mcp__alpha__two', description: 'Two', parameters: { type: 'object', properties: {} } },
    { name: 'mcp__beta__three', description: 'Three', parameters: { type: 'object', properties: {} } },
  ])
  assert.deepEqual(specs.map((spec) => spec.name), ['mcp__alpha', 'mcp__beta'])
  assert.equal(specs[0].type, 'namespace')
  assert.equal(specs[0].description, 'Tools in the mcp__alpha namespace.')
  assert.deepEqual(specs[0].tools.map((entry) => [entry.type, entry.name]), [['function', 'one'], ['function', 'two']])
  assert.equal(specs[0].tools[0].description, 'One')
  assert.equal(specs[0].tools[0].strict, false)

  assert.deepEqual(namespaceForFlatTool('mcp__alpha__one'), { namespace: 'mcp__alpha', name: 'one' })
  assert.deepEqual(itemNameForFlatTool('mcp__alpha__one'), 'one')
  assert.deepEqual(namespaceForFlatTool('spawn_agent'), undefined)
  assert.equal(itemNameForFlatTool('spawn_agent'), 'spawn_agent')
  assert.deepEqual(namespaceForFlatTool('skills__read'), { namespace: 'skills', name: 'read' })
  assert.equal(itemNameForFlatTool('skills__read'), 'read')
})

test('searchDeferredTools includes MCP tools with Codex-style search text', async () => {
  const { searchDeferredTools } = await import('../src/tool-search.js')
  const tools = [
    { name: 'mcp__open-design__get_file', description: 'Read a design file', parameters: { type: 'object', properties: { file_id: { type: 'string' } } } },
    { name: 'mcp__chrome-devtools__take_screenshot', description: 'Capture a page screenshot', parameters: { type: 'object', properties: {} } },
    { name: 'mcp__open-design__load_tools', description: 'Load tools', parameters: { type: 'object', properties: {} } },
    { name: 'spawn_agent', description: 'spawn an agent', parameters: { type: 'object', properties: {} } },
  ]
  assert.deepEqual(searchDeferredTools(tools, 'design file', 8), ['mcp__open-design__get_file'])
  assert.deepEqual(searchDeferredTools(tools, 'get file', 8), ['mcp__open-design__get_file'])
  assert.deepEqual(searchDeferredTools(tools, 'screenshot', 8), ['mcp__chrome-devtools__take_screenshot'])
  assert.deepEqual(searchDeferredTools(tools, 'load_tools', 8), [])
  assert.deepEqual(searchDeferredTools(tools, 'spawn_agent', 8), ['spawn_agent'])
  const schemaOnly = [
    { name: 'mcp__srv__find', description: 'Find things', parameters: { type: 'object', properties: { item_id: { type: 'string', description: 'Widget identifier' } } } },
  ]
  assert.deepEqual(searchDeferredTools(schemaOnly, 'widget identifier', 8), ['mcp__srv__find'])
  assert.deepEqual(searchDeferredTools(schemaOnly, 'item id', 8), ['mcp__srv__find'])
})

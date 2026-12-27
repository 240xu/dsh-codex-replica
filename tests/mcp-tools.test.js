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
    server: 'open-design', namespace: 'mcp__open_design', member: 'get_file', rawMember: 'get_file',
  })
  assert.deepEqual(parseMcpToolName('mcp__server__nested__tool'), {
    server: 'server', namespace: 'mcp__server', member: 'nested__tool', rawMember: 'nested__tool',
  })
  assert.deepEqual(parseMcpToolName('mcp__my__server__tool', ['my__server']), {
    server: 'my__server', namespace: 'mcp__my__server', member: 'tool', rawMember: 'tool',
  })
  assert.equal(parseMcpToolName('mcp__justserver'), undefined)
  assert.equal(parseMcpToolName('exec_command'), undefined)
})

test('MCP namespace descriptions and search text follow Codex conventions', () => {
  assert.equal(mcpNamespaceDescription('mcp__open_design'), 'Tools in the mcp__open_design namespace.')
  assert.equal(mcpNamespaceDescription('mcp__open_design', 'Design server.\nMore details.'), 'Design server.\nMore details.')
  const text = mcpToolSearchText(
    { name: 'mcp__open-design__get_file', description: 'Read a design file', parameters: { properties: { file_id: { type: 'string' } } } },
    [],
    { instructionsByServer: { 'open-design': 'Design server.\nMore details.' } },
  )
  assert.match(text, /^mcp__open_designget_file get_file get_file open-design Read a design file Design server\./)
  assert.match(text, /file_id$/)
  const loader = mcpToolSearchText({ name: 'mcp__open-design__load_tools', description: 'Load tools' })
  assert.equal(loader, '')
})

test('MCP schemas normalize like Codex JsonSchema', async () => {
  const { normalizeMcpSchema } = await import('../src/mcp-tools.js')
  assert.deepEqual(normalizeMcpSchema({
    type: 'object',
    title: 'DropMe',
    properties: {
      z: { type: 'string', default: 'x', minLength: 1 },
      a: { type: 'integer', minimum: 0, maximum: 5 },
    },
    required: ['z'],
    additionalProperties: false,
    $schema: 'https://json-schema.org/draft/2020-12/schema',
  }), {
    type: 'object',
    properties: {
      a: { type: 'integer' },
      z: { type: 'string' },
    },
    required: ['z'],
    additionalProperties: false,
  })
})

test('large MCP schemas compact by stripping descriptions above 5000 bytes', async () => {
  const { normalizeMcpSchema } = await import('../src/mcp-tools.js')
  const properties = {}
  for (let i = 0; i < 40; i += 1) {
    properties[`field_${String(i).padStart(2, '0')}`] = { type: 'string', description: 'd'.repeat(120) }
  }
  const schema = normalizeMcpSchema({
    type: 'object',
    description: 'Top description',
    properties,
    required: ['field_00'],
    additionalProperties: false,
  })
  assert.equal(schema.description, undefined)
  assert.equal('description' in schema.properties.field_00, false)
  assert.deepEqual(schema.properties.field_00, { type: 'string' })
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
  // Codex indexes sorted top-level schema property names, not nested schema descriptions.
  assert.deepEqual(searchDeferredTools(schemaOnly, 'widget identifier', 8), [])
  assert.deepEqual(searchDeferredTools(schemaOnly, 'item_id', 8), ['mcp__srv__find'])
})

test('normalizeMcpSchema fills missing or null properties and sanitizes schema subsets', async () => {
  const { normalizeMcpSchema } = await import('../src/mcp-tools.js')
  assert.deepEqual(normalizeMcpSchema({}), { type: 'object', properties: {} })
  assert.deepEqual(normalizeMcpSchema({ type: 'object' }), { type: 'object', properties: {} })
  assert.deepEqual(normalizeMcpSchema({ type: 'object', properties: null }), { type: 'object', properties: {} })
  assert.deepEqual(normalizeMcpSchema({ type: 'object', properties: {} }), { type: 'object', properties: {} })

  const normalized = normalizeMcpSchema({
    type: 'object',
    properties: {
      flagged: true,
      constText: { const: 'tagged' },
      positional: { type: 'array' },
      nullableObject: { type: ['object', 'null'] },
      nullableArray: { type: ['array', 'null'] },
      numeric: { minimum: 1 },
      formatted: { format: 'date-time' },
      enumOnly: { enum: ['fast', 'safe'] },
      empty: {},
      invalidType: { type: 'unsupported' },
      descriptionOnly: { description: 'no recognized hints' },
    },
  })
  assert.deepEqual(normalized, {
    type: 'object',
    properties: {
      constText: { type: 'string', enum: ['tagged'] },
      descriptionOnly: {},
      empty: {},
      enumOnly: { type: 'string', enum: ['fast', 'safe'] },
      flagged: { type: 'string' },
      formatted: { type: 'string' },
      invalidType: {},
      nullableArray: { type: ['array', 'null'], items: { type: 'string' } },
      nullableObject: { type: ['object', 'null'], properties: {} },
      numeric: { type: 'number' },
      positional: { type: 'array', items: { type: 'string' } },
    },
  })
})

test('normalizeMcpSchema preserves supported composites and prunes unreachable definitions', async () => {
  const { normalizeMcpSchema } = await import('../src/mcp-tools.js')
  const normalized = normalizeMcpSchema({
    type: 'object',
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'DropMe',
    properties: {
      union: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      exact: { oneOf: [{ const: 'exact' }, { type: 'number' }] },
      combined: { allOf: [{ type: 'string' }, { description: 'unrecognized' }] },
      user: { $ref: '#/$defs/User' },
      used: { $ref: '#/definitions/Used' },
      map: {
        additionalProperties: {
          properties: { value: { anyOf: [{ type: 'string' }, { type: 'number' }] } },
          required: ['value'],
        },
      },
    },
    required: ['user'],
    additionalProperties: false,
    $defs: {
      User: {
        type: 'object',
        properties: { name: { $ref: '#/$defs/UserName' } },
        required: ['name'],
      },
      UserName: { type: 'string' },
      Unused: { type: 'integer' },
      List: { type: 'array', items: { $ref: '#/$defs/Unused' } },
    },
    definitions: {
      Used: { type: 'string' },
      UnusedDef: { type: 'number' },
    },
  })
  assert.deepEqual(normalized, {
    type: 'object',
    properties: {
      combined: { allOf: [{ type: 'string' }, {}] },
      exact: { oneOf: [{ type: 'string', enum: ['exact'] }, { type: 'number' }] },
      map: {
        type: 'object',
        properties: {},
        additionalProperties: {
          type: 'object',
          properties: { value: { anyOf: [{ type: 'string' }, { type: 'number' }] } },
          required: ['value'],
        },
      },
      union: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      used: { $ref: '#/definitions/Used' },
      user: { $ref: '#/$defs/User' },
    },
    required: ['user'],
    additionalProperties: false,
    $defs: {
      User: {
        type: 'object',
        properties: { name: { $ref: '#/$defs/UserName' } },
        required: ['name'],
      },
      UserName: { type: 'string' },
    },
    definitions: {
      Used: { type: 'string' },
    },
  })
  // Non-object definition tables and unsupported metadata are dropped.
  assert.deepEqual(normalizeMcpSchema({
    type: 'object',
    properties: {},
    $defs: ['bad'],
    definitions: 'bad',
    encrypted: true,
  }), {
    type: 'object',
    properties: {},
    encrypted: true,
  })
})

test('normalizeMcpSchema compacts oversized schemas through official passes', async () => {
  const { normalizeMcpSchema } = await import('../src/mcp-tools.js')
  const truncated = normalizeMcpSchema({
    type: 'object',
    description: 'root description',
    properties: {
      parent: { $ref: '#/$defs/Parent' },
      children: { type: 'array', items: { $ref: '#/$defs/Child' } },
      markdown: { type: 'string', description: 'm'.repeat(80) },
    },
    $defs: {
      Parent: {
        type: 'object',
        properties: { name: { type: 'string' } },
      },
      Child: {
        type: 'object',
        properties: { id: { type: 'string' } },
      },
    },
  }, { maxSchemaBytes: 160 })
  assert.deepEqual(truncated, {
    type: 'object',
    properties: {
      children: { type: 'array', items: {} },
      markdown: { type: 'string' },
      parent: {},
    },
  })

  const collapsed = normalizeMcpSchema({
    type: 'object',
    properties: {
      a: {
        type: 'object',
        properties: {
          b: {
            type: 'object',
            properties: {
              c: { type: 'object', properties: { leaf: { type: 'string' } } },
            },
          },
        },
      },
      union: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      scalar: { type: 'string' },
    },
  }, { maxSchemaBytes: 1 })
  assert.deepEqual(collapsed, {
    type: 'object',
    properties: {
      a: {
        type: 'object',
        properties: {
          b: {
            type: 'object',
            properties: { c: {} },
          },
        },
      },
      scalar: { type: 'string' },
      union: {},
    },
  })
})

test('flat MCP specs and tool_search_output share normalizeMcpSchema', async () => {
  const { normalizeMcpSchema } = await import('../src/mcp-tools.js')
  const { toolSearchOutputPayload } = await import('../src/tool-search-output.js')
  const parameters = {
    properties: {
      z: { const: 'z' },
      a: { type: 'array' },
    },
  }
  const expected = normalizeMcpSchema(parameters)
  assert.deepEqual(expected, {
    type: 'object',
    properties: {
      a: { type: 'array', items: { type: 'string' } },
      z: { type: 'string', enum: ['z'] },
    },
  })
  const specs = formatMcpToolSpecs([
    { name: 'mcp__srv__do', description: 'Do', parameters },
  ])
  assert.deepEqual(specs[0].tools[0].parameters, expected)
  const toolDefs = new Map([
    ['mcp__srv__do', { name: 'mcp__srv__do', description: 'Do', parameters }],
  ])
  const payload = toolSearchOutputPayload(['mcp__srv__do'], toolDefs)
  const namespace = payload.find((entry) => entry.name === 'mcp__srv')
  assert.deepEqual(namespace.tools[0].parameters, expected)
})

test('Code Mode TS declarations do not inject empty object roots into union/unknown schemas', async () => {
  const { tsTypeForSchema, execToolDeclaration } = await import('../src/mcp-tools.js')
  assert.equal(tsTypeForSchema({ anyOf: [{ type: 'string' }, { type: 'number' }] }), 'string | number')
  assert.equal(tsTypeForSchema({}), 'unknown')
  assert.equal(
    tsTypeForSchema({ type: 'object', properties: { value: {} } }),
    '{ value?: unknown; }',
  )
  const declaration = execToolDeclaration('mcp__mock__rich', {
    type: 'object',
    properties: {
      choice: { anyOf: [{ type: 'string' }, { type: 'number' }] },
    },
  })
  assert.match(declaration, /choice\?: string \| number;/)
  assert.doesNotMatch(declaration, /choice\?: \{\} \|/)
})

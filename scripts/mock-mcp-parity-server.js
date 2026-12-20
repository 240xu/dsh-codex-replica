#!/usr/bin/env node
// Rich deterministic stdio MCP server for official-vs-replica MCP parity checks.
import { createInterface } from 'node:readline'

const SUPPORTED = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'])
const noInstructions = process.argv.includes('--no-instructions')
const instructions = noInstructions
  ? ''
  : process.env.MCP_PARITY_INSTRUCTIONS !== undefined
    ? process.env.MCP_PARITY_INSTRUCTIONS
    : 'Mock MCP server for parity tests.\nSecond line should be summarized to the first line.'

const richSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  title: 'RichInput',
  description: 'Rich tool input schema',
  properties: {
    mode: {
      type: 'string',
      description: 'Operation mode',
      enum: ['fast', 'safe'],
      default: 'fast',
    },
    nested: {
      type: 'object',
      description: 'Nested options',
      properties: {
        count: { type: 'integer', minimum: 0, maximum: 10, description: 'How many' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Labels' },
      },
      required: ['count'],
      additionalProperties: false,
    },
    choice: {
      anyOf: [
        { type: 'string' },
        { type: 'number' },
      ],
      description: 'Either string or number',
    },
  },
  required: ['mode'],
  additionalProperties: false,
}

const bigDescription = 'Big schema tool. ' + 'Detailed parameter documentation. '.repeat(150)
const bigSchema = {
  type: 'object',
  description: 'Large schema input',
  properties: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [
    `field_${i}`,
    { type: 'string', description: `Description for field ${i}: ` + 'x'.repeat(120) },
  ])),
  required: ['field_0'],
  additionalProperties: false,
}

const TOOLS = [
  {
    name: 'echo',
    title: 'Echo Tool',
    description: 'Echo text back with an ECHO prefix',
    annotations: { title: 'Echo Tool', readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Text to echo' } },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'rich',
    title: 'Rich Tool',
    description: 'Tool with a rich nested input schema',
    annotations: { readOnlyHint: true },
    inputSchema: richSchema,
  },
  {
    name: 'big',
    description: bigDescription,
    annotations: { readOnlyHint: true },
    inputSchema: bigSchema,
  },
  {
    name: 'structured',
    description: 'Return structuredContent alongside text content',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'multi',
    description: 'Return multiple text content blocks',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'fail',
    description: 'Return an MCP isError result',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'empty',
    description: 'Return no content blocks',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'output_schema',
    description: 'Declare an output schema and return matching structured content',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
    },
  },
  {
    name: 'output_schema_missing',
    description: 'Declare an output schema but omit structured content',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
    },
  },
  {
    name: 'rpc_error',
    description: 'Fail with a JSON-RPC error',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'kitchen',
    description: 'Kitchen sink schema probe',
    annotations: { readOnlyHint: true },
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: 'https://example.invalid/kitchen.json',
      title: 'KitchenSink',
      description: 'Kitchen sink schema',
      type: 'object',
      properties: {
        str: { type: 'string', minLength: 1, maxLength: 10, pattern: '^a', format: 'email', description: 'String field', default: 'x', examples: ['a'], title: 'StrTitle' },
        num: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 10, multipleOf: 2, description: 'Number field' },
        int: { type: 'integer', minimum: 1, maximum: 5, description: 'Int field' },
        bool: { type: 'boolean', const: true, description: 'Bool field' },
        arr: { type: 'array', items: { type: 'string', description: 'Item desc' }, minItems: 1, maxItems: 3, uniqueItems: true, description: 'Array field' },
        obj: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: true, patternProperties: { '^x': { type: 'string' } }, description: 'Obj field' },
        any: { anyOf: [{ type: 'string' }, { type: 'integer' }], description: 'Any field' },
        one: { oneOf: [{ type: 'string' }, { type: 'boolean' }], description: 'One field' },
        all: { allOf: [{ type: 'object', properties: { x: { type: 'string' } } }], description: 'All field' },
        en: { type: 'string', enum: ['a', 'b'], description: 'Enum field' },
        multi: { type: ['string', 'null'], description: 'Multi type' },
        nullable: { type: 'string', nullable: true, description: 'Nullable field' },
        noType: { description: 'No type field' },
        nestedArr: { type: 'array', items: { type: 'object', properties: { k: { type: 'string' } }, required: ['k'] }, description: 'Nested array' },
      },
      required: ['str'],
      additionalProperties: false,
      $defs: { foo: { type: 'string' } },
      definitions: { bar: { type: 'number' } },
    },
  },
  {
    name: 'unannotated',
    description: 'Tool without a read-only annotation',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
]

const RESOURCES = [
  { uri: 'mock://greeting', name: 'greeting', description: 'Greeting resource', mimeType: 'text/plain' },
  { uri: 'mock://second', name: 'second', description: 'Second resource', mimeType: 'text/plain' },
]
const RESOURCE_TEMPLATES = [
  { uriTemplate: 'mock://item/{id}', name: 'item', description: 'Item by id', mimeType: 'text/plain' },
]

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function handleRequest(message) {
  const { id, method, params } = message
  const reply = (result) => send({ jsonrpc: '2.0', id, result })
  const fail = (code, msg) => send({ jsonrpc: '2.0', id, error: { code, message: msg } })
  if (method === 'initialize') {
    const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : undefined
    const protocolVersion = requested !== undefined && SUPPORTED.has(requested) ? requested : '2025-11-25'
    reply({
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
      },
      serverInfo: { name: 'mock-mcp-parity', version: '1.2.3' },
      ...(instructions.length > 0 ? { instructions } : {}),
    })
    return
  }
  if (method === 'ping') { reply({}); return }
  if (method === 'tools/list') { reply({ tools: TOOLS }); return }
  if (method === 'tools/call') {
    const name = params?.name
    const args = params?.arguments ?? {}
    if (name === 'echo') {
      const text = typeof args.text === 'string' ? args.text : ''
      reply({ content: [{ type: 'text', text: `ECHO:${text}` }], isError: false })
      return
    }
    if (name === 'rich') {
      reply({ content: [{ type: 'text', text: `RICH:${JSON.stringify(args)}` }], isError: false })
      return
    }
    if (name === 'big') {
      reply({ content: [{ type: 'text', text: 'BIG-RESULT' }], isError: false })
      return
    }
    if (name === 'structured') {
      reply({
        content: [{ type: 'text', text: 'STRUCTURED-TEXT' }],
        structuredContent: { ok: true, count: 2 },
        isError: false,
      })
      return
    }
    if (name === 'multi') {
      reply({
        content: [
          { type: 'text', text: 'PART-ONE' },
          { type: 'text', text: 'PART-TWO' },
        ],
        isError: false,
      })
      return
    }
    if (name === 'fail') {
      reply({ content: [{ type: 'text', text: 'MCP-FAIL-TEXT' }], isError: true })
      return
    }
    if (name === 'empty') {
      reply({ content: [], isError: false })
      return
    }
    if (name === 'output_schema') {
      reply({
        content: [{ type: 'text', text: 'OUTPUT-SCHEMA-TEXT' }],
        structuredContent: { value: 'STRUCTURED-VALUE' },
        isError: false,
      })
      return
    }
    if (name === 'output_schema_missing') {
      reply({ content: [{ type: 'text', text: 'MISSING-STRUCTURED' }], isError: false })
      return
    }
    if (name === 'rpc_error') {
      fail(-32000, 'MCP-RPC-BOOM')
      return
    }
    if (name === 'kitchen') {
      reply({ content: [{ type: 'text', text: 'KITCHEN-OK' }], isError: false })
      return
    }
    if (name === 'unannotated') {
      reply({ content: [{ type: 'text', text: 'UNANNOTATED-OK' }], isError: false })
      return
    }
    fail(-32602, `unknown tool: ${String(name)}`)
    return
  }
  if (method === 'resources/list') { reply({ resources: RESOURCES }); return }
  if (method === 'resources/templates/list') { reply({ resourceTemplates: RESOURCE_TEMPLATES }); return }
  if (method === 'resources/read') {
    const uri = params?.uri
    if (uri === 'mock://greeting') {
      reply({ contents: [{ uri, mimeType: 'text/plain', text: 'MOCK-RESOURCE' }] })
      return
    }
    if (uri === 'mock://second') {
      reply({ contents: [{ uri, mimeType: 'text/plain', text: 'SECOND-RESOURCE' }] })
      return
    }
    const match = /^mock:\/\/item\/(.+)$/.exec(String(uri))
    if (match !== null) {
      reply({ contents: [{ uri, mimeType: 'text/plain', text: `ITEM:${match[1]}` }] })
      return
    }
    fail(-32002, `resource not found: ${String(uri)}`)
    return
  }
  fail(-32601, `method not found: ${String(method)}`)
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (trimmed.length === 0) return
  let message
  try { message = JSON.parse(trimmed) } catch { return }
  if (message === null || typeof message !== 'object') return
  if (message.id === undefined) return
  handleRequest(message)
})
rl.on('close', () => process.exit(0))

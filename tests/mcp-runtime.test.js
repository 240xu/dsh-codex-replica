import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createMcpResourceToolOverrides, wrapMcpToolDefinition } from '../src/mcp-runtime.js'

const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const TINY_WAV = 'UklGRkQDAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YSADAACAhoyRk5ORjYeAenRwbW1vc3l/hYuQk5OSjoiBfHVwbW1ucnd+hIqPk5OSj4mDfXZxbmxucXZ9g4mPkpOTj4qEfndybm1tcHV8gYiOkpOTkIuFf3lzb21tcHR6gIeNkZOTkYyGgHp0b21tb3N5gIaMkJOTkY2HgXt1cG1tbnJ4f4SLkJOTko6Jgnx2cW1tbnF3fYOKj5KUko+Kg313cW5tbXF2fIKJjpKTk5CLhH94cm5tbXB1e4GHjZGTk5CMhoB5c29tbW90eoCGjJGTk5GNh4B6dHBtbW9zeX+Fi5CTk5KOiIF8dXBtbW5yd36Eio+Tk5KPiYN9dnFubG5xdn2DiY+Sk5OPioR+d3JubW1wdXyBiI6Sk5OQi4V/eXNvbW1wdHqAh42Rk5ORjIaAenRvbW1vc3mAhoyQk5ORjYeBe3VwbW1ucnh/hIuQk5OSjomCfHZxbW1ucXd9g4qPkpSSj4qDfXdxbm1tcXZ8gomOkpOTkIuEf3hybm1tcHV7gYeNkZOTkIyGgHlzb21tb3R6gIaMkZOTkY2HgHp0cG1tb3N5f4WLkJOTko6IgXx1cG1tbnJ3foSKj5OTko+Jg312cW5sbnF2fYOJj5KTk4+KhH53cm5tbXB1fIGIjpKTk5CLhX95c29tbXB0eoCHjZGTk5GMhoB6dG9tbW9zeYCGjJCTk5GNh4F7dXBtbW5yeH+Ei5CTk5KOiYJ8dnFtbW5xd32Dio+SlJKPioN9d3FubW1xdnyCiY6Sk5OQi4R/eHJubW1wdXuBh42Rk5OQjIaAeXNvbW1vdHqAhoyRk5ORjYeAenRwbW1vc3l/hYuQk5OSjoiBfHVwbW1ucnd+hIqPk5OSj4mDfXZxbmxucXZ9g4mPkpOTj4qEfndybm1tcHV8gYiOkpOTkIuFf3lzb21tcHR6gIeNkZOTkYyGgHp0b21tb3N5gIaMkJOTkY2HgXt1cG1tbnJ4f4SLkJOTko6Jgnx2cW1tbnF3fYOKj5KUko+Kg313cW5tbXF2fIKJjpKTk5CLhH94cm5tbXB1e4GHjZGTk5CMhoB5c29tbW90eg=='

const RESOURCE_LINK = {
  name: 'linked',
  title: 'Linked Resource',
  uri: 'mock://linked',
  description: 'A linked resource',
  mimeType: 'text/plain',
  size: 42,
  annotations: { audience: ['user'], priority: 0.5 },
  type: 'resource_link',
}
const CANONICAL_RESOURCE_LINK = {
  type: 'resource_link',
  uri: 'mock://linked',
  name: 'linked',
  title: 'Linked Resource',
  description: 'A linked resource',
  mimeType: 'text/plain',
  size: 42,
  annotations: { audience: ['user'], priority: 0.5 },
}

function deferredTool(execute) {
  return {
    name: 'mcp__mock__content_blocks',
    description: 'Return content blocks',
    parameters: { type: 'object', properties: {} },
    execute,
  }
}

test('wrapped MCP values strip host attachment metadata and restore canonical content-block key order', async () => {
  const definition = deferredTool(async () => ({
    content: [
      { type: 'text', text: 'BLOCK-ONE' },
      { type: 'image', data: TINY_PNG, mimeType: 'image/png', attachment: { attachmentId: 'sha256:host' } },
      { type: 'audio', data: TINY_WAV, mimeType: 'audio/wav' },
      RESOURCE_LINK,
      { type: 'resource', resource: { mimeType: 'text/plain', text: 'EMBEDDED-TEXT', uri: 'mock://embedded' } },
    ],
    isError: false,
  }))
  const wrapped = wrapMcpToolDefinition(definition)
  const value = await wrapped.execute({}, {})
  assert.equal(value.isError, false)
  assert.deepEqual(value.content, [
    { type: 'text', text: 'BLOCK-ONE' },
    { type: 'image', data: TINY_PNG, mimeType: 'image/png' },
    { type: 'audio', data: TINY_WAV, mimeType: 'audio/wav' },
    CANONICAL_RESOURCE_LINK,
    { type: 'resource', resource: { uri: 'mock://embedded', mimeType: 'text/plain', text: 'EMBEDDED-TEXT' } },
  ])
  assert.deepEqual(Object.keys(value), ['content', 'isError'])
  assert.equal(JSON.stringify(value.content[3]), JSON.stringify(CANONICAL_RESOURCE_LINK))
})

test('wrapped MCP render emits header, image/audio data URLs, and canonical JSON for resource blocks', async () => {
  const definition = deferredTool(async () => ({
    content: [
      { type: 'text', text: 'BLOCK-ONE' },
      { type: 'image', data: TINY_PNG, mimeType: 'image/png', attachment: { attachmentId: 'sha256:host' } },
      { type: 'audio', data: TINY_WAV, mimeType: 'audio/wav' },
      RESOURCE_LINK,
    ],
    isError: false,
  }))
  const wrapped = wrapMcpToolDefinition(definition)
  const value = await wrapped.execute({}, {})
  const blocks = wrapped.output.render({}, value)
  assert.match(blocks[0].text, /^Wall time: [0-9.]+ seconds\nOutput:$/)
  assert.deepEqual(blocks.slice(1), [
    { type: 'text', text: 'BLOCK-ONE' },
    { type: 'image', dataUrl: `data:image/png;base64,${TINY_PNG}` },
    { type: 'audio', audioUrl: `data:audio/wav;base64,${TINY_WAV}` },
    { type: 'text', text: JSON.stringify(CANONICAL_RESOURCE_LINK) },
  ])
})

test('wrapped MCP render prefers non-null structuredContent as a single JSON text block', async () => {
  const definition = deferredTool(async () => ({
    content: [{ type: 'text', text: 'IGNORED' }, { type: 'image', data: TINY_PNG, mimeType: 'image/png' }],
    structuredContent: { value: 'STRUCTURED', nested: { n: 1 } },
    isError: false,
  }))
  const wrapped = wrapMcpToolDefinition(definition)
  const value = await wrapped.execute({}, {})
  assert.deepEqual(value.structuredContent, { value: 'STRUCTURED', nested: { n: 1 } })
  const blocks = wrapped.output.render({}, value)
  assert.equal(blocks.length, 1)
  assert.match(blocks[0].text, /^Wall time: [0-9.]+ seconds\nOutput:\n\{"value":"STRUCTURED","nested":\{"n":1\}\}$/)
})

test('wrapped MCP render treats null structuredContent as absent and preserves data URLs', async () => {
  const definition = deferredTool(async () => ({
    content: [
      { type: 'text', text: 'NULL-STRUCTURED' },
      { type: 'image', data: `data:image/png;base64,${TINY_PNG}`, mimeType: 'image/png' },
      { type: 'audio', data: `data:audio/wav;base64,${TINY_WAV}`, mimeType: 'audio/wav' },
    ],
    structuredContent: null,
    isError: false,
  }))
  const wrapped = wrapMcpToolDefinition(definition)
  const value = await wrapped.execute({}, {})
  assert.equal(value.structuredContent, null)
  const blocks = wrapped.output.render({}, value)
  assert.deepEqual(blocks.slice(1), [
    { type: 'text', text: 'NULL-STRUCTURED' },
    { type: 'image', dataUrl: `data:image/png;base64,${TINY_PNG}` },
    { type: 'audio', audioUrl: `data:audio/wav;base64,${TINY_WAV}` },
  ])
})

test('wrapped MCP render serializes malformed media blocks as JSON text', async () => {
  const definition = deferredTool(async () => ({
    content: [
      { type: 'image', mimeType: 'image/png' },
      { type: 'audio', mimeType: 'audio/wav' },
    ],
    isError: false,
  }))
  const wrapped = wrapMcpToolDefinition(definition)
  const blocks = wrapped.output.render({}, {
    content: [
      { type: 'image', mimeType: 'image/png' },
      { type: 'audio', mimeType: 'audio/wav' },
    ],
    isError: false,
  })
  assert.deepEqual(blocks.slice(1), [
    { type: 'text', text: JSON.stringify({ type: 'image', mimeType: 'image/png' }) },
    { type: 'text', text: JSON.stringify({ type: 'audio', mimeType: 'audio/wav' }) },
  ])
})

test('wrapped MCP render follows from_mcp_content_block media aliases and defaults', async () => {
  const definition = deferredTool(async () => ({ content: [], isError: false }))
  const wrapped = wrapMcpToolDefinition(definition)
  const blocks = wrapped.output.render({}, {
    content: [
      { type: 'image', data: TINY_PNG },
      { type: 'image', data: TINY_PNG, mime_type: 'image/png' },
      { type: 'audio', data: TINY_WAV, mimeType: 'audio/wav' },
    ],
    isError: false,
  })
  assert.deepEqual(blocks.slice(1), [
    { type: 'image', dataUrl: `data:application/octet-stream;base64,${TINY_PNG}` },
    { type: 'image', dataUrl: `data:image/png;base64,${TINY_PNG}` },
    { type: 'audio', audioUrl: `data:audio/wav;base64,${TINY_WAV}` },
  ])
})

test('wrapped MCP values normalize typed content blocks, drop unknown fields, and keep rmcp field order', async () => {
  const definition = deferredTool(async () => ({
    content: [
      {
        type: 'text',
        text: 'TEXT',
        extra: 'DROP',
        annotations: { priority: 0.5, audience: ['user'], extraAnn: 'DROP' },
        _meta: { keep: 1 },
      },
      {
        type: 'image',
        data: TINY_PNG,
        mimeType: 'image/png',
        extra: 'DROP',
        attachment: { attachmentId: 'sha256:host' },
        annotations: { priority: 0.5, audience: ['user'] },
        _meta: { keep: 2 },
      },
      {
        type: 'resource_link',
        uri: 'mock://linked',
        name: 'linked',
        title: 'T',
        description: 'D',
        mimeType: 'text/plain',
        size: 42,
        extra: 'DROP',
        annotations: { priority: 0.5, audience: ['user'] },
        icons: [{ sizes: ['48x48'], src: 'mock://icon', mimeType: 'image/png', theme: 'light', extra: 'DROP' }],
        _meta: { keep: 3 },
      },
      {
        type: 'resource',
        resource: {
          uri: 'mock://embedded',
          mimeType: 'text/plain',
          text: 'X',
          _meta: { keep: 4 },
          extra: 'DROP',
        },
        annotations: { priority: 0.5, audience: ['user'] },
        _meta: { keep: 5 },
        extra: 'DROP',
      },
    ],
    isError: false,
  }))
  const wrapped = wrapMcpToolDefinition(definition)
  const value = await wrapped.execute({}, {})
  assert.deepEqual(value.content.map((block) => JSON.stringify(block)), [
    '{"type":"text","text":"TEXT","_meta":{"keep":1},"annotations":{"audience":["user"],"priority":0.5}}',
    `{"type":"image","data":"${TINY_PNG}","mimeType":"image/png","_meta":{"keep":2},"annotations":{"audience":["user"],"priority":0.5}}`,
    '{"type":"resource_link","uri":"mock://linked","name":"linked","title":"T","description":"D","mimeType":"text/plain","size":42,"icons":[{"src":"mock://icon","mimeType":"image/png","sizes":["48x48"],"theme":"light"}],"_meta":{"keep":3},"annotations":{"audience":["user"],"priority":0.5}}',
    '{"type":"resource","resource":{"uri":"mock://embedded","mimeType":"text/plain","text":"X","_meta":{"keep":4}},"_meta":{"keep":5},"annotations":{"audience":["user"],"priority":0.5}}',
  ])
})

test('wrapped MCP render emits encrypted_content items and prefers them over structuredContent', async () => {
  const definition = deferredTool(async () => ({
    content: [
      { type: 'text', text: 'PLAIN-FIRST' },
      { type: 'text', text: 'ENC-ONE', _meta: { 'codex/encryptedContent': true } },
      { type: 'text', text: 'FLAG-FALSE', _meta: { 'codex/encryptedContent': false } },
      { type: 'text', text: 'FLAG-STRING', _meta: { 'codex/encryptedContent': 'true' } },
      { type: 'image', data: TINY_PNG, mimeType: 'image/png' },
      { type: 'resource_link', uri: 'mock://linked', name: 'linked' },
    ],
    structuredContent: { ignored: true },
    isError: false,
  }))
  const wrapped = wrapMcpToolDefinition(definition)
  const value = await wrapped.execute({}, {})
  assert.deepEqual(value.structuredContent, { ignored: true })
  const blocks = wrapped.output.render({}, value)
  assert.match(blocks[0].text, /^Wall time: [0-9.]+ seconds\nOutput:$/)
  assert.deepEqual(blocks.slice(1), [
    { type: 'text', text: 'PLAIN-FIRST' },
    { type: 'encrypted_content', encrypted_content: 'ENC-ONE' },
    { type: 'text', text: 'FLAG-FALSE' },
    { type: 'text', text: 'FLAG-STRING' },
    { type: 'image', dataUrl: `data:image/png;base64,${TINY_PNG}` },
    { type: 'text', text: JSON.stringify({ type: 'resource_link', uri: 'mock://linked', name: 'linked' }) },
  ])
})

test('wrapped MCP execute rejects malformed typed content blocks with official tool-call error', async () => {
  const invalidContents = [
    [{ type: 'text' }],
    [{ type: 'text', text: 123 }],
    [{ type: 'mystery', foo: 1 }],
    [{ type: 'image', data: TINY_PNG }],
    [{ type: 'image', data: TINY_PNG, mime_type: 'image/png' }],
    [{ type: 'audio', data: TINY_WAV }],
    [{ type: 'resource_link', uri: 'mock://missing-name' }],
    [{ type: 'resource', resource: { uri: 'mock://missing-content' } }],
  ]
  for (const content of invalidContents) {
    const wrapped = wrapMcpToolDefinition(deferredTool(async () => ({ content, isError: false })))
    const value = await wrapped.execute({}, {})
    assert.deepEqual(value, {
      content: [{
        type: 'text',
        text: 'tool call error: tool call failed for `mock/content_blocks`\n\nCaused by:\n    Unexpected response type',
      }],
      isError: true,
    })
    const blocks = wrapped.output.render({}, value)
    assert.match(blocks[0].text, /^Wall time: [0-9.]+ seconds\nOutput:$/)
    assert.deepEqual(blocks.slice(1), value.content)
  }
})

test('wrapped MCP execute sanitizes unsupported audio for classic models but keeps it for audio models', async () => {
  const definition = deferredTool(async () => ({
    content: [
      { type: 'text', text: 'TEXT' },
      { type: 'audio', data: TINY_WAV, mimeType: 'audio/wav' },
      { type: 'image', data: TINY_PNG, mimeType: 'image/png' },
    ],
    isError: false,
  }))
  const wrapped = wrapMcpToolDefinition(definition)
  const classic = await wrapped.execute({}, { agent: { session: { header: { config: { model: 'gpt-5.5' } } } } })
  assert.deepEqual(classic.content, [
    { type: 'text', text: 'TEXT' },
    { type: 'text', text: '<audio content omitted because you do not support audio input>' },
    { type: 'image', data: TINY_PNG, mimeType: 'image/png' },
  ])
  const astra = await wrapped.execute({}, { agent: { session: { header: { config: { model: 'gpt-6.3-astra' } } } } })
  assert.deepEqual(astra.content, [
    { type: 'text', text: 'TEXT' },
    { type: 'audio', data: TINY_WAV, mimeType: 'audio/wav' },
    { type: 'image', data: TINY_PNG, mimeType: 'image/png' },
  ])
  const unknown = await wrapped.execute({}, { agent: { session: { header: { config: { model: 'deepseek-v4.1-flash' } } } } })
  assert.deepEqual(unknown.content, [
    { type: 'text', text: 'TEXT' },
    { type: 'text', text: '<audio content omitted because you do not support audio input>' },
    { type: 'image', data: TINY_PNG, mimeType: 'image/png' },
  ])
})

test('wrapped MCP treats missing content as empty and validates optional typed fields', async () => {
  for (const result of [{ isError: false }, { content: null, isError: false }]) {
    const wrapped = wrapMcpToolDefinition(deferredTool(async () => result))
    assert.deepEqual(await wrapped.execute({}, {}), { content: [], isError: false })
  }
  const valid = await wrapMcpToolDefinition(deferredTool(async () => ({
    content: [
      { type: 'text', text: 'A', annotations: { audience: ['user'], extra: 1 }, _meta: null },
      { type: 'resource_link', uri: 'mock://x', name: 'x', size: 42, icons: [{ src: 'mock://i' }] },
      { type: 'resource', resource: { uri: 'mock://x', text: 'X' } },
      { type: 'resource', resource: { uri: 'mock://x', mimeType: 'text/plain', text: 'T', blob: 'WA==' } },
    ],
    isError: false,
  }))).execute({}, {})
  assert.deepEqual(valid.content, [
    { type: 'text', text: 'A', annotations: { audience: ['user'] } },
    { type: 'resource_link', uri: 'mock://x', name: 'x', size: 42, icons: [{ src: 'mock://i' }] },
    { type: 'resource', resource: { uri: 'mock://x', text: 'X' } },
    { type: 'resource', resource: { uri: 'mock://x', mimeType: 'text/plain', text: 'T' } },
  ])
  for (const content of [
    [{ type: 'text', text: 'A', annotations: { priority: 'high' } }],
    [{ type: 'text', text: 'A', annotations: { audience: ['system'] } }],
    [{ type: 'text', text: 'A', _meta: 'x' }],
    [{ type: 'resource_link', uri: 'mock://x', name: 'x', icons: [{ src: 123 }] }],
    [{ type: 'resource_link', uri: 'mock://x', name: 'x', size: 42.5 }],
    [{ type: 'resource_link', uri: 'mock://x', name: 'x', size: -1 }],
  ]) {
    const wrapped = wrapMcpToolDefinition(deferredTool(async () => ({ content, isError: false })))
    assert.deepEqual(await wrapped.execute({}, {}), {
      content: [{
        type: 'text',
        text: 'tool call error: tool call failed for `mock/content_blocks`\n\nCaused by:\n    Unexpected response type',
      }],
      isError: true,
    })
  }
})

function resourceService(servers) {
  const layers = {
    merge(_agent, select) {
      return select({ servers })
    },
  }
  return { layers }
}

test('list_mcp_resources rejects cursor without server and trims optional strings', async () => {
  const requests = []
  const provider = {
    async request(request) {
      requests.push(request)
      return { resources: [] }
    },
  }
  const service = resourceService(new Map([['mock', provider]]))
  const overrides = createMcpResourceToolOverrides(service)
  const list = overrides.get('list_mcp_resources')
  await assert.rejects(
    () => list.execute({ cursor: 'res-page-2' }, {}),
    /^Error: cursor can only be used when a server is specified$/,
  )
  assert.equal(requests.length, 0)
  const result = await list.execute({ server: '  mock  ', cursor: '   ' }, {})
  assert.equal(result, JSON.stringify({ server: 'mock', resources: [] }))
  assert.deepEqual(requests, [{ method: 'resources/list' }])
})

test('aggregate resource listing follows nextCursor for every server, sorts by server, and omits nextCursor', async () => {
  const calls = []
  const server = (name) => ({
    async request(request) {
      calls.push([name, request])
      if (request.method === 'resources/list') {
        if (request.cursor === undefined) {
          return { resources: [{ uri: `${name}://one`, name: `${name}-one` }], nextCursor: 'p2' }
        }
        if (request.cursor === 'p2') {
          return { resources: [{ uri: `${name}://two`, name: `${name}-two` }] }
        }
      }
      if (request.method === 'resources/templates/list') {
        return { resourceTemplates: [{ uriTemplate: `${name}://item/{id}`, name: `${name}-item` }] }
      }
      throw new Error('unexpected request')
    },
  })
  const service = resourceService(new Map([['beta', server('beta')], ['alpha', server('alpha')]]))
  const overrides = createMcpResourceToolOverrides(service)
  const list = overrides.get('list_mcp_resources')
  const templates = overrides.get('list_mcp_resource_templates')
  const resourcesJson = await list.execute({}, {})
  assert.equal(resourcesJson, JSON.stringify({
    resources: [
      { server: 'alpha', uri: 'alpha://one', name: 'alpha-one' },
      { server: 'alpha', uri: 'alpha://two', name: 'alpha-two' },
      { server: 'beta', uri: 'beta://one', name: 'beta-one' },
      { server: 'beta', uri: 'beta://two', name: 'beta-two' },
    ],
  }))
  const templatesJson = await templates.execute({}, {})
  assert.equal(templatesJson, JSON.stringify({
    resourceTemplates: [
      { server: 'alpha', uriTemplate: 'alpha://item/{id}', name: 'alpha-item' },
      { server: 'beta', uriTemplate: 'beta://item/{id}', name: 'beta-item' },
    ],
  }))
  assert.deepEqual(calls.filter(([name]) => name === 'alpha'), [
    ['alpha', { method: 'resources/list' }],
    ['alpha', { method: 'resources/list', cursor: 'p2' }],
    ['alpha', { method: 'resources/templates/list' }],
  ])
})

test('single-server resource listing forwards cursor and translates JSON-RPC errors to official wording', async () => {
  const requests = []
  const provider = {
    async request(request) {
      requests.push(request)
      if (request.cursor === 'bad') {
        throw new Error('MCP resources/list failed: JSON-RPC error -32602: invalid cursor: bad')
      }
      if (request.cursor === 'res-page-2') {
        return { resources: [{ uri: 'mock://page2', name: 'page2' }] }
      }
      return { resources: [{ uri: 'mock://page1', name: 'page1' }], nextCursor: 'res-page-2' }
    },
  }
  const service = resourceService(new Map([['mock', provider]]))
  const overrides = createMcpResourceToolOverrides(service)
  const list = overrides.get('list_mcp_resources')
  assert.equal(
    await list.execute({ server: 'mock' }, {}),
    JSON.stringify({ server: 'mock', resources: [{ server: 'mock', uri: 'mock://page1', name: 'page1' }], nextCursor: 'res-page-2' }),
  )
  assert.equal(
    await list.execute({ server: 'mock', cursor: 'res-page-2' }, {}),
    JSON.stringify({ server: 'mock', resources: [{ server: 'mock', uri: 'mock://page2', name: 'page2' }] }),
  )
  await assert.rejects(
    () => list.execute({ server: 'mock', cursor: 'bad' }, {}),
    /^Error: resources\/list failed: resources\/list failed for `mock`: Mcp error: -32602: invalid cursor: bad$/,
  )
  assert.deepEqual(requests, [
    { method: 'resources/list' },
    { method: 'resources/list', cursor: 'res-page-2' },
    { method: 'resources/list', cursor: 'bad' },
  ])
})

test('rmcp typed validation restricts icon themes, top-level metadata, and isError shapes', async () => {
  const invalidResult = {
    content: [{
      type: 'text',
      text: 'tool call error: tool call failed for `mock/content_blocks`\n\nCaused by:\n    Unexpected response type',
    }],
    isError: true,
  }
  const invalidResults = [
    { content: [{ type: 'resource_link', uri: 'mock://i', name: 'i', icons: [{ src: 'mock://i', theme: 'sepia' }] }], isError: false },
    { content: [{ type: 'resource_link', uri: 'mock://i', name: 'i', icons: [{ src: 'mock://i', sizes: [48] }] }], isError: false },
    { content: [{ type: 'text', text: 'A' }], isError: 'true' },
    { content: [{ type: 'text', text: 'A' }], _meta: 'bad', isError: false },
    { content: 'bad', isError: false },
  ]
  for (const result of invalidResults) {
    const wrapped = wrapMcpToolDefinition(deferredTool(async () => result))
    assert.deepEqual(await wrapped.execute({}, {}), invalidResult)
  }

  const valid = await wrapMcpToolDefinition(deferredTool(async () => ({
    content: [
      { type: 'resource_link', uri: 'mock://i', name: 'i', icons: [{ src: 'mock://icon', mimeType: 'image/png', sizes: [], theme: 'light' }] },
      { type: 'resource_link', uri: 'mock://j', name: 'j', icons: [{ src: 'mock://icon', theme: 'dark' }] },
    ],
    _meta: { dropped: true },
    extra: 'DROP',
    isError: false,
  }))).execute({}, {})
  assert.equal(JSON.stringify(valid), JSON.stringify({
    content: [
      { type: 'resource_link', uri: 'mock://i', name: 'i', icons: [{ src: 'mock://icon', mimeType: 'image/png', sizes: [], theme: 'light' }] },
      { type: 'resource_link', uri: 'mock://j', name: 'j', icons: [{ src: 'mock://icon', theme: 'dark' }] },
    ],
    isError: false,
  }))

  const missingIsError = await wrapMcpToolDefinition(deferredTool(async () => ({
    content: [{ type: 'text', text: 'A' }],
    isError: null,
    _meta: { dropped: true },
  }))).execute({}, {})
  assert.equal(JSON.stringify(missingIsError), JSON.stringify({ content: [{ type: 'text', text: 'A' }] }))

  const structuredNull = await wrapMcpToolDefinition(deferredTool(async () => ({
    content: [{ type: 'text', text: 'A' }],
    structuredContent: null,
    isError: false,
  }))).execute({}, {})
  assert.equal(JSON.stringify(structuredNull), JSON.stringify({
    content: [{ type: 'text', text: 'A' }],
    structuredContent: null,
    isError: false,
  }))
})

test('wrapped MCP render carries valid codex/imageDetail metadata for per-model resolution', async () => {
  const wrapped = wrapMcpToolDefinition(deferredTool(async () => ({
    content: [
      { type: 'image', data: TINY_PNG, mimeType: 'image/png', _meta: { 'codex/imageDetail': 'low' } },
      { type: 'image', data: TINY_PNG, mimeType: 'image/png', _meta: { 'codex/imageDetail': 'auto' } },
      { type: 'image', data: TINY_PNG, mimeType: 'image/png', _meta: { 'codex/imageDetail': 'original' } },
      { type: 'image', data: TINY_PNG, mimeType: 'image/png', _meta: { 'codex/imageDetail': 'bogus' } },
      { type: 'image', data: TINY_PNG, mimeType: 'image/png' },
    ],
    isError: false,
  })))
  const value = await wrapped.execute({}, {})
  const blocks = wrapped.output.render({}, value)
  const url = `data:image/png;base64,${TINY_PNG}`
  assert.deepEqual(blocks.slice(1), [
    { type: 'image', dataUrl: url, detail: 'low' },
    { type: 'image', dataUrl: url, detail: 'auto' },
    { type: 'image', dataUrl: url, detail: 'original' },
    { type: 'image', dataUrl: url },
    { type: 'image', dataUrl: url },
  ])
})

test('resource tools normalize rmcp item order, drop unknown fields, and validate read arguments', async () => {
  const provider = {
    async request(request) {
      if (request.method === 'resources/list') {
        return {
          resources: [{
            annotations: { extra: 'DROP', lastModified: 'x', priority: 0.5, audience: ['user'] },
            extra: 'DROP',
            _meta: { keep: 1 },
            size: 123,
            mimeType: 'text/plain',
            description: 'desc',
            title: 'Title',
            name: 'r',
            uri: 'mock://r',
            icons: [{ theme: 'light', sizes: ['48x48'], mimeType: 'image/png', src: 'mock://i', extra: 'DROP' }],
          }],
        }
      }
      if (request.method === 'resources/templates/list') {
        return {
          resourceTemplates: [{
            extra: 'DROP',
            annotations: { extra: 'DROP', priority: 0.25, audience: ['assistant'] },
            _meta: { keep: 2 },
            mimeType: 'text/plain',
            description: 'tdesc',
            title: 'TT',
            name: 't',
            uriTemplate: 'mock://t/{id}',
            icons: [{ theme: 'dark', src: 'mock://ti', extra: 'DROP' }],
          }],
        }
      }
      if (request.method === 'resources/read') {
        if (request.uri === 'mock://missing') {
          throw new Error('MCP resources/read failed: JSON-RPC error -32002: resource not found: mock://missing')
        }
        return {
          extra: 'DROP',
          _meta: { keepTop: 1 },
          contents: [
            { extra: 'DROP', _meta: { keep: 1 }, text: 'TXT', mimeType: 'text/plain', uri: 'mock://r' },
            { uri: 'mock://b', blob: 'WA==' },
          ],
        }
      }
      throw new Error('unexpected request')
    },
  }
  const service = resourceService(new Map([['mock', provider]]))
  const overrides = createMcpResourceToolOverrides(service)
  assert.equal(
    await overrides.get('list_mcp_resources').execute({ server: 'mock' }, {}),
    JSON.stringify({
      server: 'mock',
      resources: [{
        server: 'mock',
        uri: 'mock://r',
        name: 'r',
        title: 'Title',
        description: 'desc',
        mimeType: 'text/plain',
        size: 123,
        icons: [{ src: 'mock://i', mimeType: 'image/png', sizes: ['48x48'], theme: 'light' }],
        _meta: { keep: 1 },
        annotations: { audience: ['user'], priority: 0.5, lastModified: 'x' },
      }],
    }),
  )
  assert.equal(
    await overrides.get('list_mcp_resource_templates').execute({ server: 'mock' }, {}),
    JSON.stringify({
      server: 'mock',
      resourceTemplates: [{
        server: 'mock',
        uriTemplate: 'mock://t/{id}',
        name: 't',
        title: 'TT',
        description: 'tdesc',
        mimeType: 'text/plain',
        icons: [{ src: 'mock://ti', theme: 'dark' }],
        _meta: { keep: 2 },
        annotations: { audience: ['assistant'], priority: 0.25 },
      }],
    }),
  )
  const read = overrides.get('read_mcp_resource')
  assert.equal(
    await read.execute({ server: 'mock', uri: '  mock://r  ' }, {}),
    JSON.stringify({
      server: 'mock',
      uri: 'mock://r',
      contents: [
        { uri: 'mock://r', mimeType: 'text/plain', text: 'TXT', _meta: { keep: 1 } },
        { uri: 'mock://b', blob: 'WA==' },
      ],
      _meta: { keepTop: 1 },
    }),
  )
  await assert.rejects(
    () => read.execute({ server: 'mock', uri: 'mock://missing' }, {}),
    /^Error: resources\/read failed: resources\/read failed for `mock` \(mock:\/\/missing\): Mcp error: -32002: resource not found: mock:\/\/missing$/,
  )
  await assert.rejects(() => read.execute({ server: 'mock', uri: '   ' }, {}), /^Error: uri must be provided$/)
  await assert.rejects(() => read.execute({ server: '   ', uri: 'mock://r' }, {}), /^Error: server must be provided$/)
})

test('resource tools reject malformed results with official wording and keep rmcp-normalized reads', async () => {
  const provider = {
    async request(request) {
      if (request.method === 'resources/list') {
        if (request.cursor === 'missing') return {}
        if (request.cursor === 'bad-theme') {
          return { resources: [{ uri: 'mock://x', name: 'x', icons: [{ src: 's', theme: 'sepia' }] }] }
        }
        if (request.cursor === 'null-cursor') return { resources: [], nextCursor: null }
        if (request.cursor === 'empty-cursor') return { resources: [], nextCursor: '' }
        return { resources: [{ uri: 'mock://x', name: 'x', extra: 1 }] }
      }
      if (request.method === 'resources/templates/list') {
        if (request.cursor === 'missing') return {}
        return { resourceTemplates: [{ uriTemplate: 'mock://t/{id}', name: 't', extra: 1 }] }
      }
      if (request.method === 'resources/read') {
        if (request.uri === 'mock://missing-contents') return {}
        if (request.uri === 'mock://missing-text') return { contents: [{ uri: 'mock://x' }] }
        if (request.uri === 'mock://bad-meta') return { contents: [{ uri: 'mock://x', text: 'x' }], _meta: 'bad' }
        if (request.uri === 'mock://both') {
          return {
            extra: 'DROP',
            _meta: { keep: 1 },
            contents: [{ uri: 'mock://x', mimeType: 'text/plain', text: 'T', blob: 'WA==', annotations: { priority: 0.5 } }],
          }
        }
      }
      throw new Error('unexpected request')
    },
  }
  const service = resourceService(new Map([['mock', provider]]))
  const overrides = createMcpResourceToolOverrides(service)
  const list = overrides.get('list_mcp_resources')
  const templates = overrides.get('list_mcp_resource_templates')
  const read = overrides.get('read_mcp_resource')
  await assert.rejects(
    () => list.execute({ server: 'mock', cursor: 'missing' }, {}),
    /^Error: resources\/list failed: resources\/list failed for `mock`: Unexpected response type$/,
  )
  await assert.rejects(
    () => list.execute({ server: 'mock', cursor: 'bad-theme' }, {}),
    /^Error: resources\/list failed: resources\/list failed for `mock`: Unexpected response type$/,
  )
  assert.equal(
    await list.execute({ server: 'mock', cursor: 'null-cursor' }, {}),
    JSON.stringify({ server: 'mock', resources: [] }),
  )
  assert.equal(
    await list.execute({ server: 'mock', cursor: 'empty-cursor' }, {}),
    JSON.stringify({ server: 'mock', resources: [], nextCursor: '' }),
  )
  assert.equal(
    await list.execute({ server: 'mock' }, {}),
    JSON.stringify({ server: 'mock', resources: [{ server: 'mock', uri: 'mock://x', name: 'x' }] }),
  )
  await assert.rejects(
    () => templates.execute({ server: 'mock', cursor: 'missing' }, {}),
    /^Error: resources\/templates\/list failed: resources\/templates\/list failed for `mock`: Unexpected response type$/,
  )
  assert.equal(
    await templates.execute({ server: 'mock' }, {}),
    JSON.stringify({ server: 'mock', resourceTemplates: [{ server: 'mock', uriTemplate: 'mock://t/{id}', name: 't' }] }),
  )
  for (const [uri, error] of [
    ['mock://missing-contents', 'missing-contents'],
    ['mock://missing-text', 'missing-text'],
    ['mock://bad-meta', 'bad-meta'],
  ]) {
    await assert.rejects(
      () => read.execute({ server: 'mock', uri }, {}),
      new RegExp(`^Error: resources/read failed: resources/read failed for \`mock\` \\(${uri.replace(/[/.]/g, '\\$&')}\\): Unexpected response type$`),
    )
  }
  assert.equal(
    await read.execute({ server: 'mock', uri: 'mock://both' }, {}),
    JSON.stringify({
      server: 'mock',
      uri: 'mock://both',
      contents: [{ uri: 'mock://x', mimeType: 'text/plain', text: 'T' }],
      _meta: { keep: 1 },
    }),
  )
})

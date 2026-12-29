import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  lookupHostMcpToolOutputSchema,
  patchHostAjvModule,
  patchHostMcpModule,
  redactHostMcpResult,
} from '../src/mcp-host-bridge.js'

class FakeCodec {
  constructor(era = '2025-11-25') {
    this.era = era
  }

  hasRequestMethod() {
    return true
  }

  validateResult(method, raw) {
    if (method === 'tools/call' && raw?.structuredContent === null) {
      return { ok: false, reason: 'invalid', message: 'expected record, received null' }
    }
    return { ok: true, value: raw }
  }

  decodeResult(method, raw) {
    if (method === 'tools/call' && raw?.structuredContent === null) {
      return { kind: 'invalid', error: new Error('Invalid result for tools/call: expected record, received null') }
    }
    return { kind: 'complete', result: raw }
  }
}

class FakeProtocol {
  _resolveOutboundCodec() {
    return new FakeCodec()
  }

  async request(request, schemaOrOptions) {
    const codec = this._resolveOutboundCodec(request.method)
    const decoded = codec.decodeResult(request.method, this.responses[request.method])
    if (decoded.kind !== 'complete') throw decoded.error
    if (schemaOrOptions?.['~standard'] !== undefined) {
      const validated = schemaOrOptions['~standard'].validate(decoded.result)
      if (validated.issues !== undefined) throw new Error(validated.issues[0].message)
      return validated.value
    }
    const outcome = codec.validateResult(request.method, decoded.result)
    if (!outcome.ok) throw new Error(outcome.message)
    return outcome.value
  }
}

class FakeClient extends FakeProtocol {
  constructor(responses) {
    super()
    this.responses = responses
    this.requests = []
    this.listResourceCalls = []
  }

  async request(request, schemaOrOptions) {
    this.requests.push(request)
    return await super.request(request, schemaOrOptions)
  }

  async listResources(params) {
    this.listResourceCalls.push(params)
    if (params?.cursor !== undefined) return { resources: [{ uri: 'page2' }] }
    return { resources: [{ uri: 'page1' }, { uri: 'page2' }] }
  }

  async listResourceTemplates(params) {
    this.listResourceCalls.push(params)
    if (params?.cursor !== undefined) return { resourceTemplates: [{ uriTemplate: 'page2' }] }
    return { resourceTemplates: [{ uriTemplate: 'page1' }, { uriTemplate: 'page2' }] }
  }
}

test('host MCP patch captures raw tools/call results only inside the ALS capture scope', async () => {
  const raw = {
    content: [{ type: 'text', text: 'NULL-STRUCTURED' }],
    structuredContent: null,
    isError: false,
  }
  const Client = class extends FakeClient {}
  const module = { Client }
  const state = patchHostMcpModule(module)
  assert.ok(state)
  const client = new Client({ 'tools/call': raw })

  await assert.rejects(
    () => client.request({ method: 'tools/call' }),
    /expected record, received null/,
  )

  const store = {}
  const result = await state.als.run(store, () => client.request({ method: 'tools/call' }))
  assert.equal(result, raw)
  assert.equal(store.rawResult, raw)
  assert.equal(patchHostMcpModule(module), state, 'patching must be idempotent across plugin reloads')
})

test('host MCP patch unwraps modern complete results', async () => {
  const Client = class extends FakeClient {}
  const state = patchHostMcpModule({ Client })
  const raw = { resultType: 'complete', content: [{ type: 'text', text: 'OK' }], isError: false }
  const client = new Client({ 'tools/call': raw })
  const store = {}
  const result = await state.als.run(store, () => client.request({ method: 'tools/call' }))
  assert.deepEqual(result, { content: [{ type: 'text', text: 'OK' }], isError: false })
  assert.deepEqual(store.rawResult, { content: [{ type: 'text', text: 'OK' }], isError: false })
})

test('host MCP patch keeps no-cursor listResources single-page only under the resource scope', async () => {
  const Client = class extends FakeClient {}
  const state = patchHostMcpModule({ Client })
  const client = new Client({
    'resources/list': { resources: [{ uri: 'page1' }], nextCursor: 'res-page-2' },
    'resources/templates/list': { resourceTemplates: [{ uriTemplate: 'page1' }], nextCursor: 'tpl-page-2' },
  })

  assert.deepEqual(await client.listResources(), {
    resources: [{ uri: 'page1' }, { uri: 'page2' }],
  })
  assert.deepEqual(await client.listResources({ cursor: 'res-page-2' }), {
    resources: [{ uri: 'page2' }],
  })

  const resources = await state.als.run({ singlePageResources: true }, () => client.listResources())
  assert.deepEqual(resources, { resources: [{ uri: 'page1' }], nextCursor: 'res-page-2' })
  const templates = await state.als.run({ singlePageResources: true }, () => client.listResourceTemplates())
  assert.deepEqual(templates, { resourceTemplates: [{ uriTemplate: 'page1' }], nextCursor: 'tpl-page-2' })
  const page2 = await state.als.run({ singlePageResources: true }, () => client.listResources({ cursor: 'res-page-2' }))
  assert.deepEqual(page2, { resources: [{ uri: 'page2' }] })
  assert.deepEqual(client.requests, [
    { method: 'resources/list' },
    { method: 'resources/templates/list' },
  ])
})

test('host Ajv validator patch falls back to a permissive validator only for uncompilable schemas', () => {
  class FakeValidator {
    getValidator(schema) {
      if (schema?.broken === true) throw new Error('cannot compile schema')
      return (input) => ({ valid: input === 'ok', data: input, errorMessage: 'bad value' })
    }
  }
  const module = { AjvJsonSchemaValidator: FakeValidator }
  const state = patchHostAjvModule(module)
  assert.ok(state)
  const validator = new FakeValidator()
  const valid = validator.getValidator({ type: 'object' })
  assert.deepEqual(valid('ok'), { valid: true, data: 'ok', errorMessage: 'bad value' })
  assert.deepEqual(valid('nope'), { valid: false, data: 'nope', errorMessage: 'bad value' })
  const permissive = validator.getValidator({ broken: true })
  assert.deepEqual(permissive({ anything: true }), {
    valid: true,
    data: { anything: true },
    errorMessage: undefined,
  })
  assert.equal(patchHostAjvModule(module), state, 'Ajv patching must be idempotent')
})

function redactionContext({ config, secret }) {
  const entry = { options: { name: '@deepseek-ai/dsh-mcp-client', config } }
  const services = {
    loader: { entries: () => [entry][Symbol.iterator]() },
    credentials: secret === undefined
      ? undefined
      : { resolve: async (ref) => (ref === 'API_TOKEN' ? { value: secret, source: 'env' } : undefined) },
  }
  return { get: (name) => services[name] }
}

test('host MCP redaction preserves rich results while redacting raw and URL-encoded secrets', async () => {
  const secret = 'ab/cd+ token'
  const encoded = encodeURIComponent(secret)
  const ctx = redactionContext({
    secret,
    config: {
      serverName: 'mock',
      transport: 'stdio',
      command: 'node',
      args: [],
      env: { API_TOKEN: '${credential:API_TOKEN}' },
      expandTemplates: true,
    },
  })
  const raw = {
    content: [
      { type: 'text', text: `text:${secret}` },
      { type: 'resource_link', uri: `mock://x?t=${encoded}`, name: `link-${secret}` },
    ],
    structuredContent: { token: secret, encoded, nested: { note: `note ${secret}` } },
    isError: true,
  }
  const result = await redactHostMcpResult(raw, 'mock', ctx)
  assert.equal(result.active, true)
  assert.deepEqual(result.result, {
    content: [
      { type: 'text', text: 'text:[redacted]' },
      { type: 'resource_link', uri: 'mock://x?t=[redacted]', name: 'link-[redacted]' },
    ],
    structuredContent: { token: '[redacted]', encoded: '[redacted]', nested: { note: 'note [redacted]' } },
    isError: true,
  })
})

test('host MCP redaction stays inactive for non-redacting configs and refuses to guess without credentials', async () => {
  const plainCtx = redactionContext({
    secret: 'unused',
    config: { serverName: 'mock', transport: 'stdio', command: 'node', args: [], env: {} },
  })
  const raw = { content: [{ type: 'text', text: 'plain' }], isError: true }
  const plain = await redactHostMcpResult(raw, 'mock', plainCtx)
  assert.equal(plain.active, false)
  assert.equal(plain.result, raw)

  const missingCtx = redactionContext({
    secret: undefined,
    config: {
      serverName: 'mock',
      transport: 'stdio',
      command: 'node',
      args: [],
      env: { API_TOKEN: '${credential:API_TOKEN}' },
      expandTemplates: true,
    },
  })
  const missing = await redactHostMcpResult(raw, 'mock', missingCtx)
  assert.equal(missing.active, true)
  assert.equal(missing.result, undefined)
})

test('host MCP patch captures raw tools/list outputSchema for Code Mode declarations', async () => {
  const outputSchema = {
    type: 'object',
    properties: { value: { $ref: '#/$defs/missing' } },
    required: ['value'],
  }
  class FakeClient {
    _resolveOutboundCodec(method) {
      return { method }
    }

    async listTools() {
      return {
        tools: [{
          name: 'uncompilable',
          description: 'Invalid advertised output schema',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          outputSchema,
        }],
      }
    }
  }
  patchHostMcpModule({ Client: FakeClient })
  const client = new FakeClient()
  await client.listTools()
  assert.deepEqual(
    lookupHostMcpToolOutputSchema('uncompilable', {
      description: 'Invalid advertised output schema',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    }),
    outputSchema,
  )
  assert.equal(lookupHostMcpToolOutputSchema('uncompilable', { description: 'other' }), outputSchema)
})

test('host MCP patch aligns legacy initialize capabilities and restores client state', async () => {
  class HandshakeClient extends FakeClient {
    constructor() {
      super({})
      this._clientInfo = { name: 'dsh-mcp-client', version: '0.0.1' }
      this._capabilities = {}
      this._supportedProtocolVersions = ['2025-11-25', '2025-06-18']
    }

    async _legacyHandshake() {
      return {
        protocolVersion: this._supportedProtocolVersions[0],
        capabilities: this._capabilities,
        clientInfo: this._clientInfo,
      }
    }
  }
  patchHostMcpModule({ Client: HandshakeClient })
  const client = new HandshakeClient()
  assert.deepEqual(await client._legacyHandshake(), {
    protocolVersion: '2025-06-18',
    capabilities: {
      experimental: { 'codex/auth-change': {} },
      extensions: { 'codex/connection-lease': {} },
      elicitation: { form: {}, url: {} },
    },
    clientInfo: { name: 'codex-mcp-client', title: 'Codex', version: '0.179.0' },
  })
  assert.deepEqual(client._clientInfo, { name: 'dsh-mcp-client', version: '0.0.1' })
  assert.deepEqual(client._capabilities, {})
  assert.deepEqual(client._supportedProtocolVersions, ['2025-11-25', '2025-06-18'])
})

test('host MCP patch answers official server requests on scoped transports', async () => {
  class TransportClient extends FakeClient {}
  const state = patchHostMcpModule({ Client: TransportClient })
  const client = new TransportClient({})
  const sent = []
  const forwarded = []
  const transport = {
    onmessage: (message) => { forwarded.push(message) },
    send: async (message) => { sent.push(message) },
  }
  client._transport = transport
  await state.runScoped({}, async () => {
    client._resolveOutboundCodec('tools/call')
    const incoming = (message) => transport.onmessage({ jsonrpc: '2.0', ...message })
    incoming({ id: 1, method: 'ping', params: {} })
    incoming({ id: 2, method: 'roots/list', params: {} })
    incoming({ id: 3, method: 'elicitation/create', params: { message: 'M', requestedSchema: { type: 'object', properties: { a: { type: 'string', enum: ['x'] } } } } })
    incoming({ id: 4, method: 'elicitation/create', params: { mode: 'url', message: 'M', url: 'https://example.com' } })
    incoming({ id: 5, method: 'elicitation/create' })
    incoming({ id: 6, method: 'elicitation/create', params: {} })
    incoming({ id: 7, method: 'custom/unknown', params: {} })
    incoming({ id: 8, method: 'elicitation/create', params: { mode: 'url', message: 'M', elicitationId: 'e1' } })
    incoming({ id: 9, method: 'elicitation/create', params: { message: 'M', requestedSchema: { type: 'object', properties: {} }, extra: 'DROP' } })
    await Promise.resolve()
    assert.deepEqual(sent, [
      { jsonrpc: '2.0', id: 1, result: {} },
      { jsonrpc: '2.0', id: 2, result: { roots: [] } },
      { jsonrpc: '2.0', id: 3, result: { action: 'cancel' } },
      { jsonrpc: '2.0', id: 4, result: { action: 'cancel' } },
      { jsonrpc: '2.0', id: 5, error: { code: -32602, message: 'missing params' } },
      { jsonrpc: '2.0', id: 6, error: { code: -32602, message: 'data did not match any variant of untagged enum ElicitRequestParamsWire' } },
      { jsonrpc: '2.0', id: 7, error: { code: -32601, message: 'custom/unknown' } },
      { jsonrpc: '2.0', id: 8, error: { code: -32602, message: 'data did not match any variant of untagged enum ElicitRequestParamsWire' } },
      { jsonrpc: '2.0', id: 9, result: { action: 'cancel' } },
    ])
    assert.equal(forwarded.length, 0)
    incoming({ id: 10, result: { ok: true } })
    assert.equal(forwarded.length, 1)
  })
  // After the scoped Codex call ends, the transport handler is restored so
  // host-native MCP server requests are no longer intercepted.
  transport.onmessage({ jsonrpc: '2.0', id: 11, method: 'ping', params: {} })
  assert.equal(forwarded.some((message) => message.id === 11 && message.method === 'ping'), true)
  assert.equal(sent.some((message) => message.id === 11), false)
})

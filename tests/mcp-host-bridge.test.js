import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { patchHostMcpModule } from '../src/mcp-host-bridge.js'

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

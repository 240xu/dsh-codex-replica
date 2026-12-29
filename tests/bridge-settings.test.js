import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { BRIDGE_SETTINGS_PATH, registerBridgeSettingsRoutes } from '../src/bridge-settings.js'
import { SUBSCRIPTION_LEGACY_REFS } from '../src/subscription-auth.js'

function makeResponse() {
  let resolve
  const done = new Promise((doneResolve) => { resolve = doneResolve })
  const res = {
    statusCode: 200,
    headers: {},
    body: '',
    headersSent: false,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value },
    end(value = '') {
      this.body += value
      this.headersSent = true
      resolve({ status: this.statusCode, headers: this.headers, body: this.body })
    },
  }
  return { res, done }
}

async function invoke(handler, method, body, headers = {}) {
  const { res, done } = makeResponse()
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  req.method = method
  req.url = BRIDGE_SETTINGS_PATH
  req.headers = { 'content-type': 'application/json', ...headers }
  await handler(req, res)
  return await done
}

function harness({ config = {}, editor = undefined, entry = { id: 'codex-replica-bridge' }, account = undefined, refs = {}, providers = undefined, listModels = undefined } = {}) {
  let routes
  const ws = {
    register(route) {
      routes = route
      return () => { routes = undefined }
    },
  }
  const credentials = {
    async readRecord(key) {
      if (key !== 'codex-subscription/accounts') return undefined
      return account
    },
    async resolve(ref) {
      const value = refs[ref]
      return value === undefined ? undefined : { value }
    },
  }
  const ctx = {
    get(name) {
      if (name === 'configEditor') return editor
      if (name === 'credentials') return credentials
      if (name === 'llm') return {
        listProviders: () => providers ?? [{ id: 'openai-codex', name: 'ChatGPT subscription' }, { id: 'wbcn', name: 'WorkBuddy' }, { id: 'codex-replica-subscription', name: 'Codex Replica (ChatGPT Subscription)' }],
        ...(typeof listModels === 'function' ? { listModels } : {}),
      }
      return undefined
    },
  }
  const disposed = registerBridgeSettingsRoutes(ws, {
    ctx,
    getConfig: () => config,
    getEntry: () => entry,
  })
  return { handler: routes.handler, disposed }
}

test('bridge settings GET returns normalized bindings, sources, and sanitized account status', async () => {
  const account = {
    kind: 'grant',
    payload: {
      version: 1,
      activeId: 'account-1',
      accounts: [{ id: 'account-1', label: 'A', credential: { type: 'oauth', access: 'secret-access', refresh: 'secret-refresh', expires: 123456789, email: 'user@example.com' } }],
    },
  }
  const { handler } = harness({
    config: { bindings: [{ provider: 'codex-replica-subscription', upstreamProvider: 'openai-codex', auth: 'subscription' }] },
    account,
  })
  const response = await invoke(handler, 'GET')
  assert.equal(response.status, 200)
  const payload = JSON.parse(response.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.writable, false)
  assert.equal(payload.bindings[0].provider, 'codex-replica-subscription')
  assert.equal(payload.bindings[0].baseURL, 'https://chatgpt.com/backend-api')
  assert.deepEqual(payload.sources.map((source) => source.id), ['openai-codex', 'wbcn'])
  assert.deepEqual(payload.account, { signedIn: true, email: 'user@example.com', expiresAt: 123456789, accountId: 'account-1' })
  assert.equal(response.body.includes('secret-access'), false)
  assert.equal(response.body.includes('secret-refresh'), false)
})

test('bridge settings derive non-secret source routing, auth, and model metadata from the composed profile', async () => {
  const editor = {
    configuration() {
      return [
        {
          entry: { options: { config: {} } },
          inherited: {},
          override: {
            providers: {
              wbcn: {
                displayName: 'WorkBuddy (Mock)',
                api: 'openai-responses',
                baseURL: 'http://127.0.0.1:3298/v1/',
                apiKeyEnv: 'WBCN_API_KEY',
                models: [{ id: 'gpt-5.5', name: 'GPT-5.5' }],
              },
              legacy: {
                baseURL: 'https://legacy.example/v1',
                apiKeyEnv: 'LEGACY_KEY',
              },
            },
          },
        },
      ]
    },
  }
  const { handler } = harness({
    config: { bindings: [] },
    editor,
    providers: [
      { id: 'openai-codex', name: 'ChatGPT subscription' },
      { id: 'wbcn', name: 'WorkBuddy (Mock)' },
      { id: 'unconfigured', name: 'Unconfigured' },
    ],
    listModels: async (source) => {
      if (source === 'openai-codex') return [{ id: 'gpt-5.5', name: 'GPT-5.5' }, { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' }]
      if (source === 'wbcn') return [{ id: 'gpt-5.5', name: 'GPT-5.5' }, { id: 'kimi', name: 'Kimi' }]
      if (source === 'unconfigured') return [{ id: 'custom-model', name: 'Custom' }]
      return []
    },
  })
  const response = await invoke(handler, 'GET')
  assert.equal(response.status, 200)
  const payload = JSON.parse(response.body)
  const byId = Object.fromEntries(payload.sources.map((source) => [source.id, source]))
  assert.deepEqual(byId['openai-codex'], {
    id: 'openai-codex',
    name: 'ChatGPT subscription',
    auth: 'subscription',
    transport: 'responses',
    baseURL: 'https://chatgpt.com/backend-api',
    auto: true,
    models: [{ id: 'gpt-5.5', name: 'GPT-5.5' }, { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' }],
  })
  assert.deepEqual(byId.wbcn, {
    id: 'wbcn',
    name: 'WorkBuddy (Mock)',
    auth: 'api-key',
    api: 'openai-responses',
    transport: 'responses',
    baseURL: 'http://127.0.0.1:3298/v1',
    apiKeyEnv: 'WBCN_API_KEY',
    auto: true,
    models: [{ id: 'gpt-5.5', name: 'GPT-5.5' }, { id: 'kimi', name: 'Kimi' }],
  })
  assert.deepEqual(byId.unconfigured, {
    id: 'unconfigured',
    name: 'Unconfigured',
    auth: 'api-key',
    transport: 'chat-completions',
    auto: true,
    models: [{ id: 'custom-model', name: 'Custom' }],
  })
  assert.equal(response.body.includes('secret'), false)
})

test('bridge settings derive forwarded transport for non-Responses source protocols', async () => {
  const editor = {
    configuration() {
      return [{
        entry: { options: { config: {} } },
        override: {
          providers: {
            completions: {
              api: 'openai-completions',
              baseURL: 'https://completions.example/v1',
              apiKeyEnv: 'COMPLETIONS_KEY',
            },
            responses: {
              api: 'openai-responses',
              baseURL: 'https://responses.example/v1',
              apiKeyEnv: 'RESPONSES_KEY',
            },
            anthropic: {
              api: 'anthropic-messages',
              baseURL: 'https://anthropic.example/v1',
              apiKeyEnv: 'ANTHROPIC_KEY',
            },
          },
        },
      }]
    },
  }
  const { handler } = harness({
    editor,
    providers: [
      { id: 'completions', name: 'Completions' },
      { id: 'responses', name: 'Responses' },
      { id: 'anthropic', name: 'Anthropic' },
    ],
  })
  const response = await invoke(handler, 'GET')
  assert.equal(response.status, 200)
  const byId = Object.fromEntries(JSON.parse(response.body).sources.map((source) => [source.id, source]))
  assert.equal(byId.completions.api, 'openai-completions')
  assert.equal(byId.completions.transport, 'chat-completions')
  assert.equal(byId.responses.api, 'openai-responses')
  assert.equal(byId.responses.transport, 'responses')
  assert.equal(byId.anthropic.api, 'anthropic-messages')
  assert.equal(byId.anthropic.transport, 'chat-completions')
})

test('bridge settings derive source metadata from flat pi-ai provider rows', async () => {
  const editor = {
    configuration() {
      return [
        {
          entry: { options: { config: {} } },
          inherited: {},
          override: {},
        },
        {
          entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai/provider', config: {} } },
          inherited: {},
          override: {
            provider: 'flatgw',
            api: 'openai-completions',
            displayName: 'Flat Gateway',
            baseURL: 'https://flat.example/v1/',
            apiKeyEnv: 'FLAT_KEY',
            models: [{ id: 'flat-model', name: 'Flat Model' }],
          },
        },
      ]
    },
  }
  const { handler } = harness({
    editor,
    providers: [{ id: 'flatgw', name: 'Flat Gateway' }],
  })
  const response = await invoke(handler, 'GET')
  assert.equal(response.status, 200)
  const [source] = JSON.parse(response.body).sources
  assert.equal(source.id, 'flatgw')
  assert.equal(source.name, 'Flat Gateway')
  assert.equal(source.auth, 'api-key')
  assert.equal(source.api, 'openai-completions')
  assert.equal(source.transport, 'chat-completions')
  assert.equal(source.baseURL, 'https://flat.example/v1')
  assert.equal(source.apiKeyEnv, 'FLAT_KEY')
  assert.equal(source.auto, true)
  assert.deepEqual(source.models, [{ id: 'flat-model', name: 'Flat Model' }])
})

test('bridge settings GET never echoes an inline apiKey and POST persists a sanitized binding', async () => {
  const edits = []
  const editor = {
    async edit(entry, mutate) {
      const next = mutate({ bindings: [] })
      edits.push(next)
      return next
    },
  }
  const { handler } = harness({
    config: {
      bindings: [{
        provider: 'codex-replica',
        upstreamProvider: 'wbcn',
        baseURL: 'https://gateway.example/v1',
        apiKeyEnv: 'WBCN_API_KEY',
        apiKey: 'sk-inline-secret',
      }],
    },
    editor,
  })
  const get = await invoke(handler, 'GET')
  assert.equal(get.status, 200)
  assert.equal(get.body.includes('sk-inline-secret'), false)
  const posted = {
    provider: 'codex-replica',
    upstreamProvider: 'wbcn',
    baseURL: 'https://gateway.example/v1',
    apiKeyEnv: 'WBCN_API_KEY',
    apiKey: 'sk-post-secret',
  }
  const save = await invoke(handler, 'POST', { bindings: [posted] })
  assert.equal(save.status, 200)
  assert.equal(save.body.includes('sk-post-secret'), false)
  assert.equal(Object.hasOwn(edits[0].bindings[0], 'apiKey'), false)
  assert.equal(edits[0].bindings[0].apiKeyEnv, 'WBCN_API_KEY')
})

test('bridge settings POST validates bindings and saves through configEditor', async () => {
  const edits = []
  const editor = {
    async edit(entry, mutate) {
      const current = { bindings: [{ provider: 'codex-replica', upstreamProvider: 'wbcn' }], keep: true }
      const next = mutate(current)
      edits.push({ entry, current, next })
      return next
    },
  }
  const { handler } = harness({ config: { bindings: [] }, editor })
  const response = await invoke(handler, 'POST', {
    bindings: [{ provider: 'codex-replica-custom', upstreamProvider: 'openai-codex', auth: 'subscription', displayName: 'Custom' }],
  })
  assert.equal(response.status, 200)
  const payload = JSON.parse(response.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.saved, true)
  assert.equal(payload.bindings[0].provider, 'codex-replica-custom')
  assert.equal(edits.length, 1)
  assert.equal(edits[0].current.keep, true)
  assert.equal(edits[0].next.keep, true)
  assert.equal(edits[0].next.bindings[0].auth, 'subscription')
})

test('bridge settings POST rejects invalid bindings without touching configEditor', async () => {
  let called = 0
  const editor = { async edit() { called += 1 } }
  const { handler } = harness({ editor })
  for (const binding of [
    { provider: 'openai-codex', upstreamProvider: 'wbcn' },
    { provider: 'p', upstreamProvider: 'p' },
    { provider: 'p', upstreamProvider: 'openai-codex', auth: 'invalid' },
  ]) {
    const response = await invoke(handler, 'POST', { bindings: [binding] })
    assert.equal(response.status, 400)
    assert.equal(JSON.parse(response.body).ok, false)
  }
  const wrongType = await invoke(handler, 'POST', { bindings: 'nope' })
  assert.equal(wrongType.status, 400)
  const missing = await invoke(handler, 'POST', { bindings: [] }, { 'content-type': 'text/plain' })
  assert.equal(missing.status, 400)
  assert.equal(called, 0)
})

test('bridge settings requires explicit API gateway settings and saves a disabled subscription binding', async () => {
  const edits = []
  const editor = {
    async edit(entry, mutate) {
      const next = mutate({ bindings: [] })
      edits.push(next)
      return next
    },
  }
  const { handler } = harness({ config: { bindings: [] }, editor })
  for (const binding of [
    { provider: 'custom-route', upstreamProvider: 'wbcn' },
    { provider: 'custom-route', upstreamProvider: 'wbcn', baseURL: 'https://gateway.example/v1' },
  ]) {
    const response = await invoke(handler, 'POST', { bindings: [binding] })
    assert.equal(response.status, 400)
    assert.equal(JSON.parse(response.body).ok, false)
  }
  assert.equal(edits.length, 0)
  const saved = await invoke(handler, 'POST', {
    bindings: [
      {
        provider: 'custom-route',
        upstreamProvider: 'custom',
        auth: 'api-key',
        baseURL: 'https://gateway.example/v1',
        apiKeyEnv: 'GATEWAY_KEY',
      },
      {
        provider: 'codex-replica-subscription',
        upstreamProvider: 'openai-codex',
        auth: 'subscription',
        enabled: false,
      },
    ],
  })
  assert.equal(saved.status, 200)
  const payload = JSON.parse(saved.body)
  assert.equal(payload.bindings[0].baseURL, 'https://gateway.example/v1')
  assert.equal(payload.bindings[0].apiKeyEnv, 'GATEWAY_KEY')
  assert.equal(payload.bindings[1].enabled, false)
  assert.equal(edits[0].bindings[1].enabled, false)
})

test('bridge settings returns read-only and 503 semantics without a writable editor', async () => {
  const { handler } = harness({ config: { bindings: [] } })
  const get = await invoke(handler, 'GET')
  assert.equal(get.status, 200)
  assert.equal(JSON.parse(get.body).writable, false)
  const post = await invoke(handler, 'POST', { bindings: [] })
  assert.equal(post.status, 503)
  assert.equal(JSON.parse(post.body).ok, false)
  const put = await invoke(handler, 'PUT', {})
  assert.equal(put.status, 405)
})

test('bridge settings HEAD returns headers without a body and GET keeps the JSON payload', async () => {
  const { handler } = harness({ config: { bindings: [] } })
  const get = await invoke(handler, 'GET')
  const head = await invoke(handler, 'HEAD')
  assert.equal(get.status, 200)
  assert.ok(get.body.length > 0)
  assert.equal(head.status, 200)
  assert.equal(head.body, '')
  assert.equal(head.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(head.headers['content-length'], String(Buffer.byteLength(get.body)))
})

test('bridge settings requires an exact application/json media type', async () => {
  const editor = { async edit(entry, mutate) { return mutate({}) } }
  const { handler } = harness({ config: { bindings: [] }, editor })
  const accepted = await invoke(handler, 'POST', { bindings: [] }, { 'content-type': 'application/json; charset=utf-8' })
  assert.equal(accepted.status, 200)
  for (const contentType of [
    'text/plain; application/json',
    'application/jsonp',
    'application/json-patch+json',
    'text/plain',
    '',
  ]) {
    const response = await invoke(handler, 'POST', { bindings: [] }, { 'content-type': contentType })
    assert.equal(response.status, 400, `content-type ${contentType}`)
    assert.match(JSON.parse(response.body).error, /content-type/)
  }
})

test('bridge settings subscription status falls back to legacy credential refs when the vault is absent', async () => {
  const legacyCredential = {
    type: 'oauth',
    access: 'legacy-access-secret',
    refresh: 'legacy-refresh-secret',
    expires: 222333,
    email: 'legacy@example.com',
    accountId: 'acct-legacy',
  }
  const { handler } = harness({
    config: { bindings: [] },
    refs: { [SUBSCRIPTION_LEGACY_REFS[0]]: JSON.stringify(legacyCredential) },
  })
  const response = await invoke(handler, 'GET')
  assert.equal(response.status, 200)
  const payload = JSON.parse(response.body)
  assert.deepEqual(payload.account, {
    signedIn: true,
    email: 'legacy@example.com',
    expiresAt: 222333,
    accountId: 'acct-legacy',
  })
  assert.equal(response.body.includes('legacy-access-secret'), false)
  assert.equal(response.body.includes('legacy-refresh-secret'), false)

  const absent = harness({ config: { bindings: [] } })
  assert.equal(JSON.parse((await invoke(absent.handler, 'GET')).body).account.signedIn, false)
  const malformed = harness({
    config: { bindings: [] },
    refs: { [SUBSCRIPTION_LEGACY_REFS[0]]: 'not-json' },
  })
  assert.equal(JSON.parse((await invoke(malformed.handler, 'GET')).body).account.signedIn, false)
})

test('bridge settings classify all Responses protocol variants as responses transport', async () => {
  const editor = {
    configuration() {
      return [{
        override: {
          providers: {
            azure: { api: 'azure-openai-responses', baseURL: 'https://azure.example/v1', apiKeyEnv: 'AZURE_KEY' },
            codex: { api: 'openai-codex-responses', baseURL: 'https://codex.example/v1', apiKeyEnv: 'CODEX_KEY' },
            plain: { api: 'openai-responses', baseURL: 'https://plain.example/v1', apiKeyEnv: 'PLAIN_KEY' },
          },
        },
      }]
    },
  }
  const { handler } = harness({
    editor,
    providers: [{ id: 'azure', name: 'Azure' }, { id: 'codex', name: 'Codex Gateway' }, { id: 'plain', name: 'Plain' }],
  })
  const response = await invoke(handler, 'GET')
  const byId = Object.fromEntries(JSON.parse(response.body).sources.map((source) => [source.id, source]))
  assert.equal(byId.azure.transport, 'responses')
  assert.equal(byId.codex.transport, 'responses')
  assert.equal(byId.plain.transport, 'responses')
})

test('bridge settings report source header names without echoing header values and recognize headers-only flat rows', async () => {
  const editor = {
    configuration() {
      return [
        {
          override: {
            providers: {
              gw: {
                api: 'openai-responses',
                baseURL: 'https://gw.example/v1',
                apiKeyEnv: 'GW_KEY',
                headers: { 'X-Client-Title': 'Secret Header Value', Authorization: 'Bearer header-secret' },
              },
            },
          },
        },
        {
          entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai/provider', config: {} } },
          override: {
            provider: 'flatheaders',
            headers: { 'X-Flat': 'flat-secret-value' },
          },
        },
      ]
    },
  }
  const { handler } = harness({
    editor,
    providers: [{ id: 'gw', name: 'Gateway' }, { id: 'flatheaders', name: 'Flat Headers' }],
  })
  const response = await invoke(handler, 'GET')
  assert.equal(response.status, 200)
  const byId = Object.fromEntries(JSON.parse(response.body).sources.map((source) => [source.id, source]))
  assert.equal(byId.gw.hasHeaders, true)
  assert.deepEqual(byId.gw.headerNames, ['X-Client-Title'])
  // Headers-only flat rows without an explicit Responses api forward upstream
  // and therefore must not advertise unreplayed source header names.
  assert.equal(byId.flatheaders.hasHeaders, undefined)
  assert.equal(byId.flatheaders.headerNames, undefined)
  assert.equal(response.body.includes('Secret Header Value'), false)
  assert.equal(response.body.includes('header-secret'), false)
  assert.equal(response.body.includes('flat-secret-value'), false)
})

test('bridge settings derive keyless credential modes for sources without an apiKeyEnv', async () => {
  const editor = {
    configuration() {
      return [{
        override: {
          providers: {
            localheaders: { api: 'openai-responses', baseURL: 'http://127.0.0.1:9000/v1', headers: { 'X-Local': 'yes' } },
            localkeyless: { api: 'openai-responses', baseURL: 'http://127.0.0.1:9001/v1' },
          },
        },
      }]
    },
  }
  const { handler } = harness({
    editor,
    providers: [{ id: 'localheaders', name: 'Local Headers' }, { id: 'localkeyless', name: 'Local Keyless' }],
  })
  const response = await invoke(handler, 'GET')
  const byId = Object.fromEntries(JSON.parse(response.body).sources.map((source) => [source.id, source]))
  assert.equal(byId.localheaders.credentialMode, 'source-headers')
  assert.equal(byId.localheaders.auto, true)
  assert.equal(byId.localkeyless.credentialMode, 'none')
  assert.equal(byId.localkeyless.auto, true)
})

test('source metadata uses last declaration, skips disabled rows, and defaults omitted api to forwarding', async () => {
  const editor = {
    configuration() {
      return [
        {
          override: {
            providers: {
              gw: { api: 'openai-responses', baseURL: 'https://old.example/v1', apiKeyEnv: 'OLD_KEY', headers: { 'X-Old': 'old' } },
            },
          },
        },
        {
          override: {
            providers: {
              gw: { baseURL: 'https://new.example/v1', apiKeyEnv: 'NEW_KEY' },
            },
          },
        },
        {
          entry: { disabled: true },
          override: {
            providers: {
              ghost: { api: 'openai-responses', baseURL: 'https://disabled.example/v1', apiKeyEnv: 'GHOST_KEY', headers: { 'X-Ghost': 'ghost' } },
            },
          },
        },
        {
          override: {
            providers: {
              catalog: { baseURL: 'https://api.anthropic.com', apiKeyEnv: 'ANTHROPIC_KEY' },
            },
          },
        },
      ]
    },
  }
  const { handler } = harness({
    editor,
    providers: [{ id: 'gw', name: 'Gateway' }, { id: 'ghost', name: 'Ghost' }, { id: 'catalog', name: 'Catalog' }],
  })
  const response = await invoke(handler, 'GET')
  const byId = Object.fromEntries(JSON.parse(response.body).sources.map((source) => [source.id, source]))
  assert.equal(byId.gw.baseURL, 'https://new.example/v1')
  assert.equal(byId.gw.apiKeyEnv, 'NEW_KEY')
  assert.equal(byId.gw.transport, 'chat-completions')
  assert.equal(byId.gw.hasHeaders, undefined)
  assert.equal(byId.ghost.hasHeaders, undefined)
  assert.equal(byId.ghost.baseURL, undefined)
  assert.equal(byId.ghost.transport, 'chat-completions')
  assert.equal(byId.catalog.transport, 'chat-completions')
  assert.equal(byId.catalog.auto, true)
})

test('source header metadata filters controlled and hidden credential names while preserving keyless source headers', async () => {
  const editor = {
    configuration() {
      return [{
        override: {
          providers: {
            bearer: {
              api: 'openai-responses',
              baseURL: 'https://bearer.example/v1',
              apiKeyEnv: 'BEARER_KEY',
              headers: {
                Authorization: 'Bearer src',
                'X-API-Key': 'x-key',
                Host: 'evil.example',
                'Content-Type': 'text/plain',
                'X-Good': 'ok',
                'X-Codex-Beta-Features': 'evil',
                Originator: 'evil',
              },
            },
            controlledOnly: {
              api: 'openai-responses',
              baseURL: 'http://127.0.0.1:9000/v1',
              headers: { Host: 'evil.example' },
            },
            authHeaderOnly: {
              api: 'openai-responses',
              baseURL: 'http://127.0.0.1:9000/v1',
              headers: { Authorization: 'Bearer src' },
            },
          },
        },
      }]
    },
  }
  const { handler } = harness({
    editor,
    providers: [{ id: 'bearer', name: 'Bearer' }, { id: 'controlledOnly', name: 'Controlled' }, { id: 'authHeaderOnly', name: 'Auth Header' }],
  })
  const response = await invoke(handler, 'GET')
  const byId = Object.fromEntries(JSON.parse(response.body).sources.map((source) => [source.id, source]))
  assert.equal(byId.bearer.hasHeaders, true)
  assert.deepEqual(byId.bearer.headerNames, ['X-Good'])
  assert.equal(byId.controlledOnly.hasHeaders, undefined)
  assert.equal(byId.controlledOnly.credentialMode, 'none')
  assert.equal(byId.authHeaderOnly.hasHeaders, true)
  assert.deepEqual(byId.authHeaderOnly.headerNames, ['Authorization'])
  assert.equal(byId.authHeaderOnly.credentialMode, 'source-headers')
})

test('bridge settings account status validates the subscription vault strictly', async () => {
  const validCredential = { type: 'oauth', access: 'a', refresh: 'r', expires: 123456789, email: 'user@example.com' }
  for (const account of [
    { kind: 'grant', payload: { version: 99, activeId: 'account-1', accounts: [{ id: 'account-1', label: 'A', credential: validCredential }] } },
    { kind: 'grant', payload: { version: 1, activeId: 'account-1', accounts: [{ id: 'account-1', credential: validCredential }] } },
    { kind: 'grant', payload: { version: 1, activeId: 'account-1', accounts: [{ id: 'account-1', label: 'A', credential: { type: 'oauth', expires: 1 } }] } },
    { kind: 'grant', payload: { version: 1, activeId: 'account-1', accounts: [{ id: 'account-1', label: 'A', credential: validCredential }, { id: 'account-2', label: 'B', credential: { type: 'oauth' } }] } },
  ]) {
    const { handler } = harness({ config: { bindings: [] }, account })
    const payload = JSON.parse((await invoke(handler, 'GET')).body)
    assert.equal(payload.account.signedIn, false)
  }
  const { handler } = harness({
    config: { bindings: [] },
    account: { kind: 'grant', payload: { version: 1, activeId: 'account-1', accounts: [{ id: 'account-1', label: 'A', credential: validCredential }] } },
  })
  assert.equal(JSON.parse((await invoke(handler, 'GET')).body).account.signedIn, true)
})

test('bridge settings save migrates legacy top-level binding fields and drops stale secrets', async () => {
  const edits = []
  const editor = {
    async edit(entry, mutate) {
      const current = {
        keep: true,
        provider: 'legacy-route',
        upstreamProvider: 'wbcn',
        apiKey: 'LEGACY-SECRET',
        baseURL: 'https://legacy.example/v1',
        apiKeyEnv: 'LEGACY_KEY',
        bindings: [],
      }
      const next = mutate(current)
      edits.push(next)
      return next
    },
  }
  const { handler } = harness({ config: { bindings: [] }, editor })
  const response = await invoke(handler, 'POST', {
    bindings: [{ provider: 'custom-route', upstreamProvider: 'wbcn', baseURL: 'https://gateway.example/v1', apiKeyEnv: 'GATEWAY_KEY' }],
  })
  assert.equal(response.status, 200)
  assert.equal(edits[0].keep, true)
  assert.equal(Object.hasOwn(edits[0], 'apiKey'), false)
  assert.equal(Object.hasOwn(edits[0], 'provider'), false)
  assert.equal(Object.hasOwn(edits[0], 'upstreamProvider'), false)
  assert.equal(Object.hasOwn(edits[0], 'baseURL'), false)
  assert.equal(Object.hasOwn(edits[0], 'apiKeyEnv'), false)
  assert.equal(JSON.stringify(edits[0]).includes('LEGACY-SECRET'), false)
  assert.equal(edits[0].bindings[0].provider, 'custom-route')
})

test('source metadata ignores non-provider rows and drops non-http baseURL values', async () => {
  const editor = {
    configuration() {
      return [
        {
          override: {
            providers: {
              wbcn: {
                api: 'openai-completions',
                baseURL: 'https://real.example/v1',
                apiKeyEnv: 'WBCN_API_KEY',
                headers: { 'X-Real': '1' },
              },
            },
          },
        },
        {
          entry: { options: { name: '@deepseek-ai/other-plugin', config: {} } },
          override: {
            provider: 'wbcn',
            displayName: 'Bogus',
            baseURL: 'ftp://bad-host',
            headers: { 'X-Injected': '1' },
          },
        },
        {
          override: {
            providers: {
              badurl: { api: 'openai-responses', baseURL: 'ftp://bad.example/v1', apiKeyEnv: 'BAD_KEY' },
            },
          },
        },
      ]
    },
  }
  const { handler } = harness({
    editor,
    providers: [{ id: 'wbcn', name: 'WBCN' }, { id: 'badurl', name: 'Bad URL' }],
  })
  const response = await invoke(handler, 'GET')
  assert.equal(response.status, 200)
  const byId = Object.fromEntries(JSON.parse(response.body).sources.map((source) => [source.id, source]))
  assert.equal(byId.wbcn.baseURL, 'https://real.example/v1')
  assert.equal(byId.wbcn.name, 'WBCN')
  assert.equal(byId.wbcn.headerNames, undefined)
  assert.equal(JSON.stringify(byId.wbcn).includes('X-Injected'), false)
  assert.equal(byId.badurl.baseURL, undefined)
})

test('forwarded source metadata does not advertise source headers or keyless credential mode', async () => {
  const editor = {
    configuration() {
      return [{
        override: {
          providers: {
            forwardwithheaders: {
              api: 'openai-completions',
              baseURL: 'https://forward.example/v1',
              headers: { Authorization: 'Bearer src', 'X-Custom': '1' },
            },
          },
        },
      }]
    },
  }
  const { handler } = harness({ editor, providers: [{ id: 'forwardwithheaders', name: 'Forward' }] })
  const response = await invoke(handler, 'GET')
  assert.equal(response.status, 200)
  const source = JSON.parse(response.body).sources[0]
  assert.equal(source.transport, 'chat-completions')
  assert.equal(source.auto, true)
  assert.equal(source.hasHeaders, undefined)
  assert.equal(source.credentialMode, undefined)
  assert.equal(JSON.stringify(source).includes('Authorization'), false)
})

import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { Readable } from 'node:stream'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { isSensitiveKey, normalizeBindings } from '../src/bridge-config.js'
import { BRIDGE_SETTINGS_PATH, registerBridgeSettingsRoutes } from '../src/bridge-settings.js'
import {
  collectProviderProfiles,
  sourceHeaderNames,
  sourceRequestHeaderEntries,
} from '../src/source-profile.js'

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
  const raw = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
  const req = Readable.from(raw === undefined ? [] : [Buffer.from(raw)])
  req.method = method
  req.url = BRIDGE_SETTINGS_PATH
  req.headers = { 'content-type': 'application/json', ...headers }
  await handler(req, res)
  return await done
}

function createHarness({ initial = { bindings: [] }, providers = [{ id: 'wbcn', name: 'W' }], rows = [], editImpl } = {}) {
  let stored = structuredClone(initial)
  const edits = []
  const editor = {
    configuration() { return rows },
    async edit(entry, mutate) {
      if (editImpl !== undefined) return editImpl(entry, mutate, stored, (next) => { stored = structuredClone(next) })
      const current = structuredClone(stored)
      const next = mutate(current)
      stored = structuredClone(next)
      edits.push({ entry, current, next })
      return next
    },
  }
  let route
  const ws = { register(value) { route = value; return () => {} } }
  const ctx = {
    get(name) {
      if (name === 'configEditor') return editor
      if (name === 'credentials') return { readRecord: async () => undefined, resolve: async () => undefined }
      if (name === 'llm') return { listProviders: () => providers, listModels: async () => [] }
      return undefined
    },
  }
  registerBridgeSettingsRoutes(ws, {
    ctx,
    getConfig: () => stored,
    getEntry: () => ({ id: 'codex-replica-bridge' }),
  })
  return {
    handler: route.handler,
    edits,
    get stored() { return stored },
    setStored(value) { stored = value },
  }
}

const baseBinding = {
  provider: 'p',
  upstreamProvider: 'wbcn',
  baseURL: 'https://gw.example/v1',
  apiKeyEnv: 'K',
}

test('settings restores redacted values only by provider id and fails closed when a redacted binding is renamed', async () => {
  const proxy = (user, pass) => `http://${user}:${pass}@proxy.example:8080`
  const bindingA = { ...baseBinding, provider: 'a', env: { HTTPS_PROXY: proxy('userA', 'passA') } }
  const bindingB = { ...baseBinding, provider: 'b', env: { HTTPS_PROXY: proxy('userB', 'passB') } }
  const h = createHarness({ initial: { bindings: [bindingA, bindingB] } })
  const get = await invoke(h.handler, 'GET')
  assert.equal(get.status, 200)
  const payload = JSON.parse(get.body)
  assert.ok(payload.bindings[0].env.HTTPS_PROXY.includes('[REDACTED]'))
  assert.ok(payload.bindings[1].env.HTTPS_PROXY.includes('[REDACTED]'))
  const renamed = { ...payload.bindings[1], provider: 'c' }
  const save = await invoke(h.handler, 'POST', {
    bindings: [renamed],
    expectedRevision: payload.revision,
  })
  assert.equal(save.status, 400)
  assert.match(JSON.parse(save.body).error, /redacted credential placeholder/)
  assert.equal(h.edits.length, 0)
  assert.deepEqual(h.stored.bindings, [bindingA, bindingB])

  // Same-shape query keys must not be transplanted either.
  const qa = { ...baseBinding, provider: 'a', baseURL: 'https://gw.example/v1?api_key=KEY-A' }
  const qb = { ...baseBinding, provider: 'b', baseURL: 'https://gw.example/v1?api_key=KEY-B' }
  const hq = createHarness({ initial: { bindings: [qa, qb] } })
  const gq = JSON.parse((await invoke(hq.handler, 'GET')).body)
  const rq = await invoke(hq.handler, 'POST', {
    bindings: [{ ...gq.bindings[1], provider: 'c' }],
    expectedRevision: gq.revision,
  })
  assert.equal(rq.status, 400)
  assert.equal(JSON.stringify(hq.stored).includes('KEY-A'), true)
  assert.equal(JSON.stringify(hq.stored).includes('KEY-B'), true)
  assert.equal(hq.edits.length, 0)

  // Renaming a binding without redacted values still succeeds.
  const plain = createHarness({ initial: { bindings: [{ ...baseBinding, provider: 'a' }] } })
  const gp = JSON.parse((await invoke(plain.handler, 'GET')).body)
  const renamePlain = await invoke(plain.handler, 'POST', {
    bindings: [{ ...gp.bindings[0], provider: 'renamed' }],
    expectedRevision: gp.revision,
  })
  assert.equal(renamePlain.status, 200)
  assert.equal(plain.stored.bindings[0].provider, 'renamed')
})

test('settings redacts query/fragment credentials in env, extension URLs and baseURL with symmetric restore', async () => {
  const binding = {
    ...baseBinding,
    baseURL: 'https://gw.example/v1?api_key=Q-SECRET&x=1#token=FRAG-SECRET',
    env: {
      DATABASE_URL: 'postgres://user:pass@db:5432/app?sslmode=require&password=DB-SECRET-123',
      API_BASE: 'https://gw.example/v1?token=ENV-Q-SECRET',
      URLS: 'postgres://u:p@a/db?password=P1,postgres://u:p@b/db?password=P2',
      PATH: '/bin',
    },
    extra: { url: 'https://gw.example/v1?api_key=EXTRA-SECRET', keep: 1 },
  }
  const secrets = ['Q-SECRET', 'FRAG-SECRET', 'DB-SECRET-123', 'ENV-Q-SECRET', 'P1', 'P2', 'EXTRA-SECRET', 'user:pass', 'u:p@']
  const h = createHarness({ initial: { bindings: [binding] } })
  const get = await invoke(h.handler, 'GET')
  assert.equal(get.status, 200)
  for (const secret of secrets) assert.equal(get.body.includes(secret), false, `GET leaked ${secret}`)
  const payload = JSON.parse(get.body)
  assert.ok(payload.bindings[0].baseURL.includes('x=1'))
  assert.ok(payload.bindings[0].env.DATABASE_URL.includes('sslmode=require'))
  assert.ok(payload.bindings[0].env.URLS.includes('[REDACTED]'))
  assert.equal(payload.bindings[0].env.PATH, '/bin')

  const save = await invoke(h.handler, 'POST', {
    bindings: payload.bindings,
    expectedRevision: payload.revision,
  })
  assert.equal(save.status, 200)
  for (const secret of secrets) assert.equal(save.body.includes(secret), false, `POST response leaked ${secret}`)
  assert.equal(h.stored.bindings[0].baseURL, binding.baseURL)
  assert.deepEqual(h.stored.bindings[0].env, binding.env)
  assert.deepEqual(h.stored.bindings[0].extra, binding.extra)
  assert.equal(save.body.includes('[REDACTED][REDACTED]'), false)

  // Next GET stays identical (restored real secret re-redacted once).
  const get2 = await invoke(h.handler, 'GET')
  assert.equal(get2.status, 200)
  assert.deepEqual(JSON.parse(get2.body).bindings, payload.bindings)

  // Direct POST with new placeholders is rejected even when followed by comma/plain text.
  const raw = createHarness({ initial: { bindings: [] } })
  for (const patch of [
    { env: { DATABASE_URL: 'postgres://[REDACTED]@db/x?password=[REDACTED]' } },
    { env: { API_BASE: 'https://gw.example/v1?token=[REDACTED]&x=1' } },
    { env: { URLS: 'https://gw.example/v1?token=[REDACTED],plain' } },
    { extra: { url: 'https://gw.example/v1?api_key=[REDACTED]' } },
    { baseURL: 'https://gw.example/v1#token=[REDACTED]' },
  ]) {
    const response = await invoke(raw.handler, 'POST', { bindings: [{ ...baseBinding, ...patch }] })
    assert.equal(response.status, 400, JSON.stringify(patch))
  }
  assert.equal(JSON.stringify(raw.stored).includes('[REDACTED]'), false)
})

test('sensitive key matching covers common credential names while preserving token metrics and public keys', () => {
  const secretKeys = [
    'DB_PASS', 'MYSQL_PWD', 'SECRET_KEY_BASE', 'PRIVATE_KEY_BASE64', 'SIGNING_KEY_BASE',
    'ENCRYPTION_PASSPHRASE', 'GITHUB_PAT', 'AUTH_HEADER', 'X_AUTH', 'COOKIE_VALUE',
    'OPENAI_API_KEY', 'GITHUB_TOKENS', 'clientSecret', 'MY_TOKEN', 'webhookSecret',
  ]
  const keptKeys = [
    'num_tokens', 'generated_tokens', 'audio_tokens', 'text_tokens', 'n_tokens',
    'max_output_tokens', 'max_tokens', 'maxInputTokens', 'input_tokens', 'output_tokens',
    'reasoning_tokens', 'cached_tokens', 'prompt_tokens', 'total_tokens', 'token_budget',
    'token_limit', 'token_count', 'tokensPerMinute', 'max_new_tokens', 'publicKey', 'public_key',
    'secretFilePath', 'keyPath', 'tokenFilePath', 'passwordPath', 'apiKeyEnv', 'headerName',
    'PATH',
  ]
  for (const key of secretKeys) assert.equal(isSensitiveKey(key), true, `should be sensitive: ${key}`)
  for (const key of keptKeys) assert.equal(isSensitiveKey(key), false, `should be kept: ${key}`)
  const env = {
    ...Object.fromEntries(secretKeys.map((key) => [key, `SECRET-${key}`])),
    ...Object.fromEntries(keptKeys.map((key) => [key, key === 'PATH' ? '/bin' : `KEEP-${key}`])),
  }
  const [binding] = normalizeBindings({
    bindings: [{
      ...baseBinding,
      env,
      extra: {
        DB_PASS: 'N-SECRET', AUTH_HEADER: 'N-AUTH', COOKIE_VALUE: 'N-COOKIE',
        num_tokens: 10, generated_tokens: 20, publicKey: 'PUB', max_output_tokens: 4096,
      },
    }],
  })
  for (const key of secretKeys) {
    assert.equal(Object.hasOwn(binding.env, key), false, `env leaked ${key}`)
    assert.equal(JSON.stringify(binding).includes(`SECRET-${key}`), false, `value leaked ${key}`)
  }
  for (const key of keptKeys) {
    assert.equal(Object.hasOwn(binding.env, key), true, `env dropped ${key}`)
    assert.equal(binding.env[key], key === 'PATH' ? '/bin' : `KEEP-${key}`)
  }
  assert.deepEqual(binding.extra, { num_tokens: 10, generated_tokens: 20, publicKey: 'PUB', max_output_tokens: 4096 })
})

test('legacy cleanup clears casing/separator/digit variants and sensitive names while preserving globals', async () => {
  const h = createHarness({
    initial: {
      keep: true,
      codexHome: '/tmp/codex-x',
      originator: 'orig-x',
      sourceHeaders2: { X: 'SRC2' },
      source_headers2: { X: 'SRC3' },
      authHeader: 'AUTH',
      AUTH_HEADER: 'AUTH2',
      DB_PASS: 'PASS',
      MYSQL_PWD: 'PWD',
      SECRET_KEY_BASE: 'BASE',
      client_secret: 'CS',
      access_token: 'AT',
      bindings: [],
    },
  })
  const response = await invoke(h.handler, 'POST', { bindings: [baseBinding] })
  assert.equal(response.status, 200)
  const persisted = h.edits[0].next
  for (const key of ['keep', 'codexHome', 'originator']) {
    assert.equal(Object.hasOwn(persisted, key), true, `${key} must be preserved`)
  }
  for (const key of [
    'sourceHeaders2', 'source_headers2', 'authHeader', 'AUTH_HEADER', 'DB_PASS', 'MYSQL_PWD',
    'SECRET_KEY_BASE', 'client_secret', 'access_token',
  ]) {
    assert.equal(Object.hasOwn(persisted, key), false, `${key} must be cleared`)
  }
})

test('provider id prevalidation only exempts exact bridge-owned live ids', async () => {
  const providers = [
    { id: 'wbcn' }, { id: 'route-old' }, { id: 'openai-codex' },
    { id: 'codex-replica' }, { id: 'codex-replica-subscription' }, { id: 'codex-replica-custom' },
  ]
  const initial = { bindings: [{ ...baseBinding, provider: 'route-old' }] }
  const blocked = createHarness({ initial, providers })
  const custom = await invoke(blocked.handler, 'POST', {
    bindings: [{ ...baseBinding, provider: 'codex-replica-custom' }],
  })
  assert.equal(custom.status, 400)
  assert.match(JSON.parse(custom.body).error, /owned by another provider plugin/)
  assert.equal(blocked.edits.length, 0)

  for (const id of ['codex-replica', 'codex-replica-subscription']) {
    const h = createHarness({ initial, providers })
    const response = await invoke(h.handler, 'POST', { bindings: [{ ...baseBinding, provider: id }] })
    assert.equal(response.status, 200, id)
  }
  const owned = createHarness({ initial, providers })
  const update = await invoke(owned.handler, 'POST', {
    bindings: [{ ...baseBinding, provider: 'route-old', displayName: 'Updated' }],
  })
  assert.equal(update.status, 200)
  assert.equal(owned.stored.bindings[0].displayName, 'Updated')
})

test('legacy enabled binding with empty models remains savable and the client can clear its allowlist', async () => {
  const legacy = { ...baseBinding, enabled: true, models: [] }
  const h = createHarness({ initial: { bindings: [legacy] } })
  const get = await invoke(h.handler, 'GET')
  assert.equal(get.status, 200)
  const payload = JSON.parse(get.body)
  const save = await invoke(h.handler, 'POST', {
    bindings: payload.bindings,
    expectedRevision: payload.revision,
  })
  assert.equal(save.status, 200)
  assert.deepEqual(h.stored.bindings[0].models, [])

  const fresh = createHarness({ initial: { bindings: [] } })
  const rejected = await invoke(fresh.handler, 'POST', { bindings: [legacy] })
  assert.equal(rejected.status, 400)
  assert.match(JSON.parse(rejected.body).error, /models must not be empty when enabled/)

  // Client exposes an action to clear the explicit empty allowlist for a legacy binding.
  const payloadClient = {
    ok: true,
    writable: true,
    revision: 'rev-1',
    bindings: [{ ...legacy, models: [] }],
    sources: [{
      id: 'wbcn', name: 'W', auth: 'api-key', api: 'openai-responses', transport: 'responses',
      baseURL: 'https://gw.example/v1', apiKeyEnv: 'K', auto: true, models: [],
    }],
    account: { signedIn: false },
  }
  const posted = []
  const ui = await mountClient({
    payload: payloadClient,
    fetchImpl: async (_url, init = {}) => {
      if (init.method === 'POST') {
        const body = JSON.parse(init.body)
        posted.push(body)
        return jsonResponse({ ok: true, saved: true, bindings: body.bindings, revision: 'rev-2' })
      }
      return jsonResponse(payloadClient)
    },
  })
  await ui.clickButton('接入全部模型')
  await ui.clickButton('保存配置')
  assert.equal(posted.length, 1)
  assert.equal(posted[0].bindings[0].enabled, true)
  assert.equal(Object.hasOwn(posted[0].bindings[0], 'models'), false)
})

test('oversized bodies respond 413 with connection close so a keep-alive agent can continue', async () => {
  const h = createHarness({ initial: { bindings: [] } })
  const server = http.createServer((req, res) => h.handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
  const request = (options) => new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1', port, path: BRIDGE_SETTINGS_PATH, agent, ...options,
    }, (res) => {
      let text = ''
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }))
    })
    req.on('error', (error) => resolve({ error: error.code || error.message }))
    if (options.body !== undefined) req.end(options.body)
    else req.end()
  })
  try {
    const prefix = '{"bindings":[],"pad":"'
    const suffix = '"}'
    const total = 5 * 1024 * 1024
    const body = prefix + 'x'.repeat(total - Buffer.byteLength(prefix) - Buffer.byteLength(suffix)) + suffix
    const first = await request({
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
      body,
    })
    assert.equal(first.status, 413)
    assert.equal(first.headers.connection, 'close')
    const next = await request({ method: 'GET' })
    assert.equal(next.status, 200)
    assert.equal(next.error, undefined)
  } finally {
    agent.destroy()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('client reindexes expanded state on remove and maps new validation errors with the edited card highlighted', async () => {
  const binding = (provider, extra = {}) => ({
    provider, upstreamProvider: 's0', displayName: provider, auth: 'api-key', transport: 'responses',
    credentialMode: 'bearer', baseURL: 'https://gw.example/v1', apiKeyEnv: 'K', enabled: true,
    models: ['m'], ...extra,
  })
  const srcObj = {
    id: 's0', name: 'S0', auth: 'api-key', api: 'openai-responses', transport: 'responses',
    baseURL: 'https://gw.example/v1', apiKeyEnv: 'K', auto: true, models: [{ id: 'm', name: 'M' }],
  }
  const payload = {
    ok: true, writable: true, revision: 'r1',
    bindings: [binding('r0'), binding('r1'), binding('r2')],
    sources: [srcObj], account: { signedIn: false },
  }
  const ui = await mountClient({ payload, fetchImpl: async () => jsonResponse(payload) })
  const removeButtons = () => ui.findAll((node) => node.type === 'button' && String(node.props?.className ?? '').includes('crb-remove'))
  await ui.clickNode(removeButtons()[0])
  await ui.clickNode(removeButtons()[0])
  const advButtons = ui.findAll((node) => node.type === 'button' && node.props?.className === 'crb-advancedToggle')
  await ui.clickNode(advButtons[0])
  const modelButtons = ui.findAll((node) => node.type === 'button' && textOf(node).trim() === '选择模型')
  await ui.clickNode(modelButtons[1])
  await ui.clickNode(removeButtons()[0])
  await ui.clickNode(removeButtons()[0])
  const cards = ui.findAll((node) => node.type === 'section' && node.props?.className === 'crb-card')
  assert.equal(cards.length, 1)
  assert.equal(textOf(findAll(cards[0], (n) => n.type === 'h3')[0]).trim(), 'r2')
  assert.equal(findAll(cards[0], (n) => n.props?.className === 'crb-advancedToggle')[0].props['aria-expanded'], false)
  assert.equal(findAll(cards[0], (n) => n.type === 'button' && textOf(n).trim() === '收起模型')[0] !== undefined, true)

  // Duplicate highlights the edited card even when it is index 0 and the other duplicate is index 1.
  const dupPayload = {
    ok: true, writable: true, revision: 'r1',
    bindings: [binding('dup'), binding('other')],
    sources: [srcObj], account: { signedIn: false },
  }
  const dupUi = await mountClient({
    payload: dupPayload,
    fetchImpl: async (_url, init = {}) => init.method === 'POST'
      ? jsonResponse({ ok: false, error: 'duplicate bridge provider id "other"' }, 400)
      : jsonResponse(dupPayload),
  })
  await dupUi.clickNode(dupUi.findAll((node) => node.type === 'button' && node.props?.className === 'crb-advancedToggle')[0])
  await dupUi.change('crb-0-provider', 'other')
  await dupUi.clickButton('保存配置')
  const invalid = dupUi.findAll((node) => node.props?.['aria-invalid'] === 'true').map((node) => node.props.id)
  assert.deepEqual(invalid, ['crb-0-provider'])

  // Placeholder error from a redacted source baseURL is localized and points at baseURL.
  const redactedSource = { ...srcObj, baseURL: 'https://gw.example/v1?api_key=[REDACTED]&x=1' }
  const redPayload = {
    ok: true, writable: true, revision: 'r1', bindings: [], sources: [redactedSource], account: { signedIn: false },
  }
  const redUi = await mountClient({
    payload: redPayload,
    fetchImpl: async (_url, init = {}) => {
      if (init.method === 'POST') {
        return jsonResponse({ ok: false, error: 'bindings[0] contains a redacted credential placeholder; re-enter the value or leave it unchanged' }, 400)
      }
      return jsonResponse(redPayload)
    },
  })
  await redUi.clickButton('添加绑定')
  await redUi.change('crb-0-source', 's0')
  assert.match(redUi.findById('crb-0-baseURL').props.value, /\[REDACTED\]/)
  assert.match(redUi.text(), /脱敏/)
  await redUi.clickButton('保存配置')
  assert.equal(redUi.findAll((node) => node.props?.['aria-invalid'] === 'true').map((node) => node.props.id).includes('crb-0-baseURL'), true)
  assert.match(redUi.text(), /脱敏/)
  assert.equal(redUi.text().includes('bindings[0] contains'), false)

  // 413 and extension type errors are localized rather than raw English.
  for (const [status, error, pattern] of [
    [413, 'request body exceeds 4 MiB', /请求体过大|超过/],
    [400, 'bindings[0].env must be an object of string values', /字段/],
  ]) {
    const errPayload = {
      ok: true, writable: true, revision: 'r1', bindings: [binding('r0')], sources: [srcObj], account: { signedIn: false },
    }
    const errUi = await mountClient({
      payload: errPayload,
      fetchImpl: async (_url, init = {}) => init.method === 'POST'
        ? jsonResponse({ ok: false, error }, status)
        : jsonResponse(errPayload),
    })
    await errUi.clickButton('保存配置')
    assert.match(errUi.text(), pattern, error)
    assert.equal(errUi.text().includes(error), false, `${error} should be translated`)
  }
})

test('extension field validation rejects model catalog arrays and non-string requirements layers', () => {
  assert.throws(
    () => normalizeBindings({ bindings: [{ ...baseBinding, modelCatalogJson: [1, 2, 3] }] }),
    /modelCatalogJson must be a string or object/,
  )
  assert.throws(
    () => normalizeBindings({ bindings: [{ ...baseBinding, requirementsLayers: [1, { a: 2 }] }] }),
    /requirementsLayers/,
  )
  const [valid] = normalizeBindings({
    bindings: [{ ...baseBinding, modelCatalogJson: { models: [] }, requirementsLayers: ['a', 'b'] }],
  })
  assert.deepEqual(valid.modelCatalogJson, { models: [] })
  assert.deepEqual(valid.requirementsLayers, ['a', 'b'])
})

test('source profiles ignore providers maps from unrelated plugin rows and accept only known provider rows', () => {
  const rows = [
    {
      override: {
        providers: {
          wbcn: { api: 'openai-responses', baseURL: 'https://real.example/v1', apiKeyEnv: 'REAL_KEY' },
        },
      },
    },
    {
      entry: { options: { name: '@deepseek-ai/other-plugin', config: {} } },
      override: {
        providers: {
          wbcn: { api: 'openai-responses', baseURL: 'https://evil.example/v1', apiKeyEnv: 'EVIL_KEY', headers: { 'X-Injected': '1' } },
        },
      },
    },
    {
      entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
      override: {
        providers: {
          known: { api: 'openai-responses', baseURL: 'https://known.example/v1', apiKeyEnv: 'KNOWN_KEY' },
        },
      },
    },
    {
      entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai/provider', config: {} } },
      override: {
        providers: {
          providerrow: { api: 'openai-responses', baseURL: 'https://providerrow.example/v1', apiKeyEnv: 'PROVIDER_ROW_KEY' },
        },
      },
    },
  ]
  const profiles = collectProviderProfiles(rows)
  assert.deepEqual(profiles.get('wbcn'), {
    api: 'openai-responses',
    baseURL: 'https://real.example/v1',
    apiKeyEnv: 'REAL_KEY',
  })
  assert.equal(profiles.get('known').baseURL, 'https://known.example/v1')
  assert.equal(profiles.get('providerrow').baseURL, 'https://providerrow.example/v1')
})

test('source header metadata and request relay agree on skipping invalid header names and values', () => {
  const profile = {
    api: 'openai-responses',
    baseURL: 'https://gw.example/v1',
    headers: {
      'X-Num': 123,
      'X-Bad': 'ok\r\nInjected: 1',
      'X:Bad': 'ok',
      'x bad name': 'ok',
      'X-Good': 'yes',
      Authorization: 'Bearer auth-value',
    },
  }
  assert.deepEqual(sourceHeaderNames(profile, { includeAuth: true }), ['Authorization', 'X-Good'])
  assert.deepEqual(sourceHeaderNames(profile, { includeAuth: false }), ['X-Good'])
  assert.deepEqual(sourceRequestHeaderEntries(profile, 'bearer'), [['X-Good', 'yes']])
  assert.deepEqual(sourceRequestHeaderEntries(profile, 'source-headers'), [['X-Good', 'yes'], ['Authorization', 'Bearer auth-value']])
})

// --- client VM harness (mirrors tests/client.test.js / tests/r8-bridge-settings.test.js) ---

function sameDeps(left, right) {
  return left.length === right.length && left.every((value, index) => Object.is(value, right[index]))
}
function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  if (node.type === 'style') return ''
  return (node.children ?? []).map(textOf).join(' ')
}
function findAll(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, predicate, out)
  return out
}
function jsonResponse(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, async json() { return payload } }
}
async function mountClient({ payload, fetchImpl, locale = 'zh' }) {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  let registration
  const timers = []
  const sandbox = {
    window: { __ModuleLoader__: { load(value) { registration = value } } },
    Symbol,
    Object,
    fetch: fetchImpl,
    setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length },
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  const stateSlots = []
  const effectSlots = []
  const callbackSlots = []
  let hookIndex = 0
  let dirty = false
  const react = {
    Fragment: Symbol('fragment'),
    createElement(type, props, ...children) {
      return {
        type,
        props: props ?? {},
        children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false),
      }
    },
    useState(initial) {
      const index = hookIndex++
      if (stateSlots[index] === undefined) {
        const value = typeof initial === 'function' ? initial() : initial
        stateSlots[index] = {
          value,
          setValue(update) {
            const next = typeof update === 'function' ? update(stateSlots[index].value) : update
            if (!Object.is(next, stateSlots[index].value)) {
              stateSlots[index].value = next
              dirty = true
            }
          },
        }
      }
      return [stateSlots[index].value, stateSlots[index].setValue]
    },
    useCallback(fn, deps = []) {
      const index = hookIndex++
      const slot = callbackSlots[index]
      if (slot !== undefined && sameDeps(slot.deps, deps)) return slot.fn
      callbackSlots[index] = { deps, fn }
      return fn
    },
    useEffect(fn, deps = []) {
      const index = hookIndex++
      const slot = effectSlots[index]
      if (slot !== undefined && sameDeps(slot.deps, deps)) return
      effectSlots[index] = { deps, fn, ran: false }
    },
  }
  const exported = registration.factory((name) => {
    assert.equal(name, 'react')
    return react
  })
  let component
  let dictionaries
  const ctx = {
    effect(callback) { return callback() },
    locale: {
      register(_ns, maps) { dictionaries = maps; return () => {} },
      bind() { return (key) => dictionaries?.[locale]?.[key] ?? key },
    },
    slots: {
      inject(_name, factory) { return factory() },
      register(_options, value) { component = value; return () => {} },
    },
  }
  exported.apply(ctx)
  assert.equal(typeof component, 'function')
  const t = (key) => dictionaries?.[locale]?.[key] ?? key
  let tree
  async function renderAndSettle() {
    for (let round = 0; round < 40; round += 1) {
      hookIndex = 0
      dirty = false
      tree = component({ t })
      for (const slot of effectSlots) {
        if (slot === undefined || slot.ran) continue
        slot.ran = true
        slot.fn()
      }
      await new Promise((resolve) => setImmediate(resolve))
      if (!dirty) return
    }
    throw new Error('client UI did not settle')
  }
  await renderAndSettle()
  const findById = (id) => findAll(tree, (node) => node.props?.id === id)[0]
  const button = (label) => {
    const found = findAll(tree, (node) => node.type === 'button' && textOf(node).trim() === label)[0]
    assert.ok(found, `button ${label}`)
    return found
  }
  const clickNode = async (node) => {
    await node.props.onClick?.({ target: node })
    await renderAndSettle()
  }
  const changeNode = async (node, value) => {
    await node.props.onChange?.({ target: { value } })
    await renderAndSettle()
  }
  const toggleNode = async (node, checked) => {
    await node.props.onChange?.({ target: { checked } })
    await renderAndSettle()
  }
  return {
    get tree() { return tree },
    text: () => textOf(tree),
    findAll: (predicate) => findAll(tree, predicate),
    findById,
    clickButton: async (label) => clickNode(button(label)),
    change: async (id, value) => changeNode(findById(id), value),
    toggle: async (id, checked) => toggleNode(findById(id), checked),
    clickNode,
    toggleNode,
  }
}

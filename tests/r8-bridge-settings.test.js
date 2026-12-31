import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { normalizeBindings } from '../src/bridge-config.js'
import { BRIDGE_SETTINGS_PATH, registerBridgeSettingsRoutes } from '../src/bridge-settings.js'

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
  const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))])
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
      if (editImpl !== undefined) return editImpl(entry, mutate, stored)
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

test('settings redacts URL credentials in GET/POST responses and preserves persisted credentials across save', async () => {
  const proxyHttp = 'http://proxyuser:proxypass@proxy.example:8080'
  const proxySchemeless = 'user2:pass2@proxy.example:8080'
  const queryURL = 'https://gw.example/v1?api_key=QUERY-SECRET-999&x=1'
  const binding = {
    ...baseBinding,
    baseURL: queryURL,
    env: { HTTPS_PROXY: proxyHttp, DSH_CODEX_SUBSCRIPTION_PROXY: proxySchemeless, PATH: '/bin' },
  }
  const h = createHarness({ initial: { bindings: [binding] } })
  const get = await invoke(h.handler, 'GET')
  assert.equal(get.status, 200)
  for (const secret of ['proxypass', 'pass2', 'QUERY-SECRET-999']) {
    assert.equal(get.body.includes(secret), false, `GET leaked ${secret}`)
  }
  const payload = JSON.parse(get.body)
  assert.ok(payload.bindings[0].env.HTTPS_PROXY.includes('[REDACTED]'))
  assert.ok(payload.bindings[0].env.DSH_CODEX_SUBSCRIPTION_PROXY.includes('[REDACTED]'))
  assert.ok(payload.bindings[0].baseURL.includes('[REDACTED]'))

  const save = await invoke(h.handler, 'POST', { bindings: payload.bindings, expectedRevision: payload.revision })
  assert.equal(save.status, 200)
  assert.equal(h.stored.bindings[0].env.HTTPS_PROXY, proxyHttp)
  assert.equal(h.stored.bindings[0].env.DSH_CODEX_SUBSCRIPTION_PROXY, proxySchemeless)
  assert.equal(h.stored.bindings[0].baseURL, queryURL)
  assert.equal(JSON.stringify(h.stored).includes('[REDACTED]'), false)
  for (const secret of ['proxypass', 'pass2', 'QUERY-SECRET-999']) {
    assert.equal(save.body.includes(secret), false, `POST response leaked ${secret}`)
  }

  const raw = createHarness({ initial: { bindings: [] } })
  const direct = await invoke(raw.handler, 'POST', { bindings: [binding] })
  assert.equal(direct.status, 200)
  assert.equal(raw.stored.bindings[0].env.HTTPS_PROXY, proxyHttp)
  assert.equal(raw.stored.bindings[0].env.DSH_CODEX_SUBSCRIPTION_PROXY, proxySchemeless)
  assert.equal(raw.stored.bindings[0].baseURL, queryURL)
  for (const secret of ['proxypass', 'pass2', 'QUERY-SECRET-999']) {
    assert.equal(direct.body.includes(secret), false, `direct POST response leaked ${secret}`)
  }

  const placeholderHarness = createHarness({ initial: { bindings: [] } })
  const placeholder = await invoke(placeholderHarness.handler, 'POST', {
    bindings: [{ ...baseBinding, env: { HTTPS_PROXY: 'http://[REDACTED]@proxy.example:8080' } }],
  })
  assert.equal(placeholder.status, 400)
  assert.equal(JSON.stringify(placeholderHarness.stored).includes('[REDACTED]'), false)
})

test('settings sensitive-key matching covers *_KEY, private key, plural tokens, and drops nested secrets without stripping token counters', () => {
  const secrets = [
    'sk-openai-key', 'az-key', 'aws-secret', 'priv-key', 'sign-key', 'gh-tokens', 'key-2',
    'tok-1', 'openai-api-key', 'nested-key', 'nested-aws', 'top-key',
  ]
  const [binding] = normalizeBindings({
    bindings: [{
      ...baseBinding,
      apiKeyEnv: 'WBGL_API_KEY',
      openaiKey: 'top-key',
      env: {
        OPENAI_KEY: 'sk-openai-key',
        AZURE_OPENAI_KEY: 'az-key',
        AWS_SECRET_ACCESS_KEY: 'aws-secret',
        PRIVATE_KEY: 'priv-key',
        SIGNING_KEY: 'sign-key',
        GITHUB_TOKENS: 'gh-tokens',
        API_KEY_2: 'key-2',
        MY_TOKEN: 'tok-1',
        OPENAI_API_KEY: 'openai-api-key',
        PATH: '/bin',
      },
      extra: {
        openaiKey: 'nested-key',
        deep: { AWS_SECRET_ACCESS_KEY: 'nested-aws', max_output_tokens: 4096, input_tokens: 2 },
      },
    }],
  })
  assert.equal(binding.apiKeyEnv, 'WBGL_API_KEY')
  assert.deepEqual(binding.env, { PATH: '/bin' })
  assert.deepEqual(binding.extra, { deep: { max_output_tokens: 4096, input_tokens: 2 } })
  const serialized = JSON.stringify(binding)
  for (const secret of secrets) assert.equal(serialized.includes(secret), false, `leaked ${secret}`)
})

test('settings save clears legacy single-provider keys across casing and spelling variants', async () => {
  const h = createHarness({
    initial: {
      keep: true,
      sourceHeaders: { X: 'SRC' },
      sourceheaders: { X: 'SRC3' },
      SourceHeaders: { X: 'SRC4' },
      sourceheader: 'SRC5',
      client_secret: 'CS',
      'client-secret': 'CS2',
      access_token: 'AT',
      'access-token': 'AT2',
      API_KEY: 'AK4',
      apiKey2: 'AK5',
      Authorization: 'AUTH',
      idToken: 'IT',
      passwd: 'PW2',
      proxyAuthorization: 'PA',
      credential: 'CR',
      credentials: 'CR2',
      setCookie: 'SC',
      header: 'HD',
      bindings: [],
    },
  })
  const response = await invoke(h.handler, 'POST', { bindings: [baseBinding] })
  assert.equal(response.status, 200)
  const persisted = h.edits[0].next
  assert.equal(persisted.keep, true)
  for (const key of [
    'sourceHeaders', 'sourceheaders', 'SourceHeaders', 'sourceheader', 'client_secret', 'client-secret',
    'access_token', 'access-token', 'API_KEY', 'apiKey2', 'Authorization', 'idToken', 'passwd',
    'proxyAuthorization', 'credential', 'credentials', 'setCookie', 'header',
  ]) {
    assert.equal(Object.hasOwn(persisted, key), false, `${key} must be cleared`)
  }
  assert.equal(JSON.stringify(persisted).includes('[REDACTED]'), false)
})

test('settings accepts model catalog payloads above 64 KiB while still bounding oversized bodies', async () => {
  const catalog = {
    models: Array.from({ length: 400 }, (_, i) => ({
      slug: `m${i}`,
      display_name: 'X'.repeat(200),
      description: 'Y'.repeat(200),
    })),
  }
  const binding = { ...baseBinding, modelCatalogJson: catalog }
  const bodyBytes = Buffer.byteLength(JSON.stringify({ bindings: [binding] }))
  assert.ok(bodyBytes > 64 * 1024)
  const h = createHarness({ initial: { bindings: [binding] } })
  const get = await invoke(h.handler, 'GET')
  assert.equal(get.status, 200)
  const save = await invoke(h.handler, 'POST', { bindings: [binding] })
  assert.equal(save.status, 200)
  assert.equal(h.edits.length, 1)
  assert.deepEqual(h.stored.bindings[0].modelCatalogJson, catalog)

  const many = Array.from({ length: 17 }, (_, i) => ({
    ...baseBinding,
    provider: `p${i}`,
    modelCatalogJson: { models: Array.from({ length: 8 }, (_, j) => ({ slug: `m${j}`, description: 'Z'.repeat(500) })) },
  }))
  assert.ok(Buffer.byteLength(JSON.stringify({ bindings: many })) > 64 * 1024)
  const aggregate = createHarness({ initial: { bindings: [] } })
  const aggregateSave = await invoke(aggregate.handler, 'POST', { bindings: many })
  assert.equal(aggregateSave.status, 200)

  const oversized = createHarness({ initial: { bindings: [] } })
  const tooLarge = await invoke(oversized.handler, 'POST', { bindings: [], pad: 'x'.repeat(5 * 1024 * 1024) })
  assert.equal(tooLarge.status, 413)
  assert.match(JSON.parse(tooLarge.body).error, /4 MiB/)
})

test('settings POST enforces expectedRevision/If-Match so stale saves fail with 409', async () => {
  const h = createHarness({ initial: { bindings: [{ ...baseBinding }], keep: true } })
  const get = await invoke(h.handler, 'GET')
  const first = JSON.parse(get.body)
  assert.equal(typeof first.revision, 'string')

  const stale = await invoke(h.handler, 'POST', {
    bindings: [{ ...baseBinding, displayName: 'stale-write' }],
    expectedRevision: 'not-the-current-revision',
  })
  assert.equal(stale.status, 409)
  assert.equal(JSON.parse(stale.body).code, 'CONFLICT')
  assert.equal(h.stored.bindings[0].displayName, undefined)
  assert.equal(h.edits.length, 0)

  const staleHeader = await invoke(h.handler, 'POST', {
    bindings: [{ ...baseBinding, displayName: 'stale-header' }],
  }, { 'if-match': '"not-the-current-revision"' })
  assert.equal(staleHeader.status, 409)

  const saved = await invoke(h.handler, 'POST', {
    bindings: [{ ...baseBinding, displayName: 'fresh-write' }],
    expectedRevision: first.revision,
  })
  assert.equal(saved.status, 200)
  const savedPayload = JSON.parse(saved.body)
  assert.equal(typeof savedPayload.revision, 'string')
  assert.notEqual(savedPayload.revision, first.revision)
  assert.equal(h.stored.bindings[0].displayName, 'fresh-write')
  assert.equal(h.stored.keep, true)

  const staleAfterSave = await invoke(h.handler, 'POST', {
    bindings: [{ ...baseBinding, displayName: 'older-write' }],
    expectedRevision: first.revision,
  })
  assert.equal(staleAfterSave.status, 409)
  assert.equal(h.stored.bindings[0].displayName, 'fresh-write')

  const noRevision = await invoke(h.handler, 'POST', {
    bindings: [{ ...baseBinding, displayName: 'compat-write' }],
  })
  assert.equal(noRevision.status, 200)
  assert.equal(h.stored.bindings[0].displayName, 'compat-write')
})

test('settings rejects enabled bindings with an explicit empty model allowlist but keeps disabled empty allowlists compatible', async () => {
  const h = createHarness({ initial: { bindings: [] } })
  const emptyEnabled = await invoke(h.handler, 'POST', {
    bindings: [{ ...baseBinding, models: [], enabled: true }],
  })
  assert.equal(emptyEnabled.status, 400)
  assert.match(JSON.parse(emptyEnabled.body).error, /models must not be empty when enabled/)
  assert.equal(h.edits.length, 0)

  const emptyDisabled = await invoke(h.handler, 'POST', {
    bindings: [{ ...baseBinding, models: [], enabled: false }],
  })
  assert.equal(emptyDisabled.status, 200)

  const omittedEnabled = await invoke(h.handler, 'POST', {
    bindings: [{ ...baseBinding, enabled: true }],
  })
  assert.equal(omittedEnabled.status, 200)
  assert.equal(Object.hasOwn(h.stored.bindings[0], 'models'), false)
})

test('binding type validation rejects malformed extension fields and ignores forwarded baseURL values', () => {
  const invalid = [
    ['extraTools string', { extraTools: 'web_fetch' }, /extraTools must be an array/],
    ['extraTools non-string entry', { extraTools: ['web_fetch', 42] }, /extraTools/],
    ['env string', { env: 'prod' }, /env must be an object/],
    ['env non-string value', { env: { PORT: 8080 } }, /env/],
    ['codexHome number', { codexHome: 123 }, /codexHome must be a string/],
    ['catalogPath number', { catalogPath: 7 }, /catalogPath must be a string/],
    ['codexProfile object', { codexProfile: {} }, /codexProfile must be a string/],
    ['captureFile number', { captureFile: 99 }, /captureFile must be a string/],
    ['requirementsPath number', { requirementsPath: 3 }, /requirementsPath must be a string/],
    ['requirementsLayers string', { requirementsLayers: 'x' }, /requirementsLayers must be an array/],
    ['reviewModel number', { reviewModel: 9 }, /reviewModel must be a string/],
    ['environmentTimezone array', { environmentTimezone: [] }, /environmentTimezone must be a string/],
    ['modelCatalogJson number', { modelCatalogJson: 123 }, /modelCatalogJson must be a string or object/],
    ['webFetch string', { webFetch: 'no' }, /webFetch must be a boolean/],
    ['includeDshSkills string', { includeDshSkills: 'no' }, /includeDshSkills must be a boolean/],
  ]
  for (const [label, patch, pattern] of invalid) {
    assert.throws(() => normalizeBindings({ bindings: [{ ...baseBinding, ...patch }] }), pattern, label)
  }
  for (const baseURL of [{ x: 1 }, 123, '   ', ['https://x']]) {
    const [binding] = normalizeBindings({
      bindings: [{ provider: 'fwd', upstreamProvider: 'zen', transport: 'chat-completions', baseURL, apiKeyEnv: 'K' }],
    })
    assert.equal(Object.hasOwn(binding, 'baseURL'), false)
  }
  const [compat] = normalizeBindings({ bindings: [{ ...baseBinding, extraOption: 'kept' }] })
  assert.equal(compat.extraOption, 'kept')
  const [danger] = normalizeBindings({ bindings: [{ ...baseBinding, constructor: { prototype: { polluted: true } }, prototype: { polluted: true } }] })
  assert.equal(Object.hasOwn(danger, 'constructor'), false)
  assert.equal(Object.hasOwn(danger, 'prototype'), false)
})

test('settings rejects provider ids owned by live non-bridge routes and maps duplicate adapter failures away from 500', async () => {
  const h = createHarness({
    initial: { bindings: [{ ...baseBinding, provider: 'route-old' }] },
    providers: [{ id: 'wbcn', name: 'W' }, { id: 'route-old', name: 'Old' }, { id: 'openai-codex', name: 'Sub' }],
  })
  const collision = await invoke(h.handler, 'POST', {
    bindings: [{ ...baseBinding, provider: 'wbcn', upstreamProvider: 'openai-codex', auth: 'subscription' }],
  })
  assert.equal(collision.status, 400)
  assert.match(JSON.parse(collision.body).error, /owned by another provider plugin|already registered/)
  assert.equal(h.edits.length, 0)

  const existing = await invoke(h.handler, 'POST', {
    bindings: [{ ...baseBinding, provider: 'route-old', displayName: 'Updated' }],
  })
  assert.equal(existing.status, 200)
  assert.equal(h.stored.bindings[0].displayName, 'Updated')

  const duplicate = createHarness({
    initial: { bindings: [] },
    editImpl: async () => { throw new Error('an adapter for provider "wbcn" is already registered') },
  })
  const duplicateResponse = await invoke(duplicate.handler, 'POST', {
    bindings: [{ ...baseBinding, provider: 'custom' }],
  })
  assert.equal(duplicateResponse.status, 409)
})

test('source metadata redacts sensitive baseURL query values and userinfo', async () => {
  const rows = [{
    override: {
      providers: {
        gwq: {
          api: 'openai-responses',
          baseURL: 'https://user:pass@gw.example/v1?api_key=QUERY-SECRET-999&x=1#frag',
          apiKeyEnv: 'GWQ_KEY',
        },
      },
    },
  }]
  const h = createHarness({ initial: { bindings: [] }, providers: [{ id: 'gwq', name: 'GWQ' }], rows })
  const get = await invoke(h.handler, 'GET')
  assert.equal(get.status, 200)
  assert.equal(get.body.includes('QUERY-SECRET-999'), false)
  assert.equal(get.body.includes('user:pass'), false)
  const source = JSON.parse(get.body).sources.find((item) => item.id === 'gwq')
  assert.ok(source.baseURL.includes('[REDACTED]'))
  assert.ok(source.baseURL.includes('x=1'))
})

// --- client VM harness (mirrors tests/client.test.js) ---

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
    for (let round = 0; round < 30; round += 1) {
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

test('client derives an all-models binding when the selected source has an empty model list', async () => {
  const payload = {
    ok: true,
    writable: true,
    bindings: [],
    account: { signedIn: false },
    sources: [{
      id: 'nomodels',
      name: 'No Models',
      auth: 'api-key',
      api: 'openai-responses',
      transport: 'responses',
      baseURL: 'https://nm.example/v1',
      apiKeyEnv: 'NM_KEY',
      auto: true,
      models: [],
    }],
  }
  const posted = []
  const ui = await mountClient({
    payload,
    fetchImpl: async (_url, init = {}) => {
      if (init.method === 'POST') {
        const body = JSON.parse(init.body)
        posted.push(body)
        return jsonResponse({ ok: true, saved: true, bindings: body.bindings })
      }
      return jsonResponse(payload)
    },
  })
  await ui.clickButton('添加绑定')
  await ui.change('crb-0-source', 'nomodels')
  await ui.toggle('crb-0-enabled', true)
  await ui.clickButton('保存配置')
  assert.equal(posted.length, 1)
  assert.equal(posted[0].bindings[0].enabled, true)
  assert.equal(Object.hasOwn(posted[0].bindings[0], 'models'), false)
})

test('client sends the server revision and surfaces a localized conflict without discarding edits', async () => {
  const binding = {
    provider: 'api-route',
    upstreamProvider: 'custom',
    displayName: 'API route',
    auth: 'api-key',
    baseURL: 'https://gateway.example/v1',
    apiKeyEnv: 'GATEWAY_KEY',
    enabled: true,
    models: ['m'],
  }
  const getPayload = {
    ok: true,
    writable: true,
    revision: 'rev-1',
    bindings: [binding],
    account: { signedIn: false },
    sources: [],
  }
  const posted = []
  const ui = await mountClient({
    payload: getPayload,
    fetchImpl: async (_url, init = {}) => {
      if (init.method === 'POST') {
        const body = JSON.parse(init.body)
        posted.push(body)
        return jsonResponse({ ok: false, code: 'CONFLICT', error: 'bridge configuration changed since it was loaded' }, 409)
      }
      return jsonResponse(getPayload)
    },
  })
  await ui.change('crb-0-displayName', 'Renamed route')
  await ui.clickButton('保存配置')
  assert.equal(posted.length, 1)
  assert.equal(posted[0].expectedRevision, 'rev-1')
  assert.match(ui.text(), /已被其他页面或外部修改/)
  assert.equal(ui.findById('crb-0-displayName').props.value, 'Renamed route')
})

test('client blocks adding more than the maximum number of bindings', async () => {
  const bindings = Array.from({ length: 32 }, (_, i) => ({
    provider: `p${i}`,
    upstreamProvider: 'src',
    displayName: `P${i}`,
    auth: 'api-key',
    transport: 'responses',
    credentialMode: 'bearer',
    baseURL: 'https://gw.example/v1',
    apiKeyEnv: 'K',
    enabled: false,
    models: ['m'],
  }))
  const payload = {
    ok: true,
    writable: true,
    bindings,
    account: { signedIn: false },
    sources: [{ id: 'src', name: 'Src', auth: 'api-key', api: 'openai-responses', transport: 'responses', baseURL: 'https://gw.example/v1', apiKeyEnv: 'K', auto: true, models: [{ id: 'm', name: 'M' }] }],
  }
  const ui = await mountClient({ payload, fetchImpl: async () => jsonResponse(payload) })
  const addButton = ui.findAll((node) => node.type === 'button' && textOf(node).trim() === '添加绑定')[0]
  assert.equal(addButton.props.disabled, true)
  await ui.clickNode(addButton)
  assert.equal(ui.findAll((node) => node.type === 'section' && node.props?.className === 'crb-card').length, 32)
})

import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import {
  hasRedactedPlaceholder,
  isSensitiveKey,
  normalizeBindings,
  redactSensitiveString,
} from '../src/bridge-config.js'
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
  const raw = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
  const req = Readable.from(raw === undefined ? [] : [Buffer.from(raw)])
  req.method = method
  req.url = BRIDGE_SETTINGS_PATH
  req.headers = { 'content-type': 'application/json', ...headers }
  await handler(req, res)
  return await done
}

function createHarness({ initial = { bindings: [] }, providers = [{ id: 'wbcn', name: 'W' }], editImpl } = {}) {
  let stored = structuredClone(initial)
  const edits = []
  const editor = {
    configuration() { return [] },
    async edit(entry, mutate) {
      if (editImpl !== undefined) return editImpl(entry, mutate, stored, (next) => { stored = structuredClone(next) })
      const next = mutate(structuredClone(stored))
      stored = structuredClone(next)
      edits.push({ entry, next })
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
    setStored(value) { stored = structuredClone(value) },
  }
}

const baseBinding = {
  provider: 'p',
  upstreamProvider: 'wbcn',
  baseURL: 'https://gw.example/v1',
  apiKeyEnv: 'K',
}

const proxy = (user, pass) => `http://${user}:${pass}@proxy.example:8080`

test('r10 F1: redacted restore requires rowId+provider and rejects id reuse, swaps, missing ids, and ambiguous arrays', async () => {
  const a = { ...baseBinding, provider: 'a', env: { HTTPS_PROXY: proxy('userA', 'passA') } }
  const b = { ...baseBinding, provider: 'b', env: { HTTPS_PROXY: proxy('userB', 'passB') } }
  const h = createHarness({ initial: { bindings: [a, b] } })
  const g = JSON.parse((await invoke(h.handler, 'GET')).body)
  assert.equal(typeof g.bindings[0].rowId, 'string')
  assert.equal(typeof g.bindings[1].rowId, 'string')
  assert.notEqual(g.bindings[0].rowId, g.bindings[1].rowId)

  // Unchanged echo restores each binding from its own row identity and does not persist rowId.
  const ok = await invoke(h.handler, 'POST', { bindings: g.bindings, expectedRevision: g.revision })
  assert.equal(ok.status, 200)
  assert.equal(h.stored.bindings[0].env.HTTPS_PROXY, proxy('userA', 'passA'))
  assert.equal(h.stored.bindings[1].env.HTTPS_PROXY, proxy('userB', 'passB'))
  assert.equal(Object.hasOwn(h.stored.bindings[0], 'rowId'), false)
  const saved = JSON.parse(ok.body)
  assert.equal(typeof saved.bindings[0].rowId, 'string')
  assert.equal(typeof saved.bindings[1].rowId, 'string')
  const resave = await invoke(h.handler, 'POST', {
    bindings: saved.bindings,
    expectedRevision: saved.revision,
  })
  assert.equal(resave.status, 200)
  assert.equal(h.stored.bindings[1].env.HTTPS_PROXY, proxy('userB', 'passB'))

  // Delete b and rename a -> b: must not restore deleted b's secret (fail closed).
  const h2 = createHarness({ initial: { bindings: [a, b] } })
  const g2 = JSON.parse((await invoke(h2.handler, 'GET')).body)
  const reuse = await invoke(h2.handler, 'POST', {
    bindings: [{ ...g2.bindings[0], provider: 'b' }],
    expectedRevision: g2.revision,
  })
  assert.equal(reuse.status, 400)
  assert.match(JSON.parse(reuse.body).error, /redacted credential placeholder/)
  assert.equal(h2.edits.length, 0)
  assert.deepEqual(h2.stored.bindings, [a, b])

  // Swap provider ids a <-> b: fail closed, no edits.
  const swap = await invoke(h2.handler, 'POST', {
    bindings: [
      { ...g2.bindings[0], provider: 'b' },
      { ...g2.bindings[1], provider: 'a' },
    ],
    expectedRevision: g2.revision,
  })
  assert.equal(swap.status, 400)
  assert.equal(h2.edits.length, 0)

  // Missing rowId with placeholders fails closed.
  const stripped = g2.bindings.map(({ rowId: _rowId, ...rest }) => rest)
  const missing = await invoke(h2.handler, 'POST', { bindings: stripped, expectedRevision: g2.revision })
  assert.equal(missing.status, 400)
  assert.equal(h2.edits.length, 0)

  // Tampered rowId (points at another card) fails provider match and closes.
  const tampered = await invoke(h2.handler, 'POST', {
    bindings: [{ ...g2.bindings[0], rowId: g2.bindings[1].rowId }],
    expectedRevision: g2.revision,
  })
  assert.equal(tampered.status, 400)
  assert.equal(h2.edits.length, 0)

  // Query-key same-shape reuse also fails closed.
  const qa = { ...baseBinding, provider: 'a', baseURL: 'https://gw.example/v1?api_key=KEY-A' }
  const qb = { ...baseBinding, provider: 'b', baseURL: 'https://gw.example/v1?api_key=KEY-B' }
  const hq = createHarness({ initial: { bindings: [qa, qb] } })
  const gq = JSON.parse((await invoke(hq.handler, 'GET')).body)
  const qreuse = await invoke(hq.handler, 'POST', {
    bindings: [{ ...gq.bindings[0], provider: 'b' }],
    expectedRevision: gq.revision,
  })
  assert.equal(qreuse.status, 400)
  assert.equal(hq.stored.bindings[0].baseURL, qa.baseURL)
  assert.equal(hq.stored.bindings[1].baseURL, qb.baseURL)

  // Plain rename without redacted values still succeeds.
  const plain = createHarness({ initial: { bindings: [{ ...baseBinding, provider: 'a' }] } })
  const gp = JSON.parse((await invoke(plain.handler, 'GET')).body)
  const rename = await invoke(plain.handler, 'POST', {
    bindings: [{ ...gp.bindings[0], provider: 'renamed' }],
    expectedRevision: gp.revision,
  })
  assert.equal(rename.status, 200)
  assert.equal(plain.stored.bindings[0].provider, 'renamed')

  // Unique-shape array elements can be restored unambiguously (delete and reorder).
  const uniqueUrls = [
    'https://userA:passA@proxy-a.example:8080/x',
    'https://userB:passB@proxy-b.example:8080/y',
  ]
  const hu = createHarness({ initial: { bindings: [{ ...baseBinding, extraUrls: uniqueUrls }] } })
  const gu = JSON.parse((await invoke(hu.handler, 'GET')).body)
  assert.notEqual(gu.bindings[0].extraUrls[0], gu.bindings[0].extraUrls[1])
  const reorder = await invoke(hu.handler, 'POST', {
    bindings: [{ ...gu.bindings[0], extraUrls: [gu.bindings[0].extraUrls[1], gu.bindings[0].extraUrls[0]] }],
    expectedRevision: gu.revision,
  })
  assert.equal(reorder.status, 200)
  assert.deepEqual(hu.stored.bindings[0].extraUrls, [uniqueUrls[1], uniqueUrls[0]])
  const afterReorder = JSON.parse((await invoke(hu.handler, 'GET')).body)
  const deleteFirst = await invoke(hu.handler, 'POST', {
    bindings: [{ ...afterReorder.bindings[0], extraUrls: [afterReorder.bindings[0].extraUrls[1]] }],
    expectedRevision: afterReorder.revision,
  })
  assert.equal(deleteFirst.status, 200)
  assert.deepEqual(hu.stored.bindings[0].extraUrls, [uniqueUrls[0]])

  // Same-shape array elements are ambiguous: deletion fails closed 400, while
  // an unchanged same-length echo restores positionally (r11 F6) and succeeds.
  const sameUrls = [
    'https://userA:passA@proxy.example:8080',
    'https://userB:passB@proxy.example:8080',
  ]
  const hs = createHarness({ initial: { bindings: [{ ...baseBinding, extraUrls: sameUrls }] } })
  const gs = JSON.parse((await invoke(hs.handler, 'GET')).body)
  const sameDelete = await invoke(hs.handler, 'POST', {
    bindings: [{ ...gs.bindings[0], extraUrls: [gs.bindings[0].extraUrls[1]] }],
    expectedRevision: gs.revision,
  })
  assert.equal(sameDelete.status, 400)
  assert.equal(hs.edits.length, 0)
  const sameEcho = await invoke(hs.handler, 'POST', {
    bindings: gs.bindings,
    expectedRevision: gs.revision,
  })
  assert.equal(sameEcho.status, 200)
  assert.deepEqual(hs.stored.bindings[0].extraUrls, sameUrls)
})

test('r10 F2: sensitive key predicate covers auth/jwt/session/sas/connectionString/dsn/signature and keeps sync_tokens metrics', async () => {
  const sensitive = [
    'auth', 'AUTH', 'jwt', 'JWT', 'session', 'sessionid', 'session_id', 'PHPSESSID', 'JSESSIONID',
    'sas', 'blobSas', 'connectionString', 'connection_string', 'dsn', 'signature', 'sharedAccessSignature',
    'DB_PASS', 'X_AUTH', 'AUTH_HEADER', 'auth2', 'session_id_2',
  ]
  for (const key of sensitive) assert.equal(isSensitiveKey(key), true, `should be sensitive: ${key}`)
  const kept = [
    'sync_tokens', 'num_tokens', 'generated_tokens', 'max_output_tokens', 'input_tokens',
    'max_tokens', 'token_budget', 'tokensPerMinute', 'apiKeyEnv', 'authType', 'authMode',
    'authorizationType', 'credentialMode', 'keyPath', 'publicKey', 'passwordPath', 'headerName', 'PATH',
  ]
  for (const key of kept) assert.equal(isSensitiveKey(key), false, `should be kept: ${key}`)

  const initial = {
    bindings: [{
      ...baseBinding,
      auth: 'api-key',
      env: {
        AUTH: 'Bearer ENV-AUTH-SECRET',
        JWT: 'ENV-JWT-SECRET',
        SESSION: 'ENV-SESSION-SECRET',
        SAFE_FLAG: 'keep-me',
      },
      AUTH: 'Bearer TOP-AUTH-SECRET',
      jwt: 'TOP-JWT-SECRET',
      connectionString: 'host=db password=TOP-CONN-SECRET',
      signature: 'TOP-SIGNATURE-SECRET',
    }],
  }
  const h = createHarness({ initial })
  const get = await invoke(h.handler, 'GET')
  assert.equal(get.status, 200)
  for (const secret of ['ENV-AUTH-SECRET', 'ENV-JWT-SECRET', 'ENV-SESSION-SECRET', 'TOP-AUTH-SECRET', 'TOP-JWT-SECRET', 'TOP-CONN-SECRET', 'TOP-SIGNATURE-SECRET']) {
    assert.equal(get.body.includes(secret), false, `GET leaked ${secret}`)
  }
  const payload = JSON.parse(get.body)
  assert.equal(payload.bindings[0].auth, 'api-key')
  assert.equal(payload.bindings[0].env.SAFE_FLAG, 'keep-me')
  assert.equal(Object.hasOwn(payload.bindings[0].env, 'AUTH'), false)
  assert.equal(Object.hasOwn(payload.bindings[0], 'signature'), false)
  const save = await invoke(h.handler, 'POST', { bindings: payload.bindings, expectedRevision: payload.revision })
  assert.equal(save.status, 200)
  assert.equal(JSON.stringify(h.stored).includes('ENV-AUTH-SECRET'), false)
  assert.equal(h.stored.bindings[0].auth, 'api-key')
  assert.equal(h.stored.bindings[0].env.SAFE_FLAG, 'keep-me')

  for (const [url, secret] of [
    ['https://h/p?auth=QS-AUTH-SECRET', 'QS-AUTH-SECRET'],
    ['https://h/p?session=QS-SESSION-SECRET', 'QS-SESSION-SECRET'],
    ['https://h/p?sessionid=QS-SESSIONID-SECRET', 'QS-SESSIONID-SECRET'],
    ['https://h/p?jwt=QS-JWT-SECRET', 'QS-JWT-SECRET'],
    ['https://h/p?sas=QS-SAS-SECRET', 'QS-SAS-SECRET'],
    ['https://h/p?signature=QS-SIG-SECRET', 'QS-SIG-SECRET'],
    ['https://h/p?connectionString=QS-CONN-SECRET', 'QS-CONN-SECRET'],
    ['https://h/p?dsn=QS-DSN-SECRET', 'QS-DSN-SECRET'],
  ]) {
    const redacted = redactSensitiveString(url)
    assert.equal(redacted.includes(secret), false, `query leaked ${secret}: ${redacted}`)
    assert.match(redacted, /=\[REDACTED\]/)
  }
})

test('r10 F3: DSN, semicolon query, JSON, bare AUTH/token, protocol-relative, multi-URL and empty values redact symmetrically', async () => {
  const env = {
    DSN_RAW: 'host=db user=u password=DSN-SECRET dbname=app',
    SEMI_URL: 'https://h/p?a=1;token=SEMI-SECRET;x=2',
    JSON_RAW: '{"proxy":"http://ju:jp@proxy.example:8080","api_key":"JSON-SECRET","max_tokens":10}',
    AUTH_RAW: 'AUTH=Bearer BARE-AUTH-SECRET',
    TOKEN_RAW: 'token=BARE-TOKEN-SECRET',
    PROTO_REL: '//reluser:relpass@proxy.example:8080/path?token=REL-SECRET',
    MULTI: 'https://u1:p1@a.example/x?token=MULTI-S1,https://u2:p2@b.example/y?token=MULTI-S2',
    PAREN: '(https://h/p?token=PAREN-SECRET)',
    EMPTY_Q: 'https://h/p?api_key=&x=1',
  }
  const h = createHarness({
    initial: {
      bindings: [{
        ...baseBinding,
        baseURL: 'https://gw.example/v1?api_key=&x=1',
        env,
      }],
    },
  })
  const get = await invoke(h.handler, 'GET')
  assert.equal(get.status, 200)
  for (const secret of [
    'DSN-SECRET', 'SEMI-SECRET', 'JSON-SECRET', 'ju:jp', 'BARE-AUTH-SECRET',
    'BARE-TOKEN-SECRET', 'relpass', 'REL-SECRET', 'MULTI-S1', 'MULTI-S2', 'PAREN-SECRET',
  ]) {
    assert.equal(get.body.includes(secret), false, `GET leaked ${secret}`)
  }
  const payload = JSON.parse(get.body)
  const out = payload.bindings[0].env
  assert.match(out.DSN_RAW, /^host=db user=u password=\[REDACTED\] dbname=app$/)
  assert.equal(out.SEMI_URL, 'https://h/p?a=1;token=[REDACTED];x=2')
  assert.match(out.JSON_RAW, /"proxy":"http:\/\/\[REDACTED\]@proxy\.example:8080"/)
  assert.match(out.JSON_RAW, /"api_key":"\[REDACTED\]"/)
  assert.match(out.JSON_RAW, /"max_tokens":10/)
  assert.equal(out.AUTH_RAW, 'AUTH=[REDACTED]')
  assert.equal(out.TOKEN_RAW, 'token=[REDACTED]')
  assert.equal(out.PROTO_REL, '//[REDACTED]@proxy.example:8080/path?token=[REDACTED]')
  assert.equal(out.MULTI, 'https://[REDACTED]@a.example/x?token=[REDACTED],https://[REDACTED]@b.example/y?token=[REDACTED]')
  assert.equal(out.PAREN, '(https://h/p?token=[REDACTED])')
  assert.equal(out.EMPTY_Q, 'https://h/p?api_key=&x=1')
  assert.equal(payload.bindings[0].baseURL, 'https://gw.example/v1?api_key=&x=1')

  // Echo restores every original value exactly, including empty query values.
  const save = await invoke(h.handler, 'POST', { bindings: payload.bindings, expectedRevision: payload.revision })
  assert.equal(save.status, 200)
  assert.deepEqual(h.stored.bindings[0].env, env)
  assert.equal(h.stored.bindings[0].baseURL, 'https://gw.example/v1?api_key=&x=1')

  // Editing a sibling query parameter with an empty sensitive parameter must succeed.
  const h2 = createHarness({
    initial: { bindings: [{ ...baseBinding, baseURL: 'https://gw.example/v1?api_key=&x=1' }] },
  })
  const g2 = JSON.parse((await invoke(h2.handler, 'GET')).body)
  assert.equal(g2.bindings[0].baseURL, 'https://gw.example/v1?api_key=&x=1')
  const edited = await invoke(h2.handler, 'POST', {
    bindings: [{ ...g2.bindings[0], baseURL: 'https://gw.example/v1?api_key=&x=2' }],
    expectedRevision: g2.revision,
  })
  assert.equal(edited.status, 200)
  assert.equal(h2.stored.bindings[0].baseURL, 'https://gw.example/v1?api_key=&x=2')

  // Placeholder detector covers the new redaction forms.
  assert.equal(hasRedactedPlaceholder({ env: { A: 'AUTH=[REDACTED]' } }), true)
  assert.equal(hasRedactedPlaceholder({ env: { A: '{"api_key":"[REDACTED]"}' } }), true)
  assert.equal(hasRedactedPlaceholder({ env: { A: 'https://h/p?token=[REDACTED]' } }), true)
  assert.equal(hasRedactedPlaceholder({ env: { A: 'host=db password=[REDACTED]' } }), true)
  assert.equal(hasRedactedPlaceholder({ env: { A: 'plain value' } }), false)
})

test('r10 F4: legacy cleanup removes top-level binding extension fields including env and keeps globals', async () => {
  const initial = {
    bindings: [baseBinding],
    keep: 1,
    codexHome: '/tmp/codex-x',
    originator: 'orig-x',
    env: { HTTPS_PROXY: 'http://u:p@proxy.example:8080' },
    extraTools: ['x'],
    webFetch: true,
    includeDshSkills: false,
    requirementsLayers: ['a'],
    requirementsPath: '/tmp/req',
    requirements_path_2: '/tmp/req2',
    catalogPath: '/tmp/cat',
    codexProfile: 'prof',
    modelCatalogJson: { models: [] },
    reviewModel: 'm',
    review_model: 'm2',
    environmentTimezone: 'UTC',
    environment_timezone: 'UTC',
    captureFile: '/tmp/cap',
    capture_file_2: '/tmp/cap2',
    customFlag: 'yes',
  }
  const h = createHarness({ initial })
  const response = await invoke(h.handler, 'POST', { bindings: [{ ...baseBinding, displayName: 'Updated' }] })
  assert.equal(response.status, 200)
  for (const key of ['keep', 'codexHome', 'originator', 'customFlag']) {
    assert.equal(Object.hasOwn(h.stored, key), true, `${key} must be preserved`)
  }
  for (const key of [
    'env', 'extraTools', 'webFetch', 'includeDshSkills', 'requirementsLayers', 'requirementsPath',
    'requirements_path_2', 'catalogPath', 'codexProfile', 'modelCatalogJson', 'reviewModel',
    'review_model', 'environmentTimezone', 'environment_timezone', 'captureFile', 'capture_file_2',
  ]) {
    assert.equal(Object.hasOwn(h.stored, key), false, `${key} must be cleared`)
  }
})

test('r10 F5: revision hashes canonical key order so POST revision equals the following GET revision', async () => {
  const h = createHarness({ initial: { bindings: [] } })
  const post = await invoke(h.handler, 'POST', {
    bindings: [{ provider: 'p', upstreamProvider: 'wbcn', baseURL: 'https://gw.example/v1', apiKeyEnv: 'K' }],
  })
  assert.equal(post.status, 200)
  const saved = JSON.parse(post.body)
  const get = JSON.parse((await invoke(h.handler, 'GET')).body)
  assert.equal(saved.revision, get.revision)
  const next = await invoke(h.handler, 'POST', {
    bindings: get.bindings,
    expectedRevision: saved.revision,
  })
  assert.equal(next.status, 200)
  assert.equal(JSON.parse(next.body).revision, get.revision)

  const h2 = createHarness({
    initial: { bindings: [{ ...baseBinding, extra: { b: 2, a: 1 }, unknownField: 'x' }] },
  })
  const g = JSON.parse((await invoke(h2.handler, 'GET')).body)
  const ordered = {
    ...g.bindings[0],
    extra: { a: 1, b: 2 },
  }
  const reordered = Object.fromEntries(Object.entries(ordered).reverse())
  const save = await invoke(h2.handler, 'POST', { bindings: [reordered], expectedRevision: g.revision })
  assert.equal(save.status, 200)
  const saved2 = JSON.parse(save.body)
  const g2 = JSON.parse((await invoke(h2.handler, 'GET')).body)
  assert.equal(saved2.revision, g2.revision)
  assert.equal(g2.revision, g.revision)
})

test('r10 F7: extension type validation rejects malformed layer objects, nulls, bad displayName and control chars in paths', () => {
  const rejects = [
    [{ requirementsLayers: [{}] }, /requirementsLayers/],
    [{ requirementsLayers: [{ text: 123 }] }, /requirementsLayers/],
    [{ requirementsLayers: [{ path: 123 }] }, /requirementsLayers/],
    [{ requirementsLayers: [{ source: 123, text: 'x' }] }, /requirementsLayers/],
    [{ requirementsLayers: [{ text: 'x', allowManagedHooksOnly: 'yes' }] }, /requirementsLayers/],
    [{ requirementsLayers: [null] }, /requirementsLayers/],
    [{ requirementsLayers: null }, /requirementsLayers/],
    [{ env: null }, /env/],
    [{ extraTools: null }, /extraTools/],
    [{ codexHome: null }, /codexHome/],
    [{ captureFile: null }, /captureFile/],
    [{ requirementsPath: null }, /requirementsPath/],
    [{ catalogPath: null }, /catalogPath/],
    [{ codexProfile: null }, /codexProfile/],
    [{ modelCatalogJson: null }, /modelCatalogJson/],
    [{ webFetch: null }, /webFetch/],
    [{ includeDshSkills: null }, /includeDshSkills/],
    [{ displayName: 123 }, /displayName/],
    [{ displayName: null }, /displayName/],
    [{ displayName: 'x\ny' }, /displayName/],
    [{ displayName: 'x\u0000y' }, /displayName/],
    [{ displayName: 'x\ty' }, /displayName/],
    [{ captureFile: '/tmp/a\u0000b' }, /captureFile/],
    [{ captureFile: '/tmp/a\nb' }, /captureFile/],
    [{ codexHome: '/tmp/a\u0000b' }, /codexHome/],
  ]
  for (const [patch, pattern] of rejects) {
    assert.throws(() => normalizeBindings({ bindings: [{ ...baseBinding, ...patch }] }), pattern, JSON.stringify(patch))
  }
  const [valid] = normalizeBindings({
    bindings: [{
      ...baseBinding,
      displayName: '  Valid name  ',
      captureFile: '/tmp/capture.jsonl',
      requirementsLayers: [
        'a',
        { source: 'system', text: '[hooks]\n' },
        { path: '/tmp/req.toml' },
        { hooks: {} },
      ],
    }],
  })
  assert.equal(valid.displayName, 'Valid name')
  assert.equal(valid.captureFile, '/tmp/capture.jsonl')
  assert.deepEqual(valid.requirementsLayers[0], 'a')
  assert.deepEqual(valid.requirementsLayers[1], { source: 'system', text: '[hooks]\n' })
})

test('r10 F6: adapter collision keeps 409 with code and client maps it to provider field; 409 conflict does not blind-rebase', async () => {
  const duplicate = createHarness({
    initial: { bindings: [] },
    editImpl: async () => { throw new Error('an adapter for provider "x" is already registered') },
  })
  const dupResponse = await invoke(duplicate.handler, 'POST', { bindings: [{ ...baseBinding, provider: 'x' }] })
  assert.equal(dupResponse.status, 409)
  assert.equal(JSON.parse(dupResponse.body).code, 'DUPLICATE_ADAPTER')

  const binding = {
    provider: 'api-route',
    upstreamProvider: 'wbcn',
    displayName: 'API route',
    auth: 'api-key',
    baseURL: 'https://gateway.example/v1',
    apiKeyEnv: 'GATEWAY_KEY',
    enabled: true,
    models: ['m'],
  }
  const payload = { ok: true, writable: true, revision: 'rev-1', bindings: [binding], sources: [], account: { signedIn: false } }
  const posted = []
  let mode = 'duplicate'
  const ui = await mountClient({
    payload,
    fetchImpl: async (_url, init = {}) => {
      if (init.method === 'POST') {
        const body = JSON.parse(init.body)
        posted.push(body)
        if (mode === 'duplicate') {
          return jsonResponse({ ok: false, code: 'DUPLICATE_ADAPTER', error: 'an adapter for provider "api-route" is already registered' }, 409)
        }
        if (mode === 'conflict') {
          return jsonResponse({
            ok: false,
            code: 'CONFLICT',
            error: 'bridge configuration changed since it was loaded; reload and try again',
            revision: 'rev-2',
          }, 409)
        }
        return jsonResponse({ ok: true, saved: true, bindings: body.bindings, revision: 'rev-3' })
      }
      return jsonResponse(payload)
    },
  })
  await ui.change('crb-0-displayName', 'Renamed')
  await ui.clickButton('保存配置')
  assert.match(ui.text(), /已被其他供应商占用/)
  assert.equal(ui.text().includes('已被其他页面或外部修改'), false)
  assert.deepEqual(
    ui.findAll((node) => node.props?.['aria-invalid'] === 'true').map((node) => node.props.id),
    ['crb-0-provider'],
  )
  assert.equal(ui.findById('crb-0-displayName').props.value, 'Renamed')

  mode = 'conflict'
  await ui.clickButton('保存配置')
  assert.match(ui.text(), /已被其他页面或外部修改/)
  assert.equal(posted.at(-1).expectedRevision, 'rev-1')
  assert.equal(ui.text().includes('已同步最新版本'), false)
  assert.equal(ui.text().includes('已载入最新版本'), false)
  assert.equal(ui.findById('crb-0-displayName').props.value, 'Renamed')

  mode = 'success'
  await ui.clickButton('保存配置')
  assert.equal(posted.length, 3)
  // 409 did not advance serverRevision, so a retry still carries the old
  // revision and cannot silently overwrite the other page's changes.
  assert.equal(posted.at(-1).expectedRevision, 'rev-1')
  assert.equal(posted.at(-1).bindings[0].displayName, 'Renamed')
  assert.match(ui.text(), /已保存/)
})

// --- minimal VM client harness (mirrors tests/client.test.js helpers) ---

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
    setTimeout(fn, ms) {
      timers.push({ fn, ms })
      return timers.length
    },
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
  return {
    get tree() { return tree },
    text: () => textOf(tree),
    findAll: (predicate) => findAll(tree, predicate),
    findById,
    clickButton: async (label) => clickNode(button(label)),
    change: async (id, value) => changeNode(findById(id), value),
    clickNode,
  }
}

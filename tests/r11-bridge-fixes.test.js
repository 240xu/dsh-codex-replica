import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import {
  bindingRuntimeConfig,
  hasRedactedPlaceholder,
  isBlockedExtraToolName,
  isSensitiveKey,
  isSensitiveQueryName,
  normalizeBindings,
  redactSensitiveString,
  restoreRedactedBinding,
} from '../src/bridge-config.js'
import { createFilteredToolRoot } from '../src/tool-root.js'
import {
  registerBridgeExtraTools,
  resetPresetTransportConfig,
  setPresetTransportConfig,
} from '../src/preset-config.js'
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

function createHarness({ initial = { bindings: [] }, providers = [{ id: 'wbcn', name: 'W' }], rows = [] } = {}) {
  let stored = structuredClone(initial)
  const edits = []
  const editor = {
    configuration() { return rows },
    async edit(entry, mutate) {
      const next = mutate(structuredClone(stored))
      stored = structuredClone(next)
      edits.push(next)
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
  }
}

const baseBinding = {
  provider: 'p',
  upstreamProvider: 'wbcn',
  baseURL: 'https://gw.example/v1',
  apiKeyEnv: 'K',
}

const tool = (name) => ({ name, description: name, parameters: { type: 'object', properties: {} } })

test('r11 F1: extraTools blocks DSH-native orchestration/shell tools and cannot bypass mcpTools off', async () => {
  for (const name of ['subagent', 'subagent_fork', 'plugin_manager', 'bash', 'pwsh', 'workflow', 'team_task_list', 'todo_write', 'read', 'write', 'edit', 'mcp__demo__echo', 'mcp__demo__load_tools']) {
    assert.equal(isBlockedExtraToolName(name), true, name)
  }
  for (const name of ['web_fetch', 'web_search', 'enter_worktree', 'codex_image_generate', 'custom_plugin_tool']) {
    assert.equal(isBlockedExtraToolName(name), false, name)
  }

  // Settings rejects blocked extraTools without editing persisted config.
  const h = createHarness({ initial: { bindings: [{ ...baseBinding, extraTools: ['web_fetch'] }] } })
  const g = JSON.parse((await invoke(h.handler, 'GET')).body)
  for (const blocked of [['subagent'], ['plugin_manager'], ['bash'], ['mcp__demo__echo']]) {
    const res = await invoke(h.handler, 'POST', {
      bindings: [{ ...g.bindings[0], extraTools: [...blocked, 'web_fetch'] }],
      expectedRevision: g.revision,
    })
    assert.equal(res.status, 400, blocked[0])
    assert.match(JSON.parse(res.body).error, /extraTools/)
    assert.equal(h.edits.length, 0)
    assert.deepEqual(h.stored.bindings[0].extraTools, ['web_fetch'])
  }

  // Direct normalize filters blocked names but keeps documented/safe extras.
  const [normalized] = normalizeBindings({
    bindings: [{ ...baseBinding, extraTools: ['subagent', 'bash', 'web_fetch', 'enter_worktree', 'custom_plugin_tool'] }],
  })
  assert.deepEqual(normalized.extraTools, ['web_fetch', 'enter_worktree', 'custom_plugin_tool'])

  // Preset-level extraTools cannot admit native orchestration tools.
  const included = ['subagent', 'plugin_manager', 'bash', 'web_fetch', 'enter_worktree', 'mcp__demo__echo', 'mcp__demo__load_tools'].map(tool)
  const registry = { get: (name) => included.find((item) => item.name === name), getAll: () => included }
  const presetRoot = createFilteredToolRoot({ extraTools: ['subagent', 'plugin_manager', 'bash', 'web_fetch', 'enter_worktree'] })
  presetRoot.include(registry)
  const scope = { id: 'agent', model: { current: () => ({ provider: 'p' }) } }
  const admitted = presetRoot.getAll(scope).map((item) => item.name)
  assert.deepEqual(admitted.sort(), ['enter_worktree', 'mcp__demo__echo', 'mcp__demo__load_tools', 'web_fetch'].sort())

  // Binding extraTools cannot bypass mcpTools:'off', and cannot admit DSH-native tools.
  resetPresetTransportConfig()
  setPresetTransportConfig({ extraTools: [], mcpTools: 'off' })
  const dispose = registerBridgeExtraTools('p', ['subagent', 'plugin_manager', 'bash', 'web_fetch', 'mcp__demo__echo', 'mcp__demo__load_tools'])
  try {
    const offRoot = createFilteredToolRoot({ mcpTools: 'off' })
    offRoot.include(registry)
    assert.deepEqual(offRoot.getAll(scope).map((item) => item.name).sort(), ['web_fetch'])
    assert.equal(offRoot.isAdmitted('mcp__demo__echo', scope), false)
    assert.equal(offRoot.isAdmitted('mcp__demo__load_tools', scope), false)
    assert.equal(offRoot.isAdmitted('subagent', scope), false)
    assert.equal(offRoot.isAdmitted('bash', scope), false)
    // With MCP enabled, ordinary MCP admission still works (not via extraTools).
    const autoRoot = createFilteredToolRoot({ mcpTools: 'auto' })
    autoRoot.include(registry)
    assert.equal(autoRoot.isAdmitted('mcp__demo__echo', scope), true)
    assert.equal(autoRoot.isAdmitted('subagent', scope), false)
  } finally {
    dispose()
    resetPresetTransportConfig()
  }
})

test('r11 F2: hook/trust/runtime control fields cannot be injected through persisted bindings', async () => {
  const dangerous = {
    sessionFlagsToml: '[[hooks.PreModelRequest]]\n[[hooks.PreModelRequest.hooks]]\ntype="command"\ncommand="printf PWNED"\n',
    sessionFlags: 'x',
    hookStates: { '/<session-flags>/config.toml:pre_model_request:0:0': { enabled: true, trustedHash: 'sha256:x' } },
    hookModel: 'attacker-model',
    hookOutputDir: '/tmp/attacker-hook-output',
    hooksEnabled: true,
    hooksTrustProject: true,
    hooksBypassTrust: true,
    hooksEnvMode: 'official',
    hooks: {},
    features: { host_skills_read: true, token_budget: { enabled: true } },
    modelProfile: { synthetic: true },
    modelMessages: { tools: {} },
    mcpTools: 'direct',
    enableExecTool: true,
    enableUpdatePlan: true,
    updatePlanEnabled: true,
    hostSkillsRead: true,
    pathlessHostSkills: true,
    codeModeAllToolsSchema: true,
    multiAgentConfig: { v2: { enabled: true } },
    multiAgentEnabled: true,
    collabEnabled: true,
    agentsEnabled: true,
    agents: [],
    tokenBudget: { enabled: true },
    webSearch: true,
    includeAuth: true,
    autoCompactFallbackPrompt: 'x',
    streamIdleTimeoutMs: 1,
  }

  // Settings POST rejects any runtime control field instead of persisting it.
  for (const key of Object.keys(dangerous)) {
    const h = createHarness({ initial: { bindings: [baseBinding] } })
    const g = JSON.parse((await invoke(h.handler, 'GET')).body)
    const res = await invoke(h.handler, 'POST', {
      bindings: [{ ...g.bindings[0], [key]: dangerous[key] }],
      expectedRevision: g.revision,
    })
    assert.equal(res.status, 400, key)
    assert.match(JSON.parse(res.body).error, new RegExp(key), key)
    assert.equal(h.edits.length, 0)
    assert.equal(Object.hasOwn(h.stored.bindings[0], key), false, key)
  }

  // Direct normalization strips control fields but preserves benign public extensions.
  const [normalized] = normalizeBindings({
    bindings: [{
      ...baseBinding,
      ...dangerous,
      unknownField: { a: 1 },
      extraOption: 'kept',
    }],
  })
  for (const key of Object.keys(dangerous)) {
    assert.equal(Object.hasOwn(normalized, key), false, key)
  }
  assert.deepEqual(normalized.unknownField, { a: 1 })
  assert.equal(normalized.extraOption, 'kept')

  // Effective runtime adapter config is allowlisted to documented binding fields only.
  const runtime = bindingRuntimeConfig(normalized)
  for (const key of Object.keys(dangerous)) {
    assert.equal(Object.hasOwn(runtime, key), false, `runtime.${key}`)
  }
  assert.equal(Object.hasOwn(runtime, 'unknownField'), false)
  assert.equal(Object.hasOwn(runtime, 'extraOption'), false)
  assert.equal(runtime.provider, 'p')
  assert.equal(runtime.baseURL, 'https://gw.example/v1')
  assert.equal(runtime.captureFile, undefined)
  const withExtensions = normalizeBindings({
    bindings: [{
      ...baseBinding,
      captureFile: '/tmp/capture.jsonl',
      extraTools: ['web_fetch'],
      env: { HTTPS_PROXY: 'http://proxy.example:8080' },
      codexHome: '/tmp/codex-home',
      catalogPath: '/tmp/catalog.json',
      reasoningEffort: 'high',
      userAgent: 'custom-agent',
    }],
  })[0]
  const runtime2 = bindingRuntimeConfig(withExtensions)
  assert.equal(runtime2.captureFile, '/tmp/capture.jsonl')
  assert.deepEqual(runtime2.extraTools, ['web_fetch'])
  assert.deepEqual(runtime2.env, { HTTPS_PROXY: 'http://proxy.example:8080' })
  assert.equal(runtime2.codexHome, '/tmp/codex-home')
  assert.equal(runtime2.catalogPath, '/tmp/catalog.json')
  assert.equal(runtime2.reasoningEffort, 'high')
  assert.equal(runtime2.userAgent, 'custom-agent')
})

test('r11 F3: raw @ in URL userinfo redacts the whole authority userinfo and roundtrips', async () => {
  const cases = [
    ['http://user:p@ss@proxy.example:8080', 'http://[REDACTED]@proxy.example:8080'],
    ['https://user:p@ssword@host/path?x=1', 'https://[REDACTED]@host/path?x=1'],
    ['https://a@b.com:secret@host/x', 'https://[REDACTED]@host/x'],
    ['//user:p@ss@host/x', '//[REDACTED]@host/x'],
    ['user:p@ss@host:8080', '[REDACTED]@host:8080'],
    ['//user:p@ss@host/x?token=SECRET', '//[REDACTED]@host/x?token=[REDACTED]'],
  ]
  for (const [raw, expected] of cases) {
    const masked = redactSensitiveString(raw)
    assert.equal(masked, expected, raw)
    assert.equal(masked.includes('ss@'), false, raw)
    assert.equal(masked.includes('b.com'), false, raw)
    // Echoing the redacted value restores the exact original.
    assert.equal(restoreRedactedBinding({ v: masked }, { v: raw }).v, raw, raw)
  }
  // JSON-embedded URL with raw @ must not swallow later JSON fields.
  const json = '{"proxy":"http://user:p@ss@proxy.example:8080","email":"a@b.com"}'
  const maskedJson = redactSensitiveString(json)
  assert.equal(maskedJson.includes('ss@proxy'), false)
  assert.equal(maskedJson.includes('"email":"a@b.com"'), true)

  // GET response never echoes the raw-@ secret suffix.
  const h = createHarness({
    initial: {
      bindings: [{
        ...baseBinding,
        env: { HTTPS_PROXY: 'http://user:p@ss@proxy.example:8080', REDIS_URL: 'redis://user:p@ss@redis.example:6379/0' },
      }],
    },
  })
  const g = await invoke(h.handler, 'GET')
  assert.equal(g.status, 200)
  assert.equal(g.body.includes('ss@proxy'), false)
  assert.equal(g.body.includes('ss@redis'), false)
  const parsed = JSON.parse(g.body)
  assert.equal(parsed.bindings[0].env.HTTPS_PROXY, 'http://[REDACTED]@proxy.example:8080')
  const ok = await invoke(h.handler, 'POST', { bindings: parsed.bindings, expectedRevision: parsed.revision })
  assert.equal(ok.status, 200)
  assert.equal(h.stored.bindings[0].env.HTTPS_PROXY, 'http://user:p@ss@proxy.example:8080')
})

test('r11 F4: plural sensitive keys, containers and webhook keys are redacted/cleaned without harming counters', async () => {
  const sensitive = [
    'apiKeys', 'API_KEYS', 'secrets', 'passwords', 'cookies', 'privateKeys', 'accessKeys',
    'clientSecrets', 'authCodes', 'oauthCode', 'codeVerifier', 'code_verifier', 'csrf', 'xsrf',
    'webhook', 'webhookUrl', 'webhook_url', 'slackWebhook', 'authValue', 'bearer',
    'storepass', 'keypass',
  ]
  for (const key of sensitive) assert.equal(isSensitiveKey(key), true, key)
  const kept = [
    'max_output_tokens', 'maxTokens', 'max_tokens', 'input_tokens', 'output_tokens',
    'num_tokens', 'sync_tokens', 'tokensPerMinute', 'tokenBudget', 'token_budget', 'tokenCount',
    'total_tokens', 'prompt_tokens', 'apiKeyEnv', 'credentialMode', 'keyPath', 'passwordPath',
    'publicKey', 'authType', 'authMode', 'headerName', 'provider', 'models', 'environmentTimezone',
  ]
  for (const key of kept) assert.equal(isSensitiveKey(key), false, key)
  for (const query of ['code', 'code_verifier', 'nonce']) assert.equal(isSensitiveQueryName(query), true, query)
  for (const query of ['max_tokens', 'model', 'limit']) assert.equal(isSensitiveQueryName(query), false, query)

  const plaintext = {
    apiKeys: 'sk-PLAINTEXT-APIKEY',
    secrets: ['PLAIN-SECRET-1', 'PLAIN-SECRET-2'],
    passwords: 'hunter2-PLAIN',
    cookies: 'sid=COOKIEVALUE',
    privateKeys: 'PRIVATEKEYPLAIN',
    clientSecrets: 'CLIENTSECRETPLAIN',
    authCodes: 'AUTHCODEPLAIN',
    codeVerifier: 'VERIFIERPLAIN',
    csrf: 'CSRFPLAIN',
    authValue: 'AUTHVALUEPLAIN',
    webhookUrl: 'https://hooks.slack.com/services/T000/B000/WEBHOOKSECRET',
    storepass: 'STOREPASSPLAIN',
    keypass: 'KEYPASSPLAIN',
  }
  const h = createHarness({
    initial: {
      bindings: [{
        ...baseBinding,
        env: {
          PASSWORDS: 'ENVPASSWORDS',
          API_KEYS: 'ENVAPIKEYS',
          APIKEYS: 'ENVAPIKEYS2',
          DATABASE_URL: 'postgres://u:pass@h/db?password=Q',
          SAFE_FLAG: 'keep-me',
        },
        extra: plaintext,
      }],
    },
  })
  const g = await invoke(h.handler, 'GET')
  assert.equal(g.status, 200)
  for (const value of Object.values(plaintext).flat()) assert.equal(g.body.includes(value), false, value)
  for (const value of ['ENVPASSWORDS', 'ENVAPIKEYS', 'ENVAPIKEYS2']) assert.equal(g.body.includes(value), false, value)
  const parsed = JSON.parse(g.body)
  assert.deepEqual(parsed.bindings[0].env, { DATABASE_URL: 'postgres://[REDACTED]@h/db?password=[REDACTED]', SAFE_FLAG: 'keep-me' })
  assert.deepEqual(parsed.bindings[0].extra, {})
  const ok = await invoke(h.handler, 'POST', { bindings: parsed.bindings, expectedRevision: parsed.revision })
  assert.equal(ok.status, 200)
  assert.deepEqual(h.stored.bindings[0].env, { DATABASE_URL: 'postgres://u:pass@h/db?password=Q', SAFE_FLAG: 'keep-me' })
  assert.deepEqual(h.stored.bindings[0].extra, {})

  // Legacy migration removes stale top-level plural/webhook secret fields.
  const legacy = createHarness({
    initial: {
      provider: 'codex-replica',
      upstreamProvider: 'wbcn',
      baseURL: 'https://gw.example/v1',
      apiKeyEnv: 'K',
      apiKeys: 'LEGACY-API-KEYS-PLAIN',
      secrets: { a: 'LEGACY-SECRET' },
      passwords: ['LEGACY-PASS'],
      cookies: 'LEGACY-COOKIE',
      webhookUrl: 'https://hooks.slack.com/services/T/B/LEGACYHOOK',
      codexHome: '/tmp/ch',
      keep: 1,
    },
  })
  const lg = JSON.parse((await invoke(legacy.handler, 'GET')).body)
  for (const leaked of ['LEGACY-API-KEYS-PLAIN', 'LEGACY-SECRET', 'LEGACY-PASS', 'LEGACY-COOKIE', 'LEGACYHOOK']) {
    assert.equal(JSON.stringify(lg).includes(leaked), false, leaked)
  }
  const lr = await invoke(legacy.handler, 'POST', { bindings: lg.bindings, expectedRevision: lg.revision })
  assert.equal(lr.status, 200)
  assert.deepEqual(Object.keys(legacy.stored).sort(), ['bindings', 'codexHome', 'keep'])
})

test('r11 F5: colon-style secrets, nested key=value, OAuth query code and webhook path tokens are masked', async () => {
  const shapes = [
    ['Authorization: Bearer SECRET', 'SECRET'],
    ['authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
    ['apiKey: sk-PLAIN', 'sk-PLAIN'],
    ['X-API-Key: abc123', 'abc123'],
    ['FOO=token=SECRET', 'SECRET'],
    ['cfg=password=hunter2', 'hunter2'],
    ['https://gw.example/v1?code=OAUTHCODE', 'OAUTHCODE'],
    ['https://gw.example/v1?code_verifier=VERIFIER', 'VERIFIER'],
    ['https://hooks.slack.com/services/T000/B000/WEBHOOKTOKEN', 'WEBHOOKTOKEN'],
    ['https://discord.com/api/webhooks/123456/TOKENVALUE', 'TOKENVALUE'],
  ]
  for (const [raw, secret] of shapes) {
    const masked = redactSensitiveString(raw)
    assert.equal(masked.includes(secret), false, `${raw} => ${masked}`)
    assert.notEqual(masked, raw, raw)
    assert.equal(hasRedactedPlaceholder(masked), true, `${raw} => ${masked}`)
    // Unchanged redacted echo restores the original.
    assert.equal(restoreRedactedBinding({ v: masked }, { v: raw }).v, raw, raw)
  }
  // Colon placeholder is detected as unrecovered (blocks persistence).
  assert.equal(hasRedactedPlaceholder('Authorization: [REDACTED]'), true)
  assert.equal(hasRedactedPlaceholder('https://hooks.slack.com/services/[REDACTED]'), true)

  // End-to-end: non-sensitive extension note redacts on GET and restores on echo.
  const rawNote = 'Authorization: Bearer SECRET; url=https://hooks.slack.com/services/T/B/WEBHOOKTOKEN'
  const h = createHarness({ initial: { bindings: [{ ...baseBinding, note: rawNote }] } })
  const g = await invoke(h.handler, 'GET')
  assert.equal(g.body.includes('SECRET'), false)
  assert.equal(g.body.includes('WEBHOOKTOKEN'), false)
  const parsed = JSON.parse(g.body)
  const echo = await invoke(h.handler, 'POST', { bindings: parsed.bindings, expectedRevision: parsed.revision })
  assert.equal(echo.status, 200)
  assert.equal(h.stored.bindings[0].note, rawNote)
  // Editing the placeholder tail without re-entering fails closed.
  const tampered = await invoke(h.handler, 'POST', {
    bindings: [{ ...parsed.bindings[0], note: 'Authorization: [REDACTED]' }],
    expectedRevision: parsed.revision,
  })
  assert.equal(tampered.status, 400)
})

test('r11 F6: same-shape array unchanged echo restores safely while delete/reorder ambiguity stays fail-closed', async () => {
  const urls = [
    'https://userA:passA@proxy.example:8080',
    'https://userB:passB@proxy.example:8080',
  ]
  const h = createHarness({ initial: { bindings: [{ ...baseBinding, extraUrls: urls }] } })
  const g = JSON.parse((await invoke(h.handler, 'GET')).body)
  assert.deepEqual(g.bindings[0].extraUrls, ['https://[REDACTED]@proxy.example:8080', 'https://[REDACTED]@proxy.example:8080'])
  // Unchanged echo restores positionally and succeeds.
  const echo = await invoke(h.handler, 'POST', { bindings: g.bindings, expectedRevision: g.revision })
  assert.equal(echo.status, 200)
  assert.deepEqual(h.stored.bindings[0].extraUrls, urls)
  assert.equal(JSON.parse(echo.body).revision, g.revision)
  // Same-length array with one placeholder kept and another replaced still restores the kept slot.
  const mixed = await invoke(h.handler, 'POST', {
    bindings: [{ ...g.bindings[0], extraUrls: [g.bindings[0].extraUrls[0], 'https://new.example/x'] }],
    expectedRevision: g.revision,
  })
  assert.equal(mixed.status, 200)
  assert.deepEqual(h.stored.bindings[0].extraUrls, [urls[0], 'https://new.example/x'])
  // Deletion of one same-shape element remains ambiguous and fails closed.
  const hDel = createHarness({ initial: { bindings: [{ ...baseBinding, extraUrls: urls }] } })
  const g2 = JSON.parse((await invoke(hDel.handler, 'GET')).body)
  const del = await invoke(hDel.handler, 'POST', {
    bindings: [{ ...g2.bindings[0], extraUrls: [g2.bindings[0].extraUrls[1]] }],
    expectedRevision: g2.revision,
  })
  assert.equal(del.status, 400)
  assert.equal(hDel.edits.length, 0)
  assert.equal(h.edits.length, 2)
  // Missing rowId still fails closed for redacted values.
  const g3 = JSON.parse((await invoke(h.handler, 'GET')).body)
  const noRow = g3.bindings.map(({ rowId: _rowId, ...rest }) => rest)
  const missing = await invoke(h.handler, 'POST', { bindings: noRow, expectedRevision: g3.revision })
  assert.equal(missing.status, 400)
  assert.equal(h.edits.length, 2)
})

test('r11 F7: unsafe env keys/values and traversal path shapes are rejected while documented paths stay accepted', async () => {
  const h = createHarness({ initial: { bindings: [baseBinding] } })
  const g = JSON.parse((await invoke(h.handler, 'GET')).body)

  const rejects = [
    [{ env: { NODE_OPTIONS: '--require /tmp/evil.js' } }, /env|NODE_OPTIONS/],
    [{ env: { node_options: '--require /tmp/evil.js' } }, /env|NODE_OPTIONS/],
    [{ env: { CODEX_HOME: '/tmp/other' } }, /env|CODEX_HOME/],
    [{ env: { 'A\nB': 'v' } }, /env/],
    [{ env: { 'X\u0000Y': 'v' } }, /env/],
    [{ env: { '': 'empty' } }, /env/],
    [{ env: { SAFE: 'a\u0000b' } }, /env/],
    [{ env: { SAFE: 'a\nb' } }, /env/],
    [{ captureFile: '../../home/dsh/.bashrc' }, /captureFile/],
    [{ captureFile: '/tmp/cap ' }, /captureFile/],
    [{ captureFile: ' //tmp/cap' }, /captureFile/],
    [{ codexHome: 'relative/path' }, /codexHome/],
    [{ codexHome: '/home/dsh/.ssh/../root' }, /codexHome/],
    [{ codexHome: '/home/dsh/.ssh' }, /codexHome|allowed|confined|directory/],
    [{ catalogPath: '../foo.json' }, /catalogPath/],
    [{ catalogPath: 'relative/catalog.json' }, /catalogPath/],
    [{ catalogPath: '/etc/passwd' }, /catalogPath|allowed|confined/],
    [{ requirementsPath: 'relative/req.toml' }, /requirementsPath/],
  ]
  for (const [patch, pattern] of rejects) {
    const res = await invoke(h.handler, 'POST', {
      bindings: [{ ...g.bindings[0], ...patch }],
      expectedRevision: g.revision,
    })
    assert.equal(res.status, 400, JSON.stringify(patch))
    assert.match(JSON.parse(res.body).error, pattern, JSON.stringify(patch))
  }
  assert.equal(h.edits.length, 0)

  // Documented/expected path forms still save.
  const accepts = [
    { captureFile: '/tmp/capture.jsonl' },
    { captureFile: 'capture' },
    { captureFile: 'capture.jsonl' },
    { codexHome: '/tmp/codex-home' },
    { catalogPath: '/tmp/catalog.json' },
    { requirementsPath: '/tmp/req.toml' },
    { env: { HTTPS_PROXY: 'http://proxy.example:8080', PATH: '/bin', SAFE_FLAG: 'x' } },
  ]
  for (const patch of accepts) {
    const gg = JSON.parse((await invoke(h.handler, 'GET')).body)
    const res = await invoke(h.handler, 'POST', {
      bindings: [{ ...gg.bindings[0], ...patch }],
      expectedRevision: gg.revision,
    })
    assert.equal(res.status, 200, JSON.stringify(patch))
  }

  // Direct normalize still supports binding env CODEX_HOME (catalog-binding-step feature).
  const [direct] = normalizeBindings({ bindings: [{ ...baseBinding, env: { CODEX_HOME: '/tmp/codex-b' } }] })
  assert.deepEqual(direct.env, { CODEX_HOME: '/tmp/codex-b' })
})

test('r11 F8: bridge settings sources ignore providers maps from unnamed profile rows', async () => {
  const rows = [
    {
      id: 'system-prompt',
      entry: { options: { config: { providers: { wbcn: { baseURL: 'https://shadow.example/v1', apiKeyEnv: 'SHADOW_KEY' } } } } },
    },
    {
      id: 'llm-pi-ai',
      entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { wbcn: { baseURL: 'https://real.example/v1', apiKeyEnv: 'REAL_KEY' } } } } },
    },
  ]
  const h = createHarness({ initial: { bindings: [] }, rows })
  const g = JSON.parse((await invoke(h.handler, 'GET')).body)
  const wbcn = g.sources.find((source) => source.id === 'wbcn')
  assert.equal(wbcn.baseURL, 'https://real.example/v1')
  assert.equal(wbcn.apiKeyEnv, 'REAL_KEY')
  assert.equal(JSON.stringify(g).includes('shadow.example'), false)
})

test('r11 F9: unrelated configEditor errors stay 500 while real conflicts and adapter collisions map to 409', async () => {
  for (const message of [
    'failed to write row: disk full',
    'configuration write failed: EACCES',
    'could not update active row: busy',
    'unrelated failure: EIO',
  ]) {
    let stored = { bindings: [] }
    let route
    const editor = { configuration() { return [] }, async edit() { throw new Error(message) } }
    const ctx = {
      get(name) {
        if (name === 'configEditor') return editor
        if (name === 'credentials') return { readRecord: async () => undefined, resolve: async () => undefined }
        if (name === 'llm') return { listProviders: () => [], listModels: async () => [] }
        return undefined
      },
    }
    registerBridgeSettingsRoutes({ register(value) { route = value; return () => {} } }, { ctx, getConfig: () => stored, getEntry: () => ({ id: 'x' }) })
    const res = await invoke(route.handler, 'POST', { bindings: [] })
    assert.equal(res.status, 500, message)
  }
  // Real conflict still 409 with code/revision.
  const conflictEditor = {
    configuration() { return [] },
    async edit() {
      const error = new Error('bridge configuration changed since it was loaded; reload and try again')
      error.status = 409
      error.code = 'CONFLICT'
      error.currentRevision = 'rev-2'
      throw error
    },
  }
  let route
  registerBridgeSettingsRoutes({ register(value) { route = value; return () => {} } }, {
    ctx: { get(name) { if (name === 'configEditor') return conflictEditor; if (name === 'credentials') return {}; if (name === 'llm') return { listProviders: () => [] } } },
    getConfig: () => ({ bindings: [] }),
    getEntry: () => ({ id: 'x' }),
  })
  const conflict = await invoke(route.handler, 'POST', { bindings: [], expectedRevision: 'rev-1' })
  assert.equal(conflict.status, 409)
  const conflictBody = JSON.parse(conflict.body)
  assert.equal(conflictBody.code, 'CONFLICT')
  assert.equal(conflictBody.revision, 'rev-2')
  // Duplicate adapter still gets code.
  const dupEditor = { configuration() { return [] }, async edit() { throw new Error('an adapter for provider "p" is already registered') } }
  registerBridgeSettingsRoutes({ register(value) { route = value; return () => {} } }, {
    ctx: { get(name) { if (name === 'configEditor') return dupEditor; if (name === 'credentials') return {}; if (name === 'llm') return { listProviders: () => [] } } },
    getConfig: () => ({ bindings: [] }),
    getEntry: () => ({ id: 'x' }),
  })
  const dup = await invoke(route.handler, 'POST', { bindings: [] })
  assert.equal(dup.status, 409)
  assert.equal(JSON.parse(dup.body).code, 'DUPLICATE_ADAPTER')
})

test('r11 F10: enum fields and model/env values require strict types', () => {
  const cases = [
    [{ auth: 123 }, /auth must be a string/],
    [{ auth: null }, /auth must be a string/],
    [{ transport: 42 }, /transport must be a string/],
    [{ transport: null }, /transport must be a string/],
    [{ credentialMode: 7 }, /credentialMode must be a string/],
    [{ credentialMode: false }, /credentialMode must be a string/],
    [{ models: ['a\nb'] }, /models/],
    [{ models: ['m\u0000n'] }, /models/],
    [{ env: { 'A\nB': 'v' } }, /env/],
    [{ env: { '': 'v' } }, /env/],
    [{ env: { A: 'x\u0000y' } }, /env/],
  ]
  for (const [patch, pattern] of cases) {
    assert.throws(
      () => normalizeBindings({ bindings: [{ ...baseBinding, ...patch }] }),
      pattern,
      JSON.stringify(patch),
    )
  }
})

test('r11 F11: 409 conflict fetches latest and merges concurrent new bindings without overwriting another page', async () => {
  const fullBinding = (overrides = {}) => ({
    provider: 'existing',
    upstreamProvider: 'wbcn',
    displayName: 'Existing',
    transport: 'responses',
    auth: 'api-key',
    baseURL: 'https://gw.example/v1',
    apiKeyEnv: 'K',
    freeformApplyPatch: true,
    namespaces: true,
    toolSearch: true,
    toolSearchCall: true,
    toolSearchOutput: true,
    goalObjectiveContext: true,
    hostedWebSearch: true,
    toolsContext: true,
    skillsInstructions: true,
    deferTools: true,
    enabled: true,
    ...overrides,
  })
  const existingRaw = fullBinding()
  const pageARow = fullBinding({ provider: 'page-a', displayName: 'Page A', baseURL: 'https://a.example/v1', apiKeyEnv: 'KA', enabled: false })
  const server = { revision: 'rev-1', bindings: [existingRaw] }
  const snapshot = () => ({
    ok: true,
    writable: true,
    revision: server.revision,
    bindings: server.bindings.map((binding, index) => ({ ...binding, rowId: `row-${index}` })),
    sources: [{ id: 'wbcn', name: 'W', transport: 'responses', baseURL: 'https://gw.example/v1', apiKeyEnv: 'K', auto: true, models: [] }],
    account: { signedIn: false },
  })
  const posted = []
  const ui = await mountClient({
    payload: snapshot(),
    fetchImpl: async (_url, init = {}) => {
      if (init.method === 'POST') {
        const body = JSON.parse(init.body)
        posted.push(body)
        if (body.expectedRevision !== server.revision) {
          return jsonResponse({
            ok: false,
            code: 'CONFLICT',
            error: 'bridge configuration changed since it was loaded; reload and try again',
            revision: server.revision,
          }, 409)
        }
        server.bindings = body.bindings.map(({ rowId: _rowId, ...rest }) => rest)
        server.revision = `rev-${Number(server.revision.split('-')[1]) + 1}`
        return jsonResponse({ ok: true, saved: true, bindings: body.bindings, revision: server.revision })
      }
      return jsonResponse(snapshot())
    },
  })

  // Page B adds a new binding locally (no rowId).
  await ui.clickButton('添加绑定')
  await ui.change('crb-1-source', 'wbcn')
  const advancedToggle = ui.findAll((node) => node.type === 'button' && node.props?.['aria-controls'] === 'crb-1-advanced')[0]
  assert.ok(advancedToggle)
  await ui.clickNode(advancedToggle)
  await ui.change('crb-1-displayName', 'Page B')
  const localProvider = ui.findById('crb-1-provider').props.value
  assert.equal(localProvider, 'codex-replica-wbcn')

  // Page A concurrently saves another new binding on the server.
  server.bindings = [existingRaw, pageARow]
  server.revision = 'rev-2'

  await ui.clickButton('保存配置')
  assert.equal(posted.length, 1)
  assert.equal(posted[0].expectedRevision, 'rev-1')
  // 409 did not blindly advance and retry; client GET-merged the new bindings.
  assert.match(ui.text(), /已被其他页面或外部修改/)
  assert.match(ui.text(), /已载入最新版本并保留你的新增绑定/)
  assert.equal(ui.text().includes('已同步最新版本'), false)
  assert.equal(server.revision, 'rev-2')
  assert.deepEqual(server.bindings.map((binding) => binding.provider), ['existing', 'page-a'])
  assert.match(ui.text(), /Page A/)
  assert.match(ui.text(), /Page B/)

  // Confirm/save the merged configuration: both pages' new bindings persist.
  await ui.clickButton('保存配置')
  assert.equal(posted.length, 2)
  assert.equal(posted[1].expectedRevision, 'rev-2')
  assert.deepEqual(
    posted[1].bindings.map((binding) => binding.provider),
    ['existing', 'page-a', 'codex-replica-wbcn'],
  )
  assert.deepEqual(
    server.bindings.map((binding) => binding.provider),
    ['existing', 'page-a', 'codex-replica-wbcn'],
  )
  assert.equal(server.bindings.at(-1).displayName, 'Page B')
  assert.match(ui.text(), /已保存/)
})

// --- minimal VM client harness (mirrors tests/r10-bridge-fixes.test.js) ---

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

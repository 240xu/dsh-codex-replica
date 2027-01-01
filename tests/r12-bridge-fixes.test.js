import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import vm from 'node:vm'
import { copyFile, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isolatedTestEnv } from './helpers/isolated-env.js'
import {
  FORBIDDEN_RUNTIME_BINDING_KEYS,
  SETTINGS_BLOCKED_ENV_KEYS,
  bindingRuntimeConfig,
  hasRedactedPlaceholder,
  isBlockedExtraToolName,
  isForbiddenRuntimeBindingKey,
  normalizeBindings,
  redactSensitiveString,
  restoreRedactedBinding,
} from '../src/bridge-config.js'
import { BRIDGE_SETTINGS_PATH, registerBridgeSettingsRoutes } from '../src/bridge-settings.js'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const srcDir = join(repoRoot, 'src')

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
  const out = await done
  return { ...out, json: out.body.length > 0 ? JSON.parse(out.body) : {} }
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

// --- minimal VM client harness (mirrors tests/client.test.js / tests/r10-bridge-fixes.test.js) ---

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

function binding(provider, displayName = provider, extra = {}) {
  return {
    provider,
    upstreamProvider: 'wbcn',
    displayName,
    auth: 'api-key',
    baseURL: `https://${provider}.example/v1`,
    apiKeyEnv: 'K',
    enabled: true,
    models: ['m'],
    ...extra,
  }
}

test('r12 B-BRIDGE-1: 409 rebase fails closed on a locally deleted baseline binding plus remote add', async () => {
  const initial = {
    ok: true,
    writable: true,
    revision: 'rev-1',
    bindings: [
      { ...binding('existing', 'Existing Route'), rowId: 'row-0' },
      { ...binding('to-delete', 'Delete Me'), rowId: 'row-1' },
    ],
    sources: [],
    account: { signedIn: false },
  }
  const latest = {
    ok: true,
    writable: true,
    revision: 'rev-2',
    bindings: [
      { ...binding('existing', 'Existing Route'), rowId: 'row-0' },
      { ...binding('to-delete', 'Delete Me'), rowId: 'row-1' },
      { ...binding('page-a', 'Remote Add'), rowId: 'row-2' },
    ],
    sources: [],
    account: { signedIn: false },
  }
  let gets = 0
  const posted = []
  const fetchImpl = async (_url, init = {}) => {
    if (init.method === 'POST') {
      const body = JSON.parse(init.body)
      posted.push(body)
      if (posted.length === 1) {
        return jsonResponse({ ok: false, code: 'CONFLICT', error: 'bridge configuration changed since it was loaded; reload and try again', revision: 'rev-2' }, 409)
      }
      return jsonResponse({ ok: true, saved: true, bindings: body.bindings, revision: 'rev-3' })
    }
    gets += 1
    return jsonResponse(gets === 1 ? initial : latest)
  }
  const ui = await mountClient({ payload: initial, fetchImpl })
  assert.match(ui.text(), /Delete Me/)

  const removeButtons = () => ui.findAll((node) => node.type === 'button'
    && typeof node.props.className === 'string'
    && node.props.className.includes('crb-remove'))
  assert.equal(removeButtons().length, 2)
  await ui.clickNode(removeButtons()[1])
  await ui.clickNode(ui.findAll((node) => node.type === 'button' && textOf(node).trim() === '确认移除？')[0])
  assert.equal(removeButtons().length, 1)
  assert.equal(ui.text().includes('Delete Me'), false)

  await ui.clickButton('保存配置')
  assert.equal(posted.length, 1)
  assert.equal(posted[0].expectedRevision, 'rev-1')
  assert.equal(posted[0].bindings.some((item) => item.provider === 'to-delete'), false)
  assert.match(ui.text(), /无法自动合并/)
  assert.doesNotMatch(ui.text(), /已载入最新版本并保留/)
  assert.equal(ui.text().includes('Delete Me'), false, 'locally deleted binding must not be resurrected')
  assert.equal(removeButtons().length, 1)

  // A retry still carries the original revision and never re-adds the deleted row.
  await ui.clickButton('保存配置')
  assert.equal(posted.length, 2)
  assert.equal(posted[1].expectedRevision, 'rev-1')
  assert.equal(posted[1].bindings.some((item) => item.provider === 'to-delete'), false)
})

test('r12 B-BRIDGE-1: 409 rebase still merges local additions with remote additions', async () => {
  const initial = {
    ok: true,
    writable: true,
    revision: 'rev-1',
    bindings: [{ ...binding('existing', 'Existing Route'), rowId: 'row-0' }],
    sources: [],
    account: { signedIn: false },
  }
  const latest = {
    ok: true,
    writable: true,
    revision: 'rev-2',
    bindings: [
      { ...binding('existing', 'Existing Route'), rowId: 'row-0' },
      { ...binding('page-a', 'Remote Add'), rowId: 'row-1' },
    ],
    sources: [],
    account: { signedIn: false },
  }
  let gets = 0
  const posted = []
  const fetchImpl = async (_url, init = {}) => {
    if (init.method === 'POST') {
      const body = JSON.parse(init.body)
      posted.push(body)
      return jsonResponse({ ok: false, code: 'CONFLICT', error: 'bridge configuration changed since it was loaded; reload and try again', revision: 'rev-2' }, 409)
    }
    gets += 1
    return jsonResponse(gets === 1 ? initial : latest)
  }
  const ui = await mountClient({ payload: initial, fetchImpl })
  await ui.clickButton('添加绑定')
  await ui.clickButton('保存配置')
  assert.equal(posted.length, 1)
  assert.match(ui.text(), /已载入最新版本并保留/)
  assert.match(ui.text(), /Remote Add/)
  assert.match(ui.text(), /codex-replica-custom/)
})

async function withOldBridgeConfigStub(fn) {
  const dir = await mkdtemp(join(isolatedTestEnv.temp, 'r12-bridge-hmr-'))
  try {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module' }))
    // Old (0.2.19) bridge-config export surface: none of the 0.2.20-only helpers.
    const oldExports = [
      'SHAPING_DEFAULTS', 'PROTECTED_PROVIDER_IDS', 'MAX_BRIDGE_BINDINGS', 'REDACTED_VALUE',
      'isSensitiveKey', 'isSensitiveQueryName', 'redactSensitiveString', 'redactSensitiveUrl',
      'redactBindingForResponse', 'restoreRedactedBinding', 'hasRedactedPlaceholder',
      'bindingModelAllowed', 'modelNotAllowedError', 'normalizeBinding', 'normalizeBindings',
    ]
    const concreteConfig = pathToFileURL(join(srcDir, 'bridge-config.js')).href
    await writeFile(
      join(dir, 'bridge-config.js'),
      `export { ${oldExports.join(', ')} } from ${JSON.stringify(concreteConfig)}\n`,
    )
    for (const name of ['bridge-settings.js', 'bridge-compat.js', 'provider-entry.js']) {
      await copyFile(join(srcDir, name), join(dir, name))
    }
    for (const name of await readdir(srcDir)) {
      if (['bridge-config.js', 'bridge-settings.js', 'bridge-compat.js', 'provider-entry.js'].includes(name)) continue
      await symlink(join(srcDir, name), join(dir, name))
    }
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('r12 B-PACKAGING-1/B-HMR-1: new bridge-settings and provider-entry link against a cached old bridge-config', async () => {
  await withOldBridgeConfigStub(async (dir) => {
    const settings = await import(pathToFileURL(join(dir, 'bridge-settings.js')).href)
    assert.equal(typeof settings.registerBridgeSettingsRoutes, 'function')
    assert.equal(settings.BRIDGE_SETTINGS_PATH, BRIDGE_SETTINGS_PATH)

    const compat = await import(pathToFileURL(join(dir, 'bridge-compat.js')).href)
    assert.equal(typeof compat.SETTINGS_BLOCKED_ENV_KEYS?.has, 'function')
    assert.equal(typeof compat.isForbiddenRuntimeBindingKey, 'function')
    assert.equal(typeof compat.isBlockedExtraToolName, 'function')
    assert.equal(typeof compat.bindingRuntimeConfig, 'function')

    const provider = await import(pathToFileURL(join(dir, 'provider-entry.js')).href)
    assert.equal(provider.name, 'codex-replica-provider')
    assert.equal(typeof provider.apply, 'function')
  })
})

test('r12 B-PACKAGING-3/B-PROTO-3: bridge-compat HMR fallbacks match the 0.2.20 helper contracts', async () => {
  await withOldBridgeConfigStub(async (dir) => {
    const compat = await import(pathToFileURL(join(dir, 'bridge-compat.js')).href)

    assert.deepEqual([...compat.SETTINGS_BLOCKED_ENV_KEYS].sort(), [...SETTINGS_BLOCKED_ENV_KEYS].sort())

    const forbiddenCases = [
      ...FORBIDDEN_RUNTIME_BINDING_KEYS,
      'hooks_bypass_trust', 'Hooks-Bypass-Trust', 'DefaultWaitTimeoutMs',
      'image-generation', 'imageGenerationAnimation', 'skill', 'skills',
      'provider', 'upstreamProvider', 'extraTools', 'env', 'baseURL', 'unknownField',
    ]
    for (const key of forbiddenCases) {
      assert.equal(
        compat.isForbiddenRuntimeBindingKey(key),
        isForbiddenRuntimeBindingKey(key),
        `forbidden parity for ${key}`,
      )
    }
    for (const key of [...compat.SETTINGS_BLOCKED_ENV_KEYS]) {
      assert.equal(compat.isBlockedExtraToolName('web_fetch'), false)
      assert.equal(compat.SETTINGS_BLOCKED_ENV_KEYS.has(key), true)
      assert.equal(SETTINGS_BLOCKED_ENV_KEYS.has(key), true)
    }
    for (const name of ['subagent', 'bash', 'mcp__demo__echo', 'team_task_list', 'web_fetch', 'custom_tool']) {
      assert.equal(compat.isBlockedExtraToolName(name), isBlockedExtraToolName(name), name)
    }

    const input = {
      provider: 'p',
      upstreamProvider: 'wbcn',
      displayName: 'P',
      transport: 'responses',
      auth: 'api-key',
      baseURL: 'https://gw.example/v1',
      credentialMode: 'bearer',
      apiKeyEnv: 'K',
      officialModelProfiles: false,
      sendMaxOutputTokens: true,
      freeformApplyPatch: false,
      namespaces: true,
      toolSearch: false,
      toolSearchCall: true,
      toolSearchOutput: false,
      goalObjectiveContext: true,
      hostedWebSearch: false,
      toolsContext: true,
      skillsInstructions: false,
      deferTools: true,
      enabled: true,
      models: ['m'],
      endpoint: 'https://gw.example/v1/responses',
      captureFile: '/tmp/capture.jsonl',
      env: { SAFE_FLAG: 'x' },
      extraTools: ['web_fetch'],
      webFetch: true,
      includeDshSkills: true,
      requirementsLayers: ['a'],
      requirementsPath: '/tmp/req.toml',
      catalogPath: '/tmp/catalog.json',
      codexHome: '/tmp/codex-home',
      codexProfile: 'profile',
      modelCatalogJson: { models: [] },
      reviewModel: 'review',
      review_model: 'review',
      environmentTimezone: 'UTC',
      environment_timezone: 'UTC',
      reasoningEffort: 'high',
      userAgent: 'ua',
      originator: 'origin',
      // Unlisted persisted extensions and newly-forbidden keys must never reach runtime config.
      cwd: '/etc',
      responsesLite: true,
      installationId: 'installation',
      mcpServerInstructions: 'mcp',
      model: 'm',
      headers: { X: 'y' },
      unknownField: 'u',
      clientMetadata: { ip: '1.2.3.4' },
      commandSessions: true,
      defaultWaitTimeoutMs: 999999,
      imageGeneration: true,
      imageGenerationAnimation: true,
      skills: ['evil'],
      skill: 'evil',
      hooksBypassTrust: true,
      'hooks_bypass_trust': true,
      hooksEnabled: true,
      mcpTools: 'off',
      hooks: {},
      modelProfile: 'x',
      sessionFlagsToml: 'x',
    }
    const expected = bindingRuntimeConfig(input)
    const fallback = compat.bindingRuntimeConfig(input)
    assert.deepEqual(fallback, expected)
    for (const key of [
      'cwd', 'responsesLite', 'installationId', 'mcpServerInstructions', 'model', 'headers',
      'unknownField', 'clientMetadata', 'commandSessions', 'defaultWaitTimeoutMs',
      'imageGeneration', 'imageGenerationAnimation', 'skills', 'skill',
      'hooksBypassTrust', 'hooksEnabled', 'mcpTools', 'hooks', 'modelProfile',
    ]) {
      assert.equal(Object.hasOwn(fallback, key), false, `fallback leaked ${key}`)
    }
    for (const value of [null, undefined, [], 'x']) {
      assert.deepEqual(compat.bindingRuntimeConfig(value), bindingRuntimeConfig(value))
    }
  })
})

test('r12 B-BRIDGE-3: colon redaction masks Cookie/Set-Cookie/Authorization/Digest and delimiter-leading or unterminated values', () => {
  const cases = [
    'Cookie: a=1; sid=SECRET-SESSION',
    'Cookie: theme=light; connect.sid=s%3ASECRET-CONNECT; lang=zh',
    'Set-Cookie: sid=SECRET-ENVONE; Path=/; HttpOnly',
    'Authorization: Bearer <SECRET-TOKEN>',
    'Proxy-Authorization: Bearer <SECRET-PROXY>',
    'Authorization: Digest username="u", realm="r", nonce="n", response="SECRET-DIGEST"',
    'X-API-Key: <SECRET-XAPI>',
    'password: }SECRET-BRACE',
    'password: >SECRET-ANGLE',
    'password: ;SECRET-SEMI',
    'apiKey: "unterminated-SECRET',
    "apiKey: 'unterminated-SECRET",
    'apiKey: "unterminated SECRET with spaces',
  ]
  for (const raw of cases) {
    const masked = redactSensitiveString(raw)
    assert.notEqual(masked, raw, raw)
    assert.equal(masked.includes('SECRET'), false, `${raw} => ${masked}`)
    assert.equal(hasRedactedPlaceholder(masked), true, `${raw} => ${masked}`)
    assert.equal(restoreRedactedBinding({ v: masked }, { v: raw }).v, raw, raw)
  }

  // Existing controls keep working.
  assert.equal(redactSensitiveString('Authorization: Bearer PLAINTOKEN-CONTROL'), 'Authorization: [REDACTED]')
  assert.equal(redactSensitiveString('Cookie: SESSION=SECRETCOOKIE'), 'Cookie: [REDACTED]')
  assert.equal(redactSensitiveString('token: "quoted-SECRET-CONTROL"'), 'token: "[REDACTED]"')
})

test('r12 B-BRIDGE-3: settings GET/POST redacts header-like credentials end to end and restores on echo', async () => {
  const displayName = 'Cookie: theme=light; connect.sid=s%3ASECRET-DISPLAY; lang=zh'
  const env = {
    UPSTREAM_NOTE: 'Set-Cookie: sid=SECRET-ENVONE; Path=/; HttpOnly',
    REQUEST_TRACE: 'Authorization: Bearer <SECRET-ENVTWO>',
    PROXY_NOTE: 'Proxy-Authorization: Digest username="u", response="SECRET-ENVTHREE"',
  }
  const diagnostic = 'Authorization: Digest username="u", realm="r", response="SECRET-DIAG"'
  const note = 'password: }SECRET-BRACE; apiKey: "unterminated-SECRET-QUOTE'
  const secrets = [
    'SECRET-DISPLAY', 'SECRET-ENVONE', 'SECRET-ENVTWO', 'SECRET-ENVTHREE', 'SECRET-DIAG',
    'SECRET-BRACE', 'SECRET-QUOTE',
  ]
  const h = createHarness({
    initial: { bindings: [{ ...baseBinding, displayName, env, diagnostic, note }] },
  })

  const get = await invoke(h.handler, 'GET')
  assert.equal(get.status, 200)
  for (const secret of secrets) assert.equal(get.body.includes(secret), false, `GET leaked ${secret}`)
  const parsed = get.json
  assert.equal(parsed.bindings.length, 1)
  assert.equal(parsed.bindings[0].displayName.includes('[REDACTED]'), true)
  assert.equal(hasRedactedPlaceholder(parsed.bindings[0]), true)

  const echo = await invoke(h.handler, 'POST', {
    bindings: parsed.bindings,
    expectedRevision: parsed.revision,
  })
  assert.equal(echo.status, 200)
  assert.equal(echo.json.ok, true)
  for (const secret of secrets) assert.equal(echo.body.includes(secret), false, `POST response leaked ${secret}`)
  assert.equal(h.stored.bindings[0].displayName, displayName)
  assert.deepEqual(h.stored.bindings[0].env, env)
  assert.equal(h.stored.bindings[0].diagnostic, diagnostic)
  assert.equal(h.stored.bindings[0].note, note)
})

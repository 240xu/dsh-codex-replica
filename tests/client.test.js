import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

test('client bundle registers its module and exposes apply/inject without top-level errors', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  let registration
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(value) { registration = value },
      },
    },
    Symbol,
    Object,
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.ok(registration, 'module registration captured')
  assert.equal(registration.id, '@local/dsh-codex-replica')
  const react = {
    createElement(...args) { return { type: 'element', args } },
    Fragment: 'Fragment',
    useState(initial) { return [initial, () => {}] },
    useEffect() {},
    useCallback(fn) { return fn },
  }
  const exports = registration.factory((name) => {
    assert.equal(name, 'react')
    return react
  })
  assert.equal(typeof exports.apply, 'function')
  assert.deepEqual(Array.from(exports.inject), ['slots', 'locale'])
  assert.ok(source.includes("h('select'"), 'source provider uses a native select')
  assert.equal(source.includes('datalist'), false, 'datalist is not used')
})

test('client locks edit controls while read-only or saving and refreshes state after save', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(source, /const locked = !state\.writable \|\| state\.saving/)
  assert.ok((source.match(/disabled: locked/g) ?? []).length >= 9, 'all binding controls are locked')
  assert.match(source, /disabled: state\.saving \|\| !state\.dirty \|\| !state\.writable/)
  assert.match(source, /disabled: !state\.writable \|\| state\.saving \|\| !state\.dirty/)
  assert.ok(source.includes('if (!previous.writable || previous.saving) return previous'))
  assert.match(source, /refreshed = await fetchBridge\(\)/)
  assert.match(source, /if \(previous\.revision !== submittedRevision\)/)
  assert.match(source, /apiKeyEnv: undefined/)
  assert.ok(source.includes("fetch('/api/codex-replica/bridge', { credentials: 'same-origin'"))
})

test('client settings markup exposes accessible field, card, and error labels', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(source, /h\('label', \{ className: 'crb-label', htmlFor: id \}/)
  assert.match(source, /'aria-describedby': describedBy/)
  assert.match(source, /'aria-labelledby': titleId/)
  assert.match(source, /'aria-label': `\$\{t\('remove'\)\} \$\{title\}`/)
  assert.match(source, /'aria-invalid': invalid \? 'true' : undefined/)
  assert.match(source, /role: 'group', 'aria-labelledby': shapingId/)
  assert.match(source, /role: state\.error \? 'alert' : 'status'/)
  assert.match(source, /function decodeBridgeError\(raw, t, bindings\)/)
  assert.match(source, /error: fieldError === null \? decoded\.message : t\('errorFields'\)/)
})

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
  const toggleNode = async (node, checked) => {
    await node.props.onChange?.({ target: { checked } })
    await renderAndSettle()
  }
  const runTimer = async (delay) => {
    const index = timers.findIndex((timer) => timer.ms === delay)
    assert.ok(index >= 0, `timer ${delay}`)
    const [timer] = timers.splice(index, 1)
    timer.fn()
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
    runTimer,
  }
}

test('new bindings auto-fill from the source provider and only ChatGPT Subscription defaults to all models connected', async () => {
  const payload = {
    ok: true,
    writable: true,
    bindings: [],
    sources: [
      {
        id: 'openai-codex',
        name: 'ChatGPT subscription',
        auth: 'subscription',
        baseURL: 'https://chatgpt.com/backend-api',
        auto: true,
        models: [{ id: 'gpt-5.5', name: 'GPT-5.5' }, { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' }],
      },
      {
        id: 'wbcn',
        name: 'WorkBuddy',
        auth: 'api-key',
        baseURL: 'https://workbuddy.sepic.space/v1',
        apiKeyEnv: 'WBCN_API_KEY',
        auto: true,
        models: [{ id: 'gpt-5.5', name: 'GPT-5.5' }, { id: 'kimi-k3.2-flash', name: 'Kimi' }],
      },
      {
        id: 'kimi',
        name: 'Kimi Gateway',
        auth: 'api-key',
        api: 'openai-completions',
        transport: 'chat-completions',
        baseURL: 'https://kimi.example/v1',
        apiKeyEnv: 'KIMI_KEY',
        auto: true,
        models: [{ id: 'kimi-k3.2-flash', name: 'Kimi' }],
      },
      { id: 'custom', name: 'Custom gateway', auth: 'api-key', auto: false, models: [{ id: 'm1', name: 'Model 1' }] },
    ],
    account: { signedIn: false },
  }
  const ui = await mountClient({ payload, fetchImpl: async () => jsonResponse(payload) })
  const modelInputs = () => ui.findAll((node) => node.type === 'input' && node.props?.className === 'crb-modelOptionInput')
  const advancedToggle = () => ui.findAll((node) => node.type === 'button' && node.props?.['aria-controls'] === 'crb-0-advanced')[0]
  const modelsToggle = () => ui.findAll((node) => node.type === 'button' && node.props?.['aria-controls'] === 'crb-0-models-panel')[0]

  await ui.clickButton('添加绑定')
  assert.equal(ui.findById('crb-0-source').props.value, '')
  assert.ok(ui.findAll((node) => node.type === 'option' && node.props.value === '')
    .some((node) => textOf(node).trim() === '选择来源供应商…'))
  assert.equal(ui.findById('crb-0-enabled').props.checked, false)
  assert.equal(ui.findById('crb-0-provider'), undefined, 'advanced fields stay collapsed')
  assert.equal(ui.findById('crb-0-baseURL'), undefined)

  await ui.change('crb-0-source', 'wbcn')
  assert.equal(ui.findById('crb-0-enabled').props.checked, false)
  assert.equal(modelInputs().length, 2)
  assert.ok(modelInputs().every((input) => input.props.checked === false))
  assert.match(ui.text(), /未选择模型/)
  assert.equal(ui.findById('crb-0-provider'), undefined, 'auto-detected provider needs no advanced fields')
  await ui.toggleNode(modelInputs()[0], true)
  assert.equal(ui.findById('crb-0-enabled').props.checked, true)
  assert.match(ui.text(), /已选 1\/2/)
  await ui.clickNode(advancedToggle())
  assert.equal(ui.findById('crb-0-provider').props.value, 'codex-replica-wbcn')
  assert.equal(ui.findById('crb-0-displayName').props.value, 'Codex Replica · WorkBuddy')
  assert.equal(ui.findById('crb-0-auth').props.value, 'api-key')
  assert.equal(ui.findById('crb-0-transport').props.value, 'responses')
  assert.equal(ui.findById('crb-0-baseURL').props.value, 'https://workbuddy.sepic.space/v1')
  assert.equal(ui.findById('crb-0-apiKeyEnv').props.value, 'WBCN_API_KEY')

  await ui.change('crb-0-source', 'openai-codex')
  assert.equal(ui.findById('crb-0-enabled').props.checked, true)
  assert.equal(ui.findById('crb-0-provider'), undefined)
  assert.match(ui.text(), /全部模型 · 2/)
  await ui.clickNode(modelsToggle())
  assert.equal(modelInputs().length, 2)
  assert.ok(modelInputs().every((input) => input.props.checked === true))
  await ui.clickNode(advancedToggle())
  assert.equal(ui.findById('crb-0-provider').props.value, 'codex-replica-subscription')
  assert.equal(ui.findById('crb-0-auth').props.value, 'subscription')
  assert.equal(ui.findById('crb-0-transport').props.value, 'responses')
  assert.equal(ui.findById('crb-0-baseURL').props.value, 'https://chatgpt.com/backend-api')
  assert.equal(ui.findById('crb-0-apiKeyEnv'), undefined)

  await ui.change('crb-0-source', 'kimi')
  assert.equal(ui.findById('crb-0-provider'), undefined)
  await ui.clickNode(advancedToggle())
  assert.equal(ui.findById('crb-0-provider').props.value, 'codex-replica-kimi')
  assert.equal(ui.findById('crb-0-transport').props.value, 'chat-completions')
  assert.equal(ui.findById('crb-0-baseURL'), undefined, 'forwarded bindings hide unused endpoint fields')
  assert.equal(ui.findById('crb-0-apiKeyEnv'), undefined)
  assert.equal(ui.findById('crb-0-credentialMode'), undefined)

  await ui.change('crb-0-source', 'custom')
  assert.equal(ui.findById('crb-0-enabled').props.checked, false)
  assert.equal(ui.findById('crb-0-provider').props.value, 'codex-replica-custom')
  assert.equal(ui.findById('crb-0-transport').props.value, 'responses')
  assert.equal(ui.findById('crb-0-baseURL').props.value, '')
  assert.equal(ui.findById('crb-0-apiKeyEnv').props.value, '')
  assert.equal(modelInputs().length, 1)
  assert.equal(modelInputs()[0].props.checked, false)
})

test('ChatGPT Subscription models default to all selected and model toggles persist allowlists', async () => {
  const subscription = {
    provider: 'codex-replica-subscription',
    upstreamProvider: 'openai-codex',
    displayName: 'Codex Replica (ChatGPT Subscription)',
    auth: 'subscription',
    baseURL: 'https://chatgpt.com/backend-api',
    enabled: true,
  }
  let current = {
    ok: true,
    writable: true,
    bindings: [subscription],
    sources: [{
      id: 'openai-codex',
      name: 'ChatGPT subscription',
      auth: 'subscription',
      baseURL: 'https://chatgpt.com/backend-api',
      auto: true,
      models: [{ id: 'gpt-5.5', name: 'GPT-5.5' }, { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' }],
    }],
    account: { signedIn: false },
  }
  const posted = []
  const fetchImpl = async (_url, init = {}) => {
    if (init.method === 'POST') {
      const body = JSON.parse(init.body)
      posted.push(body)
      current = { ...current, bindings: body.bindings }
      return jsonResponse({ ok: true, saved: true, bindings: body.bindings })
    }
    return jsonResponse(current)
  }
  const ui = await mountClient({ payload: current, fetchImpl })
  const modelInputs = () => ui.findAll((node) => node.type === 'input' && node.props?.className === 'crb-modelOptionInput')
  const modelsToggle = () => ui.findAll((node) => node.type === 'button' && node.props?.['aria-controls'] === 'crb-0-models-panel')[0]
  assert.equal(ui.findById('crb-0-enabled').props.checked, true)
  assert.match(ui.text(), /全部模型 · 2/)
  await ui.clickNode(modelsToggle())
  assert.equal(modelInputs().length, 2)
  assert.ok(modelInputs().every((input) => input.props.checked === true))

  await ui.toggleNode(modelInputs()[1], false)
  assert.match(ui.text(), /已选 1\/2/)
  assert.equal(ui.findById('crb-0-enabled').props.checked, true)
  await ui.clickButton('保存配置')
  assert.deepEqual(posted[0].bindings[0].models, ['gpt-5.5'])

  await ui.toggleNode(modelInputs()[1], true)
  assert.match(ui.text(), /全部模型 · 2/)
  await ui.clickButton('保存配置')
  assert.equal(Object.hasOwn(posted[1].bindings[0], 'models'), false)

  const clear = () => ui.findAll((node) => node.type === 'button' && textOf(node).trim() === '清空')[0]
  const selectAll = () => ui.findAll((node) => node.type === 'button' && textOf(node).trim() === '全选')[0]
  await ui.clickNode(clear())
  assert.equal(ui.findById('crb-0-enabled').props.checked, false)
  assert.match(ui.text(), /未选择模型/)
  await ui.clickNode(selectAll())
  assert.equal(ui.findById('crb-0-enabled').props.checked, true)
  assert.match(ui.text(), /全部模型 · 2/)
})

test('subscription auth forces Responses transport and keyless sources derive credential modes', async () => {
  const payload = {
    ok: true,
    writable: true,
    bindings: [],
    sources: [
      {
        id: 'kimi',
        name: 'Kimi Gateway',
        auth: 'api-key',
        api: 'openai-completions',
        transport: 'chat-completions',
        baseURL: 'https://kimi.example/v1',
        apiKeyEnv: 'KIMI_KEY',
        auto: true,
        models: [{ id: 'kimi-k3.2-flash', name: 'Kimi' }],
      },
      {
        id: 'localheaders',
        name: 'Local Headers',
        auth: 'api-key',
        api: 'openai-responses',
        transport: 'responses',
        credentialMode: 'source-headers',
        baseURL: 'http://127.0.0.1:9000/v1',
        hasHeaders: true,
        headerNames: ['X-Local'],
        auto: true,
        models: [{ id: 'local-model', name: 'Local' }],
      },
      {
        id: 'localkeyless',
        name: 'Local Keyless',
        auth: 'api-key',
        api: 'openai-responses',
        transport: 'responses',
        credentialMode: 'none',
        baseURL: 'http://127.0.0.1:9001/v1',
        auto: true,
        models: [{ id: 'keyless-model', name: 'Keyless' }],
      },
    ],
    account: { signedIn: false },
  }
  const ui = await mountClient({ payload, fetchImpl: async () => jsonResponse(payload) })
  const advancedToggle = () => ui.findAll((node) => node.type === 'button' && node.props?.['aria-controls'] === 'crb-0-advanced')[0]
  await ui.clickButton('添加绑定')
  await ui.change('crb-0-source', 'kimi')
  await ui.clickNode(advancedToggle())
  assert.equal(ui.findById('crb-0-transport').props.value, 'chat-completions')
  await ui.change('crb-0-auth', 'subscription')
  assert.equal(ui.findById('crb-0-transport').props.value, 'responses')
  assert.equal(ui.findById('crb-0-transport').props.disabled, true)
  assert.equal(ui.findById('crb-0-apiKeyEnv'), undefined)

  await ui.change('crb-0-source', 'localheaders')
  await ui.clickNode(advancedToggle())
  assert.equal(ui.findById('crb-0-auth').props.value, 'api-key')
  assert.equal(ui.findById('crb-0-transport').props.value, 'responses')
  assert.equal(ui.findById('crb-0-credentialMode').props.value, 'source-headers')
  assert.equal(ui.findById('crb-0-apiKeyEnv'), undefined)

  await ui.change('crb-0-source', 'localkeyless')
  await ui.clickNode(advancedToggle())
  assert.equal(ui.findById('crb-0-credentialMode').props.value, 'none')
  assert.equal(ui.findById('crb-0-apiKeyEnv'), undefined)
  await ui.change('crb-0-credentialMode', 'bearer')
  assert.equal(ui.findById('crb-0-apiKeyEnv').props.value, '')
})

test('subscription login status is limited to enabled subscription bindings', async () => {
  const subscription = {
    provider: 'codex-replica-subscription',
    upstreamProvider: 'openai-codex',
    displayName: 'Codex Replica (ChatGPT Subscription)',
    auth: 'subscription',
    baseURL: 'https://chatgpt.com/backend-api',
    enabled: true,
  }
  const apiOnly = {
    provider: 'api-route',
    upstreamProvider: 'custom',
    displayName: 'API route',
    auth: 'api-key',
    baseURL: 'https://gateway.example/v1',
    apiKeyEnv: 'GATEWAY_KEY',
    enabled: true,
  }
  const render = (bindings) => mountClient({
    payload: { ok: true, writable: true, bindings, sources: [], account: { signedIn: false } },
    fetchImpl: async () => jsonResponse({ ok: true, writable: true, bindings, sources: [], account: { signedIn: false } }),
  })

  let ui = await render([apiOnly])
  assert.doesNotMatch(ui.text(), /ChatGPT 订阅账号|未登录|设置 → Codex 订阅/)

  ui = await render([subscription])
  assert.match(ui.text(), /ChatGPT 订阅账号/)
  assert.match(ui.text(), /仅订阅路由需要登录/)
  assert.match(ui.text(), /设置 → Codex 订阅/)

  ui = await render([{ ...subscription, enabled: false }])
  assert.doesNotMatch(ui.text(), /ChatGPT 订阅账号|未登录/)
  assert.equal(ui.findById('crb-0-enabled').props.checked, false)
})

test('disabling the subscription binding in settings persists enabled:false', async () => {
  const subscription = {
    provider: 'codex-replica-subscription',
    upstreamProvider: 'openai-codex',
    displayName: 'Codex Replica (ChatGPT Subscription)',
    auth: 'subscription',
    baseURL: 'https://chatgpt.com/backend-api',
    enabled: true,
  }
  let current = { ok: true, writable: true, bindings: [subscription], sources: [], account: { signedIn: false } }
  const posted = []
  const fetchImpl = async (_url, init = {}) => {
    if (init.method === 'POST') {
      const body = JSON.parse(init.body)
      posted.push(body)
      current = { ...current, bindings: body.bindings }
      return jsonResponse({ ok: true, saved: true, bindings: body.bindings })
    }
    return jsonResponse(current)
  }
  const ui = await mountClient({ payload: current, fetchImpl })
  assert.match(ui.text(), /仅订阅路由需要登录/)
  assert.equal(ui.findById('crb-0-enabled').props.checked, true)
  await ui.toggle('crb-0-enabled', false)
  assert.doesNotMatch(ui.text(), /仅订阅路由需要登录/)
  await ui.clickButton('保存配置')
  assert.equal(posted.length, 1)
  assert.equal(posted[0].bindings[0].enabled, false)
})

test('removing a binding requires an inline confirmation that resets after 3 seconds', async () => {
  const subscription = {
    provider: 'codex-replica-subscription',
    upstreamProvider: 'openai-codex',
    displayName: 'Codex Replica (ChatGPT Subscription)',
    auth: 'subscription',
    baseURL: 'https://chatgpt.com/backend-api',
    enabled: true,
  }
  const apiBinding = {
    provider: 'api-route',
    upstreamProvider: 'custom',
    displayName: 'API route',
    auth: 'api-key',
    baseURL: 'https://gateway.example/v1',
    apiKeyEnv: 'GATEWAY_KEY',
    enabled: true,
  }
  const payload = {
    ok: true,
    writable: true,
    bindings: [subscription, apiBinding],
    sources: [],
    account: { signedIn: false },
  }
  const ui = await mountClient({ payload, fetchImpl: async () => jsonResponse(payload) })
  const removeButtons = () => ui.findAll((node) => node.type === 'button'
    && typeof node.props.className === 'string'
    && node.props.className.includes('crb-remove'))
  const cards = () => ui.findAll((node) => node.type === 'section'
    && typeof node.props.className === 'string'
    && node.props.className.includes('crb-card'))

  assert.equal(cards().length, 2)
  assert.equal(removeButtons()[0].props['aria-label'], '移除 Codex Replica (ChatGPT Subscription)')

  await ui.clickButton('移除')
  assert.equal(cards().length, 2, 'first click only arms the confirmation')
  assert.equal(removeButtons()[0].props['aria-label'], '确认移除？ Codex Replica (ChatGPT Subscription)')
  assert.ok(removeButtons().some((node) => textOf(node).trim() === '确认移除？'))

  await ui.runTimer(3000)
  assert.equal(cards().length, 2)
  assert.ok(removeButtons().every((node) => textOf(node).trim() === '移除'))

  await ui.clickButton('移除')
  await ui.clickButton('确认移除？')
  assert.equal(cards().length, 1, 'second click removes the binding')
  assert.match(ui.text(), /有未保存的修改/)
})

test('shaping options, account card, and footer expose the refreshed settings UI', async () => {
  const binding = {
    provider: 'codex-replica-subscription',
    upstreamProvider: 'openai-codex',
    displayName: 'Codex Replica (ChatGPT Subscription)',
    auth: 'subscription',
    baseURL: 'https://chatgpt.com/backend-api',
    freeformApplyPatch: true,
    toolSearch: false,
    hostedWebSearch: true,
    deferTools: true,
    toolsContext: false,
    skillsInstructions: true,
    enabled: true,
  }
  const expiresAt = '2026-12-27T02:30:00.000Z'
  const payload = {
    ok: true,
    writable: true,
    bindings: [binding],
    sources: [],
    account: { signedIn: true, email: 'codex@example.com', expiresAt },
  }
  const ui = await mountClient({ payload, fetchImpl: async () => jsonResponse(payload) })
  const advancedToggle = ui.findAll((node) => node.type === 'button' && node.props?.['aria-controls'] === 'crb-0-advanced')[0]
  assert.ok(advancedToggle, 'advanced settings toggle exists')
  assert.equal(advancedToggle.props['aria-expanded'], false)
  await ui.clickNode(advancedToggle)
  const text = ui.text()
  for (const label of ['自定义 apply_patch', '原生 tool_search', '托管 web_search', '延迟工具', '开发者工具上下文', 'Skills 指令']) {
    assert.ok(text.includes(label), `option label ${label}`)
  }
  for (const key of ['freeformApplyPatch', 'toolSearch', 'hostedWebSearch', 'deferTools', 'toolsContext', 'skillsInstructions']) {
    assert.ok(text.includes(key), `option key ${key}`)
  }
  const optionInputs = ui.findAll((node) => node.type === 'input' && node.props.className === 'crb-optionInput')
  assert.equal(optionInputs.length, 6)
  assert.deepEqual(Object.fromEntries(optionInputs.map((node) => [node.props['aria-label'], node.props.checked])), {
    '自定义 apply_patch': true,
    '原生 tool_search': false,
    '托管 web_search': true,
    '延迟工具': true,
    '开发者工具上下文': false,
    'Skills 指令': true,
  })
  assert.equal(ui.findById('crb-0-enabled').props.type, 'checkbox')
  assert.match(text, /启用绑定/)

  const time = ui.findAll((node) => node.type === 'time')[0]
  assert.ok(time, 'expiry uses a time element')
  assert.equal(time.props.dateTime, expiresAt)
  assert.match(text, /codex@example\.com/)
  assert.match(text, /ChatGPT 订阅账号/)
  assert.match(text, /已登录/)

  const list = ui.findAll((node) => node.props?.className === 'crb-list')[0]
  const footer = ui.findAll((node) => node.props?.className === 'crb-footer')[0]
  assert.ok(list && footer)
  assert.match(textOf(list), /添加绑定/)
  assert.doesNotMatch(textOf(footer), /添加绑定/)
  assert.match(textOf(footer), /配置已是最新/)
  assert.match(textOf(footer), /放弃修改/)
  assert.match(textOf(footer), /保存配置/)
  assert.equal(ui.findById('crb-0-source').props['aria-describedby'], 'crb-0-source-hint')
  assert.equal(ui.findById('crb-0-provider').props['aria-describedby'], 'crb-0-provider-hint')
})

test('saving shows a short-lived saved status before settling back to clean', async () => {
  const binding = {
    provider: 'api-route',
    upstreamProvider: 'custom',
    displayName: 'API route',
    auth: 'api-key',
    baseURL: 'https://gateway.example/v1',
    apiKeyEnv: 'GATEWAY_KEY',
    enabled: true,
  }
  let current = { ok: true, writable: true, bindings: [binding], sources: [], account: { signedIn: false } }
  const fetchImpl = async (_url, init = {}) => {
    if (init.method === 'POST') {
      const body = JSON.parse(init.body)
      current = { ...current, bindings: body.bindings }
      return jsonResponse({ ok: true, saved: true, bindings: body.bindings })
    }
    return jsonResponse(current)
  }
  const ui = await mountClient({ payload: current, fetchImpl })
  await ui.change('crb-0-displayName', 'Renamed route')
  assert.match(ui.text(), /有未保存的修改/)
  await ui.clickButton('保存配置')
  assert.match(ui.text(), /已保存/)
  await ui.runTimer(4000)
  assert.doesNotMatch(ui.text(), /已保存/)
  assert.match(ui.text(), /配置已是最新/)
})

test('loaded keyless bindings keep Advanced collapsed and toggle on the first click', async () => {
  const binding = {
    provider: 'codex-replica-localheaders',
    upstreamProvider: 'localheaders',
    displayName: 'Codex Replica · Local Headers',
    transport: 'responses',
    auth: 'api-key',
    credentialMode: 'source-headers',
    baseURL: 'http://127.0.0.1:9000/v1',
    enabled: true,
    models: ['local-model'],
  }
  const payload = {
    ok: true,
    writable: true,
    bindings: [binding],
    sources: [{
      id: 'localheaders',
      name: 'Local Headers',
      auth: 'api-key',
      api: 'openai-responses',
      transport: 'responses',
      credentialMode: 'source-headers',
      baseURL: 'http://127.0.0.1:9000/v1',
      hasHeaders: true,
      headerNames: ['X-Local'],
      auto: true,
      models: [{ id: 'local-model', name: 'Local' }],
    }],
    account: { signedIn: false },
  }
  const ui = await mountClient({ payload, fetchImpl: async () => jsonResponse(payload) })
  const advancedToggle = () => ui.findAll((node) => node.type === 'button' && node.props?.['aria-controls'] === 'crb-0-advanced')[0]
  assert.equal(advancedToggle().props['aria-expanded'], false)
  assert.equal(ui.findById('crb-0-provider'), undefined)
  await ui.clickNode(advancedToggle())
  assert.equal(advancedToggle().props['aria-expanded'], true)
  assert.equal(ui.findById('crb-0-credentialMode').props.value, 'source-headers')
  await ui.clickNode(advancedToggle())
  assert.equal(advancedToggle().props['aria-expanded'], false)
})

test('mapped field errors reopen an explicitly collapsed Advanced panel and map new fields', async () => {
  const binding = {
    provider: 'codex-replica-wbcn',
    upstreamProvider: 'wbcn',
    displayName: 'Codex Replica · WorkBuddy',
    transport: 'responses',
    auth: 'api-key',
    baseURL: 'http://127.0.0.1:3298/v1',
    apiKeyEnv: 'WBCN_API_KEY',
    credentialMode: 'bearer',
    enabled: true,
    models: ['gpt-5.5'],
  }
  const payload = {
    ok: true,
    writable: true,
    bindings: [binding],
    sources: [{
      id: 'wbcn', name: 'WorkBuddy', auth: 'api-key', api: 'openai-responses', transport: 'responses',
      baseURL: 'http://127.0.0.1:3298/v1', apiKeyEnv: 'WBCN_API_KEY', auto: true, models: [{ id: 'gpt-5.5', name: 'GPT-5.5' }],
    }],
    account: { signedIn: false },
  }
  let serverError = 'bindings[0].credentialMode must be "bearer", "source-headers", or "none"'
  const ui = await mountClient({
    payload,
    fetchImpl: async (_url, init = {}) => {
      if (init.method === 'POST') return jsonResponse({ ok: false, error: serverError }, 400)
      return jsonResponse(payload)
    },
  })
  const advancedToggle = () => ui.findAll((node) => node.type === 'button' && node.props?.['aria-controls'] === 'crb-0-advanced')[0]
  await ui.clickNode(advancedToggle())
  await ui.change('crb-0-credentialMode', 'none')
  await ui.clickNode(advancedToggle())
  assert.equal(advancedToggle().props['aria-expanded'], false)
  await ui.clickButton('保存配置')
  assert.equal(advancedToggle().props['aria-expanded'], true)
  assert.equal(ui.findById('crb-0-credentialMode').props['aria-invalid'], 'true')
  assert.doesNotMatch(ui.text(), /bindings\[0\]\.credentialMode/)

  // Transport and subscription-combination errors map to the transport selector.
  for (const message of [
    'bindings[0].transport must be "responses", "chat-completions", or "forward"',
    'bindings[0] with auth "subscription" requires transport "responses"',
  ]) {
    serverError = message
    const other = await mountClient({
      payload: { ...payload, bindings: [{ ...binding, transport: 'chat-completions' }] },
      fetchImpl: async (_url, init = {}) => {
        if (init.method === 'POST') return jsonResponse({ ok: false, error: serverError }, 400)
        return jsonResponse({ ...payload, bindings: [{ ...binding, transport: 'chat-completions' }] })
      },
    })
    await other.clickNode(other.findAll((node) => node.type === 'button' && node.props?.['aria-controls'] === 'crb-0-advanced')[0])
    await other.change('crb-0-displayName', 'changed')
    await other.clickButton('保存配置')
    assert.doesNotMatch(other.text(), /bindings\[0\]/, message)
  }
})

test('model summary does not report all models when ghost allowlist IDs exist', async () => {
  const binding = {
    provider: 'codex-replica-wbcn',
    upstreamProvider: 'wbcn',
    displayName: 'Codex Replica · WorkBuddy',
    transport: 'responses',
    auth: 'api-key',
    baseURL: 'https://workbuddy.sepic.space/v1',
    apiKeyEnv: 'WBCN_API_KEY',
    enabled: true,
    models: ['a', 'old'],
  }
  const payload = {
    ok: true,
    writable: true,
    bindings: [binding],
    sources: [{
      id: 'wbcn', name: 'WorkBuddy', auth: 'api-key', api: 'openai-responses', transport: 'responses',
      baseURL: 'https://workbuddy.sepic.space/v1', apiKeyEnv: 'WBCN_API_KEY', auto: true,
      models: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }],
    }],
    account: { signedIn: false },
  }
  const ui = await mountClient({ payload, fetchImpl: async () => jsonResponse(payload) })
  assert.doesNotMatch(ui.text(), /全部模型 · 2/)
  assert.match(ui.text(), /已选 1\/2/)
})

test('changing source clears hidden endpoint and model override fields, and non-bearer mode clears stale apiKeyEnv', async () => {
  const binding = {
    provider: 'codex-replica-wbcn',
    upstreamProvider: 'wbcn',
    displayName: 'old',
    transport: 'responses',
    auth: 'api-key',
    baseURL: 'https://old.example/v1',
    apiKeyEnv: 'STALE_KEY',
    credentialMode: 'source-headers',
    endpoint: 'https://old.example/v1/responses',
    officialModelProfiles: false,
    sendMaxOutputTokens: true,
    enabled: true,
    models: ['gpt-5.5'],
  }
  const payload = {
    ok: true,
    writable: true,
    bindings: [binding],
    sources: [
      {
        id: 'wbcn', name: 'WorkBuddy', auth: 'api-key', api: 'openai-responses', transport: 'responses',
        baseURL: 'https://workbuddy.sepic.space/v1', apiKeyEnv: 'WBCN_API_KEY', auto: true, models: [{ id: 'gpt-5.5', name: 'GPT-5.5' }],
      },
      {
        id: 'kimi', name: 'Kimi', auth: 'api-key', api: 'openai-completions', transport: 'chat-completions',
        baseURL: 'https://kimi.example/v1', apiKeyEnv: 'KIMI_KEY', auto: true, models: [{ id: 'kimi', name: 'Kimi' }],
      },
    ],
    account: { signedIn: false },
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
  const advancedToggle = () => ui.findAll((node) => node.type === 'button' && node.props?.['aria-controls'] === 'crb-0-advanced')[0]
  await ui.clickNode(advancedToggle())
  // Switching to a forwarded source clears source-specific response overrides.
  await ui.change('crb-0-source', 'kimi')
  await ui.clickButton('保存配置')
  assert.equal(posted.length, 1)
  const forwarded = posted[0].bindings[0]
  assert.equal(forwarded.transport, 'chat-completions')
  assert.equal(Object.hasOwn(forwarded, 'endpoint'), false)
  assert.equal(Object.hasOwn(forwarded, 'officialModelProfiles'), false)
  assert.equal(Object.hasOwn(forwarded, 'sendMaxOutputTokens'), false)
  assert.equal(forwarded.baseURL, undefined)
  assert.equal(forwarded.apiKeyEnv, undefined)

  // A response binding in source-headers mode must not retain a hidden apiKeyEnv.
  const stalePayload = { ...payload, bindings: [{ ...binding, upstreamProvider: 'wbcn', transport: 'responses', credentialMode: 'source-headers', apiKeyEnv: 'STALE_KEY' }] }
  const secondPosted = []
  const third = await mountClient({
    payload: stalePayload,
    fetchImpl: async (_url, init = {}) => {
      if (init.method === 'POST') {
        const body = JSON.parse(init.body)
        secondPosted.push(body)
        return jsonResponse({ ok: true, saved: true, bindings: body.bindings })
      }
      return jsonResponse(stalePayload)
    },
  })
  await third.clickNode(third.findAll((node) => node.type === 'button' && node.props?.['aria-controls'] === 'crb-0-advanced')[0])
  assert.equal(third.findById('crb-0-apiKeyEnv'), undefined)
  await third.change('crb-0-credentialMode', 'bearer')
  assert.equal(third.findById('crb-0-apiKeyEnv').props.value, '')
})

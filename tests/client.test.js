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
  assert.match(source, /patch\.apiKeyEnv = undefined/)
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
  const sandbox = {
    window: { __ModuleLoader__: { load(value) { registration = value } } },
    Symbol,
    Object,
    fetch: fetchImpl,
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
  }
}

test('new bindings start as blank API routes and source choices never fill a third-party gateway or key name', async () => {
  const payload = {
    ok: true,
    writable: true,
    bindings: [],
    sources: [
      { id: 'openai-codex', name: 'ChatGPT subscription' },
      { id: 'wbcn', name: 'WorkBuddy' },
      { id: 'custom', name: 'Custom gateway' },
    ],
    account: { signedIn: false },
  }
  const ui = await mountClient({
    payload,
    fetchImpl: async () => jsonResponse(payload),
  })
  await ui.clickButton('添加绑定')
  assert.equal(ui.findById('crb-0-source').props.value, '')
  assert.ok(ui.findAll((node) => node.type === 'option' && node.props.value === '')
    .some((node) => textOf(node).trim() === '选择来源供应商…'))
  assert.equal(ui.findById('crb-0-auth').props.value, 'api-key')
  assert.equal(ui.findById('crb-0-baseURL').props.value, '')
  assert.equal(ui.findById('crb-0-apiKeyEnv').props.value, '')
  assert.equal(ui.findById('crb-0-enabled').props.checked, true)
  assert.match(ui.text(), /启用绑定/)
  await ui.change('crb-0-source', 'wbcn')
  assert.equal(ui.findById('crb-0-baseURL').props.value, '')
  assert.equal(ui.findById('crb-0-apiKeyEnv').props.value, '')
  assert.doesNotMatch(ui.text(), /workbuddy\.sepic\.space|WBCN_API_KEY/)
  await ui.change('crb-0-source', 'openai-codex')
  assert.equal(ui.findById('crb-0-auth').props.value, 'subscription')
  assert.equal(ui.findById('crb-0-baseURL').props.value, 'https://chatgpt.com/backend-api')
  assert.equal(ui.findById('crb-0-apiKeyEnv'), undefined)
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

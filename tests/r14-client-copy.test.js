import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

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
  const toggleNode = async (node, checked) => {
    await node.props.onChange?.({ target: { checked } })
    await renderAndSettle()
  }
  return {
    dictionaries,
    get tree() { return tree },
    text: () => textOf(tree),
    findAll: (predicate) => findAll(tree, predicate),
    findById,
    clickButton: async (label) => clickNode(button(label)),
    toggle: async (id, checked) => toggleNode(findById(id), checked),
    clickNode,
  }
}

function sameDeps(left, right) {
  return left.length === right.length && left.every((value, index) => Object.is(value, right[index]))
}

const payload = {
  ok: true,
  writable: true,
  revision: 'rev-1',
  bindings: [{
    provider: 'codex-replica-wbcn',
    upstreamProvider: 'wbcn',
    displayName: 'WorkBuddy',
    enabled: true,
    auth: 'api-key',
    transport: 'responses',
    baseURL: 'https://gw.example/v1',
    apiKeyEnv: 'K',
    models: ['gpt-5.5'],
  }],
  sources: [{
    id: 'wbcn',
    name: 'WorkBuddy',
    auth: 'api-key',
    api: 'openai-responses',
    transport: 'responses',
    baseURL: 'https://gw.example/v1',
    apiKeyEnv: 'K',
    auto: true,
    models: [{ id: 'gpt-5.5', name: 'GPT-5.5' }],
  }],
  account: { signedIn: false },
}

test('errorModelsEmpty copy matches the validation rule: omitting models exposes all, empty list is rejected', async () => {
  const ui = await mountClient({ payload, fetchImpl: async () => jsonResponse(payload) })
  const { zh, en } = ui.dictionaries
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), 'zh/en locale keys stay aligned')

  const zhError = zh.errorModelsEmpty
  const enError = en.errorModelsEmpty
  assert.equal(typeof zhError, 'string')
  assert.equal(typeof enError, 'string')

  // The binding must select at least one model when it is enabled.
  assert.match(zhError, /至少需要选择一个模型/)
  assert.match(enError, /at least one model/i)

  // Exposing all models is only possible by omitting the models field in config.
  assert.match(zhError, /省略\s*models\s*字段/)
  assert.match(enError, /omitting the models field/i)
  assert.match(zhError, /接入全部/)
  assert.match(enError, /all models/i)

  // Providing an empty models array is invalid; do not invite users to leave it empty.
  assert.match(zhError, /不(允许|支持|可)|无效/)
  assert.match(enError, /not allowed|invalid/i)
  assert.doesNotMatch(zhError, /留空/)
  assert.doesNotMatch(enError, /leave models unset/i)
})

for (const locale of ['zh', 'en']) {
  test(`saving an enabled binding with an explicit empty model list shows the accurate ${locale} copy`, async () => {
    const posted = []
    const ui = await mountClient({
      payload,
      locale,
      fetchImpl: async (_url, init = {}) => {
        if (init.method === 'POST') {
          const body = JSON.parse(init.body)
          posted.push(body)
          return jsonResponse({ ok: false, error: 'bindings[0].models must not be empty when enabled' }, 400)
        }
        return jsonResponse(payload)
      },
    })
    await ui.clickButton(locale === 'zh' ? '选择模型' : 'Select models')
    await ui.clickButton(locale === 'zh' ? '清空' : 'Clear')
    await ui.toggle('crb-0-enabled', true)
    await ui.clickButton(locale === 'zh' ? '保存配置' : 'Save')

    assert.equal(posted.length, 1)
    assert.deepEqual(posted[0].bindings[0].models, [])
    assert.equal(posted[0].bindings[0].enabled, true)
    const message = ui.dictionaries[locale].errorModelsEmpty
    assert.ok(ui.text().includes(message), `rendered error uses ${locale} errorModelsEmpty copy`)
    assert.doesNotMatch(message, locale === 'zh' ? /留空/ : /leave models unset/i)
  })
}

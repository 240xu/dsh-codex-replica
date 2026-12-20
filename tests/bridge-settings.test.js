import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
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
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  req.method = method
  req.url = BRIDGE_SETTINGS_PATH
  req.headers = { 'content-type': 'application/json', ...headers }
  await handler(req, res)
  return await done
}

function harness({ config = {}, editor = undefined, entry = { id: 'codex-replica-bridge' }, account = undefined } = {}) {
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
  }
  const ctx = {
    get(name) {
      if (name === 'configEditor') return editor
      if (name === 'credentials') return credentials
      if (name === 'llm') return { listProviders: () => [{ id: 'openai-codex', name: 'ChatGPT subscription' }, { id: 'wbcn', name: 'WorkBuddy' }, { id: 'codex-replica-subscription', name: 'Codex Replica (ChatGPT Subscription)' }] }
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

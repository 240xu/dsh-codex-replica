import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { apply as applyHostPlugin } from '../index.js'
import { resetPresetTransportConfig } from '../src/preset-config.js'
import { registerTools } from '../src/tools.js'

const AGENT = {
  id: 'agent-1',
  model: { current: () => ({ provider: 'p1' }) },
  session: { requestContext: () => ({ provider: 'p1' }) },
}

function replicaHarness({ fetch, search } = {}) {
  const tools = new Map()
  const calls = []
  const web = {
    async fetch(request, signal) {
      calls.push({ kind: 'fetch', request, signal })
      if (fetch) return fetch(request, signal)
      return { url: request.url, statusCode: 200, body: { kind: 'html', content: '' }, truncated: false }
    },
    async search(request, signal) {
      calls.push({ kind: 'search', request, signal })
      if (search) return search(request, signal)
      return { content: 'ok', sources: [] }
    },
  }
  const ctx = {
    tools: {
      register(definition) {
        if (tools.has(definition.name)) throw new Error(`tool "${definition.name}" is already registered in this scope`)
        tools.set(definition.name, definition)
        return () => { tools.delete(definition.name) }
      },
      getAll() { return [...tools.values()] },
      get(name) { return tools.get(name) },
    },
    get(name) { return name === 'web' ? web : undefined },
    effect() {},
  }
  registerTools(ctx, {})
  return { tools, web, calls }
}

async function fetchHtml(html) {
  const { tools } = replicaHarness({
    fetch: async (request) => ({
      url: request.url,
      statusCode: 200,
      body: { kind: 'html', content: html },
      truncated: false,
    }),
  })
  return await tools.get('web_fetch').execute({ url: 'https://example.test/page' }, { agent: AGENT, signal: undefined })
}

async function fetchText(content, { url, truncated = false } = {}) {
  const { tools } = replicaHarness({
    fetch: async (request) => ({
      url: url ?? request.url,
      statusCode: 200,
      body: { kind: 'text', content },
      truncated,
    }),
  })
  return await tools.get('web_fetch').execute({ url: 'https://example.test/page' }, { agent: AGENT, signal: undefined })
}

function tempDir() {
  return mkdtempSync(join(process.env.TMPDIR ?? '/var/tmp', 'r9-web-'))
}

function admissionHarness({ fetchReady, searchReady, fetchProviders = [{ id: 'f' }], searchProviders = [{ id: 's' }], config = {} } = {}) {
  const dir = tempDir()
  resetPresetTransportConfig()
  let root
  const registered = []
  const listeners = new Map()
  const calls = []
  const agents = new Map()
  const web = {
    listProviders() { return { search: searchProviders, fetch: fetchProviders } },
    async fetch(request) {
      return { url: request.url, statusCode: 200, body: { kind: 'text', content: `OK ${request.url}` }, truncated: false }
    },
    async search() { return { content: 'ok', sources: [] } },
  }
  if (fetchReady !== undefined) {
    web.fetchReady = (provider) => {
      calls.push(['fetch', provider])
      return typeof fetchReady === 'function' ? fetchReady(provider) : fetchReady
    }
  }
  if (searchReady !== undefined) {
    web.searchReady = (provider) => {
      calls.push(['search', provider])
      return typeof searchReady === 'function' ? searchReady(provider) : searchReady
    }
  }
  const ctx = {
    tools: {
      register(definition) { registered.push(definition); if (root) root.register(definition); return () => {} },
      getAll() { return registered },
      get(name) { return registered.find((tool) => tool.name === name) },
      setRoot(next) { root = next; return () => {} },
    },
    effect(callback) { return typeof callback === 'function' ? callback() : undefined },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(listener)
      return () => {}
    },
    get(name) {
      if (name === 'web') return web
      if (name === 'agents') return { get: (id) => agents.get(id), list: () => [...agents.values()] }
      if (name === 'workingDirectory') return { async ensure() { return dir } }
      return undefined
    },
  }
  applyHostPlugin(ctx, { codexHome: dir, hooks: false, ...config })
  return {
    root,
    registered,
    calls,
    web,
    agents,
    emit(event, ...args) {
      for (const listener of listeners.get(event) ?? []) listener(...args)
    },
    async dispose() {
      resetPresetTransportConfig()
      try { rmSync(dir, { recursive: true, force: true }) } catch {}
    },
  }
}

test('r9 F1 non-void self-closing tags do not bypass hidden/drop suppression', async () => {
  const cases = [
    ['<div hidden/>SECRET</div><p>after</p>', 'after'],
    ['<div hidden />SECRET</div><p>after</p>', 'after'],
    ['<span style="display:none"/>SECRET</span><p>after</p>', 'after'],
    ['<div aria-hidden="true"/>SECRET</div><p>after</p>', 'after'],
    ['<div hidden //>SECRET</div><p>after</p>', 'after'],
    ['<template/>SECRET</template><p>after</p>', 'after'],
    ['<iframe src="x"/>SECRET</iframe><p>after</p>', 'after'],
    ['<object/>SECRET</object><p>after</p>', 'after'],
  ]
  for (const [html, visible] of cases) {
    const output = await fetchHtml(html)
    assert.equal(output.includes('SECRET'), false, html)
    assert.ok(output.includes(visible), html)
  }
})

test('r9 F2 closing tags inside raw-text/RCDATA/insertion-mode children do not pop hidden ancestors', async () => {
  const cases = [
    '<div hidden><iframe></div>SECRET</iframe><p>after</p>',
    '<div hidden><title></div>SECRET</title><p>after</p>',
    '<div hidden><textarea></div>SECRET</textarea><p>after</p>',
    '<div hidden><xmp></div>SECRET</xmp><p>after</p>',
    '<div hidden><noembed></div>SECRET</noembed><p>after</p>',
    '<div hidden><noframes></div>SECRET</noframes><p>after</p>',
    '<div hidden><plaintext></div>SECRET',
    '<div hidden><template></div>SECRET</template><p>after</p>',
    '<div hidden><select></div>SECRET</select><p>after</p>',
    '<div hidden><table></div>SECRET</table><p>after</p>',
  ]
  for (const html of cases) {
    const output = await fetchHtml(html)
    assert.equal(output.includes('SECRET'), false, html)
  }
  const textarea = await fetchHtml('<textarea><b>LITERAL</b></textarea><p>after</p>')
  assert.ok(textarea.includes('<b>LITERAL</b>'))
  assert.ok(textarea.includes('after'))
  const normal = await fetchHtml('<div hidden><p>SECRET</div>AFTER_VISIBLE')
  assert.equal(normal.includes('SECRET'), false)
  assert.ok(normal.includes('AFTER_VISIBLE'))
})

test('r9 F3 duplicate attributes use the first occurrence', async () => {
  const hidden = await fetchHtml('<div style="display:none" style="display:block">SECRET</div><p>after</p>')
  assert.equal(hidden.includes('SECRET'), false)
  assert.ok(hidden.includes('after'))
  const aria = await fetchHtml('<div aria-hidden="true" aria-hidden="false">SECRET</div><p>after</p>')
  assert.equal(aria.includes('SECRET'), false)
  assert.ok(aria.includes('after'))
  const visible = await fetchHtml('<div style="display:block" style="display:none">VISIBLE</div>')
  assert.ok(visible.includes('VISIBLE'))
})

test('r9 F4 entity-encoded hidden attributes are decoded before hiding checks', async () => {
  const cases = [
    '<div style="display&#58;none">SECRET</div><p>after</p>',
    '<div style="display&#x3a;none">SECRET</div><p>after</p>',
    '<div aria-hidden="&#116;rue">SECRET</div><p>after</p>',
    '<div style="display:none&#59; display:block">SECRET</div><p>after</p>',
  ]
  for (const html of cases) {
    const output = await fetchHtml(html)
    assert.equal(output.includes('SECRET'), false, html)
    assert.ok(output.includes('after'), html)
  }
})

test('r9 F5 abruptly closed comments keep the following visible content', async () => {
  for (const html of ['A<!-->VISIBLE_B', 'A<!--->VISIBLE_B', 'A<!-- --!>VISIBLE_B']) {
    const output = await fetchHtml(html)
    assert.ok(output.includes('A'), html)
    assert.ok(output.includes('VISIBLE_B'), html)
    assert.equal(output.includes('-->'), false, html)
  }
  const normal = await fetchHtml('A<!-- COMMENT_SECRET -->B')
  assert.equal(normal.includes('COMMENT_SECRET'), false)
  assert.ok(normal.includes('B'))
})

test('r9 F6 HTML input cap does not split a surrogate pair', async () => {
  const comment = '<!--' + 'c'.repeat(100_000) + '-->'
  const visible = 'a'.repeat(199_999 - comment.length)
  const html = comment + visible + '😀'
  const output = await fetchHtml(html)
  assert.equal(output.includes('\uD83D'), false)
  assert.equal(output.includes('😀'), false)
  assert.ok(output.endsWith('[truncated]'))
  const inside = await fetchHtml('<p>😀</p>')
  assert.ok(inside.includes('😀'))
})

test('r9 F7 entity decoding is linear on an ampersand-heavy capped body', async () => {
  const html = '&'.repeat(200_000)
  const started = performance.now()
  const output = await fetchHtml(html)
  const elapsed = performance.now() - started
  assert.ok(output.includes('&'))
  assert.ok(elapsed < 500, `200k ampersands took ${elapsed}ms`)
})

test('r9 F8 URL policy blocks trailing-dot private/metadata hosts and NAT64/6to4/translated IPv6', async () => {
  const blocked = [
    'http://localhost../',
    'http://foo.localhost../',
    'http://metadata../',
    'http://metadata.google.internal../',
    'http://foo.internal../',
    'http://foo.local../',
    'http://[64:ff9b::127.0.0.1]/',
    'http://[64:ff9b::a9fe:a9fe]/',
    'http://[64:ff9b:1::a9fe:a9fe]/',
    'http://[2002:7f00:1::]/',
    'http://[2002:a9fe:a9fe::]/',
    'http://[::ffff:0:127.0.0.1]/',
    'http://[::ffff:0:169.254.169.254]/',
    'http://[fec0::1]/',
  ]
  const seen = []
  const { tools } = replicaHarness({
    fetch: async (request) => {
      seen.push(request.url)
      return { url: request.url, statusCode: 200, body: { kind: 'text', content: 'OK' }, truncated: false }
    },
  })
  for (const url of blocked) {
    await assert.rejects(
      () => tools.get('web_fetch').execute({ url }, { agent: AGENT, signal: undefined }),
      (error) => error.name === 'ToolArgsError' && error.code === 'INVALID_ARGS',
      url,
    )
  }
  assert.equal(seen.length, 0)
  for (const url of [
    'https://example.test/ok',
    'http://8.8.8.8/',
    'https://[2606:4700:4700::1111]/',
    'http://[64:ff9b::808:808]/',
    'http://[2002:808:808::]/',
  ]) {
    await tools.get('web_fetch').execute({ url }, { agent: AGENT, signal: undefined })
  }
  assert.equal(seen.length, 5)
})

test('r9 F9 readiness provider selection is consistent between admission and execution', async () => {
  const harness = admissionHarness({
    fetchReady: (provider) => provider === 'pModel',
    searchReady: (provider) => provider === 'pModel',
  })
  const agentBoth = {
    id: 'agent-both',
    model: { current: () => ({ provider: 'pModel' }) },
    session: { requestContext: () => ({ provider: 'pReq' }) },
  }
  try {
    harness.agents.set(agentBoth.id, agentBoth)
    harness.emit('agent/created', { agent: agentBoth })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(harness.root.isAdmitted('web_fetch', agentBoth), true)
    const definition = harness.root.get('web_fetch', agentBoth)
    assert.ok(definition)
    const output = await definition.execute({ url: 'https://example.test/' }, { agent: agentBoth, signal: undefined })
    assert.ok(output.includes('OK'))
    const readinessProviders = harness.calls.filter(([kind]) => kind === 'fetch').map(([, provider]) => provider)
    assert.ok(readinessProviders.length > 0)
    assert.ok(readinessProviders.every((provider) => provider === 'pModel'))
  } finally {
    await harness.dispose()
  }
})

test('r9 F9 failed readiness is retried on a new agent for the same provider', async () => {
  let failing = true
  const harness = admissionHarness({
    fetchReady: () => {
      if (failing) throw new Error('transient readiness failure')
      return true
    },
    searchReady: () => true,
  })
  const agentA = { id: 'agent-a', model: { current: () => ({ provider: 'p1' }) }, session: { requestContext: () => ({ provider: 'p1' }) } }
  const agentB = { id: 'agent-b', model: { current: () => ({ provider: 'p1' }) }, session: { requestContext: () => ({ provider: 'p1' }) } }
  try {
    harness.agents.set(agentA.id, agentA)
    harness.emit('agent/created', { agent: agentA })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(harness.root.isAdmitted('web_fetch', agentA), false)
    failing = false
    harness.agents.set(agentB.id, agentB)
    harness.emit('agent/created', { agent: agentB })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(harness.root.isAdmitted('web_fetch', agentB), true)
    assert.ok(harness.calls.filter(([kind]) => kind === 'fetch').length >= 2)
  } finally {
    await harness.dispose()
  }
})

test('r9 F9 rejected async readiness is retried on a new agent for the same provider', async () => {
  let failing = true
  const harness = admissionHarness({
    fetchReady: async () => {
      if (failing) throw new Error('async readiness failure')
      return true
    },
    searchReady: async () => true,
  })
  const agentA = { id: 'agent-a', model: { current: () => ({ provider: 'p1' }) }, session: { requestContext: () => ({ provider: 'p1' }) } }
  const agentB = { id: 'agent-b', model: { current: () => ({ provider: 'p1' }) }, session: { requestContext: () => ({ provider: 'p1' }) } }
  try {
    harness.agents.set(agentA.id, agentA)
    harness.emit('agent/created', { agent: agentA })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(harness.root.isAdmitted('web_fetch', agentA), false)
    failing = false
    harness.agents.set(agentB.id, agentB)
    harness.emit('agent/created', { agent: agentB })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(harness.root.isAdmitted('web_fetch', agentB), true)
    assert.ok(harness.calls.filter(([kind]) => kind === 'fetch').length >= 2)
  } finally {
    await harness.dispose()
  }
})

test('r9 F9 unresolved session events do not check readiness for an undefined provider', async () => {
  const harness = admissionHarness({
    fetchReady: true,
    searchReady: true,
  })
  try {
    const before = harness.calls.length
    harness.emit('session/event', { id: 'missing-agent' }, { type: 'model/selection' })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(harness.calls.length, before)
  } finally {
    await harness.dispose()
  }
})

test('r9 F10 web_fetch rejects pre-aborted calls and aborts during readiness without calling the provider', async () => {
  const seen = []
  const { tools } = replicaHarness({
    fetch: async (request, signal) => {
      seen.push({ url: request.url, aborted: signal?.aborted })
      return { url: request.url, statusCode: 200, body: { kind: 'text', content: 'BODY' }, truncated: false }
    },
  })
  const pre = new AbortController()
  pre.abort(new Error('caller-cancel'))
  await assert.rejects(
    () => tools.get('web_fetch').execute({ url: 'https://example.test/' }, { agent: AGENT, signal: pre.signal }),
    /caller-cancel/,
  )
  assert.equal(seen.length, 0)

  const toolsMap = new Map()
  const ctx = {
    tools: {
      register(definition) { toolsMap.set(definition.name, definition); return () => {} },
      getAll() { return [...toolsMap.values()] },
      get(name) { return toolsMap.get(name) },
    },
    get(name) {
      if (name !== 'web') return undefined
      return {
        fetchReady: () => new Promise((resolve) => setTimeout(() => resolve(true), 40)),
        async fetch(request) {
          seen.push({ url: request.url, aborted: false })
          return { url: request.url, statusCode: 200, body: { kind: 'text', content: 'BODY' }, truncated: false }
        },
      }
    },
    effect() {},
  }
  registerTools(ctx, {})
  const late = new AbortController()
  setTimeout(() => late.abort(new Error('late-cancel')), 5)
  await assert.rejects(
    () => toolsMap.get('web_fetch').execute({ url: 'https://example.test/' }, { agent: AGENT, signal: late.signal }),
    /late-cancel/,
  )
  assert.equal(seen.length, 0)
})

test('r9 F11 truncated web_search output keeps sources and citation instruction', async () => {
  const { tools } = replicaHarness({
    search: async () => ({
      content: 'C'.repeat(250_000),
      sources: [{ url: 'https://src.test/1', title: 'Source One', summary: 'summary' }],
    }),
  })
  const output = await tools.get('web_search').execute({ query: 'q' }, { agent: AGENT, signal: undefined })
  assert.ok(output.length <= 200_000)
  assert.ok(output.includes('[results truncated]'))
  assert.ok(output.includes('Sources:'))
  assert.ok(output.includes('https://src.test/1'))
  assert.ok(output.includes('Cite the relevant URLs above as markdown links in your answer.'))

  const providerTruncated = replicaHarness({
    search: async () => ({
      content: 'short answer',
      sources: [{ url: 'https://src.test/2', title: 'Two', summary: 's' }],
      truncated: true,
    }),
  })
  const small = await providerTruncated.tools.get('web_search').execute({ query: 'q' }, { agent: AGENT, signal: undefined })
  assert.ok(small.length <= 200_000)
  assert.ok(small.includes('[results truncated]'))
  assert.ok(small.includes('Sources:'))
  assert.ok(small.includes('https://src.test/2'))
  assert.ok(small.includes('Cite the relevant URLs above as markdown links in your answer.'))
})

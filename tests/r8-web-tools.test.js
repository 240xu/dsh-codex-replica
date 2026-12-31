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

function tempDir() {
  return mkdtempSync(join(process.env.TMPDIR ?? '/var/tmp', 'r8-web-'))
}

function admissionHarness({ fetchReady, searchReady, fetchProviders = [{ id: 'f' }], searchProviders = [{ id: 's' }], config = {} } = {}) {
  const dir = tempDir()
  resetPresetTransportConfig()
  let root
  const registered = []
  const listeners = new Map()
  const calls = []
  const web = {
    listProviders() { return { search: searchProviders, fetch: fetchProviders } },
    async fetch() { throw new Error('fetch must not execute in admission tests') },
    async search() { throw new Error('search must not execute in admission tests') },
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
      if (name === 'workingDirectory') return { async ensure() { return dir } }
      return undefined
    },
  }
  const ready = applyHostPlugin(ctx, { codexHome: dir, hooks: false, ...config })
  return {
    root,
    registered,
    calls,
    emit(event, ...args) {
      for (const listener of listeners.get(event) ?? []) listener(...args)
    },
    async dispose() {
      await ready
      resetPresetTransportConfig()
      try { rmSync(dir, { recursive: true, force: true }) } catch {}
    },
  }
}

function replicaHarness({ fetch, search } = {}) {
  const tools = new Map()
  const web = {
    async fetch(request, signal) {
      if (fetch) return fetch(request, signal)
      return { url: request.url, statusCode: 200, body: { kind: 'text', content: 'OK' }, truncated: false }
    },
    async search(request, signal) {
      if (search) return search(request, signal)
      return { content: `answer ${request.query}`, sources: [] }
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
  return { tools, web }
}

test('web_fetch and web_search admission follow provider readiness', async () => {
  const denied = admissionHarness({ fetchReady: false, searchReady: false })
  try {
    assert.equal(denied.root.isAdmitted('web_fetch', AGENT), false)
    assert.equal(denied.root.isAdmitted('web_search', AGENT), false)
    assert.equal(denied.root.get('web_fetch', AGENT), undefined)
    assert.equal(denied.root.get('web_search', AGENT), undefined)
    assert.ok(denied.calls.some(([kind, provider]) => kind === 'fetch' && provider === 'p1'))
    assert.ok(denied.calls.some(([kind, provider]) => kind === 'search' && provider === 'p1'))
  } finally {
    await denied.dispose()
  }

  const allowed = admissionHarness({ fetchReady: true, searchReady: true })
  try {
    assert.equal(allowed.root.isAdmitted('web_fetch', AGENT), true)
    assert.equal(allowed.root.isAdmitted('web_search', AGENT), true)
    assert.equal(allowed.root.get('web_fetch', AGENT)?.timeoutMs, 30_000)
    assert.equal(allowed.root.get('web_search', AGENT)?.timeoutMs, 30_000)
  } finally {
    await allowed.dispose()
  }
})

test('async provider readiness is cached, fails closed while pending, and refreshes on provider changes', async () => {
  let ready = false
  const harness = admissionHarness({ fetchReady: async () => ready, searchReady: async () => ready })
  try {
    assert.equal(harness.root.isAdmitted('web_fetch', AGENT), false)
    assert.equal(harness.root.isAdmitted('web_search', AGENT), false)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(harness.root.isAdmitted('web_fetch', AGENT), false)
    assert.equal(harness.root.isAdmitted('web_search', AGENT), false)

    ready = true
    harness.emit('web/providers-changed')
    assert.equal(harness.root.isAdmitted('web_fetch', AGENT), false)
    assert.equal(harness.root.isAdmitted('web_search', AGENT), false)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(harness.root.isAdmitted('web_fetch', AGENT), true)
    assert.equal(harness.root.isAdmitted('web_search', AGENT), true)
  } finally {
    await harness.dispose()
  }
})

test('web tools reject at runtime when the selected provider is not ready', async () => {
  const tools = new Map()
  const ctx = {
    tools: { register(definition) { tools.set(definition.name, definition); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) {
      if (name === 'web') {
        return {
          async fetchReady() { return false },
          async searchReady() { return false },
          async fetch() { throw new Error('provider must not be called when not ready') },
          async search() { throw new Error('provider must not be called when not ready') },
        }
      }
      return undefined
    },
    effect() {},
  }
  registerTools(ctx, {})
  await assert.rejects(
    () => tools.get('web_fetch').execute({ url: 'https://example.test/page' }, { agent: AGENT, signal: undefined }),
    /unavailable/i,
  )
  await assert.rejects(
    () => tools.get('web_search').execute({ query: 'dsh' }, { agent: AGENT, signal: undefined }),
    /unavailable/i,
  )
})

async function fetchHtml(html) {
  const { tools } = replicaHarness({
    fetch: async (request) => ({ url: request.url, statusCode: 200, body: { kind: 'html', content: html }, truncated: false }),
  })
  return await tools.get('web_fetch').execute({ url: 'https://example.test/page' }, { agent: AGENT, signal: undefined })
}

test('web_fetch removes hidden and active HTML content without dropping visible content', async () => {
  const nested = await fetchHtml('<div hidden><div>INNER_HIDDEN</div>SECRET_HIDDEN</div><p>after</p>')
  assert.equal(nested.includes('SECRET_HIDDEN'), false)
  assert.equal(nested.includes('INNER_HIDDEN'), false)
  assert.ok(nested.endsWith('after'))

  const hiddenForms = await fetchHtml([
    '<span hidden>SPAN_HIDDEN</span>',
    '<p hidden>P_HIDDEN</p>',
    '<div aria-hidden="true">ARIA_HIDDEN</div>',
    '<div style="display: none">STYLE_HIDDEN</div>',
    '<p>VISIBLE</p>',
  ].join(''))
  for (const secret of ['SPAN_HIDDEN', 'P_HIDDEN', 'ARIA_HIDDEN', 'STYLE_HIDDEN']) {
    assert.equal(hiddenForms.includes(secret), false, `${secret} must be removed`)
  }
  assert.ok(hiddenForms.endsWith('VISIBLE'))

  const visibleForms = await fetchHtml(
    '<div class="hidden">CLASS_VISIBLE</div>'
    + '<div title="hidden">TITLE_VISIBLE</div>'
    + '<div aria-hidden="false">ARIA_VISIBLE</div>',
  )
  assert.ok(visibleForms.includes('CLASS_VISIBLE'))
  assert.ok(visibleForms.includes('TITLE_VISIBLE'))
  assert.ok(visibleForms.includes('ARIA_VISIBLE'))

  for (const [html, secret, before, after] of [
    ['<p>before</p><script>SCRIPT_SECRET()', 'SCRIPT_SECRET', 'before', undefined],
    ['<p>before</p><style>STYLE_SECRET{color:red}', 'STYLE_SECRET', 'before', undefined],
    ['<p>before</p><template>TEMPLATE_SECRET', 'TEMPLATE_SECRET', 'before', undefined],
    ['<p>before</p><iframe src="x">IFRAME_SECRET</iframe><p>after</p>', 'IFRAME_SECRET', 'before', 'after'],
    ['A<!-- hidden > COMMENT_SECRET -->B', 'COMMENT_SECRET', 'A', 'B'],
  ]) {
    const output = await fetchHtml(html)
    assert.equal(output.includes(secret), false, `${secret} must be removed`)
    assert.ok(output.includes(before))
    if (after !== undefined) assert.ok(output.includes(after))
  }

  const entities = await fetchHtml('<p>&lt;b&gt; &amp; &quot;q&quot; &mdash; &#39; &#x3C;</p>')
  assert.ok(entities.includes(`<b> & "q" — ' <`))
})

test('web_fetch bounds HTML conversion input/depth and stays linear on malformed HTML', async () => {
  const deep = await fetchHtml('<div>'.repeat(600) + 'DEEP_SECRET' + '</div>'.repeat(600))
  assert.equal(deep.includes('DEEP_SECRET'), false)
  assert.match(deep, /HTML content omitted/)

  const started = performance.now()
  const malformed = await fetchHtml('<'.repeat(40_000))
  const elapsed = performance.now() - started
  assert.ok(elapsed < 1000, `malformed HTML conversion took ${elapsed}ms`)
  assert.ok(malformed.startsWith('External web content follows.'))

  const huge = await fetchHtml('<p>' + 'x'.repeat(500_000) + '</p>')
  assert.ok(huge.length <= 200_000, `huge HTML output was ${huge.length}`)
  assert.match(huge, /\[truncated\]/)
})

async function fetchText(content, { url, truncated = false } = {}) {
  const { tools } = replicaHarness({
    fetch: async (request) => ({
      url: url ?? request.url,
      statusCode: 200,
      body: { kind: 'text', content },
      truncated,
    }),
  })
  return await tools.get('web_fetch').execute(
    { url: 'https://example.test/page' },
    { agent: AGENT, signal: undefined },
  )
}

test('web_fetch output is strictly capped at 200000 and preserves the truncation marker', async () => {
  const large = await fetchText('L'.repeat(500_000))
  assert.ok(large.length <= 200_000, `large fetch output was ${large.length}`)
  assert.ok(large.startsWith('External web content follows.'))
  assert.ok(large.includes('[truncated]'))

  const edge = await fetchText('M'.repeat(199_900))
  assert.ok(edge.length <= 200_000, `edge fetch output was ${edge.length}`)
  assert.ok(edge.includes('[truncated]'))

  const longUrl = 'https://example.test/' + 'a'.repeat(1200)
  const longHeader = await fetchText('N'.repeat(300_000), { url: longUrl })
  assert.ok(longHeader.length <= 200_000, `long-url output was ${longHeader.length}`)
  assert.ok(longHeader.includes('[truncated]'))

  const providerCut = await fetchText('short body', { truncated: true })
  assert.ok(providerCut.includes('[truncated]'))
  const whole = await fetchText('plain body')
  assert.equal(whole.includes('[truncated]'), false)
})

test('web_search output is strictly capped and preserves the truncation marker', async () => {
  const { tools } = replicaHarness({
    search: async ({ query }) => ({
      content: (query === 'a' ? 'A' : 'B').repeat(150_000),
      sources: [],
    }),
  })
  const tool = tools.get('web_search')
  const two = await tool.execute({ queries: ['a', 'b'] }, { agent: AGENT, signal: undefined })
  assert.ok(two.length <= 200_000, `two-answer output was ${two.length}`)
  assert.ok(two.includes('[results truncated]'))

  const singleHarness = replicaHarness({
    search: async () => ({ content: 'C'.repeat(250_000), sources: [] }),
  })
  const single = await singleHarness.tools.get('web_search').execute({ query: 'a' }, { agent: AGENT, signal: undefined })
  assert.ok(single.length <= 200_000, `single-answer output was ${single.length}`)
  assert.ok(single.includes('[results truncated]'))

  const smallHarness = replicaHarness({
    search: async ({ query }) => ({
      content: `answer ${query}`,
      sources: [{ url: `https://${query}.test/a`, title: `T ${query}`, summary: 's'.repeat(900), publishedAt: '2026-01-01' }],
    }),
  })
  const small = await smallHarness.tools.get('web_search').execute({ queries: ['alpha', 'beta'] }, { agent: AGENT, signal: undefined })
  assert.ok(small.startsWith('External web content follows.'))
  assert.match(small, /### alpha/)
  assert.match(small, /### beta/)
  assert.match(small, /Sources:/)
  assert.match(small, /Published: 2026-01-01/)
  assert.match(small, /Cite the relevant URLs above as markdown links in your answer\./)
  assert.ok(small.includes('s'.repeat(799)))
  assert.equal(small.includes('s'.repeat(800)), false)

  const emptyHarness = replicaHarness({ search: async () => ({ sources: [] }) })
  const empty = await emptyHarness.tools.get('web_search').execute({ query: 'nothing' }, { agent: AGENT, signal: undefined })
  assert.match(empty, /No results found\./)
  assert.match(empty, /Cite the relevant URLs above as markdown links in your answer\./)
})

test('web_search validates queries, sends maxResults 10, and merges sources round-robin', async () => {
  const calls = []
  const { tools } = replicaHarness({
    search: async ({ query, maxResults }) => {
      calls.push({ query, maxResults })
      return {
        content: `answer ${query}`,
        sources: Array.from({ length: 8 }, (_, index) => ({
          url: `https://${query}.test/${index}`,
          title: `${query}-${index}`,
          summary: 's',
        })),
      }
    },
  })
  const tool = tools.get('web_search')
  await assert.rejects(
    () => tool.execute({ queries: Array.from({ length: 11 }, (_, index) => `q${index}`) }, { agent: AGENT, signal: undefined }),
    (error) => error.name === 'ToolArgsError' && error.code === 'INVALID_ARGS',
  )
  await assert.rejects(
    () => tool.execute({ queries: ['ok', '', 3] }, { agent: AGENT, signal: undefined }),
    (error) => error.name === 'ToolArgsError' && error.code === 'INVALID_ARGS',
  )
  await assert.rejects(
    () => tool.execute({ queries: ['   '] }, { agent: AGENT, signal: undefined }),
    (error) => error.name === 'ToolArgsError' && error.code === 'INVALID_ARGS',
  )
  await assert.rejects(
    () => tool.execute({ queries: 'not-an-array' }, { agent: AGENT, signal: undefined }),
    (error) => error.name === 'ToolArgsError' && error.code === 'INVALID_ARGS',
  )
  assert.equal(calls.length, 0)

  const ten = Array.from({ length: 10 }, (_, index) => `q${index}`)
  await tool.execute({ queries: ten }, { agent: AGENT, signal: undefined })
  assert.equal(calls.length, 10)
  assert.ok(calls.every((call) => call.maxResults === 10))

  calls.length = 0
  const merged = await tool.execute({ queries: ['p0', 'p1'] }, { agent: AGENT, signal: undefined })
  assert.equal((merged.match(/https:\/\/p0\.test\//g) ?? []).length, 5)
  assert.equal((merged.match(/https:\/\/p1\.test\//g) ?? []).length, 5)
})

test('web_search aborts sibling and queued searches on first failure', async () => {
  const calls = []
  const aborted = []
  const { tools } = replicaHarness({
    search: async ({ query }, signal) => {
      calls.push(query)
      if (query === 'fail') {
        await new Promise((resolve) => setTimeout(resolve, 10))
        throw new Error('provider boom')
      }
      await new Promise((resolve, reject) => {
        if (signal?.aborted) {
          aborted.push(query)
          reject(signal.reason ?? new Error('aborted'))
          return
        }
        const timer = setTimeout(resolve, 80)
        signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          aborted.push(query)
          reject(signal.reason ?? new Error('aborted'))
        }, { once: true })
      })
      return { content: `ok ${query}`, sources: [] }
    },
  })
  const queries = ['fail', 's1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9']
  await assert.rejects(
    () => tools.get('web_search').execute({ queries }, { agent: AGENT, signal: undefined }),
    /provider boom/,
  )
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.ok(calls.length <= 4, `queued searches must not start after failure: ${calls.join(',')}`)
  assert.equal(aborted.length, 3)
  for (const query of ['s4', 's5', 's6', 's7', 's8', 's9']) assert.equal(calls.includes(query), false)

  let seenSignal
  const singleHarness = replicaHarness({
    search: async (_request, signal) => { seenSignal = signal; return { content: 'ok', sources: [] } },
  })
  const controller = new AbortController()
  await singleHarness.tools.get('web_search').execute({ query: 'one' }, { agent: AGENT, signal: controller.signal })
  assert.equal(seenSignal, controller.signal)
})

test('web tools use host-compatible errors and tolerate DSH duplicate registration messages', async () => {
  const { tools } = replicaHarness()
  await assert.rejects(
    () => tools.get('web_fetch').execute({ url: 'https://example.test/' }, { signal: undefined }),
    (error) => error.name === 'ToolContextUnavailableError' && error.code === 'TOOL_CONTEXT_UNAVAILABLE',
  )
  await assert.rejects(
    () => tools.get('web_search').execute({ query: 'dsh' }, { signal: undefined }),
    (error) => error.name === 'ToolContextUnavailableError' && error.code === 'TOOL_CONTEXT_UNAVAILABLE',
  )
  await assert.rejects(
    () => tools.get('web_fetch').execute({ url: 'ftp://example.test/' }, { agent: AGENT, signal: undefined }),
    (error) => error.name === 'ToolArgsError' && error.code === 'INVALID_ARGS' && /valid HTTP\(S\) URL/.test(error.message),
  )
  await assert.rejects(
    () => tools.get('web_search').execute({ queries: ['   '] }, { agent: AGENT, signal: undefined }),
    (error) => error.name === 'ToolArgsError' && error.code === 'INVALID_ARGS' && /non-empty string/.test(error.message),
  )

  for (const message of [
    'tool "web_search" is already registered in this scope',
    'tool "web_search" has several definitions in the scope that decides it (described as "a", "b")',
  ]) {
    const seen = []
    const ctx = {
      tools: {
        register(definition) {
          if (definition.name === 'web_search' || definition.name === 'web_fetch') throw new Error(message)
          seen.push(definition.name)
          return () => {}
        },
        getAll() { return [] },
        get() { return undefined },
      },
      get(name) {
        if (name === 'web') {
          return {
            async fetch(request) { return { url: request.url, statusCode: 200, body: { kind: 'text', content: 'OK' }, truncated: false } },
            async search() { return { sources: [] } },
          }
        }
        return undefined
      },
      effect() {},
    }
    assert.doesNotThrow(() => registerTools(ctx, {}))
    assert.ok(seen.includes('exec_command'))
  }
  const failing = {
    tools: { register() { throw new Error('unrelated registration failure') }, getAll() { return [] }, get() { return undefined } },
    get() { return undefined },
    effect() {},
  }
  assert.throws(() => registerTools(failing, {}), /unrelated registration failure/)
})

test('web_fetch rejects credentials, private/metadata targets, and overlong URLs while allowing public URLs', async () => {
  const seen = []
  const { tools } = replicaHarness({
    fetch: async (request) => {
      seen.push(request.url)
      return { url: request.url, statusCode: 200, body: { kind: 'text', content: 'OK' }, truncated: false }
    },
  })
  const tool = tools.get('web_fetch')
  const blocked = [
    'http://user:pass@example.test/',
    'http://user@example.test/',
    'http://:pass@example.test/',
    'ftp://example.test/file',
    'javascript:alert(1)',
    'http://127.0.0.1:3080/api',
    'http://localhost:3080/api',
    'http://foo.localhost/api',
    'http://[::1]:3080/api',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.5/internal',
    'http://172.16.0.1/',
    'http://192.168.1.1/',
    'http://0x7f000001/',
    'http://2130706433/',
    'http://[fe80::1]/',
    'http://[fc00::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://metadata.google.internal/',
    'http://instance-data/',
    'https://example.test/' + 'a'.repeat(2100),
  ]
  for (const url of blocked) {
    await assert.rejects(
      () => tool.execute({ url }, { agent: AGENT, signal: undefined }),
      (error) => error.name === 'ToolArgsError' && error.code === 'INVALID_ARGS',
      url,
    )
  }
  assert.equal(seen.length, 0)

  for (const url of ['https://example.test/ok', 'https://8.8.8.8/dns-query', 'https://example.test:8443/path?q=1']) {
    await tool.execute({ url }, { agent: AGENT, signal: undefined })
  }
  assert.deepEqual(seen, ['https://example.test/ok', 'https://8.8.8.8/dns-query', 'https://example.test:8443/path?q=1'])
})

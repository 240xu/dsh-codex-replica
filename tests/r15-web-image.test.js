import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerTools } from '../src/tools.js'

const PROVIDER = 'p1'

function makeAgent(deriveMessages = () => []) {
  return {
    id: 'agent-1',
    model: { current: () => ({ provider: PROVIDER }) },
    session: {
      requestContext: () => ({ provider: PROVIDER }),
      deriveMessages,
    },
  }
}

function createHarness({ search, searchImages, searchReady, attachments, fs, derivedMessages } = {}) {
  const tools = new Map()
  const calls = { search: [], searchImages: [] }
  const web = {}
  if (search !== null) {
    web.search = async (request, signal) => {
      calls.search.push({ request, signal })
      if (search) return search(request, signal)
      return { content: `answer ${request.query}`, sources: [] }
    }
  }
  if (typeof searchImages === 'function') {
    web.searchImages = async (request, signal) => {
      calls.searchImages.push({ request, signal })
      return searchImages(request, signal)
    }
  }
  if (searchReady !== undefined) web.searchReady = searchReady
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
    get(name) {
      if (name === 'web') return web
      if (name === 'attachments') return attachments
      if (name === 'fs') return fs
      return undefined
    },
    effect() {},
  }
  registerTools(ctx, {})
  const agent = makeAgent(() => (typeof derivedMessages === 'function' ? derivedMessages() : (derivedMessages ?? [])))
  return { tools, web, calls, ctx, agent }
}

async function rejectsArgs(tool, args, agent, pattern) {
  await assert.rejects(
    () => tool.execute(args, { agent, signal: undefined }),
    (error) => {
      assert.equal(error.name, 'ToolArgsError')
      assert.equal(error.code, 'INVALID_ARGS')
      assert.match(error.message, pattern)
      return true
    },
  )
}

test('web_search schema exposes image parameters only when the host web service supports searchImages', () => {
  const legacy = createHarness({ search: async () => ({ sources: [] }) })
  const legacyTool = legacy.tools.get('web_search')
  assert.deepEqual(Object.keys(legacyTool.parameters.properties).sort(), ['queries', 'query'])
  assert.deepEqual(legacyTool.parameters.required, [])
  assert.equal(legacyTool.parameters.additionalProperties, false)
  assert.equal('image' in legacyTool.parameters.properties, false)
  assert.equal('type' in legacyTool.parameters.properties, false)
  assert.equal(/images/.test(legacyTool.description), false)

  const alpha = createHarness({
    search: async () => ({ sources: [] }),
    searchImages: async () => ({ sources: [] }),
  })
  const tool = alpha.tools.get('web_search')
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['image', 'queries', 'query', 'type'])
  assert.deepEqual(tool.parameters.required, [])
  assert.equal(tool.parameters.additionalProperties, false)
  assert.deepEqual(tool.parameters.properties.type.enum, ['web', 'image'])
  assert.equal(tool.parameters.properties.image.type, 'object')
  assert.equal(tool.parameters.properties.image.additionalProperties, false)
  assert.deepEqual(tool.parameters.properties.image.required, ['source'])
  assert.deepEqual(Object.keys(tool.parameters.properties.image.properties).sort(), ['region', 'source'])
  assert.equal(tool.parameters.properties.image.properties.region.type, 'object')
  assert.equal(tool.parameters.properties.image.properties.region.additionalProperties, false)
  assert.deepEqual(
    Object.keys(tool.parameters.properties.image.properties.region.properties).sort(),
    ['x_max', 'x_min', 'y_max', 'y_min'],
  )
  for (const key of ['x_min', 'y_min', 'x_max', 'y_max']) {
    assert.equal(tool.parameters.properties.image.properties.region.properties[key].type, 'number')
  }
  assert.match(tool.description, /images/)
  assert.match(tool.parameters.properties.image.properties.source.description, /http\(s\)/)
})

test('type:"image" searches images by text per query, merges by image address, and formats image results', async () => {
  const { tools, calls, agent } = createHarness({
    search: async () => { throw new Error('web.search must not run for image search') },
    searchImages: async (request) => {
      if (request.query === 'cat') {
        return {
          sources: [
            {
              url: 'https://pages.test/cat',
              title: 'Cat page',
              snippet: 'cat snippet',
              publishedAt: '2026-01-02',
              image: {
                url: 'https://img.test/cat.jpg',
                thumbnailUrl: 'https://thumb.test/cat.jpg',
                originUrl: 'https://origin.test/cat.jpg',
                alt: '  A \n cat  ',
              },
            },
            {
              url: 'https://pages.test/shared',
              title: 'Shared',
              summary: 'shared summary',
              image: {
                url: 'https://img.test/shared.jpg',
                originUrl: 'https://origin.test/shared.jpg',
              },
            },
          ],
          truncated: false,
        }
      }
      return {
        sources: [
          {
            url: 'https://pages.test/dog',
            title: 'Dog page',
            image: { url: 'https://img.test/dog.jpg', alt: 'dog' },
          },
          {
            url: 'https://pages.test/shared-2',
            title: 'Shared elsewhere',
            image: {
              url: 'https://img.test/shared-copy.jpg',
              originUrl: 'https://origin.test/shared.jpg',
            },
          },
        ],
        truncated: false,
      }
    },
  })
  const tool = tools.get('web_search')
  const controller = new AbortController()
  const out = await tool.execute({ queries: ['cat', 'dog'], type: 'image' }, { agent, signal: controller.signal })
  assert.equal(calls.search.length, 0)
  assert.equal(calls.searchImages.length, 2)
  const byQuery = Object.fromEntries(calls.searchImages.map(({ request }) => [request.query, request]))
  assert.deepEqual(byQuery.cat, { query: 'cat', maxResults: 10 })
  assert.deepEqual(byQuery.dog, { query: 'dog', maxResults: 10 })
  assert.equal('llmProvider' in byQuery.cat, false)
  assert.equal('type' in byQuery.cat, false)
  assert.ok(out.startsWith('External web content follows.'))
  assert.match(out, /Sources:/)
  assert.match(out, /\[Cat page\]\(https:\/\/pages\.test\/cat\) — cat snippet/)
  assert.match(out, /Image: https:\/\/img\.test\/cat\.jpg — "A cat"/)
  assert.match(out, /Image: https:\/\/img\.test\/dog\.jpg — "dog"/)
  assert.match(out, /Image: https:\/\/img\.test\/shared\.jpg/)
  assert.match(out, /Show relevant images with markdown image syntax and cite their source pages as markdown links\./)
  assert.equal(out.includes('https://pages.test/shared-2'), false)
  assert.equal(out.includes('https://img.test/shared-copy.jpg'), false)
  assert.equal(out.includes('https://thumb.test/cat.jpg'), false)

  const single = await tool.execute({ query: 'cat', type: 'image' }, { agent, signal: controller.signal })
  assert.deepEqual(calls.searchImages.at(-1).request, { query: 'cat', maxResults: 10 })
  assert.equal(calls.searchImages.at(-1).signal, controller.signal)
  assert.match(single, /Image: https:\/\/img\.test\/cat\.jpg — "A cat"/)
})

test('image-source search sends WebImageSearchRequest with region, query narrowing, and unreachable advice', async () => {
  const { tools, calls, agent } = createHarness({
    search: async () => { throw new Error('web.search must not run for image search') },
    searchImages: async (request) => {
      if (request.image?.url?.includes('unreachable')) {
        const error = new Error('download failed')
        error.name = 'WebError'
        error.code = 'WEB_SEARCH_IMAGE_UNREACHABLE'
        throw error
      }
      return {
        sources: [{
          url: 'https://source.test/page',
          title: 'Found',
          image: { url: 'https://img.test/found.jpg', alt: 'found alt' },
        }],
        truncated: false,
      }
    },
  })
  const tool = tools.get('web_search')

  const out = await tool.execute({
    type: 'image',
    image: {
      source: ' https://example.test/query.png ',
      region: { x_min: 0.1, x_max: 0.9, y_min: 0.2, y_max: 0.8 },
    },
  }, { agent, signal: undefined })
  assert.deepEqual(calls.searchImages.at(-1).request, {
    image: {
      kind: 'url',
      url: 'https://example.test/query.png',
      region: { xMin: 0.1, yMin: 0.2, xMax: 0.9, yMax: 0.8 },
    },
    maxResults: 10,
  })
  assert.equal('query' in calls.searchImages.at(-1).request, false)
  assert.equal('llmProvider' in calls.searchImages.at(-1).request, false)
  assert.match(out, /Image: https:\/\/img\.test\/found\.jpg — "found alt"/)
  assert.match(out, /Show relevant images with markdown image syntax/)

  await tool.execute({
    image: { source: 'https://example.test/full.png', region: { x_min: 0, y_min: 0, x_max: 1, y_max: 1 } },
  }, { agent, signal: undefined })
  assert.equal('region' in calls.searchImages.at(-1).request.image, false)

  await tool.execute({
    image: { source: 'https://example.test/partial.png', region: { x_max: 0.5 } },
  }, { agent, signal: undefined })
  assert.deepEqual(calls.searchImages.at(-1).request.image.region, {
    xMin: 0,
    yMin: 0,
    xMax: 0.5,
    yMax: 1,
  })

  await tool.execute({
    queries: ['cat'],
    image: { source: 'https://example.test/narrow.png' },
  }, { agent, signal: undefined })
  assert.deepEqual(calls.searchImages.at(-1).request, {
    query: 'cat',
    image: { kind: 'url', url: 'https://example.test/narrow.png' },
    maxResults: 10,
  })

  await rejectsArgs(tool, { type: 'web', image: { source: 'https://example.test/a.png' } }, agent, /type must be "image" or omitted when image is set/)
  await rejectsArgs(tool, { image: { source: 'https://example.test/a.png' }, queries: ['a', 'b'] }, agent, /at most 1 query when image is set/)
  await rejectsArgs(tool, { image: { source: '   ' } }, agent, /image\.source must be an http\(s\) URL/)
  await rejectsArgs(tool, { image: { source: 'https://user:pass@example.test/a.png' } }, agent, /image\.source must be an http\(s\) URL/)
  await rejectsArgs(tool, { image: { source: 'http://[bad' } }, agent, /image\.source must be an http\(s\) URL/)
  await rejectsArgs(tool, { image: {} }, agent, /image\.source must be an http\(s\) URL/)
  await rejectsArgs(tool, { image: 'not-an-object' }, agent, /image must be an object with a source/)
  await rejectsArgs(tool, { image: { source: 'https://example.test/a.png', region: { x_min: 0.9, x_max: 0.1 } } }, agent, /image\.region bounds must be between 0 and 1/)
  await rejectsArgs(tool, { image: { source: 'https://example.test/a.png', region: { x_min: '0.5' } } }, agent, /image\.region bounds must be between 0 and 1/)
  await rejectsArgs(tool, { image: { source: 'https://example.test/a.png', region: { y_min: 1.1 } } }, agent, /image\.region bounds must be between 0 and 1/)
  await rejectsArgs(tool, { type: 'image' }, agent, /queries must contain at least one query unless image is set/)
  await rejectsArgs(tool, { type: 'image', queries: [] }, agent, /queries must contain at least one query unless image is set/)
  await rejectsArgs(tool, { type: 'bogus', query: 'x' }, agent, /type must be "web" or "image"/)
  assert.equal(calls.searchImages.length, 4)

  await assert.rejects(
    () => tool.execute({ image: { source: 'https://unreachable.test/a.png' } }, { agent, signal: undefined }),
    (error) => {
      assert.equal(error.code, 'WEB_SEARCH_IMAGE_UNREACHABLE')
      assert.match(error.message, /Pass an image in this conversation as image\.source instead\./)
      assert.match(error.message, /omit image and set type to "image"/)
      assert.ok(error.cause !== undefined)
      return true
    },
  )
})

test('conversation image source resolves ids/read-only paths and sends image bytes with region', async () => {
  const REF = { attachmentId: 'sha256:abc123', mediaType: 'image/png', bytes: 4, width: 2, height: 2 }
  const OTHER_REF = { attachmentId: 'sha256:def456', mediaType: 'image/jpeg', bytes: 3, width: 1, height: 1 }
  const DATA = Uint8Array.from([1, 2, 3, 4])
  const readCalls = []
  const attachments = {
    imageHostPath(ref) { return ref === REF ? '/host/store/abc.png' : undefined },
    async readImage(ref, signal) {
      readCalls.push({ ref, signal })
      return { ref, data: DATA }
    },
  }
  const fs = {
    processPathFromHostPath(path) { return path === '/host/store/abc.png' ? '/ro/abc.png' : undefined },
  }
  const derivedMessages = [
    { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', attachment: REF }] },
    { role: 'assistant', content: [{ type: 'image', attachment: OTHER_REF }] },
  ]
  const { tools, calls, agent } = createHarness({
    searchImages: async () => ({
      sources: [{ url: 'https://source.test/page', title: 'Found', image: { url: 'https://img.test/found.jpg' } }],
      truncated: false,
    }),
    attachments,
    fs,
    derivedMessages,
  })
  const tool = tools.get('web_search')
  const controller = new AbortController()

  for (const source of ['sha256:abc123', 'abc123', '/ro/abc.png']) {
    await tool.execute({ image: { source } }, { agent, signal: controller.signal })
    assert.deepEqual(calls.searchImages.at(-1).request, {
      image: { kind: 'bytes', data: DATA },
      maxResults: 10,
    })
  }
  assert.equal(readCalls.length, 3)
  assert.ok(readCalls.every((call) => call.ref === REF))
  assert.equal(readCalls[0].signal, controller.signal)

  await tool.execute({
    type: 'image',
    queries: ['matching'],
    image: { source: 'abc123', region: { y_min: 0.5 } },
  }, { agent, signal: undefined })
  assert.deepEqual(calls.searchImages.at(-1).request, {
    query: 'matching',
    image: { kind: 'bytes', data: DATA, region: { xMin: 0, yMin: 0.5, xMax: 1, yMax: 1 } },
    maxResults: 10,
  })

  // Without the optional fs service, ids still resolve but the read-only path cannot.
  const withoutFs = createHarness({
    searchImages: async () => ({ sources: [] }),
    attachments,
    derivedMessages,
  })
  await withoutFs.tools.get('web_search').execute({ image: { source: 'sha256:abc123' } }, { agent: withoutFs.agent, signal: undefined })
  await rejectsArgs(withoutFs.tools.get('web_search'), { image: { source: '/ro/abc.png' } }, withoutFs.agent, /neither an http\(s\) URL nor an image in this conversation/)

  // No attachment service: host-compatible context error, and plain file paths are not read from disk.
  const noAttachments = createHarness({ searchImages: async () => ({ sources: [] }), derivedMessages })
  await assert.rejects(
    () => noAttachments.tools.get('web_search').execute({ image: { source: 'sha256:abc123' } }, { agent: noAttachments.agent, signal: undefined }),
    (error) => {
      assert.equal(error.name, 'ToolContextUnavailableError')
      assert.equal(error.code, 'TOOL_CONTEXT_UNAVAILABLE')
      assert.match(error.message, /no attachment service is mounted/)
      return true
    },
  )
  await assert.rejects(
    () => noAttachments.tools.get('web_search').execute({ image: { source: '/tmp/photo.png' } }, { agent: noAttachments.agent, signal: undefined }),
    (error) => error.code === 'TOOL_CONTEXT_UNAVAILABLE' && /no attachment service is mounted/.test(error.message),
  )

  // A conversation image that does not match any current message is rejected.
  const missing = createHarness({
    searchImages: async () => ({ sources: [] }),
    attachments,
    fs,
    derivedMessages: [{ role: 'user', content: [{ type: 'image', attachment: OTHER_REF }] }],
  })
  await rejectsArgs(missing.tools.get('web_search'), { image: { source: 'sha256:abc123' } }, missing.agent, /neither an http\(s\) URL nor an image in this conversation/)

  // Oversized conversation images are rejected before reading.
  const HUGE = { ...REF, attachmentId: 'sha256:huge', bytes: 32 * 1024 * 1024 + 1 }
  let read = false
  const huge = createHarness({
    searchImages: async () => ({ sources: [] }),
    attachments: {
      imageHostPath() { return undefined },
      async readImage() { read = true; return { ref: HUGE, data: DATA } },
    },
    derivedMessages: [{ role: 'user', content: [{ type: 'image', attachment: HUGE }] }],
  })
  await rejectsArgs(huge.tools.get('web_search'), { image: { source: 'sha256:huge' } }, huge.agent, /exceeds the 33554432-byte query image limit/)
  assert.equal(read, false)
})

test('older hosts without searchImages keep query/queries + legacy llmProvider and fail image requests gracefully', async () => {
  const { tools, calls, agent } = createHarness({
    search: async (request) => ({ content: `answer ${request.query}`, sources: [] }),
  })
  const tool = tools.get('web_search')
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['queries', 'query'])
  assert.match(tool.description, /current information/)
  assert.equal(/images/.test(tool.description), false)

  const single = await tool.execute({ query: 'dsh' }, { agent, signal: undefined })
  assert.match(single, /answer dsh/)
  assert.deepEqual(calls.search[0].request, { query: 'dsh', maxResults: 10, llmProvider: PROVIDER })
  assert.deepEqual(Object.keys(calls.search[0].request).sort(), ['llmProvider', 'maxResults', 'query'])

  const typedWeb = await tool.execute({ query: 'web', type: 'web' }, { agent, signal: undefined })
  assert.match(typedWeb, /answer web/)
  assert.deepEqual(calls.search[1].request, { query: 'web', maxResults: 10, llmProvider: PROVIDER })

  const before = calls.search.length
  for (const args of [
    { type: 'image', queries: ['cat'] },
    { query: 'cat', type: 'image' },
    { image: { source: 'https://example.test/cat.png' } },
    { type: 'image', image: { source: 'https://example.test/cat.png' } },
  ]) {
    await assert.rejects(
      () => tool.execute(args, { agent, signal: undefined }),
      (error) => {
        assert.equal(error.name, 'WebError')
        assert.equal(error.code, 'WEB_IMAGE_SEARCH_UNSUPPORTED')
        assert.match(error.message, /image search is unavailable/)
        assert.match(error.message, /does not support web\.searchImages/)
        return true
      },
    )
  }
  assert.equal(calls.search.length, before)
})

test('alpha hosts keep web search requests unchanged and pass the legacy llmProvider field harmlessly', async () => {
  const { tools, calls, agent } = createHarness({
    search: async (request) => ({
      content: `answer ${request.query}`,
      sources: [{ url: `https://${request.query}.test/a`, title: request.query, summary: 's' }],
    }),
    searchImages: async () => ({ sources: [] }),
  })
  const tool = tools.get('web_search')
  const out = await tool.execute({ queries: ['alpha', 'beta'] }, { agent, signal: undefined })
  assert.equal(calls.searchImages.length, 0)
  assert.deepEqual(calls.search.map((call) => call.request), [
    { query: 'alpha', maxResults: 10, llmProvider: PROVIDER },
    { query: 'beta', maxResults: 10, llmProvider: PROVIDER },
  ])
  assert.match(out, /### alpha/)
  assert.match(out, /### beta/)
  assert.match(out, /Cite the relevant URLs above as markdown links in your answer\./)
  assert.equal(out.includes('Show relevant images'), false)

  // Image mode still honors provider readiness and abort before calling searchImages.
  const denied = createHarness({
    searchReady: async () => false,
    searchImages: async () => { throw new Error('must not run when not ready') },
  })
  await assert.rejects(
    () => denied.tools.get('web_search').execute({ type: 'image', query: 'cat' }, { agent: denied.agent, signal: undefined }),
    /unavailable/i,
  )
  const aborted = new AbortController()
  aborted.abort(new Error('cancelled'))
  await assert.rejects(
    () => denied.tools.get('web_search').execute({ image: { source: 'https://example.test/a.png' } }, { agent: denied.agent, signal: aborted.signal }),
    /cancelled/,
  )
})

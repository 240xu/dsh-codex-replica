import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerTools } from '../src/tools.js'
import { buildResponsesRequest } from '../src/responses-transport.js'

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

test('web_search image.source URL applies the web_fetch private/loopback gate before forwarding', async () => {
  const { tools, calls, agent } = createHarness({
    search: async () => { throw new Error('web.search must not run for image search') },
    searchImages: async () => ({ sources: [], truncated: false }),
  })
  const tool = tools.get('web_search')

  const privateTargets = [
    'http://127.0.0.1:3080/api',
    'http://localhost:3080/api',
    'http://localhost./api',
    'http://127.0.0.1./api',
    'http://foo.localhost/api',
    'http://[::1]:3080/api',
    'http://169.254.169.254/latest/meta-data/a.png',
    'http://10.0.0.5/internal.png',
    'http://172.16.0.1/a.png',
    'http://192.168.1.1/a.png',
    'http://[fe80::1]/a.png',
    'http://[fc00::1]/a.png',
    'http://[::ffff:127.0.0.1]/a.png',
    'http://metadata.google.internal/computeMetadata/a.png',
    'http://metadata.google.internal./a.png',
    'http://printer.local/a.png',
    'http://printer.local./a.png',
    'http://0x7f000001/a.png',
    'http://2130706433/a.png',
    'http://instance-data/a.png',
  ]
  for (const source of privateTargets) {
    await rejectsArgs(
      tool,
      { image: { source } },
      agent,
      /image\.source: url must not target a private, loopback, link-local, or metadata address/,
    )
  }
  for (const source of [
    'https://user:pass@example.test/a.png',
    'https://user@example.test/a.png',
  ]) {
    await rejectsArgs(tool, { image: { source } }, agent, /image\.source must be an http\(s\) URL/)
  }
  await rejectsArgs(
    tool,
    { image: { source: `https://example.test/${'a'.repeat(2100)}` } },
    agent,
    /image\.source: url exceeds the maximum length of 2048/,
  )
  assert.equal(calls.searchImages.length, 0)

  const publicSources = [
    'https://example.test/query.png',
    'http://example.test/plain.jpg',
    'https://8.8.8.8/dns-image.png',
    'https://example.test:8443/path?q=1',
  ]
  for (const source of publicSources) {
    await tool.execute({ image: { source: ` ${source} ` } }, { agent, signal: undefined })
  }
  assert.equal(calls.searchImages.length, publicSources.length)
  assert.deepEqual(
    calls.searchImages.map(({ request }) => request.image),
    publicSources.map((url) => ({ kind: 'url', url })),
  )
})

function wrapperImageLabels(request) {
  const labels = []
  for (const item of request.input ?? []) {
    for (const part of item?.content ?? []) {
      if (typeof part?.text !== 'string') continue
      const match = part.text.match(/^<image name=\[Image #(\d+)\] path="([\s\S]*?)">$/)
      if (match !== null) labels.push({ index: Number(match[1]), label: match[2] })
    }
  }
  return labels
}

function emittedImageLabel(ref, resolveImagePath, resolveImageLabel) {
  const request = buildResponsesRequest({
    model: 'gpt-5.5',
    messages: [{
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'look' }, { type: 'image', attachment: ref }],
    }],
  }, {}, () => 'data:image/png;base64,AAAA', resolveImagePath, resolveImageLabel)
  const [wrapper] = wrapperImageLabels(request)
  assert.ok(wrapper, 'responses-transport must emit an <image> wrapper')
  assert.equal(wrapper.index, 1)
  return wrapper.label
}

test('conversation image source accepts the exact Codex wrapper labels: name, codexClientPath, and imageHostPath', async () => {
  const DATA = Uint8Array.from([9, 8, 7, 6])
  const REF_CX = {
    attachmentId: 'sha256:cx1',
    mediaType: 'image/png',
    bytes: 4,
    width: 2,
    height: 2,
    name: 'photo.png',
    codexClientPath: '/uploads/raw/photo.png',
  }
  const REF_NAME = {
    attachmentId: 'sha256:nm2',
    mediaType: 'image/jpeg',
    bytes: 4,
    width: 2,
    height: 2,
    name: 'named-only.jpg',
  }
  const REF_HOST = {
    attachmentId: 'sha256:ht3',
    mediaType: 'image/webp',
    bytes: 4,
    width: 2,
    height: 2,
  }
  const hostPaths = new Map([
    [REF_CX, '/host/store/cx.png'],
    [REF_NAME, '/host/store/nm.jpg'],
    [REF_HOST, '/host/store/ht.webp'],
  ])
  const readonlyPaths = new Map([
    [REF_CX, '/ro/cx.png'],
    [REF_NAME, '/ro/nm.jpg'],
    [REF_HOST, '/ro/ht.webp'],
  ])
  const readCalls = []
  const attachments = {
    imageHostPath(ref) { return hostPaths.get(ref) },
    async readImage(ref, signal) {
      readCalls.push({ ref, signal })
      return { ref, data: DATA }
    },
  }
  const fs = {
    processPathFromHostPath(path) {
      for (const [ref, hostPath] of hostPaths) {
        if (hostPath === path) return readonlyPaths.get(ref)
      }
      return undefined
    },
  }
  const derivedMessages = [{
    role: 'user',
    content: [
      { type: 'text', text: 'look' },
      { type: 'image', attachment: REF_CX },
      { type: 'image', attachment: REF_NAME },
      { type: 'image', attachment: REF_HOST },
    ],
  }]
  const { tools, calls, agent } = createHarness({
    searchImages: async () => ({
      sources: [{ url: 'https://source.test/page', title: 'Found', image: { url: 'https://img.test/found.jpg' } }],
      truncated: false,
    }),
    attachments,
    fs,
    derivedMessages,
  })

  // Derive the exact model-visible path labels that the Codex transport emits
  // for a named/CLI upload, a display-name upload, and a host-path-only upload.
  const resolveImagePath = (attachment) => attachments.imageHostPath(attachment)
  const resolveImageLabel = (attachment) => attachment.codexClientPath
  const expected = new Map([
    [REF_CX, '/uploads/raw/photo.png'],
    [REF_NAME, 'named-only.jpg'],
    [REF_HOST, '/host/store/ht.webp'],
  ])
  const labels = new Map()
  for (const [ref, label] of expected) {
    const emitted = emittedImageLabel(ref, resolveImagePath, resolveImageLabel)
    assert.equal(emitted, label)
    labels.set(ref, emitted)
  }

  const tool = tools.get('web_search')
  const controller = new AbortController()
  for (const [ref, label] of labels) {
    await tool.execute({ image: { source: label } }, { agent, signal: controller.signal })
    assert.deepEqual(calls.searchImages.at(-1).request, {
      image: { kind: 'bytes', data: DATA },
      maxResults: 10,
    })
    assert.equal(readCalls.at(-1).ref, ref)
    assert.equal(readCalls.at(-1).signal, controller.signal)
  }

  // Existing id / sha256 id / normalized read-only path handles still work.
  for (const source of ['sha256:nm2', 'nm2', '/ro/nm.jpg']) {
    await tool.execute({ image: { source } }, { agent, signal: undefined })
    assert.equal(readCalls.at(-1).ref, REF_NAME)
  }

  // Labels that are not part of the current conversation are still rejected.
  const readsBefore = readCalls.length
  await rejectsArgs(
    tool,
    { image: { source: '/uploads/raw/other.png' } },
    agent,
    /neither an http\(s\) URL nor an image in this conversation/,
  )
  await rejectsArgs(
    tool,
    { image: { source: '/etc/passwd' } },
    agent,
    /neither an http\(s\) URL nor an image in this conversation/,
  )
  assert.equal(readCalls.length, readsBefore)
})

test('image-only search content uses a defined heading and hasImages ignores image:null', async () => {
  const { tools, agent } = createHarness({
    search: async () => ({
      content: 'text answer',
      sources: [{ url: 'https://pages.test/a', title: 'A', image: null }],
    }),
    searchImages: async () => ({
      content: 'image answer',
      sources: [{ url: 'https://pages.test/null', title: 'Null image', image: null }],
      truncated: false,
    }),
  })
  const tool = tools.get('web_search')

  const byImage = await tool.execute({ image: { source: 'https://example.test/query.png' } }, { agent, signal: undefined })
  assert.match(byImage, /### Image search\n\nimage answer/)
  assert.equal(byImage.includes('### undefined'), false)
  assert.equal(byImage.includes('Show relevant images'), false)
  assert.match(byImage, /Cite the relevant URLs above as markdown links in your answer\./)

  const byText = await tool.execute({ query: 'cat', type: 'image' }, { agent, signal: undefined })
  assert.match(byText, /### cat\n\nimage answer/)
  assert.equal(byText.includes('### undefined'), false)

  const web = await tool.execute({ query: 'q' }, { agent, signal: undefined })
  assert.match(web, /### q\n\ntext answer/)
  assert.equal(web.includes('### undefined'), false)
  assert.match(web, /Cite the relevant URLs above as markdown links in your answer\./)
  assert.equal(web.includes('Show relevant images'), false)
  assert.equal(web.includes('Image:'), false)
})

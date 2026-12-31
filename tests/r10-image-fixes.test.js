import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { mkdtemp, mkdir, symlink, rm } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { apply } from '../src/provider-entry.js'
import {
  createImageGenerationTool,
  imageGenerationEligibleForAgent,
  runImageGeneration,
} from '../src/image-generation.js'
import {
  registerBridgeCatalogOptions,
  registerSubscriptionProviderConfig,
  setPresetTransportConfig,
  unregisterSubscriptionProviderConfig,
} from '../src/preset-config.js'
import { recallImageRecord, rememberImageOriginal } from '../src/image-originals.js'

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==',
  'base64',
)
const BMP_BYTES = Buffer.from([0x42, 0x4d, 0x36, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x36, 0x00, 0x00, 0x00])
const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

class TestAttachmentError extends Error {
  constructor(message, code) {
    super(message)
    this.code = code
  }
}

let providerCounter = 0
function enabledBindings() {
  providerCounter += 1
  return [{
    provider: `codex-replica-r10-${providerCounter}`,
    upstreamProvider: `upstream-r10-${providerCounter}`,
    auth: 'api-key',
    baseURL: 'https://example.invalid/v1',
    apiKeyEnv: 'R10_TEST_KEY',
  }]
}

function createStore({ maxImages = 20, mediaTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] } = {}) {
  const calls = []
  const imageLimits = Object.freeze({
    maxImageBytes: 50 * 1024 * 1024,
    maxImagesPerMessage: maxImages,
    maxMessageImageBytes: 200 * 1024 * 1024,
    imageLimits: undefined,
    mediaTypes,
  })
  const store = {
    imageLimits,
    calls,
    async saveImages(inputs) {
      calls.push(inputs.map((input) => input.mediaType))
      if (inputs.length > maxImages) {
        throw new TestAttachmentError('too many images', 'TOO_MANY_IMAGES')
      }
      for (const input of inputs) {
        if (!imageLimits.mediaTypes.includes(input.mediaType)) {
          throw new TestAttachmentError('unsupported image type', 'UNSUPPORTED_IMAGE_TYPE')
        }
      }
      return inputs.map((input) => ({
        attachmentId: `sha256:${String(input.name ?? 'img').padEnd(64, '0').slice(0, 64)}`,
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 1,
        height: 1,
        ...(input.name === undefined ? {} : { name: input.name }),
      }))
    },
    async saveImage(input) {
      const [ref] = await store.saveImages([input])
      return ref
    },
    async admitPromptContent(content) {
      const stored = content.filter((part) => part?.type === 'image' && 'attachment' in part)
      const encoded = content.filter((part) => part?.type === 'image' && !('attachment' in part))
      if (stored.length + encoded.length > maxImages) {
        throw new TestAttachmentError('too many images', 'TOO_MANY_IMAGES')
      }
      const refs = encoded.length === 0
        ? []
        : await store.saveImages(encoded.map((part) => ({
          data: Buffer.from(part.data, 'base64'),
          mediaType: part.mediaType,
          ...(part.name === undefined ? {} : { name: part.name }),
        })))
      let next = 0
      return content.map((part) => {
        if (part?.type === 'image' && !('attachment' in part)) {
          return { type: 'image', attachment: refs[next++] }
        }
        return part
      })
    },
  }
  return store
}

function createUploads(store) {
  const calls = []
  const service = {
    async uploadImageStream(request) {
      if (!store.imageLimits.mediaTypes.includes(request.mediaType)) {
        throw new TestAttachmentError('unsupported image type', 'UNSUPPORTED_IMAGE_TYPE')
      }
      const chunks = []
      for await (const chunk of request.data) chunks.push(Buffer.from(chunk))
      const data = Buffer.concat(chunks)
      calls.push({ mediaType: request.mediaType, data, sessionId: request.sessionId })
      const refs = await store.saveImages([{
        data: new Uint8Array(data),
        mediaType: request.mediaType,
        ...(request.name === undefined ? {} : { name: request.name }),
      }])
      return { receiptId: 'receipt-1', image: refs[0] }
    },
  }
  return { service, calls }
}

function codexSession(id) {
  return { id, header: { id, agentPreset: 'codex' }, snapshotEvents: () => [] }
}

function standardSession(id) {
  return { id, header: { id, agentPreset: 'standard' }, snapshotEvents: () => [] }
}

function roster(...sessions) {
  const byId = new Map(sessions.map((session) => [session.id, session]))
  const agents = sessions.map((session) => ({ id: session.id, session }))
  return {
    agents: {
      get(id) { return agents.find((agent) => agent.id === id) },
      list() { return agents },
    },
    sessions: {
      get(id) { return byId.get(id) },
      list() { return [...byId.values()] },
    },
  }
}

function applyBridge({ store, uploads, sessions, agents, bindings = enabledBindings(), extraConfig = {} } = {}) {
  const cleanups = []
  const services = new Map()
  if (agents !== undefined) services.set('agents', agents)
  if (sessions !== undefined) services.set('sessions', sessions)
  const ctx = {
    llm: { registerAdapter() { return () => {} } },
    effect(callback) {
      const cleanup = callback()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    inject(names, callback) {
      if (names.includes('attachments') && store !== undefined) {
        callback({
          attachments: store,
          effect(fn) {
            const cleanup = fn()
            if (typeof cleanup === 'function') cleanups.push(cleanup)
          },
        })
      }
      if (names.includes('fileUploads') && uploads !== undefined) {
        callback({
          fileUploads: uploads,
          effect(fn) {
            const cleanup = fn()
            if (typeof cleanup === 'function') cleanups.push(cleanup)
          },
        })
      }
    },
    get(name) {
      return services.get(name)
    },
  }
  apply(ctx, { ...extraConfig, bindings })
  return () => {
    while (cleanups.length > 0) cleanups.pop()()
  }
}

test('provider bridge installs no attachment/file-upload wrappers without an enabled binding', () => {
  for (const bindings of [[], [{
    provider: 'disabled-r10',
    upstreamProvider: 'upstream-r10',
    auth: 'api-key',
    baseURL: 'https://example.invalid/v1',
    apiKeyEnv: 'R10_TEST_KEY',
    enabled: false,
  }]]) {
    const store = createStore()
    const { service } = createUploads(store)
    const originalSaveImages = store.saveImages
    const originalSaveImage = store.saveImage
    const originalAdmit = store.admitPromptContent
    const originalUpload = service.uploadImageStream
    const dispose = applyBridge({ store, uploads: service, bindings })
    try {
      assert.equal(store.saveImages, originalSaveImages)
      assert.equal(store.saveImage, originalSaveImage)
      assert.equal(store.admitPromptContent, originalAdmit)
      assert.equal(service.uploadImageStream, originalUpload)
    } finally {
      dispose()
    }
  }
})

test('non-Codex sessions keep host image limits and upload MIME rejection with an enabled binding', async () => {
  const store = createStore({ maxImages: 20 })
  const { service, calls } = createUploads(store)
  const { agents, sessions } = roster(standardSession('s-std'))
  const dispose = applyBridge({ store, uploads: service, agents, sessions })
  try {
    await assert.rejects(
      () => service.uploadImageStream({
        sessionId: 's-std',
        data: Readable.from([BMP_BYTES]),
        mediaType: 'image/bmp',
        name: 'bitmap.bmp',
      }),
      (error) => error?.code === 'UNSUPPORTED_IMAGE_TYPE',
    )
    assert.equal(calls.length, 0)
    const inputs = Array.from({ length: 21 }, (_, index) => ({
      data: PNG_BYTES,
      mediaType: 'image/png',
      name: `image-${index + 1}.png`,
    }))
    await assert.rejects(
      () => store.saveImages(inputs),
      (error) => error?.code === 'TOO_MANY_IMAGES',
    )
    const storedRefs = Array.from({ length: 21 }, (_, index) => ({
      attachmentId: `sha256:${String(index).padStart(64, '0')}`,
      mediaType: 'image/png',
      bytes: PNG_BYTES.byteLength,
      width: 1,
      height: 1,
    }))
    const content = storedRefs.map((ref) => ({ type: 'image', attachment: ref, encodedBytes: PNG_BYTES.byteLength }))
    await assert.rejects(
      () => store.admitPromptContent(content),
      (error) => error?.code === 'TOO_MANY_IMAGES',
    )
    assert.equal(calls.length, 0)
    const refs = await store.saveImages([{ data: PNG_BYTES, mediaType: 'image/png', name: '/raw/pic.png' }])
    assert.equal(refs[0].codexClientPath, undefined)
    assert.equal(refs[0].codexImageKey, undefined)
  } finally {
    dispose()
  }
})

test('Codex preset sessions keep wrapper chunking, sniffing, and raw-path metadata', async () => {
  const store = createStore({ maxImages: 20 })
  const { service, calls } = createUploads(store)
  const { agents, sessions } = roster(codexSession('s-codex'))
  const dispose = applyBridge({ store, uploads: service, agents, sessions })
  try {
    const refs = await store.saveImages(Array.from({ length: 21 }, (_, index) => ({
      data: PNG_BYTES,
      mediaType: 'image/png',
      name: `image-${index + 1}.png`,
    })))
    assert.equal(refs.length, 21)
    assert.deepEqual(store.calls.map((call) => call.length), [20, 1])
    assert.equal(recallImageRecord(refs[20]).name, 'image-21.png')
    const result = await service.uploadImageStream({
      sessionId: 's-codex',
      data: Readable.from([PNG_BYTES]),
      mediaType: 'image/bmp',
      name: '/tmp/uploaded.png',
    })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].mediaType, 'image/png')
    assert.equal(result.image.mediaType, 'image/png')
    assert.equal(result.image.codexClientPath, '/tmp/uploaded.png')
    assert.match(result.image.codexImageKey, /^sha256:[0-9a-f]{64}$/)
  } finally {
    dispose()
  }
})

test('mixed presets keep host limits on unattributed attachment calls while Codex uploads stay scoped', async () => {
  const store = createStore({ maxImages: 20 })
  const { service } = createUploads(store)
  const { agents, sessions } = roster(codexSession('s-codex-mixed'), standardSession('s-std-mixed'))
  const dispose = applyBridge({ store, uploads: service, agents, sessions })
  try {
    await assert.rejects(
      () => store.saveImages(Array.from({ length: 21 }, () => ({ data: PNG_BYTES, mediaType: 'image/png' }))),
      (error) => error?.code === 'TOO_MANY_IMAGES',
    )
    const codexRef = await service.uploadImageStream({
      sessionId: 's-codex-mixed',
      data: Readable.from([PNG_BYTES]),
      mediaType: 'image/png',
      name: 'codex.png',
    })
    assert.equal(codexRef.image.codexClientPath, 'codex.png')
    await assert.rejects(
      () => service.uploadImageStream({
        sessionId: 's-std-mixed',
        data: Readable.from([BMP_BYTES]),
        mediaType: 'image/bmp',
        name: 'std.bmp',
      }),
      (error) => error?.code === 'UNSUPPORTED_IMAGE_TYPE',
    )
  } finally {
    dispose()
  }
})

test('enabled provider bridge restores attachment and upload methods on disposal', () => {
  const store = createStore()
  const { service } = createUploads(store)
  const originalSaveImages = store.saveImages
  const originalSaveImage = store.saveImage
  const originalAdmit = store.admitPromptContent
  const originalUpload = service.uploadImageStream
  const dispose = applyBridge({ store, uploads: service })
  assert.notEqual(store.saveImages, originalSaveImages)
  assert.notEqual(service.uploadImageStream, originalUpload)
  dispose()
  assert.equal(store.saveImages, originalSaveImages)
  assert.equal(store.saveImage, originalSaveImage)
  assert.equal(store.admitPromptContent, originalAdmit)
  assert.equal(service.uploadImageStream, originalUpload)
})

function historyTool(captured, attachments) {
  return createImageGenerationTool({ get: (name) => name === 'attachments' ? attachments : undefined }, {}, {
    resolveProxyPlan: async () => ({
      candidates: [new URL('http://127.0.0.1:1')],
      proxy: new URL('http://127.0.0.1:1'),
    }),
    resolveAuth: async () => ({ access: 'x', accountId: 'y' }),
    resolveProxy: () => new URL('http://127.0.0.1:1'),
    runImageGeneration: async (args, deps) => {
      captured.images = await deps.historyImages(args.num_last_images_to_include, deps.signal)
      return { value: { image_url: 'data:image/png;base64,AAAA' } }
    },
  })
}

function imageAgent(id, session) {
  return {
    id,
    session,
    model: { current: () => ({ provider: 'codex-replica-r10-hist', model: 'gpt-5.5' }) },
  }
}

test('image history derives active messages from deriveMessages and ignores compacted images', async () => {
  registerSubscriptionProviderConfig('codex-replica-r10-hist', { auth: 'subscription' })
  try {
    const captured = {}
    const tool = historyTool(captured)
    const stale = {
      seq: 1,
      type: 'user/message',
      data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'image', dataUrl: 'data:image/png;base64,T0xE' }] },
      surfaceOp: 'append',
    }
    const agent = imageAgent('hist-derive', {
      id: 'hist-derive',
      header: { cwd: '/tmp' },
      snapshotEvents: () => [stale],
      deriveMessages: () => [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'summary' }] }],
    })
    await tool.execute({ prompt: 'edit', num_last_images_to_include: 1 }, { agent, callId: 'c1' })
    assert.deepEqual(captured.images, [])
  } finally {
    unregisterSubscriptionProviderConfig('codex-replica-r10-hist')
  }
})

test('image history falls back to folding snapshot surface replacements when deriveMessages is absent', async () => {
  registerSubscriptionProviderConfig('codex-replica-r10-hist', { auth: 'subscription' })
  try {
    const captured = {}
    const tool = historyTool(captured)
    const events = [
      { seq: 1, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'old' }, { type: 'image', dataUrl: 'data:image/png;base64,T0xE' }] }, surfaceOp: 'append' },
      { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'summary' }] }, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 } },
      { seq: 3, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'new' }] }, surfaceOp: 'append' },
    ]
    const agent = imageAgent('hist-fold', {
      id: 'hist-fold',
      header: { cwd: '/tmp' },
      snapshotEvents: () => events,
    })
    await tool.execute({ prompt: 'edit', num_last_images_to_include: 1 }, { agent, callId: 'c1' })
    assert.deepEqual(captured.images, [])
  } finally {
    unregisterSubscriptionProviderConfig('codex-replica-r10-hist')
  }
})

test('image history skips offloaded image blocks and uses sidecar original data/mediaType first', async () => {
  registerSubscriptionProviderConfig('codex-replica-r10-hist', { auth: 'subscription' })
  try {
    const captured = {}
    const ref = {
      attachmentId: `sha256:${'1'.repeat(64)}`,
      codexImageKey: `sha256:${'2'.repeat(64)}`,
      codexClientPath: '/tmp/original.webp',
      mediaType: 'image/png',
      width: 1,
      height: 1,
      bytes: 4,
      name: 'original.webp',
    }
    const originalBytes = Buffer.from('SIDECAR-ORIGINAL-WEBP')
    rememberImageOriginal(ref, originalBytes, 'image/webp', { name: '/tmp/original.webp' })
    let reads = 0
    const attachments = {
      async readImage() {
        reads += 1
        return { data: new Uint8Array(Buffer.from('HOST-NORMALIZED')), ref: { mediaType: 'image/png' } }
      },
    }
    const messages = [{
      role: 'user',
      source: { kind: 'user' },
      content: [
        { type: 'image', attachment: { attachmentId: 'offloaded', mediaType: 'image/png' }, offloaded: true },
        { type: 'image', attachment: ref },
      ],
    }]
    const agent = imageAgent('hist-sidecar', {
      id: 'hist-sidecar',
      header: { cwd: '/tmp' },
      snapshotEvents: () => [{
        seq: 1,
        type: 'user/message',
        data: messages[0],
        surfaceOp: 'append',
      }],
      deriveMessages: () => messages,
    })
    const tool = historyTool(captured, attachments)
    await tool.execute({ prompt: 'edit', num_last_images_to_include: 2 }, { agent, callId: 'c1' })
    assert.equal(captured.images.length, 1)
    assert.match(captured.images[0], /^data:image\/webp;base64,/)
    const decoded = Buffer.from(captured.images[0].split(',')[1], 'base64')
    assert.equal(decoded.compare(originalBytes), 0)
    assert.equal(reads, 0)
  } finally {
    unregisterSubscriptionProviderConfig('codex-replica-r10-hist')
  }
})

test('imagegen admission uses the registered binding catalog', () => {
  setPresetTransportConfig({})
  registerSubscriptionProviderConfig('codex-replica-r10-elig', { auth: 'subscription' })
  const catalog = { models: [{ slug: 'gpt-5.5', input_modalities: ['text'] }] }
  const disposeCatalog = registerBridgeCatalogOptions('codex-replica-r10-elig', { modelCatalogJson: catalog })
  try {
    const agent = {
      id: 'elig-binding',
      session: { id: 'elig-binding' },
      model: { current: () => ({ provider: 'codex-replica-r10-elig', model: 'gpt-5.5' }) },
    }
    assert.equal(imageGenerationEligibleForAgent({ agent, config: {} }), false)
    disposeCatalog()
    assert.equal(imageGenerationEligibleForAgent({ agent, config: {} }), true)
  } finally {
    disposeCatalog()
    unregisterSubscriptionProviderConfig('codex-replica-r10-elig')
  }
})

test('imagegen admission evaluates review turns with the review model profile', () => {
  setPresetTransportConfig({})
  registerSubscriptionProviderConfig('codex-replica-r10-elig', { auth: 'subscription' })
  try {
    const catalog = {
      models: [
        { slug: 'gpt-5.5', input_modalities: ['text', 'image'] },
        { slug: 'review-text', input_modalities: ['text'] },
      ],
    }
    const baseAgent = {
      id: 'elig-review',
      session: { id: 'elig-review' },
      model: { current: () => ({ provider: 'codex-replica-r10-elig', model: 'gpt-5.5' }) },
    }
    const config = { modelCatalogJson: catalog, reviewModel: 'review-text' }
    const reviewAgent = {
      ...baseAgent,
      session: {
        id: 'elig-review',
        deriveMessages: () => [{
          role: 'user',
          source: { kind: 'codex-review' },
          content: [{ type: 'text', text: 'review this' }],
        }],
      },
    }
    const normalAgent = {
      ...baseAgent,
      session: {
        id: 'elig-review',
        deriveMessages: () => [{
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'draw' }],
        }],
      },
    }
    assert.equal(imageGenerationEligibleForAgent({ agent: reviewAgent, config }), false)
    assert.equal(imageGenerationEligibleForAgent({ agent: normalAgent, config }), true)
    assert.equal(imageGenerationEligibleForAgent({ agent: baseAgent, config }), false)
  } finally {
    unregisterSubscriptionProviderConfig('codex-replica-r10-elig')
  }
})

test('imagegen admission hides the tool for explicit and cached Free-plan accounts', async () => {
  setPresetTransportConfig({})
  registerSubscriptionProviderConfig('codex-replica-r10-elig', { auth: 'subscription' })
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')
  const tokenFor = (plan) => `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ exp: Math.floor(Date.now() / 1000) + 3600, 'https://api.openai.com/auth': { chatgpt_plan_type: plan } })}.sig`
  try {
    const explicitAgent = {
      id: 'elig-free-explicit',
      session: { id: 'elig-free-explicit' },
      model: { current: () => ({ provider: 'codex-replica-r10-elig', model: 'gpt-5.5' }) },
    }
    assert.equal(imageGenerationEligibleForAgent({ agent: explicitAgent, config: { planType: 'free' } }), false)

    const cachedAgent = {
      id: 'elig-free-cached',
      session: { id: 'elig-free-cached' },
      model: { current: () => ({ provider: 'codex-replica-r10-elig', model: 'gpt-5.5' }) },
    }
    const tool = createImageGenerationTool({ get: () => undefined }, {}, {
      resolveProxyPlan: async () => ({
        candidates: [new URL('http://127.0.0.1:1')],
        proxy: new URL('http://127.0.0.1:1'),
      }),
      resolveAuth: async () => ({ access: tokenFor('free'), accountId: 'acct' }),
      resolveProxy: () => new URL('http://127.0.0.1:1'),
      runImageGeneration: async () => { throw new Error('must not run') },
    })
    await assert.rejects(() => tool.execute({ prompt: 'paint' }, { agent: cachedAgent, callId: 'c1' }), /paid ChatGPT plan/)
    assert.equal(imageGenerationEligibleForAgent({ agent: cachedAgent, config: {} }), false)

    const mod = await import('../src/image-generation.js')
    assert.equal(typeof mod.refreshImageGenerationAccountPlan, 'function')
    const refreshedFree = {
      id: 'elig-free-refresh',
      session: { id: 'elig-free-refresh' },
      model: { current: () => ({ provider: 'codex-replica-r10-elig', model: 'gpt-5.5' }) },
    }
    const refreshedPaid = {
      id: 'elig-paid-refresh',
      session: { id: 'elig-paid-refresh' },
      model: { current: () => ({ provider: 'codex-replica-r10-elig', model: 'gpt-5.5' }) },
    }
    const vault = (plan) => ({
      async readRecord() {
        return {
          kind: 'grant',
          payload: {
            version: 1,
            activeId: 'acct',
            legacyAccountId: 'acct',
            accounts: [{ id: 'acct', label: 'Account', credential: { access: tokenFor(plan), refresh: 'r', expires: Date.now() + 3600_000 } }],
          },
        }
      },
    })
    const credentials = { readRecord: vault('free').readRecord }
    assert.equal(await mod.refreshImageGenerationAccountPlan({ get: (name) => name === 'credentials' ? credentials : undefined }, refreshedFree, {}), 'free')
    assert.equal(imageGenerationEligibleForAgent({ agent: refreshedFree, config: {} }), false)
    const paidCredentials = { readRecord: vault('plus').readRecord }
    assert.equal(await mod.refreshImageGenerationAccountPlan({ get: (name) => name === 'credentials' ? paidCredentials : undefined }, refreshedPaid, {}), 'plus')
    assert.equal(imageGenerationEligibleForAgent({ agent: refreshedPaid, config: {} }), true)
  } finally {
    unregisterSubscriptionProviderConfig('codex-replica-r10-elig')
  }
})

function generationDeps(codexHome) {
  return {
    sessionId: 's1',
    callId: 'c1',
    codexHome,
    baseURL: 'https://chatgpt.com/backend-api',
    auth: { access: 'x', accountId: 'y' },
    proxy: new URL('http://127.0.0.1:27891'),
    signal: new AbortController().signal,
    fetchImpl: async () => new Response(JSON.stringify({ created: 1, data: [{ b64_json: TINY_PNG }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  }
}

test('generated_images saves through a symlinked codexHome root', async () => {
  const base = await mkdtemp(join(tmpdir(), 'r10-img-link-'))
  try {
    const real = join(base, 'real-codex')
    await mkdir(real)
    const link = join(base, 'link-codex')
    await symlink(real, link, 'dir')
    const result = await runImageGeneration({ prompt: 'x' }, generationDeps(link))
    assert.match(result.value.output_hint, /generated_images/)
    const artifact = join(real, 'generated_images', 's1', 'c1.png')
    assert.equal(existsSync(artifact), true)
    assert.equal(readFileSync(artifact).compare(Buffer.from(TINY_PNG, 'base64')), 0)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('generated_images creates nested missing codexHome directories recursively', async () => {
  const base = await mkdtemp(join(tmpdir(), 'r10-img-nested-'))
  try {
    const nested = join(base, 'a', 'b', 'codex')
    const result = await runImageGeneration({ prompt: 'x' }, generationDeps(nested))
    assert.match(result.value.output_hint, /generated_images/)
    assert.equal(existsSync(join(nested, 'generated_images', 's1', 'c1.png')), true)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('generated_images still rejects a symlinked generated_images directory', async () => {
  const base = await mkdtemp(join(tmpdir(), 'r10-img-symlink-'))
  try {
    const codexHome = join(base, 'codex')
    await mkdir(codexHome)
    const outside = join(base, 'outside')
    await mkdir(outside)
    await symlink(outside, join(codexHome, 'generated_images'), 'dir')
    const result = await runImageGeneration({ prompt: 'x' }, generationDeps(codexHome))
    assert.equal(result.value.output_hint, undefined)
    assert.equal(existsSync(join(outside, 's1', 'c1.png')), false)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

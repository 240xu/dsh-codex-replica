import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { apply } from '../src/provider-entry.js'
import { recallImageOriginal, recallImageRecord } from '../src/image-originals.js'

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==',
  'base64',
)
const CORRUPT_BYTES = Buffer.from('this is not an image')
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

class HostAttachmentError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'AttachmentError'
    this.code = code
  }
}

function sniffImageMediaType(bytes) {
  const data = Buffer.from(bytes)
  if (data.length >= 8
    && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
    && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a) return 'image/png'
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length >= 6) {
    const header = data.subarray(0, 6).toString('ascii')
    if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif'
  }
  if (data.length >= 12
    && data.subarray(0, 4).toString('ascii') === 'RIFF'
    && data.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return undefined
}

function leafName(value) {
  if (typeof value !== 'string') return undefined
  const leaf = value
    .slice(Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\')) + 1)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 255)
  return leaf === '' ? undefined : leaf
}

// Minimal model of Cordis' traceable service Proxy (same shape as r14).
function traceable(target) {
  const proxy = new Proxy(target, {
    get(object, prop, receiver) {
      if (prop === CORDIS_ORIGINAL) return object
      const value = Reflect.get(object, prop, receiver)
      if (typeof value !== 'function') return value
      return new Proxy(value, {
        apply(fn, thisArg, args) {
          return Reflect.apply(fn, thisArg === undefined ? proxy : thisArg, args)
        },
      })
    },
    set(object, prop, value) {
      return Reflect.set(object, prop, value)
    },
  })
  return proxy
}

// Mirrors the real host dsh-attachment + dsh-attachment-local admission
// semantics (0.3.0-rc.3, 0.4.0-rc.1/rc.2, 0.4.1-alpha.2):
// - saveImages: count/aggregate/declared media type batch precheck, then
//   per-image byte + sniff-vs-declared validation.
// - admitPromptContent: stored+encoded precheck only when stored refs exist,
//   canonical base64 decoding, then this.saveImages() for encoded parts.
function createHostStore({ maxImages = 20, maxBytes = 200 * 1024 * 1024 } = {}) {
  const limits = Object.freeze({
    maxImageBytes: 50 * 1024 * 1024,
    maxImagesPerMessage: maxImages,
    maxMessageImageBytes: maxBytes,
    maxImagePixels: 64_000_000,
    maxImageDimension: 65535,
    mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
  })
  const attempts = []
  const saved = []
  const refFor = (input) => {
    const bytes = Buffer.from(input.data)
    const name = leafName(input.name)
    return {
      attachmentId: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
      mediaType: input.mediaType,
      bytes: bytes.byteLength,
      width: 2,
      height: 2,
      ...(name === undefined ? {} : { name }),
    }
  }
  const validateBatch = (inputs) => {
    if (inputs.length > limits.maxImagesPerMessage) {
      throw new HostAttachmentError('Image batch exceeds the configured image-count limit.', 'TOO_MANY_IMAGES')
    }
    const bytes = inputs.reduce((sum, input) => sum + input.data.byteLength, 0)
    if (bytes > limits.maxMessageImageBytes) {
      throw new HostAttachmentError('Image batch exceeds the configured aggregate image-byte limit.', 'IMAGES_TOO_LARGE')
    }
    for (const input of inputs) {
      if (!limits.mediaTypes.includes(input.mediaType)) {
        throw new HostAttachmentError(`Image type ${input.mediaType} is not accepted by this deployment.`, 'UNSUPPORTED_IMAGE_TYPE')
      }
    }
  }
  const validateImage = async (input) => {
    const bytes = Buffer.from(input.data)
    if (bytes.byteLength === 0) throw new HostAttachmentError('Image is empty.', 'INVALID_IMAGE')
    if (bytes.byteLength > limits.maxImageBytes) {
      throw new HostAttachmentError('Image exceeds the configured byte limit.', 'IMAGE_TOO_LARGE')
    }
    const detected = sniffImageMediaType(bytes)
    if (detected === undefined) {
      throw new HostAttachmentError('Image bytes are not a recognized image.', 'INVALID_IMAGE')
    }
    if (detected !== input.mediaType) {
      throw new HostAttachmentError('Declared image type does not match its bytes.', 'IMAGE_TYPE_MISMATCH')
    }
  }
  const store = {
    imageLimits: limits,
    attempts,
    saved,
    validateImage,
    async saveImages(inputs) {
      attempts.push(inputs.map((input) => input.mediaType))
      validateBatch(inputs)
      for (const input of inputs) await validateImage(input)
      const refs = inputs.map(refFor)
      saved.push(...refs)
      return refs
    },
    async saveImage(input) {
      await validateImage(input)
      const ref = refFor(input)
      saved.push(ref)
      return ref
    },
    async admitPromptContent(content) {
      const encoded = content.filter((part) => part?.type === 'image' && !('attachment' in part))
      const stored = content.filter((part) => part?.type === 'image' && 'attachment' in part)
      if (stored.length > 0) {
        if (encoded.length + stored.length > limits.maxImagesPerMessage) {
          throw new HostAttachmentError('Image batch exceeds the configured image-count limit.', 'TOO_MANY_IMAGES')
        }
        const bytes = encoded.reduce((sum, part) => sum + Buffer.byteLength(String(part.data ?? ''), 'base64'), 0)
          + stored.reduce((sum, part) => sum + (Number.isFinite(part.encodedBytes) ? part.encodedBytes : 0), 0)
        if (bytes > limits.maxMessageImageBytes) {
          throw new HostAttachmentError('Image batch exceeds the configured aggregate image-byte limit.', 'IMAGES_TOO_LARGE')
        }
      }
      const inputs = encoded.map((part) => {
        const raw = String(part.data ?? '')
        const decoded = Buffer.from(raw, 'base64')
        if (raw.length === 0 || decoded.toString('base64') !== raw) {
          throw new HostAttachmentError('Image upload is not canonical base64.', 'INVALID_IMAGE_BASE64')
        }
        return {
          data: new Uint8Array(decoded),
          mediaType: part.mediaType,
          ...(part.name === undefined ? {} : { name: part.name }),
        }
      })
      const refs = inputs.length === 0 ? [] : await this.saveImages(inputs)
      let next = 0
      return content.map((part) => {
        if (part.type === 'text') return { type: 'text', text: part.text }
        if (part.type === 'file') return { type: 'file', attachment: part.attachment }
        if ('attachment' in part) return { type: 'image', attachment: part.attachment }
        return { type: 'image', attachment: refs[next++] }
      })
    },
    imageHostPath(ref) {
      return `/attachments/${ref.attachmentId}`
    },
  }
  return store
}

function makeSession(id, preset, mode = 'header') {
  if (mode === 'event') {
    return {
      id,
      header: { id },
      snapshotEvents: () => [{ type: 'agent-preset/selected', data: { agentPreset: preset } }],
    }
  }
  if (mode === 'none') {
    return { id, header: { id }, snapshotEvents: () => [] }
  }
  return {
    id,
    header: { id, ...(preset === undefined ? {} : { agentPreset: preset }) },
    snapshotEvents: () => [],
  }
}

function createRoster(sessions) {
  const byId = new Map(sessions.map((session) => [session.id, session]))
  const agentById = new Map(sessions.map((session) => [session.id, { id: session.id, session }]))
  let initiator
  const agentsService = {
    get(id) {
      return agentById.get(id)
    },
    list() {
      return [...agentById.values()]
    },
    currentInitiator() {
      return initiator
    },
  }
  const sessionsService = {
    get(id) {
      return byId.get(id)
    },
    list() {
      return [...byId.values()]
    },
  }
  return {
    agents: agentsService,
    sessions: sessionsService,
    setInitiator(agent) {
      initiator = agent
    },
    addSession(session) {
      byId.set(session.id, session)
      agentById.set(session.id, { id: session.id, session })
    },
  }
}

function createSessionController(store, hooks = {}) {
  return {
    async prompt(request, signal) {
      if (typeof hooks.beforeAdmit === 'function') await hooks.beforeAdmit(request, signal)
      const content = await store.admitPromptContent(request.content)
      return { accepted: true, content }
    },
  }
}

function createSubagents(store) {
  return {
    async prompt(request, signal) {
      signal?.throwIfAborted?.()
      const content = await store.admitPromptContent(request.content)
      return { accepted: true, content }
    },
  }
}

function installWrapper({ store, roster, sessionController, subagents }) {
  const rawStore = traceable(store)
  const cleanups = []
  const services = new Map()
  if (roster !== undefined) {
    services.set('agents', roster.agents)
    services.set('sessions', roster.sessions)
  }
  const injectable = new Map()
  injectable.set('attachments', rawStore)
  if (sessionController !== undefined) injectable.set('sessionController', sessionController)
  if (subagents !== undefined) injectable.set('subagents', subagents)
  const track = (fn) => {
    const cleanup = fn()
    if (typeof cleanup === 'function') cleanups.push(cleanup)
  }
  const ctx = {
    llm: {
      registerAdapter() {
        return () => {}
      },
    },
    effect: track,
    inject(names, callback) {
      if (!names.every((name) => injectable.has(name))) return
      const injected = { effect: track }
      for (const name of names) injected[name] = injectable.get(name)
      callback(injected)
    },
    get(name) {
      return services.get(name)
    },
  }
  apply(ctx, {
    bindings: [{
      provider: 'codex-replica-r15-img1-test',
      upstreamProvider: 'upstream-r15-img1-test',
      auth: 'api-key',
      baseURL: 'https://example.invalid/v1',
      apiKeyEnv: 'R15_IMG1_TEST_KEY',
    }],
  })
  return {
    store: rawStore,
    dispose() {
      while (cleanups.length > 0) cleanups.pop()()
    },
  }
}

const corruptPart = () => ({
  type: 'image',
  mediaType: 'image/png',
  data: CORRUPT_BYTES.toString('base64'),
  name: '/tmp/broken.png',
})
const manyParts = (count = 21) => Array.from({ length: count }, (_, index) => ({
  type: 'image',
  mediaType: 'image/png',
  data: PNG_BYTES.toString('base64'),
  name: `/raw/img-${index + 1}.png`,
}))
const validPart = (name = '/raw/one.png') => ({
  type: 'image',
  mediaType: 'image/png',
  data: PNG_BYTES.toString('base64'),
  name,
})
const mislabeledPart = () => ({
  type: 'image',
  mediaType: 'image/jpeg',
  data: PNG_BYTES.toString('base64'),
  name: '/raw/mislabeled.jpg',
})

function codexSummary(ref) {
  const record = recallImageRecord(ref)
  return {
    mediaType: ref?.mediaType,
    name: ref?.name ?? null,
    codexClientPath: ref?.codexClientPath ?? null,
    hasCodexKey: typeof ref?.codexImageKey === 'string',
    unprocessable: record?.unprocessable === true,
    recordName: record?.name ?? null,
  }
}

test('mixed codex+standard roster: Codex prompt admission keeps Codex image handling while standard keeps host limits', async () => {
  const store = createHostStore({ maxImages: 20 })
  const roster = createRoster([makeSession('c1', 'codex'), makeSession('s1', 'standard')])
  const sessionController = createSessionController(store)
  const env = installWrapper({ store, roster, sessionController })
  try {
    // Codex session through the real host session-controller prompt path.
    const corrupt = await sessionController.prompt({ sessionId: 'c1', content: [corruptPart()] })
    assert.deepEqual(codexSummary(corrupt.content[0].attachment), {
      mediaType: 'image/png',
      name: 'broken.png',
      codexClientPath: '/tmp/broken.png',
      hasCodexKey: true,
      unprocessable: true,
      recordName: '/tmp/broken.png',
    })

    const valid = await sessionController.prompt({ sessionId: 'c1', content: [validPart()] })
    const validRef = valid.content[0].attachment
    assert.equal(validRef.codexClientPath, '/raw/one.png')
    assert.match(validRef.codexImageKey, /^sha256:[0-9a-f]{64}$/)
    assert.equal(recallImageRecord(validRef).name, '/raw/one.png')
    assert.equal(recallImageOriginal(validRef).data.compare(PNG_BYTES), 0)

    const mislabeled = await sessionController.prompt({ sessionId: 'c1', content: [mislabeledPart()] })
    assert.equal(mislabeled.content[0].attachment.mediaType, 'image/png')
    assert.equal(mislabeled.content[0].attachment.codexClientPath, '/raw/mislabeled.jpg')

    store.attempts.length = 0
    const many = await sessionController.prompt({ sessionId: 'c1', content: manyParts() })
    assert.equal(many.content.length, 21)
    assert.equal(many.content.every((part) => typeof part.attachment.codexImageKey === 'string'), true)
    assert.deepEqual(store.attempts.map((attempt) => attempt.length), [20, 1])

    // Standard session in the same mixed roster keeps host admission limits.
    await assert.rejects(
      () => sessionController.prompt({ sessionId: 's1', content: [corruptPart()] }),
      (error) => error?.code === 'INVALID_IMAGE',
    )
    await assert.rejects(
      () => sessionController.prompt({ sessionId: 's1', content: [mislabeledPart()] }),
      (error) => error?.code === 'IMAGE_TYPE_MISMATCH',
    )
    await assert.rejects(
      () => sessionController.prompt({ sessionId: 's1', content: manyParts() }),
      (error) => error?.code === 'TOO_MANY_IMAGES',
    )
    const standardValid = await sessionController.prompt({ sessionId: 's1', content: [validPart()] })
    assert.equal(standardValid.content[0].attachment.codexClientPath, undefined)
    assert.equal(standardValid.content[0].attachment.codexImageKey, undefined)
  } finally {
    env.dispose()
  }
})

test('mixed codex+chat roster: Codex prompt keeps Codex admission while chat prompt keeps host limits', async () => {
  const store = createHostStore({ maxImages: 20 })
  const roster = createRoster([makeSession('c1', 'codex', 'event'), makeSession('s2', 'chat')])
  const sessionController = createSessionController(store)
  const env = installWrapper({ store, roster, sessionController })
  try {
    const corrupt = await sessionController.prompt({ sessionId: 'c1', content: [corruptPart()] })
    assert.equal(corrupt.content[0].attachment.codexClientPath, '/tmp/broken.png')
    assert.equal(recallImageRecord(corrupt.content[0].attachment).unprocessable, true)

    const valid = await sessionController.prompt({ sessionId: 'c1', content: [validPart()] })
    assert.equal(valid.content[0].attachment.codexClientPath, '/raw/one.png')
    assert.match(valid.content[0].attachment.codexImageKey, /^sha256:[0-9a-f]{64}$/)

    const mislabeled = await sessionController.prompt({ sessionId: 'c1', content: [mislabeledPart()] })
    assert.equal(mislabeled.content[0].attachment.mediaType, 'image/png')
    assert.equal(mislabeled.content[0].attachment.codexClientPath, '/raw/mislabeled.jpg')

    store.attempts.length = 0
    const many = await sessionController.prompt({ sessionId: 'c1', content: manyParts() })
    assert.equal(many.content.length, 21)
    assert.equal(many.content.every((part) => typeof part.attachment.codexImageKey === 'string'), true)
    assert.deepEqual(store.attempts.map((attempt) => attempt.length), [20, 1])

    await assert.rejects(
      () => sessionController.prompt({ sessionId: 's2', content: [corruptPart()] }),
      (error) => error?.code === 'INVALID_IMAGE',
    )
    await assert.rejects(
      () => sessionController.prompt({ sessionId: 's2', content: [mislabeledPart()] }),
      (error) => error?.code === 'IMAGE_TYPE_MISMATCH',
    )
    await assert.rejects(
      () => sessionController.prompt({ sessionId: 's2', content: manyParts() }),
      (error) => error?.code === 'TOO_MANY_IMAGES',
    )
    const chatValid = await sessionController.prompt({ sessionId: 's2', content: [validPart()] })
    assert.equal(chatValid.content[0].attachment.codexClientPath, undefined)
    assert.equal(chatValid.content[0].attachment.codexImageKey, undefined)
  } finally {
    env.dispose()
  }
})

test('mixed roster with a preset-less session: Codex prompt keeps Codex admission and preset-less keeps host limits', async () => {
  const store = createHostStore({ maxImages: 20 })
  const roster = createRoster([makeSession('c1', 'codex'), makeSession('u1', undefined, 'none')])
  const sessionController = createSessionController(store)
  const env = installWrapper({ store, roster, sessionController })
  try {
    const corrupt = await sessionController.prompt({ sessionId: 'c1', content: [corruptPart()] })
    assert.equal(corrupt.content[0].attachment.codexClientPath, '/tmp/broken.png')
    const valid = await sessionController.prompt({ sessionId: 'c1', content: [validPart()] })
    assert.equal(valid.content[0].attachment.codexClientPath, '/raw/one.png')

    await assert.rejects(
      () => sessionController.prompt({ sessionId: 'u1', content: [corruptPart()] }),
      (error) => error?.code === 'INVALID_IMAGE',
    )
    const presetlessValid = await sessionController.prompt({ sessionId: 'u1', content: [validPart()] })
    assert.equal(presetlessValid.content[0].attachment.codexClientPath, undefined)
  } finally {
    env.dispose()
  }
})

test('mixed roster cold Codex session resume keeps Codex admission after the session becomes live', async () => {
  const store = createHostStore({ maxImages: 20 })
  // c1 is cold at prompt entry and is resumed into the roster before admission.
  const roster = createRoster([makeSession('s1', 'standard')])
  const sessionController = createSessionController(store, {
    async beforeAdmit(request) {
      if (request.sessionId === 'c1') {
        await new Promise((resolve) => setTimeout(resolve, 5))
        roster.addSession(makeSession('c1', 'codex'))
      }
    },
  })
  const env = installWrapper({ store, roster, sessionController })
  try {
    const corrupt = await sessionController.prompt({ sessionId: 'c1', content: [corruptPart()] })
    assert.equal(corrupt.content[0].attachment.codexClientPath, '/tmp/broken.png')
    assert.equal(recallImageRecord(corrupt.content[0].attachment).unprocessable, true)
    const valid = await sessionController.prompt({ sessionId: 'c1', content: [validPart()] })
    assert.equal(valid.content[0].attachment.codexClientPath, '/raw/one.png')

    await assert.rejects(
      () => sessionController.prompt({ sessionId: 's1', content: [corruptPart()] }),
      (error) => error?.code === 'INVALID_IMAGE',
    )
  } finally {
    env.dispose()
  }
})

test('mixed roster prompt admission keeps stored Codex refs intact and attributes encoded parts per session', async () => {
  const store = createHostStore({ maxImages: 20 })
  const roster = createRoster([makeSession('c1', 'codex'), makeSession('s1', 'standard')])
  const sessionController = createSessionController(store)
  const env = installWrapper({ store, roster, sessionController })
  const storedRef = {
    attachmentId: `sha256:${'a'.repeat(64)}`,
    mediaType: 'image/png',
    bytes: PNG_BYTES.byteLength,
    width: 2,
    height: 2,
    name: 'stored.png',
    codexImageKey: `sha256:${'b'.repeat(64)}`,
    codexClientPath: '/stored/orig.png',
  }
  const storedPart = { type: 'image', attachment: storedRef, encodedBytes: PNG_BYTES.byteLength }
  try {
    const codex = await sessionController.prompt({
      sessionId: 'c1',
      content: [storedPart, validPart('/raw/encoded.png'), corruptPart()],
    })
    assert.equal(codex.content[0].attachment, storedRef)
    assert.equal(codex.content[1].attachment.codexClientPath, '/raw/encoded.png')
    assert.equal(codex.content[2].attachment.codexClientPath, '/tmp/broken.png')
    assert.equal(recallImageRecord(codex.content[2].attachment).unprocessable, true)

    const standard = await sessionController.prompt({
      sessionId: 's1',
      content: [storedPart, validPart('/raw/standard-encoded.png')],
    })
    assert.equal(standard.content[0].attachment, storedRef)
    assert.equal(standard.content[1].attachment.codexClientPath, undefined)
    assert.equal(standard.content[1].attachment.codexImageKey, undefined)

    // Unattributed stored Codex refs still select the Codex admission path.
    const direct = await env.store.admitPromptContent([storedPart, validPart('/raw/direct.png')])
    assert.equal(direct[0].attachment, storedRef)
    assert.equal(direct[1].attachment.codexClientPath, '/raw/direct.png')
    assert.match(direct[1].attachment.codexImageKey, /^sha256:[0-9a-f]{64}$/)
  } finally {
    env.dispose()
  }
})

test('codex-only roster control: attributed and unattributed prompt admission keep Codex behavior', async () => {
  const store = createHostStore({ maxImages: 20 })
  const roster = createRoster([makeSession('c1', 'codex', 'event')])
  const sessionController = createSessionController(store)
  const env = installWrapper({ store, roster, sessionController })
  try {
    const attributed = await sessionController.prompt({ sessionId: 'c1', content: [corruptPart()] })
    assert.equal(attributed.content[0].attachment.codexClientPath, '/tmp/broken.png')

    const directCorrupt = await env.store.admitPromptContent([corruptPart()])
    assert.equal(directCorrupt[0].attachment.codexClientPath, '/tmp/broken.png')
    assert.equal(recallImageRecord(directCorrupt[0].attachment).unprocessable, true)

    const directValid = await env.store.admitPromptContent([validPart()])
    assert.equal(directValid[0].attachment.codexClientPath, '/raw/one.png')
    assert.equal(recallImageOriginal(directValid[0].attachment).data.compare(PNG_BYTES), 0)

    const directMislabeled = await env.store.admitPromptContent([mislabeledPart()])
    assert.equal(directMislabeled[0].attachment.mediaType, 'image/png')

    store.attempts.length = 0
    const directMany = await env.store.admitPromptContent(manyParts())
    assert.equal(directMany.length, 21)
    assert.equal(directMany.every((part) => typeof part.attachment.codexImageKey === 'string'), true)
    assert.deepEqual(store.attempts.map((attempt) => attempt.length), [20, 1])
  } finally {
    env.dispose()
  }
})

test('standard-only roster control: attributed and unattributed prompt admission keep host limits', async () => {
  const store = createHostStore({ maxImages: 20 })
  const roster = createRoster([makeSession('s1', 'standard')])
  const sessionController = createSessionController(store)
  const env = installWrapper({ store, roster, sessionController })
  try {
    for (const admit of [
      (content) => env.store.admitPromptContent(content),
      async (content) => (await sessionController.prompt({ sessionId: 's1', content })).content,
    ]) {
      await assert.rejects(() => admit([corruptPart()]), (error) => error?.code === 'INVALID_IMAGE')
      await assert.rejects(() => admit([mislabeledPart()]), (error) => error?.code === 'IMAGE_TYPE_MISMATCH')
      await assert.rejects(() => admit(manyParts()), (error) => error?.code === 'TOO_MANY_IMAGES')
      const valid = await admit([validPart()])
      assert.equal(valid[0].attachment.codexClientPath, undefined)
      assert.equal(valid[0].attachment.codexImageKey, undefined)
    }
  } finally {
    env.dispose()
  }
})

test('mixed roster subagent prompt attributes the child session preset', async () => {
  const store = createHostStore({ maxImages: 20 })
  const roster = createRoster([makeSession('c1', 'codex'), makeSession('s1', 'standard')])
  const subagents = createSubagents(store)
  const env = installWrapper({ store, roster, subagents })
  try {
    const corrupt = await subagents.prompt({ childSessionId: 'c1', content: [corruptPart()] })
    assert.equal(corrupt.content[0].attachment.codexClientPath, '/tmp/broken.png')
    assert.equal(recallImageRecord(corrupt.content[0].attachment).unprocessable, true)

    const valid = await subagents.prompt({ childSessionId: 'c1', content: [validPart()] })
    assert.equal(valid.content[0].attachment.codexClientPath, '/raw/one.png')

    const mislabeled = await subagents.prompt({ childSessionId: 'c1', content: [mislabeledPart()] })
    assert.equal(mislabeled.content[0].attachment.mediaType, 'image/png')

    store.attempts.length = 0
    const many = await subagents.prompt({ childSessionId: 'c1', content: manyParts() })
    assert.equal(many.content.length, 21)
    assert.equal(many.content.every((part) => typeof part.attachment.codexImageKey === 'string'), true)
    assert.deepEqual(store.attempts.map((attempt) => attempt.length), [20, 1])

    await assert.rejects(
      () => subagents.prompt({ childSessionId: 's1', content: [corruptPart()] }),
      (error) => error?.code === 'INVALID_IMAGE',
    )
    await assert.rejects(
      () => subagents.prompt({ childSessionId: 's1', content: [mislabeledPart()] }),
      (error) => error?.code === 'IMAGE_TYPE_MISMATCH',
    )
    await assert.rejects(
      () => subagents.prompt({ childSessionId: 's1', content: manyParts() }),
      (error) => error?.code === 'TOO_MANY_IMAGES',
    )
    const standardValid = await subagents.prompt({ childSessionId: 's1', content: [validPart()] })
    assert.equal(standardValid.content[0].attachment.codexClientPath, undefined)
    assert.equal(standardValid.content[0].attachment.codexImageKey, undefined)
  } finally {
    env.dispose()
  }
})

test('mixed roster tool image saves follow the initiating agent preset', async () => {
  const store = createHostStore({ maxImages: 20 })
  const roster = createRoster([makeSession('c1', 'codex'), makeSession('s1', 'standard')])
  const env = installWrapper({ store, roster })
  try {
    roster.setInitiator(roster.agents.get('c1'))
    const corrupt = await env.store.saveImages([{
      data: new Uint8Array(CORRUPT_BYTES),
      mediaType: 'image/png',
      name: '/workspace/broken.png',
    }])
    assert.equal(corrupt[0].codexClientPath, '/workspace/broken.png')
    assert.equal(recallImageRecord(corrupt[0]).unprocessable, true)

    const mislabeled = await env.store.saveImages([{
      data: new Uint8Array(PNG_BYTES),
      mediaType: 'image/jpeg',
      name: '/workspace/photo.jpg',
    }])
    assert.equal(mislabeled[0].mediaType, 'image/png')
    assert.equal(mislabeled[0].codexClientPath, '/workspace/photo.jpg')

    store.attempts.length = 0
    const many = await env.store.saveImages(Array.from({ length: 21 }, (_, index) => ({
      data: new Uint8Array(PNG_BYTES),
      mediaType: 'image/png',
      name: `/workspace/img-${index + 1}.png`,
    })))
    assert.equal(many.length, 21)
    assert.equal(many.every((ref) => typeof ref.codexImageKey === 'string'), true)
    assert.deepEqual(store.attempts.map((attempt) => attempt.length), [20, 1])

    const single = await env.store.saveImage({
      data: new Uint8Array(PNG_BYTES),
      mediaType: 'image/png',
      name: '/workspace/single.png',
    })
    assert.equal(single.codexClientPath, '/workspace/single.png')
    assert.equal(recallImageOriginal(single).data.compare(PNG_BYTES), 0)

    roster.setInitiator(roster.agents.get('s1'))
    await assert.rejects(
      () => env.store.saveImages([{
        data: new Uint8Array(CORRUPT_BYTES),
        mediaType: 'image/png',
        name: '/workspace/broken.png',
      }]),
      (error) => error?.code === 'INVALID_IMAGE',
    )
    await assert.rejects(
      () => env.store.saveImages([{
        data: new Uint8Array(PNG_BYTES),
        mediaType: 'image/jpeg',
        name: '/workspace/photo.jpg',
      }]),
      (error) => error?.code === 'IMAGE_TYPE_MISMATCH',
    )
    await assert.rejects(
      () => env.store.saveImages(Array.from({ length: 21 }, () => ({
        data: new Uint8Array(PNG_BYTES),
        mediaType: 'image/png',
      }))),
      (error) => error?.code === 'TOO_MANY_IMAGES',
    )
    const standardSingle = await env.store.saveImage({
      data: new Uint8Array(PNG_BYTES),
      mediaType: 'image/png',
      name: '/workspace/single.png',
    })
    assert.equal(standardSingle.codexClientPath, undefined)
    assert.equal(standardSingle.codexImageKey, undefined)

    roster.setInitiator(undefined)
    await assert.rejects(
      () => env.store.saveImages(Array.from({ length: 21 }, () => ({
        data: new Uint8Array(PNG_BYTES),
        mediaType: 'image/png',
      }))),
      (error) => error?.code === 'TOO_MANY_IMAGES',
    )
    const unattributedSingle = await env.store.saveImage({
      data: new Uint8Array(PNG_BYTES),
      mediaType: 'image/png',
      name: '/workspace/single.png',
    })
    assert.equal(unattributedSingle.codexClientPath, undefined)
  } finally {
    env.dispose()
  }
})

test('mixed roster concurrent prompt admission does not leak Codex scope across sessions', async () => {
  const store = createHostStore({ maxImages: 20 })
  const roster = createRoster([makeSession('c1', 'codex'), makeSession('s1', 'standard')])
  const sessionController = createSessionController(store, {
    async beforeAdmit(request) {
      await new Promise((resolve) => setTimeout(resolve, request.sessionId === 'c1' ? 20 : 5))
    },
  })
  const env = installWrapper({ store, roster, sessionController })
  try {
    const [codexCorrupt, standardCorrupt] = await Promise.allSettled([
      sessionController.prompt({ sessionId: 'c1', content: [corruptPart()] }),
      sessionController.prompt({ sessionId: 's1', content: [corruptPart()] }),
    ])
    assert.equal(codexCorrupt.status, 'fulfilled')
    assert.equal(codexCorrupt.value.content[0].attachment.codexClientPath, '/tmp/broken.png')
    assert.equal(standardCorrupt.status, 'rejected')
    assert.equal(standardCorrupt.reason?.code, 'INVALID_IMAGE')

    const [codexValid, standardValid] = await Promise.all([
      sessionController.prompt({ sessionId: 'c1', content: [validPart('/raw/codex.png')] }),
      sessionController.prompt({ sessionId: 's1', content: [validPart('/raw/standard.png')] }),
    ])
    assert.equal(codexValid.content[0].attachment.codexClientPath, '/raw/codex.png')
    assert.equal(standardValid.content[0].attachment.codexClientPath, undefined)
    assert.equal(standardValid.content[0].attachment.codexImageKey, undefined)
  } finally {
    env.dispose()
  }
})

test('session and subagent prompt wrappers restore through traceable proxies and do not stack', async () => {
  const store = createHostStore({ maxImages: 20 })
  const roster = createRoster([makeSession('c1', 'codex'), makeSession('s1', 'standard')])
  const sessionTarget = createSessionController(store)
  const subagentTarget = createSubagents(store)
  const originalSessionPrompt = sessionTarget.prompt
  const originalSubagentPrompt = subagentTarget.prompt
  const sessionService = traceable(sessionTarget)
  const subagentService = traceable(subagentTarget)

  const first = installWrapper({ store, roster, sessionController: sessionService, subagents: subagentService })
  const second = installWrapper({ store, roster, sessionController: sessionService, subagents: subagentService })
  try {
    assert.notEqual(sessionTarget.prompt, originalSessionPrompt)
    assert.notEqual(subagentTarget.prompt, originalSubagentPrompt)
    const result = await sessionService.prompt({ sessionId: 'c1', content: [corruptPart()] })
    assert.equal(result.content[0].attachment.codexClientPath, '/tmp/broken.png')
    // Cleaning up the superseded installation must not strip the active wrapper.
    first.dispose()
    assert.notEqual(sessionTarget.prompt, originalSessionPrompt)
    assert.notEqual(subagentTarget.prompt, originalSubagentPrompt)
    const still = await sessionService.prompt({ sessionId: 'c1', content: [corruptPart()] })
    assert.equal(still.content[0].attachment.codexClientPath, '/tmp/broken.png')
  } finally {
    second.dispose()
  }
  assert.equal(sessionTarget.prompt, originalSessionPrompt)
  assert.equal(subagentTarget.prompt, originalSubagentPrompt)
})

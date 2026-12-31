import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { apply } from '../src/provider-entry.js'
import { recallImageOriginal, recallImageRecord } from '../src/image-originals.js'

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==',
  'base64',
)
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9])
const GIF_BYTES = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
const BMP_BYTES = Buffer.from([0x42, 0x4d, 0x36, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x36, 0x00, 0x00, 0x00])

class FakeAttachmentError extends Error {
  constructor(message, code) {
    super(message)
    this.code = code
  }
}

function richRefFor(id, input, cleanName) {
  return {
    attachmentId: `sha256:${id}`,
    mediaType: input.mediaType,
    bytes: input.data.byteLength,
    width: 1,
    height: 1,
    ...(cleanName === undefined ? {} : { name: cleanName }),
  }
}

function createFakeStore({ maxImages = 20, maxBytes = 200 * 1024 * 1024, sameAttachmentId = false } = {}) {
  const attempts = []
  const imageLimits = Object.freeze({
    maxImageBytes: 50 * 1024 * 1024,
    maxImagesPerMessage: maxImages,
    maxMessageImageBytes: maxBytes,
    maxImagePixels: 64_000_000,
    maxImageDimension: 65535,
    mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
  })
  function validate(input) {
    if (!imageLimits.mediaTypes.includes(input.mediaType)) {
      throw new FakeAttachmentError(`Image type ${input.mediaType} is not accepted by this deployment.`, 'UNSUPPORTED_IMAGE_TYPE')
    }
    if (input.data.byteLength === 0) throw new FakeAttachmentError('Image is empty.', 'INVALID_IMAGE')
    const data = Buffer.from(input.data)
    if (input.mediaType === 'image/png') {
      if (!data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
        || data.indexOf(Buffer.from('IEND')) === -1) {
        throw new FakeAttachmentError('Unsupported or malformed image data.', 'INVALID_IMAGE')
      }
    } else if (input.mediaType === 'image/jpeg') {
      if (!(data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff)) {
        throw new FakeAttachmentError('Unsupported or malformed image data.', 'INVALID_IMAGE')
      }
    }
  }
  const store = {
    imageLimits,
    attempts,
    async saveImages(inputs) {
      attempts.push(inputs.map((input) => Buffer.from(input.data)))
      if (inputs.length > maxImages) {
        throw new FakeAttachmentError('Image batch exceeds the configured image-count limit.', 'TOO_MANY_IMAGES')
      }
      const bytes = inputs.reduce((sum, input) => sum + input.data.byteLength, 0)
      if (bytes > maxBytes) {
        throw new FakeAttachmentError('Image batch exceeds the configured aggregate image-byte limit.', 'IMAGES_TOO_LARGE')
      }
      for (const input of inputs) validate(input)
      return inputs.map((input) => {
        const id = sameAttachmentId
          ? 'f'.repeat(64)
          : createHash('sha256')
            .update(Buffer.from(input.mediaType))
            .update(Buffer.from(input.data))
            .digest('hex')
        const cleanName = typeof input.name === 'string'
          ? basename(input.name).replace(/[\u0000-\u001f\u007f]/g, '').trim() || undefined
          : undefined
        const large = typeof input.name === 'string' && input.name.includes('large')
        return {
          ...richRefFor(id, input, cleanName),
          ...(large ? { width: 6001, height: 1 } : {}),
        }
      })
    },
    async saveImage(input) {
      const [ref] = await store.saveImages([input])
      return ref
    },
    async admitPromptContent(content) {
      const encoded = content.filter((part) => part?.type === 'image' && !('attachment' in part))
      const stored = content.filter((part) => part?.type === 'image' && 'attachment' in part)
      if (stored.length > 0) {
        if (encoded.length + stored.length > maxImages) {
          throw new FakeAttachmentError('Image batch exceeds the configured image-count limit.', 'TOO_MANY_IMAGES')
        }
        const bytes = encoded.reduce((sum, part) => sum + Buffer.from(String(part.data ?? ''), 'base64').byteLength, 0)
          + stored.reduce((sum, part) => sum + (Number.isFinite(part.encodedBytes) ? part.encodedBytes : 0), 0)
        if (bytes > maxBytes) {
          throw new FakeAttachmentError('Image batch exceeds the configured aggregate image-byte limit.', 'IMAGES_TOO_LARGE')
        }
      }
      let refs = []
      if (encoded.length > 0) {
        const inputs = encoded.map((part) => {
          const raw = String(part.data ?? '')
          const data = Buffer.from(raw, 'base64')
          if (raw.length === 0 || data.toString('base64') !== raw) {
            throw new FakeAttachmentError('Image upload is not canonical base64.', 'INVALID_IMAGE_BASE64')
          }
          return {
            data: new Uint8Array(data),
            mediaType: part.mediaType,
            ...(part.name === undefined ? {} : { name: part.name }),
          }
        })
        refs = await store.saveImages(inputs)
      }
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

function installWrapper(store, { fileUploads } = {}) {
  const cleanups = []
  const ctx = {
    llm: {
      registerAdapter() {
        return () => {}
      },
    },
    effect(callback) {
      const cleanup = callback()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    inject(names, callback) {
      if (names.includes('attachments')) {
        const attCtx = {
          attachments: store,
          effect(fn) {
            const cleanup = fn()
            if (typeof cleanup === 'function') cleanups.push(cleanup)
          },
        }
        callback(attCtx)
      }
      if (names.includes('fileUploads') && fileUploads !== undefined) {
        const uploadCtx = {
          fileUploads,
          effect(fn) {
            const cleanup = fn()
            if (typeof cleanup === 'function') cleanups.push(cleanup)
          },
        }
        callback(uploadCtx)
      }
    },
  }
  apply(ctx, {
    bindings: [{
      provider: 'codex-replica-images-test',
      upstreamProvider: 'upstream-images-test',
      auth: 'api-key',
      baseURL: 'https://example.invalid/v1',
      apiKeyEnv: 'IMAGES_TEST_KEY',
    }],
  })
  return () => {
    while (cleanups.length > 0) cleanups.pop()()
  }
}

function createFakeFileUploads(store) {
  const calls = []
  const service = {
    async uploadImageStream(request) {
      const chunks = []
      for await (const chunk of request.data) chunks.push(Buffer.from(chunk))
      const data = Buffer.concat(chunks)
      calls.push({ mediaType: request.mediaType, data })
      if (!store.imageLimits.mediaTypes.includes(request.mediaType)) {
        throw new FakeAttachmentError(`Image type ${request.mediaType} is not accepted by this deployment.`, 'UNSUPPORTED_IMAGE_TYPE')
      }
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

test('attachment wrapper captures raw client path and original bytes before DSH sanitization', async () => {
  const store = createFakeStore()
  const dispose = installWrapper(store)
  try {
    const rawName = '/tmp/a&"<b>.png'
    const refs = await store.saveImages([{ data: PNG_BYTES, mediaType: 'image/png', name: rawName }])
    assert.equal(refs[0].name, 'a&"<b>.png')
    const record = recallImageRecord(refs[0])
    assert.equal(record.name, rawName)
    assert.equal(record.mediaType, 'image/png')
    assert.equal(record.data.compare(PNG_BYTES), 0)
  } finally {
    dispose()
  }
})

test('attachment wrapper tags returned refs with stable raw path and original identity', async () => {
  const store = createFakeStore()
  const dispose = installWrapper(store)
  try {
    const refs = await store.saveImages([
      { data: PNG_BYTES, mediaType: 'image/png', name: '/a/red.png' },
      { data: PNG_BYTES, mediaType: 'image/png', name: '/b/red.png' },
    ])
    assert.equal(refs[0].attachmentId, refs[1].attachmentId)
    assert.equal(refs[0].name, 'red.png')
    assert.equal(refs[1].name, 'red.png')
    assert.equal(refs[0].codexClientPath, '/a/red.png')
    assert.equal(refs[1].codexClientPath, '/b/red.png')
    assert.match(refs[0].codexImageKey, /^sha256:[0-9a-f]{64}$/)
    assert.match(refs[1].codexImageKey, /^sha256:[0-9a-f]{64}$/)
    assert.notEqual(refs[0].codexImageKey, refs[1].codexImageKey)
    assert.equal(recallImageRecord(refs[0]).name, '/a/red.png')
    assert.equal(recallImageRecord(refs[1]).name, '/b/red.png')
    assert.equal(recallImageRecord(refs[0]).data.compare(PNG_BYTES), 0)
    assert.equal(recallImageRecord(refs[1]).data.compare(PNG_BYTES), 0)
  } finally {
    dispose()
  }
})

test('attachment wrapper keeps distinct originals separate when normalized refs collide', async () => {
  const store = createFakeStore({ sameAttachmentId: true })
  const dispose = installWrapper(store)
  try {
    const refs = await store.saveImages([
      { data: PNG_BYTES, mediaType: 'image/png', name: 'first.png' },
      { data: JPEG_BYTES, mediaType: 'image/jpeg', name: 'second.png' },
    ])
    assert.equal(refs[0].attachmentId, refs[1].attachmentId)
    assert.notEqual(refs[0].codexImageKey, refs[1].codexImageKey)
    assert.equal(recallImageOriginal(refs[0]).data.compare(PNG_BYTES), 0)
    assert.equal(recallImageOriginal(refs[1]).data.compare(JPEG_BYTES), 0)
  } finally {
    dispose()
  }
})

test('single-image wrapper returns the enriched ref as well', async () => {
  const store = createFakeStore()
  const dispose = installWrapper(store)
  try {
    const ref = await store.saveImage({ data: PNG_BYTES, mediaType: 'image/png', name: './dir/pic.png' })
    assert.equal(ref.codexClientPath, './dir/pic.png')
    assert.match(ref.codexImageKey, /^sha256:[0-9a-f]{64}$/)
    assert.equal(recallImageRecord(ref).name, './dir/pic.png')
    assert.equal(recallImageOriginal(ref).data.compare(PNG_BYTES), 0)
  } finally {
    dispose()
  }
})

test('attachment wrapper keeps raw path metadata for images Codex re-encodes', async () => {
  const store = createFakeStore()
  const dispose = installWrapper(store)
  try {
    const refs = await store.saveImages([
      { data: GIF_BYTES, mediaType: 'image/gif', name: './dir/first.gif' },
      { data: PNG_BYTES, mediaType: 'image/png', name: '/abs/large.png' },
    ])
    const gif = recallImageRecord(refs[0])
    assert.equal(gif.name, './dir/first.gif')
    assert.equal(gif.data, undefined)
    const large = recallImageRecord(refs[1])
    assert.equal(large.name, '/abs/large.png')
    assert.equal(large.data, undefined)
    assert.equal(recallImageOriginal(refs[1]), undefined)
  } finally {
    dispose()
  }
})

test('attachment wrapper chunks batches beyond the DSH per-message image count', async () => {
  const store = createFakeStore({ maxImages: 20 })
  const dispose = installWrapper(store)
  try {
    const inputs = Array.from({ length: 21 }, (_, index) => ({
      data: PNG_BYTES,
      mediaType: 'image/png',
      name: `image-${index + 1}.png`,
    }))
    const refs = await store.saveImages(inputs)
    assert.equal(refs.length, 21)
    assert.equal(store.attempts.length, 2)
    assert.deepEqual(store.attempts.map((attempt) => attempt.length), [20, 1])
    assert.equal(recallImageRecord(refs[20]).name, 'image-21.png')
  } finally {
    dispose()
  }
})

test('attachment wrapper chunks batches beyond the DSH aggregate byte limit', async () => {
  const store = createFakeStore({ maxBytes: PNG_BYTES.byteLength * 2 })
  const dispose = installWrapper(store)
  try {
    const inputs = Array.from({ length: 5 }, (_, index) => ({
      data: PNG_BYTES,
      mediaType: 'image/png',
      name: `byte-${index + 1}.png`,
    }))
    const refs = await store.saveImages(inputs)
    assert.equal(refs.length, 5)
    assert.ok(store.attempts.every((attempt) => attempt.length <= 2))
  } finally {
    dispose()
  }
})

test('attachment wrapper admits mixed stored draft refs and new encoded images beyond host precheck', async () => {
  const store = createFakeStore({ maxImages: 20 })
  const dispose = installWrapper(store)
  try {
    const storedInputs = Array.from({ length: 15 }, (_, index) => ({
      data: PNG_BYTES,
      mediaType: 'image/png',
      name: `stored-${index + 1}.png`,
    }))
    const storedRefs = await store.saveImages(storedInputs)
    const encoded = Array.from({ length: 10 }, (_, index) => ({
      type: 'image',
      mediaType: 'image/png',
      data: PNG_BYTES.toString('base64'),
      name: `encoded-${index + 1}.png`,
    }))
    const content = [
      { type: 'text', text: 'describe' },
      ...storedRefs.map((ref) => ({ type: 'image', attachment: ref, encodedBytes: PNG_BYTES.byteLength })),
      ...encoded,
      { type: 'file', attachment: { attachmentId: 'file-1', name: 'note.txt', bytes: 1 } },
    ]
    const admitted = await store.admitPromptContent(content)
    assert.equal(admitted.length, content.length)
    assert.deepEqual(admitted[0], { type: 'text', text: 'describe' })
    for (let index = 0; index < storedRefs.length; index += 1) {
      assert.equal(admitted[index + 1].attachment, storedRefs[index])
    }
    for (let index = 0; index < encoded.length; index += 1) {
      const part = admitted[1 + storedRefs.length + index]
      assert.equal(part.type, 'image')
      assert.equal(part.attachment.codexClientPath, `encoded-${index + 1}.png`)
      assert.match(part.attachment.codexImageKey, /^sha256:[0-9a-f]{64}$/)
    }
    assert.deepEqual(admitted.at(-1), { type: 'file', attachment: { attachmentId: 'file-1', name: 'note.txt', bytes: 1 } })
  } finally {
    dispose()
  }
})

test('attachment wrapper admits 21 stored draft refs beyond host count precheck', async () => {
  const store = createFakeStore({ maxImages: 20 })
  const dispose = installWrapper(store)
  try {
    const refs = await store.saveImages(Array.from({ length: 21 }, (_, index) => ({
      data: PNG_BYTES,
      mediaType: 'image/png',
      name: `draft-${index + 1}.png`,
    })))
    const content = refs.map((ref) => ({ type: 'image', attachment: ref, encodedBytes: PNG_BYTES.byteLength }))
    const admitted = await store.admitPromptContent(content)
    assert.equal(admitted.length, 21)
    for (let index = 0; index < refs.length; index += 1) {
      assert.equal(admitted[index].attachment, refs[index])
    }
  } finally {
    dispose()
  }
})

test('attachment wrapper preserves host encoded-image validation errors in mixed prompts', async () => {
  const store = createFakeStore({ maxImages: 20 })
  const dispose = installWrapper(store)
  try {
    const [stored] = await store.saveImages([{ data: PNG_BYTES, mediaType: 'image/png', name: 'draft.png' }])
    await assert.rejects(
      () => store.admitPromptContent([
        { type: 'image', attachment: stored, encodedBytes: PNG_BYTES.byteLength },
        { type: 'image', mediaType: 'image/png', data: 'not-canonical-base64', name: 'bad.png' },
      ]),
      (error) => error?.code === 'INVALID_IMAGE_BASE64',
    )
  } finally {
    dispose()
  }
})

test('attachment wrapper corrects sniffed MIME types before admission', async () => {
  const store = createFakeStore()
  const dispose = installWrapper(store)
  try {
    const refs = await store.saveImages([
      { data: PNG_BYTES, mediaType: 'image/jpeg', name: 'png_as.jpg' },
      { data: JPEG_BYTES, mediaType: 'image/png', name: 'jpg_as.png' },
      { data: PNG_BYTES, mediaType: 'image/bmp', name: 'png_as_bmp.bmp' },
    ])
    assert.deepEqual(refs.map((ref) => ref.mediaType), ['image/png', 'image/jpeg', 'image/png'])
    assert.equal(recallImageRecord(refs[0]).name, 'png_as.jpg')
  } finally {
    dispose()
  }
})

test('attachment wrapper converts unprocessable images to official placeholder refs and keeps order', async () => {
  const store = createFakeStore()
  const dispose = installWrapper(store)
  try {
    const refs = await store.saveImages([
      { data: Buffer.from('hello not an image'), mediaType: 'image/png', name: '/tmp/broken/text.png' },
      { data: PNG_BYTES, mediaType: 'image/png', name: 'ok.png' },
      { data: PNG_BYTES.subarray(0, 30), mediaType: 'image/png', name: './truncated.png' },
      { data: BMP_BYTES, mediaType: 'image/bmp', name: 'bitmap.bmp' },
    ])
    assert.equal(refs.length, 4)
    assert.match(refs[0].attachmentId, /^sha256:[a-f0-9]{64}$/)
    assert.equal(refs[0].width, 1)
    assert.equal(refs[0].height, 1)
    assert.equal(recallImageRecord(refs[0]).unprocessable, true)
    assert.equal(recallImageRecord(refs[0]).name, '/tmp/broken/text.png')
    const valid = recallImageRecord(refs[1])
    assert.equal(valid.unprocessable, undefined)
    assert.equal(valid.data.compare(PNG_BYTES), 0)
    assert.equal(valid.name, 'ok.png')
    assert.equal(recallImageRecord(refs[2]).unprocessable, true)
    assert.equal(recallImageRecord(refs[2]).name, './truncated.png')
    assert.equal(recallImageRecord(refs[3]).unprocessable, true)
    assert.equal(recallImageRecord(refs[3]).name, 'bitmap.bmp')
  } finally {
    dispose()
  }
})

test('attachment wrapper restores host save methods on disposal', async () => {
  const store = createFakeStore()
  const originalSaveImages = store.saveImages
  const originalSaveImage = store.saveImage
  const originalAdmitPromptContent = store.admitPromptContent
  const dispose = installWrapper(store)
  assert.notEqual(store.saveImages, originalSaveImages)
  assert.notEqual(store.admitPromptContent, originalAdmitPromptContent)
  dispose()
  assert.equal(store.saveImages, originalSaveImages)
  assert.equal(store.saveImage, originalSaveImage)
  assert.equal(store.admitPromptContent, originalAdmitPromptContent)
})

test('file-upload wrapper sniffs unsupported declared MIME for image streams', async () => {
  const store = createFakeStore()
  const { service, calls } = createFakeFileUploads(store)
  const originalUploadImageStream = service.uploadImageStream
  const dispose = installWrapper(store, { fileUploads: service })
  assert.notEqual(service.uploadImageStream, originalUploadImageStream)
  try {
    async function* chunks() {
      yield PNG_BYTES.subarray(0, 4)
      yield PNG_BYTES.subarray(4, 20)
      yield PNG_BYTES.subarray(20)
    }
    const result = await service.uploadImageStream({
      sessionId: 's-upload',
      data: chunks(),
      mediaType: 'image/bmp',
      name: '/tmp/uploaded.png',
    })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].mediaType, 'image/png')
    assert.equal(calls[0].data.compare(PNG_BYTES), 0)
    assert.equal(result.image.mediaType, 'image/png')
    assert.equal(result.image.codexClientPath, '/tmp/uploaded.png')
    assert.match(result.image.codexImageKey, /^sha256:[0-9a-f]{64}$/)
    assert.equal(recallImageOriginal(result.image).data.compare(PNG_BYTES), 0)
  } finally {
    dispose()
  }
})

test('file-upload wrapper turns unsupported bytes declared as unsupported MIME into a placeholder ref', async () => {
  const store = createFakeStore()
  const { service, calls } = createFakeFileUploads(store)
  const dispose = installWrapper(store, { fileUploads: service })
  try {
    async function* chunks() {
      yield BMP_BYTES
    }
    const result = await service.uploadImageStream({
      sessionId: 's-upload',
      data: chunks(),
      mediaType: 'image/bmp',
      name: 'bitmap.bmp',
    })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].mediaType, 'image/png')
    assert.equal(result.image.mediaType, 'image/png')
    assert.equal(result.image.codexClientPath, 'bitmap.bmp')
    assert.equal(recallImageRecord(result.image).unprocessable, true)
  } finally {
    dispose()
  }
})

test('file-upload wrapper delegates supported declared MIME streams unchanged and restores on disposal', async () => {
  const store = createFakeStore()
  const { service, calls } = createFakeFileUploads(store)
  const originalUploadImageStream = service.uploadImageStream
  const dispose = installWrapper(store, { fileUploads: service })
  try {
    async function* chunks() {
      yield PNG_BYTES
    }
    const result = await service.uploadImageStream({
      sessionId: 's-upload',
      data: chunks(),
      mediaType: 'image/png',
      name: 'plain.png',
    })
    assert.equal(calls[0].mediaType, 'image/png')
    assert.equal(calls[0].data.compare(PNG_BYTES), 0)
    assert.equal(result.image.name, 'plain.png')
    assert.equal(result.image.codexClientPath, 'plain.png')
  } finally {
    dispose()
  }
  assert.equal(service.uploadImageStream, originalUploadImageStream)
})

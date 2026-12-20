import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { apply } from '../src/provider-entry.js'
import { recallImageRecord } from '../src/image-originals.js'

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

function createFakeStore({ maxImages = 20, maxBytes = 200 * 1024 * 1024 } = {}) {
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
        const id = createHash('sha256')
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
    imageHostPath(ref) {
      return `/attachments/${ref.attachmentId}`
    },
  }
  return store
}

function installWrapper(store) {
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
      if (!names.includes('attachments')) return
      const attCtx = {
        attachments: store,
        effect(fn) {
          const cleanup = fn()
          if (typeof cleanup === 'function') cleanups.push(cleanup)
        },
      }
      callback(attCtx)
    },
  }
  apply(ctx, { bindings: [] })
  return () => {
    while (cleanups.length > 0) cleanups.pop()()
  }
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
    assert.equal(large.data.compare(PNG_BYTES), 0)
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
  const dispose = installWrapper(store)
  assert.notEqual(store.saveImages, originalSaveImages)
  dispose()
  assert.equal(store.saveImages, originalSaveImages)
  assert.equal(store.saveImage, originalSaveImage)
})

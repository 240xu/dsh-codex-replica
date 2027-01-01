import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/provider-entry.js'
import { applyCodexPatch } from '../src/apply-patch.js'
import { recallImageRecord } from '../src/image-originals.js'

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==',
  'base64',
)
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

// Minimal model of Cordis' traceable service Proxy: reads of function
// properties return a fresh shadow function (so identity comparison through
// the Proxy is always false), writes go through to the underlying service,
// and Symbol.for('cordis.original') yields the raw target.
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

function createFakeImageStore() {
  const target = {
    imageLimits: Object.freeze({
      maxImageBytes: 50 * 1024 * 1024,
      maxImagesPerMessage: 20,
      maxMessageImageBytes: 200 * 1024 * 1024,
      maxImagePixels: 64_000_000,
      maxImageDimension: 65535,
      mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    }),
    attempts: [],
    async saveImages(inputs) {
      target.attempts.push(inputs.length)
      return inputs.map((input) => ({
        attachmentId: `sha256:${createHash('sha256').update(Buffer.from(input.data)).digest('hex')}`,
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 1,
        height: 1,
        ...(typeof input.name === 'string' ? { name: input.name.split('/').pop() } : {}),
      }))
    },
    async saveImage(input) {
      const [ref] = await this.saveImages([input])
      return ref
    },
    async admitPromptContent(content) {
      return content
    },
    imageHostPath(ref) {
      return `/attachments/${ref.attachmentId}`
    },
  }
  return target
}

function createFakeFileUploads() {
  const target = {
    calls: [],
    async uploadImageStream(request) {
      const chunks = []
      for await (const chunk of request.data) chunks.push(Buffer.from(chunk))
      const data = Buffer.concat(chunks)
      this.calls.push({ mediaType: request.mediaType, data })
      return {
        receiptId: 'receipt-1',
        image: {
          attachmentId: `sha256:${createHash('sha256').update(data).digest('hex')}`,
          mediaType: request.mediaType,
          bytes: data.byteLength,
          width: 1,
          height: 1,
          ...(request.name === undefined ? {} : { name: request.name }),
        },
      }
    },
  }
  return target
}

function installWrapper({ store, fileUploads }) {
  const cleanups = []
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
      if (names.includes('attachments')) {
        callback({ attachments: store, effect: track })
      }
      if (names.includes('fileUploads') && fileUploads !== undefined) {
        callback({ fileUploads, effect: track })
      }
    },
  }
  apply(ctx, {
    bindings: [{
      provider: 'codex-replica-alpha-polish-test',
      upstreamProvider: 'upstream-alpha-polish-test',
      auth: 'api-key',
      baseURL: 'https://example.invalid/v1',
      apiKeyEnv: 'ALPHA_POLISH_TEST_KEY',
    }],
  })
  return () => {
    while (cleanups.length > 0) cleanups.pop()()
  }
}

async function pngStream() {
  async function* chunks() {
    yield PNG_BYTES.subarray(0, 4)
    yield PNG_BYTES.subarray(4)
  }
  return chunks()
}

test('attachment wrappers restore original methods through a traceable service proxy', async () => {
  const target = createFakeImageStore()
  const originals = {
    saveImages: target.saveImages,
    saveImage: target.saveImage,
    admitPromptContent: target.admitPromptContent,
  }
  const store = traceable(target)
  const dispose = installWrapper({ store })
  try {
    assert.notEqual(target.saveImages, originals.saveImages)
    assert.notEqual(target.saveImage, originals.saveImage)
    assert.notEqual(target.admitPromptContent, originals.admitPromptContent)
    const refs = await store.saveImages([{ data: PNG_BYTES, mediaType: 'image/png', name: '/tmp/raw.png' }])
    assert.equal(refs[0].codexClientPath, '/tmp/raw.png')
    assert.equal(recallImageRecord(refs[0]).name, '/tmp/raw.png')
  } finally {
    dispose()
  }
  assert.equal(target.saveImages, originals.saveImages)
  assert.equal(target.saveImage, originals.saveImage)
  assert.equal(target.admitPromptContent, originals.admitPromptContent)
})

test('file-upload wrapper restores uploadImageStream through a traceable service proxy', async () => {
  const target = createFakeFileUploads()
  const originalUploadImageStream = target.uploadImageStream
  const service = traceable(target)
  const dispose = installWrapper({ store: createFakeImageStore(), fileUploads: service })
  try {
    assert.notEqual(target.uploadImageStream, originalUploadImageStream)
    const result = await service.uploadImageStream({
      sessionId: 's-upload',
      data: await pngStream(),
      mediaType: 'image/png',
      name: 'plain.png',
    })
    assert.equal(result.image.mediaType, 'image/png')
    assert.deepEqual(target.calls.map((call) => call.mediaType), ['image/png'])
  } finally {
    dispose()
  }
  assert.equal(target.uploadImageStream, originalUploadImageStream)
})

for (const [kind, wrap] of [['plain object', (target) => target], ['traceable proxy', traceable]]) {
  test(`repeated attachment wrapper installs do not stack and the newest cleanup restores (${kind})`, async () => {
    const target = createFakeImageStore()
    const original = {
      saveImages: target.saveImages,
      saveImage: target.saveImage,
      admitPromptContent: target.admitPromptContent,
    }
    const store = wrap(target)
    const disposeFirst = installWrapper({ store })
    const disposeSecond = installWrapper({ store })
    try {
      assert.notEqual(target.saveImages, original.saveImages)
      const refs = await store.saveImages([{ data: PNG_BYTES, mediaType: 'image/png', name: '/a/first.png' }])
      assert.equal(refs[0].codexClientPath, '/a/first.png')
      // Cleaning up the superseded installation must not strip the active one.
      disposeFirst()
      assert.notEqual(target.saveImages, original.saveImages)
      const afterFirstCleanup = await store.saveImages([
        { data: PNG_BYTES, mediaType: 'image/png', name: '/b/second.png' },
      ])
      assert.equal(afterFirstCleanup[0].codexClientPath, '/b/second.png')
      assert.equal(target.attempts.length, 2)
    } finally {
      disposeSecond()
    }
    assert.equal(target.saveImages, original.saveImages)
    assert.equal(target.saveImage, original.saveImage)
    assert.equal(target.admitPromptContent, original.admitPromptContent)
  })

  test(`repeated file-upload wrapper installs do not stack and the newest cleanup restores (${kind})`, async () => {
    const target = createFakeFileUploads()
    const original = target.uploadImageStream
    const service = wrap(target)
    const disposeFirst = installWrapper({ store: createFakeImageStore(), fileUploads: service })
    const disposeSecond = installWrapper({ store: createFakeImageStore(), fileUploads: service })
    try {
      disposeFirst()
      assert.notEqual(target.uploadImageStream, original)
      const result = await service.uploadImageStream({
        sessionId: 's-upload',
        data: await pngStream(),
        mediaType: 'image/png',
        name: 'still-wrapped.png',
      })
      assert.equal(result.image.mediaType, 'image/png')
      assert.equal(target.calls.length, 1)
    } finally {
      disposeSecond()
    }
    assert.equal(target.uploadImageStream, original)
  })
}

async function withUmask(mask, fn) {
  const previous = process.umask(mask)
  try {
    return await fn()
  } finally {
    process.umask(previous)
  }
}

test('apply_patch requests 0644 subject to umask for new files in both write paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-patch-mode-'))
  try {
    for (const mask of [0o022, 0o002, 0o077, 0o000]) {
      const expected = 0o644 & ~mask
      for (const [label, options] of [['default', {}], ['safeWrites', { safeWrites: true }]]) {
        await withUmask(mask, async () => {
          const file = `new-${label}-${mask.toString(8)}.txt`
          await applyCodexPatch(
            `*** Begin Patch\n*** Add File: ${file}\n+hello\n*** End Patch\n`,
            dir,
            options,
          )
          assert.equal(await readFile(join(dir, file), 'utf8'), 'hello\n')
          assert.equal(
            (await stat(join(dir, file))).mode & 0o777,
            expected,
            `${label} with umask ${mask.toString(8)}`,
          )
        })
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('apply_patch preserves existing file permissions when replacing content', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-patch-mode-preserve-'))
  try {
    for (const [label, options] of [['default', {}], ['safeWrites', { safeWrites: true }]]) {
      for (const mask of [0o022, 0o077]) {
        await withUmask(mask, async () => {
          const updated = `update-${label}-${mask.toString(8)}.txt`
          await writeFile(join(dir, updated), 'alpha\n', 'utf8')
          await chmod(join(dir, updated), 0o755)
          await applyCodexPatch(
            `*** Begin Patch\n*** Update File: ${updated}\n@@\n-alpha\n+beta\n*** End Patch\n`,
            dir,
            options,
          )
          assert.equal(await readFile(join(dir, updated), 'utf8'), 'beta\n')
          assert.equal((await stat(join(dir, updated))).mode & 0o777, 0o755, `${label} update`)

          const overwritten = `add-${label}-${mask.toString(8)}.txt`
          await writeFile(join(dir, overwritten), 'old\n', 'utf8')
          await chmod(join(dir, overwritten), 0o640)
          await applyCodexPatch(
            `*** Begin Patch\n*** Add File: ${overwritten}\n+new\n*** End Patch\n`,
            dir,
            options,
          )
          assert.equal(await readFile(join(dir, overwritten), 'utf8'), 'new\n')
          assert.equal((await stat(join(dir, overwritten))).mode & 0o777, 0o640, `${label} add overwrite`)

          const source = `move-src-${label}-${mask.toString(8)}.txt`
          const destination = `move-dst-${label}-${mask.toString(8)}.txt`
          await writeFile(join(dir, source), 'one\n', 'utf8')
          await chmod(join(dir, source), 0o755)
          await writeFile(join(dir, destination), 'old\n', 'utf8')
          await chmod(join(dir, destination), 0o640)
          await applyCodexPatch(
            `*** Begin Patch\n*** Update File: ${source}\n*** Move to: ${destination}\n@@\n-one\n+two\n*** End Patch\n`,
            dir,
            options,
          )
          assert.equal(await readFile(join(dir, destination), 'utf8'), 'two\n')
          assert.equal((await stat(join(dir, destination))).mode & 0o777, 0o640, `${label} move replace`)
        })
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

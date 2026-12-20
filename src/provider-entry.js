// Host-level bundle row that registers Codex Replica provider bridge routes.
//
// The row accepts either a `bindings` array (the settings-managed form) or a
// legacy single-provider config object; each binding registers one DSH LLM
// adapter whose requests are shaped by this bundle's Codex Responses transport.

import { normalizeBindings } from './bridge-config.js'
import { registerBridgeSettingsRoutes } from './bridge-settings.js'
import { registerCodexProvider } from './provider.js'
import { createCodexResponsesAdapter } from './responses-transport.js'
import { rememberImageOriginal } from './image-originals.js'
import { ensureCodexSystemSkills } from './system-skills.js'

function sniffImageMediaType(data) {
  if (!(data instanceof Uint8Array)) return undefined
  if (data.length >= 8
    && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
    && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a) return 'image/png'
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length >= 6) {
    const header = Buffer.from(data.subarray(0, 6)).toString('ascii')
    if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif'
  }
  if (data.length >= 12
    && Buffer.from(data.subarray(0, 4)).toString('ascii') === 'RIFF'
    && Buffer.from(data.subarray(8, 12)).toString('ascii') === 'WEBP') return 'image/webp'
  return undefined
}

// Codex 0.179.0 preserves PNG/JPEG/WebP bytes while the image fits within a
// 6000px long edge and 10,240,000 pixels; outside those limits it downscales
// and re-encodes, and GIF input is converted to PNG. Only remember originals
// that Codex itself would keep verbatim.
function restorableImageOriginal(ref, mediaType) {
  if (mediaType === undefined || mediaType === 'image/gif') return false
  const width = ref?.originalDimensions?.width ?? ref?.width
  const height = ref?.originalDimensions?.height ?? ref?.height
  if (!(Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0)) return false
  return Math.max(width, height) <= 6000 && width * height <= 10_240_000
}

export const name = 'codex-replica-provider'
export const inject = ['llm']

export function resolveTransport(config = {}) {
  const transport = config.transport ?? 'responses'
  if (transport === 'responses') return 'responses'
  if (transport === 'chat-completions' || transport === 'forward') return 'chat-completions'
  throw new Error(`codex-replica: unsupported transport "${String(transport)}" (expected responses, chat-completions, or forward)`)
}

export function apply(ctx, config = {}) {
  const bindings = normalizeBindings(config)
  // Match official Codex startup before any provider request can render the
  // skills instructions block. Installation failures are swallowed inside
  // ensureCodexSystemSkills so provider registration still succeeds.
  const codexHomes = new Set()
  for (const binding of bindings) {
    if (binding.enabled === false) continue
    codexHomes.add(typeof binding.codexHome === 'string' && binding.codexHome.length > 0
      ? binding.codexHome
      : (typeof config.codexHome === 'string' && config.codexHome.length > 0 ? config.codexHome : undefined))
  }
  if (codexHomes.size === 0) {
    codexHomes.add(typeof config.codexHome === 'string' && config.codexHome.length > 0 ? config.codexHome : undefined)
  }
  for (const codexHome of codexHomes) {
    try {
      ensureCodexSystemSkills({ codexHome })
    } catch {
      // Best effort: system skill installation must never break provider init.
    }
  }
  const disposers = []
  const disposeAll = () => {
    while (disposers.length > 0) {
      const dispose = disposers.pop()
      try {
        if (typeof dispose === 'function') dispose()
      } catch {
        // Disposal is best effort during reload or rollback.
      }
    }
  }
  try {
    for (const binding of bindings) {
      if (binding.enabled === false) continue
      const transport = resolveTransport(binding)
      if (transport === 'responses') {
        const adapter = createCodexResponsesAdapter(ctx, { ...binding, provider: binding.provider })
        disposers.push(ctx.llm.registerAdapter([binding.provider], adapter))
      } else {
        disposers.push(registerCodexProvider(ctx, { ...binding, provider: binding.provider }))
      }
    }
  } catch (error) {
    disposeAll()
    throw error
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => disposeAll, 'codex-replica: provider adapters')
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => registerBridgeSettingsRoutes(webCtx.webServer, {
        ctx,
        getConfig: () => ctx.fiber?.entry?.options?.config ?? config,
        getEntry: () => ctx.fiber?.entry,
      }), 'codex-replica: bridge settings routes')
    })
  }
  // Capture original user-upload bytes before DSH normalizes the attachment.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['attachments'], (attCtx) => {
      const store = attCtx.attachments
      if (store === undefined || typeof store.saveImages !== 'function') return
      const originalSaveImages = store.saveImages
      const originalSaveImage = typeof store.saveImage === 'function' ? store.saveImage : undefined
      const wrappedSaveImages = async function (inputs) {
        // DSH requires the declared media type to match the bytes; Codex sniffs
        // bytes and ignores the filename/declared MIME. Normalize the declaration
        // before DSH admission so a mislabeled but valid image is still accepted.
        const normalized = inputs.map((input) => {
          const detected = sniffImageMediaType(input?.data)
          return detected !== undefined && detected !== input?.mediaType ? { ...input, mediaType: detected } : input
        })
        const refs = await originalSaveImages.call(store, normalized)
        if (Array.isArray(refs)) {
          for (let i = 0; i < refs.length; i += 1) {
            const input = normalized[i]
            if (input?.data !== undefined && restorableImageOriginal(refs[i], input.mediaType)) {
              rememberImageOriginal(refs[i], input.data, input.mediaType)
            }
          }
        }
        return refs
      }
      const wrappedSaveImage = async function (input) {
        const detected = sniffImageMediaType(input?.data)
        const normalized = detected !== undefined && detected !== input?.mediaType ? { ...input, mediaType: detected } : input
        const ref = await originalSaveImage.call(store, normalized)
        if (normalized?.data !== undefined && restorableImageOriginal(ref, normalized.mediaType)) {
          rememberImageOriginal(ref, normalized.data, normalized.mediaType)
        }
        return ref
      }
      store.saveImages = wrappedSaveImages
      if (originalSaveImage !== undefined) store.saveImage = wrappedSaveImage
      const restore = () => {
        if (store.saveImages === wrappedSaveImages) store.saveImages = originalSaveImages
        if (originalSaveImage !== undefined && store.saveImage === wrappedSaveImage) store.saveImage = originalSaveImage
      }
      if (typeof attCtx.effect === 'function') attCtx.effect(() => restore, 'codex-replica: capture user image originals')
    })
  }
}

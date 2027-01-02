// Host-level bundle row that registers Codex Replica provider bridge routes.
//
// The row accepts either a `bindings` array (the settings-managed form) or a
// legacy single-provider config object; each binding registers one DSH LLM
// adapter whose requests are shaped by this bundle's Codex Responses transport.

import { normalizeBindings } from './bridge-config.js'
import { bindingRuntimeConfig } from './bridge-compat.js'
import { registerBridgeSettingsRoutes } from './bridge-settings.js'
import { createCodexForwardingAdapter } from './provider.js'
import { createCodexResponsesAdapter } from './responses-transport.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import {
  registerBridgeCatalogOptions,
  registerBridgeEnvironmentTimezone,
  registerBridgeExtraTools,
  registerBridgeRequirements,
  registerBridgeReviewModel,
  registerSubscriptionProviderConfig,
} from './preset-config.js'
import { createHash } from 'node:crypto'
import {
  isImageOriginalPreservable,
  rememberImageName,
  rememberImageOriginal,
  rememberImageUnprocessable,
} from './image-originals.js'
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

const ACCEPTED_IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const CORDIS_ORIGINAL = Symbol.for('cordis.original')
const ORIGINAL_METHOD = Symbol.for('codex-replica.original-method')

// Cordis wraps services in a traceable Proxy: reads of function properties
// return fresh shadow functions, so identity checks through the Proxy never
// match and writes must be compared/restored against the unwrapped target.
function unwrapCordisValue(value) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return value
  let original
  try {
    original = value[CORDIS_ORIGINAL]
  } catch {
    return value
  }
  return original === undefined || original === null ? value : original
}

// Wrappers carry the raw method they replaced so a re-install replaces the
// previous wrapper instead of stacking another layer around it.
function unwrappedOriginalMethod(method) {
  if (typeof method !== 'function') return method
  let original
  try {
    original = method[ORIGINAL_METHOD]
  } catch {
    return method
  }
  return typeof original === 'function' ? original : method
}

function markWrappedMethod(wrapper, original) {
  Object.defineProperty(wrapper, ORIGINAL_METHOD, { value: original, configurable: true })
  return wrapper
}

const IMAGE_ADMISSION_ERROR_CODES = new Set([
  'INVALID_IMAGE',
  'IMAGE_TYPE_MISMATCH',
  'UNSUPPORTED_IMAGE_TYPE',
  'INVALID_IMAGE_BASE64',
  'IMAGE_TOO_LARGE',
  'IMAGE_TOO_MANY_PIXELS',
  'IMAGE_DIMENSION_TOO_LARGE',
  'TOO_MANY_IMAGES',
  'IMAGES_TOO_LARGE',
])

function isImageAdmissionError(error) {
  return typeof error?.code === 'string' && IMAGE_ADMISSION_ERROR_CODES.has(error.code)
}

function displayImageName(value) {
  if (typeof value !== 'string') return undefined
  const clean = value
    .slice(Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\')) + 1)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 255)
  return clean === '' ? undefined : clean
}

function originalImageKey(input, rawName, mediaType) {
  const bytes = input?.data instanceof Uint8Array ? Buffer.from(input.data) : Buffer.alloc(0)
  const digest = createHash('sha256')
    .update('codex-replica-image-key-v1\0')
    .update(typeof mediaType === 'string' ? mediaType : '')
    .update('\0')
    .update(typeof rawName === 'string' ? rawName : '')
    .update('\0')
    .update(bytes)
    .digest('hex')
  return `sha256:${digest}`
}

function enrichImageRef(ref, rawName, input, mediaType) {
  if (ref === null || typeof ref !== 'object') return ref
  const metadata = {}
  if (typeof rawName === 'string') metadata.codexClientPath = rawName
  if (input?.data instanceof Uint8Array) {
    metadata.codexImageKey = originalImageKey(input, rawName, mediaType)
  }
  return Object.keys(metadata).length === 0 ? ref : { ...ref, ...metadata }
}

function syntheticUnprocessableRef(input) {
  const rawName = typeof input?.name === 'string' ? input.name : undefined
  const detected = sniffImageMediaType(input?.data)
  const declared = typeof input?.mediaType === 'string' && ACCEPTED_IMAGE_MEDIA_TYPES.has(input.mediaType)
    ? input.mediaType
    : undefined
  const mediaType = detected ?? declared ?? 'image/png'
  const bytes = input?.data instanceof Uint8Array ? input.data : Buffer.alloc(0)
  const digest = createHash('sha256')
    .update('codex-replica-unprocessable-v1\0')
    .update(mediaType)
    .update('\0')
    .update(rawName ?? '')
    .update('\0')
    .update(Buffer.from(bytes))
    .digest('hex')
  const ref = {
    attachmentId: `sha256:${digest}`,
    mediaType,
    bytes: Math.max(1, bytes.byteLength),
    width: 1,
    height: 1,
    ...(displayImageName(rawName) === undefined ? {} : { name: displayImageName(rawName) }),
    ...(rawName === undefined ? {} : { codexClientPath: rawName }),
    codexImageKey: `sha256:${digest}`,
  }
  rememberImageUnprocessable(ref, rawName === undefined ? {} : { name: rawName })
  return ref
}

function rememberAdmittedImage(ref, input, rawName, mediaType) {
  if (ref === null || typeof ref !== 'object') return
  if (isImageOriginalPreservable(ref, mediaType)) {
    if (input?.data !== undefined) {
      rememberImageOriginal(ref, input.data, mediaType, rawName === undefined ? {} : { name: rawName })
    } else if (rawName !== undefined) {
      rememberImageName(ref, rawName)
    }
    return
  }
  if (rawName !== undefined) rememberImageName(ref, rawName)
}

function chunkImageCandidates(candidates, limits) {
  const maxImages = Number.isSafeInteger(limits?.maxImagesPerMessage) && limits.maxImagesPerMessage > 0
    ? limits.maxImagesPerMessage
    : 20
  const maxBytes = Number.isFinite(limits?.maxMessageImageBytes) && limits.maxMessageImageBytes > 0
    ? limits.maxMessageImageBytes
    : 200 * 1024 * 1024
  const chunks = []
  let current = []
  let bytes = 0
  for (const candidate of candidates) {
    const size = candidate.input?.data?.byteLength ?? 0
    if (current.length > 0 && (current.length >= maxImages || bytes + size > maxBytes)) {
      chunks.push(current)
      current = []
      bytes = 0
    }
    current.push(candidate)
    bytes += size
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

async function sniffUploadedStream(request) {
  const iterator = request?.data?.[Symbol.asyncIterator]?.()
  if (iterator === undefined) return undefined
  const prefix = []
  let sniffBytes = Buffer.alloc(0)
  while (sniffBytes.length < 12) {
    const next = await iterator.next()
    if (next.done) break
    const value = next.value
    const chunk = value instanceof Uint8Array ? value : new Uint8Array(value ?? [])
    if (chunk.byteLength === 0) continue
    prefix.push(chunk)
    if (sniffBytes.length < 12) {
      const remaining = 12 - sniffBytes.length
      sniffBytes = Buffer.concat([sniffBytes, Buffer.from(chunk.subarray(0, Math.min(chunk.byteLength, remaining)))])
    }
    if (sniffImageMediaType(sniffBytes) !== undefined && sniffBytes.length >= 12) break
  }
  const detected = sniffImageMediaType(sniffBytes)
  const replay = (async function* () {
    for (const chunk of prefix) yield chunk
    while (true) {
      const next = await iterator.next()
      if (next.done) break
      yield next.value
    }
  })()
  return { detected, replay }
}

function normalizeImageCandidate(input, index) {
  const rawName = typeof input?.name === 'string' ? input.name : undefined
  if (input?.data instanceof Uint8Array) {
    const detected = sniffImageMediaType(input.data)
    if (detected === undefined) {
      return { index, rawName, mediaType: input.mediaType, input: null, placeholder: true }
    }
    const normalized = detected !== input.mediaType ? { ...input, mediaType: detected } : input
    return { index, rawName, mediaType: detected, input: normalized, placeholder: false }
  }
  return { index, rawName, mediaType: input?.mediaType, input, placeholder: false }
}

async function admitImageCandidates({ store, originalSaveImages, inputs }) {
  const results = new Array(inputs.length)
  const candidates = []
  for (let index = 0; index < inputs.length; index += 1) {
    const candidate = normalizeImageCandidate(inputs[index], index)
    if (candidate.placeholder) results[index] = syntheticUnprocessableRef(inputs[index])
    else candidates.push(candidate)
  }
  const admitOne = async (candidate) => {
    try {
      const refs = await originalSaveImages.call(store, [candidate.input])
      const stored = Array.isArray(refs) ? refs[0] : undefined
      const ref = enrichImageRef(stored, candidate.rawName, candidate.input, candidate.mediaType)
      if (ref !== undefined) rememberAdmittedImage(ref, candidate.input, candidate.rawName, candidate.mediaType)
      return ref
    } catch (error) {
      if (!isImageAdmissionError(error)) throw error
      return syntheticUnprocessableRef(candidate.input)
    }
  }
  const candidatesByChunk = chunkImageCandidates(candidates, store?.imageLimits)
  for (const chunk of candidatesByChunk) {
    let refs
    try {
      refs = await originalSaveImages.call(store, chunk.map((candidate) => candidate.input))
    } catch (error) {
      if (!isImageAdmissionError(error)) throw error
      for (const candidate of chunk) {
        results[candidate.index] = await admitOne(candidate)
      }
      continue
    }
    if (!Array.isArray(refs)) return refs
    for (let offset = 0; offset < chunk.length; offset += 1) {
      const candidate = chunk[offset]
      const ref = enrichImageRef(refs[offset], candidate.rawName, candidate.input, candidate.mediaType)
      results[candidate.index] = ref
      rememberAdmittedImage(ref, candidate.input, candidate.rawName, candidate.mediaType)
    }
  }
  return results
}

export const name = 'codex-replica-provider'
export const inject = ['llm']

export function resolveTransport(config = {}) {
  const transport = config.transport ?? 'responses'
  if (transport === 'responses') return 'responses'
  if (transport === 'chat-completions' || transport === 'forward') return 'chat-completions'
  throw new Error(`codex-replica: unsupported transport "${String(transport)}" (expected responses, chat-completions, or forward)`)
}

/**
 * Keep a bridge adapter's delegated retry policy in sync with its upstream
 * provider route. DSH snapshots `providerRetryPolicy()` during adapter
 * registration; when this bridge registers before the upstream route exists
 * (or the upstream policy changes), re-register the route on adapter updates.
 */
export function watchUpstreamRetryPolicy(ctx, handle, routes, adapter) {
  if (typeof ctx?.on !== 'function' || typeof handle?.replace !== 'function'
    || typeof adapter?.providerRetryPolicy !== 'function' || !Array.isArray(routes) || routes.length === 0) {
    return () => {}
  }
  const snapshot = () => {
    try {
      return JSON.stringify(adapter.providerRetryPolicy(routes[0]) ?? null)
    } catch {
      return 'null'
    }
  }
  let last = snapshot()
  const dispose = ctx.on('llm/adapters-updated', () => {
    const next = snapshot()
    if (next === last) return
    const previous = last
    last = next
    try {
      handle.replace(routes)
    } catch {
      last = previous
    }
  })
  return typeof dispose === 'function' ? dispose : () => {}
}

export function apply(ctx, config = {}) {
  const bindings = normalizeBindings(config)
  const enabledBindings = bindings.filter((binding) => binding.enabled !== false)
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
      disposers.push(registerBridgeRequirements(binding.provider, {
        requirementsLayers: binding.requirementsLayers,
        requirementsPath: binding.requirementsPath,
      }))
      disposers.push(registerBridgeCatalogOptions(binding.provider, {
        modelCatalogJson: binding.modelCatalogJson,
        catalogPath: binding.catalogPath,
        codexHome: binding.codexHome,
        codexProfile: binding.codexProfile,
        env: binding.env,
      }))
      disposers.push(registerBridgeExtraTools(binding.provider, binding.extraTools))
      if (binding.auth === 'subscription') {
        disposers.push(registerSubscriptionProviderConfig(binding.provider, {
          auth: binding.auth,
          baseURL: binding.baseURL,
          codexHome: binding.codexHome ?? config.codexHome,
          originator: config.originator,
        }))
      }
      disposers.push(registerBridgeReviewModel(binding.provider, binding.reviewModel ?? binding.review_model))
      disposers.push(registerBridgeEnvironmentTimezone(
        binding.provider,
        binding.environmentTimezone
          ?? binding.environment_timezone
          ?? (binding.auth === 'subscription' ? 'auto' : undefined),
        binding.auth,
      ))
      const transport = resolveTransport(binding)
      const runtimeConfig = bindingRuntimeConfig(binding)
      const adapter = transport === 'responses'
        ? createCodexResponsesAdapter(ctx, runtimeConfig)
        : createCodexForwardingAdapter(ctx, runtimeConfig)
      const handle = ctx.llm.registerAdapter([binding.provider], adapter)
      disposers.push(handle)
      disposers.push(watchUpstreamRetryPolicy(ctx, handle, [binding.provider], adapter))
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
  // The host attachment services are shared by every preset in the profile at
  // the top-level plugin row, so install these wrappers only when the bridge
  // actually has an enabled binding and scope their behavior to Codex-preset
  // sessions/calls. Non-Codex callers keep the host admission limits,
  // validation, and MIME rejection.
  const codexImageContext = new AsyncLocalStorage()
  const readService = (name) => {
    try {
      return typeof ctx.get === 'function' ? ctx.get(name) : undefined
    } catch {
      return undefined
    }
  }
  const sessionPreset = (session) => {
    try {
      const events = session?.snapshotEvents?.() ?? []
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]
        if (event?.type === 'agent-preset/selected' && typeof event.data?.agentPreset === 'string') {
          return event.data.agentPreset
        }
      }
    } catch {
      // Preset metadata is best effort on minimal harnesses.
    }
    const header = session?.header
    if (typeof header?.agentPreset === 'string' && header.agentPreset.length > 0) {
      return header.agentPreset
    }
    return undefined
  }
  const hasSessionRoster = () => readService('agents') !== undefined || readService('sessions') !== undefined
  const resolveSession = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
    const agents = readService('agents')
    const agent = agents?.get?.(sessionId)
    if (agent?.session !== undefined && agent.session !== null) return agent.session
    const sessions = readService('sessions')
    return sessions?.get?.(sessionId)
  }
  const liveSessionList = () => {
    const sessions = []
    const seen = new Set()
    const add = (session) => {
      if (session === null || typeof session !== 'object') return
      const key = session.id ?? session
      if (seen.has(key)) return
      seen.add(key)
      sessions.push(session)
    }
    try {
      const agents = readService('agents')
      const list = agents?.list?.()
      if (Array.isArray(list)) for (const agent of list) add(agent?.session)
    } catch {
      // Fall through to the sessions service.
    }
    try {
      const sessionsService = readService('sessions')
      const list = sessionsService?.list?.()
      if (Array.isArray(list)) for (const session of list) add(session)
    } catch {
      // Best effort only.
    }
    return sessions
  }
  const isCodexUploadSession = (sessionId) => {
    // Minimal harnesses without session services keep the legacy Codex path.
    if (!hasSessionRoster()) return true
    const session = resolveSession(sessionId)
    if (session === undefined) return false
    return sessionPreset(session) === 'codex'
  }
  const currentInitiatorPreset = () => {
    try {
      const agents = readService('agents')
      const agent = typeof agents?.currentInitiator === 'function' ? agents.currentInitiator() : undefined
      if (agent === null || typeof agent !== 'object') return undefined
      const session = agent.session ?? resolveSession(agent.id)
      return session === undefined ? undefined : sessionPreset(session)
    } catch {
      return undefined
    }
  }
  const codexAdmissionForSession = (sessionId) => {
    // Without session services the legacy Codex heuristic still applies.
    if (!hasSessionRoster()) return undefined
    const session = resolveSession(sessionId)
    if (session === undefined) return false
    return sessionPreset(session) === 'codex'
  }
  const scopedCodexAdmission = () => {
    const scoped = codexImageContext.getStore()
    if (scoped === true || scoped === false) return scoped
    if (scoped !== null && typeof scoped === 'object' && typeof scoped.sessionId === 'string') {
      return codexAdmissionForSession(scoped.sessionId)
    }
    return undefined
  }
  const isCodexCallContext = () => {
    const scoped = scopedCodexAdmission()
    if (scoped === true) return true
    if (scoped === false) return false
    const initiatorPreset = currentInitiatorPreset()
    if (typeof initiatorPreset === 'string' && initiatorPreset.length > 0) {
      return initiatorPreset === 'codex'
    }
    if (!hasSessionRoster()) return true
    const sessions = liveSessionList()
    if (sessions.length === 0) return false
    return sessions.every((session) => sessionPreset(session) === 'codex')
  }
  const scopePromptService = (service, methodName, sessionIdOfArgs) => {
    if (service === undefined || service === null) return () => {}
    const target = unwrapCordisValue(service)
    if (target === null || (typeof target !== 'object' && typeof target !== 'function')) return () => {}
    if (typeof target[methodName] !== 'function') return () => {}
    const original = unwrappedOriginalMethod(target[methodName])
    const wrapped = function (...args) {
      const sessionId = sessionIdOfArgs(args)
      // Resolve live sessions immediately; cold resumes are attributed when
      // admission runs after the host has made the session live.
      const scope = typeof sessionId === 'string' && sessionId.length > 0
        ? { sessionId }
        : codexAdmissionForSession(sessionId)
      if (scope === undefined) return original.apply(this, args)
      return codexImageContext.run(scope, () => original.apply(this, args))
    }
    markWrappedMethod(wrapped, original)
    target[methodName] = wrapped
    return () => {
      if (target[methodName] === wrapped) target[methodName] = original
    }
  }
  const hasCodexImageRef = (content) => Array.isArray(content) && content.some((part) =>
    part?.type === 'image'
    && part.attachment !== null
    && typeof part.attachment === 'object'
    && (typeof part.attachment.codexImageKey === 'string' || typeof part.attachment.codexClientPath === 'string'))
  if (enabledBindings.length > 0 && typeof ctx.inject === 'function') {
    ctx.inject(['attachments'], (attCtx) => {
      const store = attCtx.attachments
      const target = unwrapCordisValue(store)
      if (store === undefined || store === null || typeof target?.saveImages !== 'function') return
      const originalSaveImages = unwrappedOriginalMethod(target.saveImages)
      const originalSaveImage = typeof target.saveImage === 'function'
        ? unwrappedOriginalMethod(target.saveImage)
        : undefined
      const originalAdmitPromptContent = typeof target.admitPromptContent === 'function'
        ? unwrappedOriginalMethod(target.admitPromptContent)
        : undefined
      const wrappedSaveImages = async function (inputs) {
        if (!Array.isArray(inputs) || inputs.length === 0) return originalSaveImages.call(store, inputs)
        if (!isCodexCallContext()) return originalSaveImages.call(store, inputs)
        return admitImageCandidates({ store, originalSaveImages, inputs })
      }
      const wrappedSaveImage = async function (input) {
        if (!isCodexCallContext()) return originalSaveImage.call(store, input)
        const detected = sniffImageMediaType(input?.data)
        const normalized = detected !== undefined && detected !== input?.mediaType ? { ...input, mediaType: detected } : input
        const rawName = typeof input?.name === 'string' ? input.name : undefined
        const stored = await originalSaveImage.call(store, normalized)
        const ref = enrichImageRef(stored, rawName, normalized, detected ?? input?.mediaType)
        rememberAdmittedImage(ref, normalized, rawName, detected ?? input?.mediaType)
        return ref
      }
      const wrappedAdmitPromptContent = async function (content) {
        if (!Array.isArray(content)) return originalAdmitPromptContent.call(store, content)
        const scoped = scopedCodexAdmission()
        const codex = scoped === true
          || (scoped !== false && (hasCodexImageRef(content) || isCodexCallContext()))
        if (!codex) return codexImageContext.run(false, () => originalAdmitPromptContent.call(store, content))
        const hasStoredImage = content.some((part) => part?.type === 'image' && 'attachment' in part)
        if (!hasStoredImage) {
          return codexImageContext.run(true, () => originalAdmitPromptContent.call(store, content))
        }
        // Host admitPromptContent pre-checks the combined stored+encoded count
        // and aggregate bytes against maxImagesPerMessage/maxMessageImageBytes
        // before reaching saveImages. Admit encoded parts through the original
        // method (preserving canonical base64 and AttachmentError semantics;
        // saveImages is already chunked by our wrapper), then reassemble the
        // ordered result with stored refs passed through unchanged.
        const encodedParts = content.filter((part) => part?.type === 'image' && !('attachment' in part))
        const admittedEncoded = encodedParts.length === 0
          ? []
          : await codexImageContext.run(true, () => originalAdmitPromptContent.call(store, encodedParts))
        let next = 0
        return content.map((part) => {
          if (part?.type === 'text') return { type: 'text', text: part.text }
          if (part?.type === 'file') return { type: 'file', attachment: part.attachment }
          if (part?.type === 'image') {
            if ('attachment' in part) return { type: 'image', attachment: part.attachment }
            return { type: 'image', attachment: admittedEncoded[next++]?.attachment }
          }
          return part
        })
      }
      markWrappedMethod(wrappedSaveImages, originalSaveImages)
      if (originalSaveImage !== undefined) markWrappedMethod(wrappedSaveImage, originalSaveImage)
      if (originalAdmitPromptContent !== undefined) {
        markWrappedMethod(wrappedAdmitPromptContent, originalAdmitPromptContent)
      }
      target.saveImages = wrappedSaveImages
      if (originalSaveImage !== undefined) target.saveImage = wrappedSaveImage
      if (originalAdmitPromptContent !== undefined) target.admitPromptContent = wrappedAdmitPromptContent
      const restore = () => {
        if (target.saveImages === wrappedSaveImages) target.saveImages = originalSaveImages
        if (originalSaveImage !== undefined && target.saveImage === wrappedSaveImage) {
          target.saveImage = originalSaveImage
        }
        if (originalAdmitPromptContent !== undefined && target.admitPromptContent === wrappedAdmitPromptContent) {
          target.admitPromptContent = originalAdmitPromptContent
        }
      }
      if (typeof attCtx.effect === 'function') attCtx.effect(() => restore, 'codex-replica: capture user image originals')
    })
  }
  if (enabledBindings.length > 0 && typeof ctx.inject === 'function') {
    // Host prompt admission calls carry no session id, so attribute them by
    // wrapping the session-controller and subagent prompt entries. The
    // async-local scope reaches attachments.admitPromptContent and nested
    // saveImages calls without changing standard-provider admission.
    ctx.inject(['sessionController'], (sessionCtx) => {
      const restore = scopePromptService(
        sessionCtx.sessionController,
        'prompt',
        (args) => args[0]?.sessionId,
      )
      if (typeof sessionCtx.effect === 'function') {
        sessionCtx.effect(() => restore, 'codex-replica: scope session prompt image admission')
      }
    })
    ctx.inject(['subagents'], (subagentCtx) => {
      const restore = scopePromptService(
        subagentCtx.subagents,
        'prompt',
        (args) => args[0]?.childSessionId,
      )
      if (typeof subagentCtx.effect === 'function') {
        subagentCtx.effect(() => restore, 'codex-replica: scope subagent prompt image admission')
      }
    })
  }
  if (enabledBindings.length > 0 && typeof ctx.inject === 'function') {
    ctx.inject(['fileUploads'], (uploadCtx) => {
      const fileUploads = uploadCtx.fileUploads
      const target = unwrapCordisValue(fileUploads)
      if (fileUploads === undefined || fileUploads === null || typeof target?.uploadImageStream !== 'function') return
      const originalUploadImageStream = unwrappedOriginalMethod(target.uploadImageStream)
      const wrappedUploadImageStream = async function (request) {
        if (!isCodexUploadSession(request?.sessionId)) {
          return codexImageContext.run(false, () => originalUploadImageStream.call(this, request))
        }
        const declared = typeof request?.mediaType === 'string' ? request.mediaType : ''
        if (ACCEPTED_IMAGE_MEDIA_TYPES.has(declared)) {
          return codexImageContext.run(true, () => originalUploadImageStream.call(this, request))
        }
        // The host rejects declared MIME types outside imageLimits.mediaTypes
        // before reading bytes or calling the chunked saveImages wrapper. Peek
        // at the stream prefix, sniff bytes like Codex, and replay the complete
        // stream under a supported declaration: valid images are corrected to
        // their sniffed MIME; unsupported bytes become the official placeholder.
        const peeked = await sniffUploadedStream(request)
        if (peeked === undefined) return codexImageContext.run(true, () => originalUploadImageStream.call(this, request))
        return codexImageContext.run(true, () => originalUploadImageStream.call(this, {
          ...request,
          data: peeked.replay,
          mediaType: peeked.detected ?? 'image/png',
        }))
      }
      markWrappedMethod(wrappedUploadImageStream, originalUploadImageStream)
      target.uploadImageStream = wrappedUploadImageStream
      const restoreUploads = () => {
        if (target.uploadImageStream === wrappedUploadImageStream) {
          target.uploadImageStream = originalUploadImageStream
        }
      }
      if (typeof uploadCtx.effect === 'function') {
        uploadCtx.effect(() => restoreUploads, 'codex-replica: sniff unsupported image upload MIME')
      }
    })
  }
}

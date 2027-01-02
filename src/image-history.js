// Codex-compatible prompt image inspection and history preparation.
//
// Official Codex (Legacy image decoder, SafeImageDecoder feature disabled)
// supports PNG, JPEG, GIF, and WebP only. PNG/JPEG/WebP bytes are preserved
// when they already fit the model's dimension/patch budget; GIF is always
// re-encoded to PNG, and oversized PNG/JPEG/WebP images are resized to the
// exact official dimensions and re-encoded in their source format (JPEG
// quality 85, lossless WebP). ICC (RGB profiles only) and EXIF metadata are
// copied onto re-encoded outputs.
//
// The byte-exact Rust encoders/resizer are not available in the bundle. When
// the host ships sharp (DSH's attachment-local dependency), we use it through
// a bounded synchronous helper to approximate resize/re-encode dimensions,
// format, and metadata; otherwise the raw bytes are kept as a fallback.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { inflateSync } from 'node:zlib'
import { resolveHostPackageEntry } from './mcp-host-bridge.js'

export const IMAGE_PROCESSING_PLACEHOLDER = 'image content omitted because it could not be processed'
export const IMAGE_REMOTE_PLACEHOLDER = 'image content omitted because remote image URLs are not supported'
export const IMAGE_TOO_LARGE_PLACEHOLDER = 'image content omitted because it exceeded the supported size limit; use a smaller image'
export const IMAGE_LOW_DETAIL_PLACEHOLDER = "image content omitted because detail 'low' is not supported; use 'high', 'original', or 'auto'"
export const MAX_PROMPT_IMAGE_INPUT_BYTES = 1024 * 1024 * 1024
// Legacy decode_data_url uses MAX_PROMPT_IMAGE_INPUT_BYTES for both the
// base64 payload and decoded byte limits.
export const MAX_PROMPT_IMAGE_BASE64_BYTES = MAX_PROMPT_IMAGE_INPUT_BYTES
export const PROMPT_IMAGE_PATCH_SIZE = 32
export const ORIGINAL_DETAIL_LIMITS = Object.freeze({ maxDimension: 6000, maxPatches: 10_000 })
export const HIGH_DETAIL_LIMITS = Object.freeze({ maxDimension: 2048, maxPatches: 2_500 })
// Hard PNG inspection bounds applied before zlib inflation. The resize limits
// above are resize budgets, not decode limits: larger source images are
// accepted and downscaled, while absurd IHDR dimensions and decompression
// bombs are rejected without allocating unbounded output.
export const PNG_MAX_DIMENSION = 65_536
export const PNG_MAX_PIXELS = 64_000_000
export const PNG_MAX_RAW_BYTES = 64 * 1024 * 1024
export const PNG_MAX_IDAT_BYTES = PNG_MAX_RAW_BYTES + 1024 * 1024

const ADAM7_PASSES = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
]

function pngChannels(colorType) {
  return colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4
}

function pngExpectedRawBytes(width, height, channels, bitDepth, interlace) {
  const rowBytes = (passWidth) => Math.ceil((passWidth * channels * bitDepth) / 8)
  if (interlace === 0) return (rowBytes(width) + 1) * height
  let total = 0
  for (const [xStart, yStart, xStep, yStep] of ADAM7_PASSES) {
    if (width <= xStart || height <= yStart) continue
    const passWidth = Math.ceil((width - xStart) / xStep)
    const passHeight = Math.ceil((height - yStart) / yStep)
    if (passWidth <= 0 || passHeight <= 0) continue
    total += (rowBytes(passWidth) + 1) * passHeight
  }
  return total
}

function decodeCanonicalBase64(payload) {
  if (typeof payload !== 'string' || payload.length === 0 || payload.length % 4 !== 0) return undefined
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(payload)) return undefined
  const bytes = Buffer.from(payload, 'base64')
  return bytes.toString('base64') === payload ? bytes : undefined
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value >>> 1) ^ (0xedb88320 & -(value & 1))
    }
    table[index] = value >>> 0
  }
  return table
})()

function crc32(bytes) {
  let crc = 0xffffffff
  for (let index = 0; index < bytes.length; index += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function inspectPng(bytes) {
  if (bytes.length < 33
    || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47
    || bytes[4] !== 0x0d || bytes[5] !== 0x0a || bytes[6] !== 0x1a || bytes[7] !== 0x0a) {
    return undefined
  }
  let offset = 8
  let width
  let height
  let bitDepth
  let colorType
  let interlace
  let expectedRawBytes
  let idatBytes = 0
  let sawPalette = false
  let sawIend = false
  const idat = []
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset)
    const type = bytes.subarray(offset + 4, offset + 8).toString('ascii')
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > bytes.length) return undefined
    const data = bytes.subarray(dataStart, dataEnd)
    if (type === 'IDAT') {
      idatBytes += length
      if (idatBytes > PNG_MAX_IDAT_BYTES) return undefined
    }
    const expectedCrc = bytes.readUInt32BE(dataEnd)
    if (crc32(bytes.subarray(offset + 4, dataEnd)) !== expectedCrc) return undefined
    if (type === 'IHDR') {
      if (length !== 13 || width !== undefined) return undefined
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      if (width === 0 || height === 0 || data[10] !== 0 || data[11] !== 0 || (data[12] !== 0 && data[12] !== 1)) return undefined
      const validDepth = colorType === 0 ? [1, 2, 4, 8, 16]
        : colorType === 2 ? [8, 16]
          : colorType === 3 ? [1, 2, 4, 8]
            : colorType === 4 ? [8, 16]
              : colorType === 6 ? [8, 16]
                : undefined
      if (validDepth === undefined || !validDepth.includes(bitDepth)) return undefined
      interlace = data[12]
      if (width > PNG_MAX_DIMENSION || height > PNG_MAX_DIMENSION || width * height > PNG_MAX_PIXELS) return undefined
      const channels = pngChannels(colorType)
      expectedRawBytes = pngExpectedRawBytes(width, height, channels, bitDepth, interlace)
      if (!Number.isSafeInteger(expectedRawBytes) || expectedRawBytes <= 0 || expectedRawBytes > PNG_MAX_RAW_BYTES) return undefined
    } else if (type === 'PLTE') {
      sawPalette = true
    } else if (type === 'IDAT') {
      if (width === undefined) return undefined
      idat.push(data)
    } else if (type === 'IEND') {
      if (length !== 0) return undefined
      sawIend = true
      offset = dataEnd + 4
      break
    }
    offset = dataEnd + 4
  }
  if (!sawIend || width === undefined || expectedRawBytes === undefined || idat.length === 0 || (colorType === 3 && !sawPalette)) return undefined
  let raw
  try {
    raw = inflateSync(Buffer.concat(idat, idatBytes), { maxOutputLength: expectedRawBytes })
  } catch {
    return undefined
  }
  if (raw.length !== expectedRawBytes) return undefined
  return { format: 'png', mime: 'image/png', width, height }
}

function inspectJpeg(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined
  let offset = 2
  let width
  let height
  let sawSos = false
  let sawEoi = false
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return undefined
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1
    if (offset >= bytes.length) return undefined
    const marker = bytes[offset]
    offset += 1
    if (marker === 0xd9) {
      sawEoi = true
      break
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (marker === 0x00 || offset + 2 > bytes.length) return undefined
    const length = bytes.readUInt16BE(offset)
    if (length < 2 || offset + length > bytes.length) return undefined
    const segment = bytes.subarray(offset + 2, offset + length)
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) {
      if (segment.length < 6 || width !== undefined) return undefined
      height = segment.readUInt16BE(1)
      width = segment.readUInt16BE(3)
      if (width === 0 || height === 0) return undefined
    }
    offset += length
    if (marker === 0xda) {
      sawSos = true
      if (bytes.indexOf(Buffer.from([0xff, 0xd9]), offset) >= 0) sawEoi = true
      break
    }
  }
  if (width === undefined || !sawSos || !sawEoi) return undefined
  return { format: 'jpeg', mime: 'image/jpeg', width, height }
}

function inspectGif(bytes) {
  if (bytes.length < 14) return undefined
  const header = bytes.subarray(0, 6).toString('ascii')
  if (header !== 'GIF87a' && header !== 'GIF89a') return undefined
  const width = bytes.readUInt16LE(6)
  const height = bytes.readUInt16LE(8)
  if (width === 0 || height === 0) return undefined
  const packed = bytes[10]
  let offset = 13
  if ((packed & 0x80) !== 0) offset += 3 * (1 << ((packed & 0x07) + 1))
  if (offset > bytes.length) return undefined
  let sawImage = false
  let sawTrailer = false
  while (offset < bytes.length) {
    const introducer = bytes[offset]
    offset += 1
    if (introducer === 0x3b) {
      sawTrailer = true
      break
    }
    if (introducer === 0x21) {
      if (offset >= bytes.length) return undefined
      offset += 1
      for (;;) {
        if (offset >= bytes.length) return undefined
        const size = bytes[offset]
        offset += 1
        if (size === 0) break
        offset += size
        if (offset > bytes.length) return undefined
      }
      continue
    }
    if (introducer === 0x2c) {
      if (offset + 9 > bytes.length) return undefined
      const localPacked = bytes[offset + 8]
      offset += 9
      if ((localPacked & 0x80) !== 0) offset += 3 * (1 << ((localPacked & 0x07) + 1))
      if (offset >= bytes.length) return undefined
      offset += 1 // LZW minimum code size
      for (;;) {
        if (offset >= bytes.length) return undefined
        const size = bytes[offset]
        offset += 1
        if (size === 0) break
        offset += size
        if (offset > bytes.length) return undefined
      }
      sawImage = true
      continue
    }
    return undefined
  }
  if (!sawImage || !sawTrailer) return undefined
  return { format: 'gif', mime: 'image/gif', width, height }
}

function inspectWebp(bytes) {
  if (bytes.length < 16
    || bytes.subarray(0, 4).toString('ascii') !== 'RIFF'
    || bytes.subarray(8, 12).toString('ascii') !== 'WEBP') {
    return undefined
  }
  const riffSize = bytes.readUInt32LE(4)
  if (riffSize < 4 || riffSize + 8 > bytes.length) return undefined
  let offset = 12
  let canvasWidth
  let canvasHeight
  let frameWidth
  let frameHeight
  let sawImage = false
  while (offset + 8 <= bytes.length && offset + 8 <= riffSize + 8) {
    const kind = bytes.subarray(offset, offset + 4).toString('ascii')
    const size = bytes.readUInt32LE(offset + 4)
    const start = offset + 8
    const end = start + size
    if (end > bytes.length) return undefined
    const data = bytes.subarray(start, end)
    if (kind === 'VP8X') {
      if (data.length < 10) return undefined
      canvasWidth = data.readUIntLE(4, 3) + 1
      canvasHeight = data.readUIntLE(7, 3) + 1
    } else if (kind === 'VP8 ') {
      if (data.length < 10 || data[3] !== 0x9d || data[4] !== 0x01 || data[5] !== 0x2a) return undefined
      frameWidth = data.readUInt16LE(6) & 0x3fff
      frameHeight = data.readUInt16LE(8) & 0x3fff
      if (frameWidth === 0 || frameHeight === 0) return undefined
      sawImage = true
    } else if (kind === 'VP8L') {
      if (data.length < 5 || data[0] !== 0x2f) return undefined
      const bits = data.readUInt32LE(1)
      frameWidth = (bits & 0x3fff) + 1
      frameHeight = ((bits >>> 14) & 0x3fff) + 1
      sawImage = true
    } else if (kind === 'ANMF') {
      sawImage = true
    }
    offset = end + (size % 2)
  }
  if (!sawImage) return undefined
  const width = canvasWidth ?? frameWidth
  const height = canvasHeight ?? frameHeight
  if (width === undefined || height === undefined || width === 0 || height === 0) return undefined
  return { format: 'webp', mime: 'image/webp', width, height }
}

export function inspectImageBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return undefined
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50) return inspectPng(buffer)
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xd8) return inspectJpeg(buffer)
  if (buffer.length >= 6 && (buffer.subarray(0, 6).toString('ascii') === 'GIF87a' || buffer.subarray(0, 6).toString('ascii') === 'GIF89a')) return inspectGif(buffer)
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return inspectWebp(buffer)
  return undefined
}

function dimensionsFit(width, height, limits) {
  const patchesWide = Math.ceil(width / PROMPT_IMAGE_PATCH_SIZE)
  const patchesHigh = Math.ceil(height / PROMPT_IMAGE_PATCH_SIZE)
  return width <= limits.maxDimension
    && height <= limits.maxDimension
    && patchesWide * patchesHigh <= limits.maxPatches
}

export function promptImageOutputDimensions(width, height, limits) {
  const sourceWidth = Math.max(1, width)
  const sourceHeight = Math.max(1, height)
  if (dimensionsFit(sourceWidth, sourceHeight, limits)) return [sourceWidth, sourceHeight]
  const maxDimensionScale = Math.min(limits.maxDimension / Math.max(sourceWidth, sourceHeight), 1)
  const scaledWidth = Math.max(1, Math.round(sourceWidth * maxDimensionScale))
  const scaledHeight = Math.max(1, Math.round(sourceHeight * maxDimensionScale))
  if (dimensionsFit(scaledWidth, scaledHeight, limits)) return [scaledWidth, scaledHeight]
  const patchSize = PROMPT_IMAGE_PATCH_SIZE
  let scale = Math.sqrt((patchSize * patchSize * limits.maxPatches) / scaledWidth / scaledHeight)
  const scaledPatchesWide = (scaledWidth * scale) / patchSize
  const scaledPatchesHigh = (scaledHeight * scale) / patchSize
  scale *= Math.min(Math.floor(scaledPatchesWide) / scaledPatchesWide, Math.floor(scaledPatchesHigh) / scaledPatchesHigh)
  return [
    Math.max(1, Math.floor(scaledWidth * scale)),
    Math.max(1, Math.floor(scaledHeight * scale)),
  ]
}

export function resolveImageResizeLimits(rlite, modelProfile) {
  if (rlite !== undefined) return ORIGINAL_DETAIL_LIMITS
  return modelProfile?.supportsImageDetailOriginal === false ? HIGH_DETAIL_LIMITS : ORIGINAL_DETAIL_LIMITS
}

const SHARP_HELPER_SCRIPT = `
let sharp
try {
  sharp = require(process.env.SHARP_ENTRY)
} catch (error) {
  process.stdout.write(JSON.stringify({ unavailable: true, error: String(error && error.message || error) }))
  process.exit(0)
}
const fs = require('fs')
const input = JSON.parse(fs.readFileSync(0, 'utf8'))
;(async () => {
  let image = sharp(Buffer.from(input.bytes, 'base64'), { animated: false, failOn: 'error' })
  if (input.resize) image = image.resize(input.width, input.height, { fit: 'fill', kernel: 'linear' })
  if (input.format === 'jpeg') image = image.jpeg({ quality: 85 })
  else if (input.format === 'webp') image = image.webp({ lossless: true })
  else image = image.png()
  if (input.keepMetadata) image = image.keepMetadata()
  const { data, info } = await image.toBuffer({ resolveWithObject: true })
  process.stdout.write(JSON.stringify({ ok: true, data: data.toString('base64'), width: info.width, height: info.height }))
})().catch((error) => {
  process.stdout.write(JSON.stringify({ ok: false, error: String(error && error.message || error) }))
})
`

const sharpEntryCache = { resolved: false, entry: undefined }
const sharpResultCache = new Map()

function resolveSharpEntry() {
  if (!sharpEntryCache.resolved) {
    sharpEntryCache.resolved = true
    sharpEntryCache.entry = resolveHostPackageEntry('sharp')
  }
  return sharpEntryCache.entry
}

function processWithSharp({ bytes, sourceFormat, targetFormat, targetWidth, targetHeight, resize }) {
  const entry = resolveSharpEntry()
  if (entry === undefined) return { unavailable: true }
  const digest = createHash('sha256').update(bytes).digest('hex')
  const cacheKey = `${digest}:${targetFormat}:${targetWidth}x${targetHeight}:${resize ? 1 : 0}:${sourceFormat}`
  if (sharpResultCache.has(cacheKey)) return sharpResultCache.get(cacheKey)
  const input = {
    bytes: Buffer.from(bytes).toString('base64'),
    format: targetFormat,
    width: targetWidth,
    height: targetHeight,
    resize,
    keepMetadata: sourceFormat !== 'gif',
  }
  let child
  try {
    child = spawnSync(process.execPath, ['-e', SHARP_HELPER_SCRIPT], {
      input: JSON.stringify(input),
      env: { ...process.env, SHARP_ENTRY: entry },
      encoding: 'utf8',
      maxBuffer: 512 * 1024 * 1024,
      timeout: 15_000,
      killSignal: 'SIGKILL',
    })
  } catch {
    return { unavailable: true }
  }
  if (child.error !== undefined || child.status !== 0 || typeof child.stdout !== 'string' || child.stdout.length === 0) {
    return { unavailable: true }
  }
  let parsed
  try {
    parsed = JSON.parse(child.stdout)
  } catch {
    return { unavailable: true }
  }
  if (parsed.unavailable === true) return { unavailable: true }
  if (parsed.ok !== true || typeof parsed.data !== 'string') return { error: parsed.error ?? 'sharp processing failed' }
  const result = { data: parsed.data, width: parsed.width, height: parsed.height }
  if (sharpResultCache.size >= 32) {
    const first = sharpResultCache.keys().next().value
    sharpResultCache.delete(first)
  }
  sharpResultCache.set(cacheKey, result)
  return result
}

export function prepareImageDataUrl(imageUrl, limits = {}) {
  const processed = () => ({ type: 'text', text: IMAGE_PROCESSING_PLACEHOLDER })
  const maxBytes = limits.maxBytes ?? MAX_PROMPT_IMAGE_INPUT_BYTES
  const maxBase64Bytes = limits.maxBase64Bytes ?? (limits.maxBytes === undefined
    ? MAX_PROMPT_IMAGE_BASE64_BYTES
    : maxBytes)
  if (typeof imageUrl !== 'string' || imageUrl.length === 0) return processed()
  if (/^https?:/i.test(imageUrl)) return { type: 'text', text: IMAGE_REMOTE_PLACEHOLDER }
  if (!/^data:/i.test(imageUrl)) return processed()
  const comma = imageUrl.indexOf(',')
  if (comma < 0) return processed()
  const metadata = imageUrl.slice('data:'.length, comma)
  const parts = metadata.split(';')
  parts.shift()
  if (!parts.some((part) => part.toLowerCase() === 'base64')) return processed()
  const payload = imageUrl.slice(comma + 1)
  if (payload.length > maxBase64Bytes) return { type: 'text', text: IMAGE_TOO_LARGE_PLACEHOLDER }
  const bytes = decodeCanonicalBase64(payload)
  if (bytes === undefined || bytes.length === 0) return processed()
  if (bytes.length > maxBytes) return { type: 'text', text: IMAGE_TOO_LARGE_PLACEHOLDER }
  const inspected = inspectImageBytes(bytes)
  if (inspected === undefined) return processed()
  const resizeLimits = limits.resizeLimits === null ? undefined : (limits.resizeLimits ?? ORIGINAL_DETAIL_LIMITS)
  const target = resizeLimits === undefined
    ? [inspected.width, inspected.height]
    : promptImageOutputDimensions(inspected.width, inspected.height, resizeLimits)
  const needsResize = target[0] !== inspected.width || target[1] !== inspected.height
  const targetFormat = inspected.format === 'gif' ? 'png' : inspected.format
  const targetMime = targetFormat === 'jpeg' ? 'image/jpeg' : targetFormat === 'webp' ? 'image/webp' : 'image/png'
  if (inspected.format === 'gif' || needsResize) {
    const result = processWithSharp({
      bytes,
      sourceFormat: inspected.format,
      targetFormat,
      targetWidth: target[0],
      targetHeight: target[1],
      resize: needsResize,
    })
    if (result.unavailable === true) {
      return { type: 'image', imageUrl: `data:${inspected.mime};base64,${payload}` }
    }
    if (result.error !== undefined) return processed()
    return {
      type: 'image',
      imageUrl: `data:${targetMime};base64,${result.data}`,
      width: result.width,
      height: result.height,
      sourceWidth: inspected.width,
      sourceHeight: inspected.height,
    }
  }
  return { type: 'image', imageUrl: `data:${inspected.mime};base64,${payload}` }
}

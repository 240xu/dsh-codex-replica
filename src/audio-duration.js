// Portable duration probes for compressed inline audio containers.
//
// Official Codex estimates inline audio tokens from the 24 kHz sample count
// reported by symphonia (`estimate_tool_audio_tokens`), rounding normalized
// samples to 10 tokens/second. The WAV parser lives in responses-transport;
// these lightweight parsers cover the declared timing of MP3 (frame headers /
// Xing-Info), Ogg Opus/Vorbis (last granule), MP4 (audio mdhd) and WebM
// (EBML Info Duration). Files whose timing cannot be determined fall back to
// the data-URL encoded-size estimate, matching the official fallback path.

const RESPONSES_SAMPLE_RATE = 24_000n
const AUDIO_SAMPLES_PER_TOKEN = 2_400n

function normalizedSamples(ticks, rate) {
  if (typeof ticks !== 'bigint' || typeof rate !== 'bigint' || rate <= 0n || ticks < 0n) return undefined
  const numerator = ticks * RESPONSES_SAMPLE_RATE
  const quotient = numerator / rate
  const samples = numerator % rate === 0n ? quotient : quotient + 1n
  if (samples > BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER
  return Number(samples)
}

function tokensForSamples(samples) {
  return Math.ceil(samples / Number(AUDIO_SAMPLES_PER_TOKEN))
}

// ---------------------------------------------------------------------------
// MP3

const MPEG1_BITRATES = {
  1: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
}
const MPEG2_BITRATES = {
  1: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  3: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
}
const MPEG_SAMPLE_RATES = {
  3: [44_100, 48_000, 32_000], // MPEG1
  2: [22_050, 24_000, 16_000], // MPEG2
  0: [11_025, 12_000, 8_000], // MPEG2.5
}

function parseMp3Header(bytes, offset) {
  if (offset + 4 > bytes.length) return undefined
  const b0 = bytes[offset]
  const b1 = bytes[offset + 1]
  const b2 = bytes[offset + 2]
  const b3 = bytes[offset + 3]
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return undefined
  const versionBits = (b1 >> 3) & 3
  const layerBits = (b1 >> 1) & 3
  if (versionBits === 1 || layerBits === 0) return undefined
  const bitrateIndex = (b2 >> 4) & 0x0f
  const sampleRateIndex = (b2 >> 2) & 3
  const padding = (b2 >> 1) & 1
  const channelMode = (b3 >> 6) & 3
  if (bitrateIndex === 0 || bitrateIndex === 15 || sampleRateIndex === 3) return undefined
  const layer = 4 - layerBits // 1, 2, 3
  const bitrateTable = versionBits === 3 ? MPEG1_BITRATES[layer] : MPEG2_BITRATES[layer]
  const bitrate = bitrateTable[bitrateIndex] * 1000
  const sampleRate = MPEG_SAMPLE_RATES[versionBits][sampleRateIndex]
  let frameLength
  if (layer === 1) frameLength = (Math.floor((12 * bitrate) / sampleRate) + padding) * 4
  else if (layer === 2) frameLength = Math.floor((144 * bitrate) / sampleRate) + padding
  else frameLength = Math.floor(((versionBits === 3 ? 144 : 72) * bitrate) / sampleRate) + padding
  if (frameLength < 4) return undefined
  const samplesPerFrame = layer === 1 ? 384 : layer === 2 ? 1152 : (versionBits === 3 ? 1152 : 576)
  return { versionBits, layer, channelMode, frameLength, sampleRate, samplesPerFrame }
}

function mp3Samples24k(bytes) {
  let offset = 0
  if (bytes.length >= 10 && bytes.subarray(0, 3).toString('ascii') === 'ID3') {
    const size = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f)
    offset = 10 + size
    if ((bytes[5] & 0x10) !== 0) offset += 10
    if (offset >= bytes.length) return undefined
  }
  let totalSamples = 0n
  let sampleRate
  let frames = 0
  let xingFrames
  while (offset + 4 <= bytes.length) {
    if (bytes.length - offset <= 128
      && bytes[offset] === 0x54 && bytes[offset + 1] === 0x41 && bytes[offset + 2] === 0x47) {
      break
    }
    const header = parseMp3Header(bytes, offset)
    if (header === undefined) break
    if (offset + header.frameLength > bytes.length) break
    if (sampleRate === undefined) {
      sampleRate = header.sampleRate
      const mono = header.channelMode === 3
      const sideInfo = header.versionBits === 3 ? (mono ? 17 : 32) : (mono ? 9 : 17)
      const tagOffset = offset + 4 + sideInfo
      if (tagOffset + 12 <= offset + header.frameLength) {
        const tag = bytes.subarray(tagOffset, tagOffset + 4).toString('ascii')
        if (tag === 'Xing' || tag === 'Info') {
          const flags = bytes.readUInt32BE(tagOffset + 4)
          if ((flags & 0x01) !== 0 && tagOffset + 12 <= offset + header.frameLength) {
            const count = bytes.readUInt32BE(tagOffset + 8)
            if (count > 0) xingFrames = count
          }
        }
      }
    }
    totalSamples += BigInt(header.samplesPerFrame)
    frames += 1
    offset += header.frameLength
  }
  if (frames === 0 || sampleRate === undefined) return undefined
  if (xingFrames !== undefined) {
    // The Info/Xing frame count describes the complete stream, including the
    // metadata frame itself.
    const first = parseMp3Header(bytes, (() => {
      if (bytes.length >= 10 && bytes.subarray(0, 3).toString('ascii') === 'ID3') {
        const size = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f)
        return 10 + size + (((bytes[5] & 0x10) !== 0) ? 10 : 0)
      }
      return 0
    })())
    if (first !== undefined) totalSamples = BigInt(xingFrames) * BigInt(first.samplesPerFrame)
  }
  return normalizedSamples(totalSamples, BigInt(sampleRate))
}

// ---------------------------------------------------------------------------
// Ogg Opus / Vorbis

function oggSamples24k(bytes) {
  let offset = 0
  let codec
  let sampleRate
  let lastGranule = -1n
  let pages = 0
  while (offset + 27 <= bytes.length) {
    if (bytes.subarray(offset, offset + 4).toString('ascii') !== 'OggS') return undefined
    if (bytes[offset + 4] !== 0) return undefined
    const granule = bytes.readBigInt64LE(offset + 6)
    const segmentCount = bytes[offset + 26]
    const tableStart = offset + 27
    if (tableStart + segmentCount > bytes.length) return undefined
    let payloadLength = 0
    for (let index = 0; index < segmentCount; index += 1) payloadLength += bytes[tableStart + index]
    const payloadStart = tableStart + segmentCount
    const pageEnd = payloadStart + payloadLength
    if (pageEnd > bytes.length) return undefined
    const payload = bytes.subarray(payloadStart, pageEnd)
    if (pages === 0) {
      if (payload.length >= 19 && payload.subarray(0, 8).toString('ascii') === 'OpusHead') {
        codec = 'opus'
        sampleRate = 48_000
      } else if (payload.length >= 16 && payload[0] === 0x01 && payload.subarray(1, 7).toString('ascii') === 'vorbis') {
        codec = 'vorbis'
        sampleRate = payload.readUInt32LE(12)
      } else {
        return undefined
      }
    }
    if (granule >= 0n) lastGranule = granule
    pages += 1
    offset = pageEnd
  }
  if (pages === 0 || codec === undefined || sampleRate === undefined || sampleRate <= 0 || lastGranule <= 0n) return undefined
  return normalizedSamples(lastGranule, BigInt(sampleRate))
}

// ---------------------------------------------------------------------------
// MP4 / ISO BMFF (non-fragmented declared audio track duration)

function nextBox(bytes, offset, end) {
  if (offset + 8 > end) return undefined
  let size = bytes.readUInt32BE(offset)
  const kind = bytes.subarray(offset + 4, offset + 8).toString('ascii')
  let headerSize = 8
  if (size === 1) {
    if (offset + 16 > end) return undefined
    const large = bytes.readBigUInt64BE(offset + 8)
    if (large > BigInt(Number.MAX_SAFE_INTEGER)) return undefined
    size = Number(large)
    headerSize = 16
  } else if (size === 0) {
    size = end - offset
  }
  if (size < headerSize || offset + size > end) return undefined
  return { kind, dataStart: offset + headerSize, dataEnd: offset + size, next: offset + size }
}

function findBox(bytes, start, end, kind) {
  let offset = start
  while (offset + 8 <= end) {
    const box = nextBox(bytes, offset, end)
    if (box === undefined) return undefined
    if (box.kind === kind) return box
    offset = box.next
  }
  return undefined
}

function mp4Samples24k(bytes) {
  let offset = 0
  let moov
  while (offset + 8 <= bytes.length) {
    const box = nextBox(bytes, offset, bytes.length)
    if (box === undefined) return undefined
    if (box.kind === 'moov') { moov = box; break }
    offset = box.next
  }
  if (moov === undefined) return undefined
  offset = moov.dataStart
  while (offset + 8 <= moov.dataEnd) {
    const trak = nextBox(bytes, offset, moov.dataEnd)
    if (trak === undefined) return undefined
    offset = trak.next
    if (trak.kind !== 'trak') continue
    const mdia = findBox(bytes, trak.dataStart, trak.dataEnd, 'mdia')
    if (mdia === undefined) continue
    const mdhd = findBox(bytes, mdia.dataStart, mdia.dataEnd, 'mdhd')
    const hdlr = findBox(bytes, mdia.dataStart, mdia.dataEnd, 'hdlr')
    if (mdhd === undefined || hdlr === undefined) continue
    if (hdlr.dataStart + 12 > hdlr.dataEnd) continue
    const handler = bytes.subarray(hdlr.dataStart + 8, hdlr.dataStart + 12).toString('ascii')
    if (handler !== 'soun') continue
    const p = mdhd.dataStart
    if (p + 4 > mdhd.dataEnd) continue
    const version = bytes[p]
    if (version === 0) {
      if (p + 20 > mdhd.dataEnd) continue
      const timescale = bytes.readUInt32BE(p + 12)
      const duration = bytes.readUInt32BE(p + 16)
      if (timescale > 0 && duration > 0) return normalizedSamples(BigInt(duration), BigInt(timescale))
    } else if (version === 1) {
      if (p + 32 > mdhd.dataEnd) continue
      const timescale = bytes.readUInt32BE(p + 20)
      const duration = bytes.readBigUInt64BE(p + 24)
      if (timescale > 0 && duration > 0n) return normalizedSamples(duration, BigInt(timescale))
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// WebM / Matroska (EBML Info Duration)

function readEbmlVint(bytes, offset, end, keepMarker) {
  if (offset >= end) return undefined
  const first = bytes[offset]
  if (first === 0) return undefined
  let length = 1
  let mask = 0x80
  while ((first & mask) === 0) {
    mask >>= 1
    length += 1
    if (length > 8) return undefined
  }
  if (offset + length > end) return undefined
  let value = keepMarker ? BigInt(first) : BigInt(first & (mask - 1))
  let allOnes = (first & (mask - 1)) === (mask - 1)
  for (let index = 1; index < length; index += 1) {
    const byte = bytes[offset + index]
    value = (value << 8n) | BigInt(byte)
    if (byte !== 0xff) allOnes = false
  }
  return { value, length, unknown: !keepMarker && allOnes }
}

function readEbmlId(bytes, offset, end) {
  const result = readEbmlVint(bytes, offset, end, true)
  if (result === undefined) return undefined
  return { id: result.value, length: result.length }
}

function readEbmlElement(bytes, offset, end) {
  const id = readEbmlId(bytes, offset, end)
  if (id === undefined) return undefined
  const size = readEbmlVint(bytes, offset + id.length, end, false)
  if (size === undefined) return undefined
  const dataStart = offset + id.length + size.length
  const dataEnd = size.unknown ? end : dataStart + Number(size.value)
  if (dataEnd > end || dataStart > dataEnd) return undefined
  return { id: id.id, dataStart, dataEnd, next: dataEnd }
}

function readEbmlUint(bytes, start, end) {
  if (end <= start || end - start > 8) return undefined
  let value = 0n
  for (let index = start; index < end; index += 1) value = (value << 8n) | BigInt(bytes[index])
  return value
}

function readEbmlFloat(bytes, start, end) {
  if (end - start === 4) return bytes.readFloatBE(start)
  if (end - start === 8) return bytes.readDoubleBE(start)
  return undefined
}

function webmSamples24k(bytes) {
  let offset = 0
  let segment
  while (offset + 4 <= bytes.length) {
    const element = readEbmlElement(bytes, offset, bytes.length)
    if (element === undefined) return undefined
    if (element.id === 0x18538067n) { segment = element; break }
    offset = element.next
  }
  if (segment === undefined) return undefined
  let offset2 = segment.dataStart
  let timecodeScale = 1_000_000n
  let duration
  let hasAudioTrack = false
  let codecId
  while (offset2 < segment.dataEnd) {
    const element = readEbmlElement(bytes, offset2, segment.dataEnd)
    if (element === undefined) break
    offset2 = element.next
    if (element.id === 0x1549a966n) { // Info
      let infoOffset = element.dataStart
      while (infoOffset < element.dataEnd) {
        const child = readEbmlElement(bytes, infoOffset, element.dataEnd)
        if (child === undefined) break
        infoOffset = child.next
        if (child.id === 0x2ad7b1n) { // TimecodeScale
          const scale = readEbmlUint(bytes, child.dataStart, child.dataEnd)
          if (scale !== undefined && scale > 0n) timecodeScale = scale
        } else if (child.id === 0x4489n) { // Duration
          duration = readEbmlFloat(bytes, child.dataStart, child.dataEnd)
        }
      }
    } else if (element.id === 0x1654ae6bn) { // Tracks
      let tracksOffset = element.dataStart
      while (tracksOffset < element.dataEnd) {
        const entry = readEbmlElement(bytes, tracksOffset, element.dataEnd)
        if (entry === undefined) break
        tracksOffset = entry.next
        if (entry.id !== 0xaen) continue
        let trackOffset = entry.dataStart
        let trackType
        let trackCodec
        while (trackOffset < entry.dataEnd) {
          const child = readEbmlElement(bytes, trackOffset, entry.dataEnd)
          if (child === undefined) break
          trackOffset = child.next
          if (child.id === 0x83n) trackType = readEbmlUint(bytes, child.dataStart, child.dataEnd)
          else if (child.id === 0x86n) trackCodec = bytes.subarray(child.dataStart, child.dataEnd).toString('ascii')
        }
        if (trackType === 2n && (trackCodec === 'A_OPUS' || trackCodec === 'A_VORBIS' || trackCodec === 'A_AAC')) {
          hasAudioTrack = true
          codecId = trackCodec
        }
      }
    }
  }
  if (!hasAudioTrack || duration === undefined || !Number.isFinite(duration) || duration <= 0) return undefined
  // Duration is expressed in TimecodeScale units of nanoseconds.
  const durationMicros = BigInt(Math.round(duration * 1_000_000))
  const nanos = (durationMicros * timecodeScale) / 1_000_000n
  const samples = (nanos * 24_000n + 999_999_999n) / 1_000_000_000n
  if (samples > BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER
  return Number(samples)
}

export function estimateCompressedAudioTokens(mime, bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return undefined
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let samples
  if (mime === 'audio/mpeg') samples = mp3Samples24k(buffer)
  else if (mime === 'audio/ogg') samples = oggSamples24k(buffer)
  else if (mime === 'audio/mp4') samples = mp4Samples24k(buffer)
  else if (mime === 'audio/webm') samples = webmSamples24k(buffer)
  if (samples === undefined) return undefined
  return tokensForSamples(samples)
}

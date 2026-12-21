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
// MP4 / ISO BMFF (AAC declared duration and fragmented sample counting)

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

function readBoxes(bytes, start, end) {
  const boxes = []
  let offset = start
  while (offset < end) {
    const box = nextBox(bytes, offset, end)
    if (box === undefined) return undefined
    boxes.push(box)
    offset = box.next
  }
  return boxes
}

function findEsdsInRange(bytes, start, end) {
  for (const box of readBoxes(bytes, start, end) ?? []) {
    if (box.kind === 'esds') return box
    if (box.kind === 'wave' || box.kind === 'sinf' || box.kind === 'schi') {
      const nested = findEsdsInRange(bytes, box.dataStart, box.dataEnd)
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

function audioSampleEntryEsds(bytes, entry) {
  const fixedFields = entry.kind === 'mp4a' || entry.kind === 'enca' ? 28 : 0
  if (entry.dataStart + fixedFields > entry.dataEnd) return undefined
  return findEsdsInRange(bytes, entry.dataStart + fixedFields, entry.dataEnd)
}

function readDescriptorLength(bytes, offset, end) {
  let value = 0
  for (let index = 0; index < 4; index += 1) {
    if (offset >= end) return undefined
    const byte = bytes[offset]
    offset += 1
    value = (value << 7) | (byte & 0x7f)
    if ((byte & 0x80) === 0) return { value, next: offset }
  }
  return undefined
}

function parseDescriptorsForAsc(bytes, start, end, depth, state) {
  if (depth > 8) return
  let offset = start
  while (offset < end) {
    const tag = bytes[offset]
    offset += 1
    const length = readDescriptorLength(bytes, offset, end)
    if (length === undefined) return
    offset = length.next
    const dataEnd = offset + length.value
    if (dataEnd > end) return
    if (tag === 0x05) {
      state.asc = bytes.subarray(offset, dataEnd)
      return
    }
    if (tag === 0x06) state.hasSlConfig = true
    if (tag === 0x03) {
      if (offset + 3 > dataEnd) return
      const flags = bytes[offset + 2]
      let inner = offset + 3
      if ((flags & 0x80) !== 0) inner += 2
      if ((flags & 0x40) !== 0) {
        if (inner >= dataEnd) return
        inner += 1 + bytes[inner]
      }
      if ((flags & 0x20) !== 0) inner += 2
      if (inner <= dataEnd) parseDescriptorsForAsc(bytes, inner, dataEnd, depth + 1, state)
    } else if (tag === 0x04) {
      if (offset + 13 > dataEnd) return
      parseDescriptorsForAsc(bytes, offset + 13, dataEnd, depth + 1, state)
    }
    offset = dataEnd
  }
}

function extractEsdsInfo(bytes, esds) {
  if (esds.dataStart + 4 > esds.dataEnd) return undefined
  const state = { asc: undefined, hasSlConfig: false }
  parseDescriptorsForAsc(bytes, esds.dataStart + 4, esds.dataEnd, 0, state)
  if (state.asc !== undefined || state.hasSlConfig) return state
  // Some muxers omit the FullBox version/flags; tolerate a direct descriptor scan.
  const fallback = { asc: undefined, hasSlConfig: false }
  parseDescriptorsForAsc(bytes, esds.dataStart, esds.dataEnd, 0, fallback)
  return fallback
}

const AAC_SAMPLE_RATES = [96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000, 12_000, 11_025, 8_000, 7_350]

function parseAudioSpecificConfig(bytes) {
  if (bytes === undefined || bytes.length === 0) return undefined
  let bitOffset = 0
  const readBits = (count) => {
    let value = 0
    for (let index = 0; index < count; index += 1) {
      const byteIndex = bitOffset >> 3
      if (byteIndex >= bytes.length) return undefined
      const bit = (bytes[byteIndex] >> (7 - (bitOffset & 7))) & 1
      value = (value << 1) | bit
      bitOffset += 1
    }
    return value
  }
  let objectType = readBits(5)
  if (objectType === undefined) return undefined
  if (objectType === 31) {
    const extra = readBits(6)
    if (extra === undefined) return undefined
    objectType = 32 + extra
  }
  const frequencyIndex = readBits(4)
  if (frequencyIndex === undefined) return undefined
  let sampleRate = frequencyIndex === 15 ? readBits(24) : AAC_SAMPLE_RATES[frequencyIndex]
  if (sampleRate === undefined) return undefined
  let channelConfiguration = readBits(4)
  if (channelConfiguration === undefined) return undefined
  if (objectType === 5 || objectType === 29) {
    const extensionFrequencyIndex = readBits(4)
    if (extensionFrequencyIndex === undefined) return undefined
    const extensionSampleRate = extensionFrequencyIndex === 15 ? readBits(24) : AAC_SAMPLE_RATES[extensionFrequencyIndex]
    let underlyingType = readBits(5)
    if (underlyingType === undefined) return undefined
    if (underlyingType === 31) {
      const extra = readBits(6)
      if (extra === undefined) return undefined
      underlyingType = 32 + extra
    }
    if (extensionSampleRate === undefined) return undefined
    sampleRate = extensionSampleRate
    objectType = underlyingType
    channelConfiguration = readBits(4)
    if (channelConfiguration === undefined) return undefined
  }
  const samples = objectType === 4 ? 576 : objectType === 1 || objectType === 2 ? 1024 : undefined
  if (samples === undefined || sampleRate === undefined || sampleRate <= 0) return undefined
  return { objectType, sampleRate, samples }
}

function parseMoovTracks(bytes, moov) {
  const tracks = []
  const boxes = readBoxes(bytes, moov.dataStart, moov.dataEnd)
  if (boxes === undefined) return undefined
  for (const trak of boxes) {
    if (trak.kind !== 'trak') continue
    const mdia = findBox(bytes, trak.dataStart, trak.dataEnd, 'mdia')
    if (mdia === undefined) continue
    const mdhd = findBox(bytes, mdia.dataStart, mdia.dataEnd, 'mdhd')
    const hdlr = findBox(bytes, mdia.dataStart, mdia.dataEnd, 'hdlr')
    if (mdhd === undefined || hdlr === undefined || hdlr.dataStart + 12 > hdlr.dataEnd) continue
    const handler = bytes.subarray(hdlr.dataStart + 8, hdlr.dataStart + 12).toString('ascii')
    let trackId
    const tkhd = findBox(bytes, trak.dataStart, trak.dataEnd, 'tkhd')
    if (tkhd !== undefined && tkhd.dataStart + 4 <= tkhd.dataEnd) {
      const version = bytes[tkhd.dataStart]
      const idOffset = version === 0 ? 12 : version === 1 ? 20 : undefined
      if (idOffset !== undefined && tkhd.dataStart + idOffset + 4 <= tkhd.dataEnd) {
        trackId = bytes.readUInt32BE(tkhd.dataStart + idOffset)
      }
    }
    let declared
    if (mdhd !== undefined && mdhd.dataStart + 4 <= mdhd.dataEnd) {
      const p = mdhd.dataStart
      const version = bytes[p]
      if (version === 0 && p + 20 <= mdhd.dataEnd) {
        const timescale = bytes.readUInt32BE(p + 12)
        const duration = bytes.readUInt32BE(p + 16)
        if (timescale > 0 && duration > 0) declared = normalizedSamples(BigInt(duration), BigInt(timescale))
      } else if (version === 1 && p + 32 <= mdhd.dataEnd) {
        const timescale = bytes.readUInt32BE(p + 20)
        const duration = bytes.readBigUInt64BE(p + 24)
        if (timescale > 0 && duration > 0n) declared = normalizedSamples(duration, BigInt(timescale))
      }
    }
    let codec
    let asc
    let esdsValid = false
    let stsdEntryCount
    let sampleCount
    const minf = findBox(bytes, mdia.dataStart, mdia.dataEnd, 'minf')
    const stbl = minf === undefined ? undefined : findBox(bytes, minf.dataStart, minf.dataEnd, 'stbl')
    if (stbl !== undefined) {
      const stsd = findBox(bytes, stbl.dataStart, stbl.dataEnd, 'stsd')
      if (stsd !== undefined && stsd.dataStart + 8 <= stsd.dataEnd) {
        stsdEntryCount = bytes.readUInt32BE(stsd.dataStart + 4)
        if (stsdEntryCount >= 1) {
          const entry = nextBox(bytes, stsd.dataStart + 8, stsd.dataEnd)
          if (entry !== undefined) {
            codec = entry.kind
            const esds = audioSampleEntryEsds(bytes, entry)
            if (esds !== undefined) {
              const info = extractEsdsInfo(bytes, esds)
              if (info !== undefined) {
                asc = info.asc
                esdsValid = info.hasSlConfig === true
              }
            }
          }
        }
      }
      const sizes = findBox(bytes, stbl.dataStart, stbl.dataEnd, 'stsz')
        ?? findBox(bytes, stbl.dataStart, stbl.dataEnd, 'stz2')
      if (sizes !== undefined && sizes.dataStart + 12 <= sizes.dataEnd) {
        sampleCount = bytes.readUInt32BE(sizes.dataStart + 8)
      }
    }
    tracks.push({ handler, trackId, declared, codec, asc, esdsValid, stsdEntryCount, sampleCount })
  }
  return tracks
}

function fragmentSamples(bytes, moof, trackId) {
  if (trackId === undefined) return undefined
  let samples = 0n
  const boxes = readBoxes(bytes, moof.dataStart, moof.dataEnd)
  if (boxes === undefined) return undefined
  for (const box of boxes) {
    if (box.kind !== 'traf') continue
    const tfhd = findBox(bytes, box.dataStart, box.dataEnd, 'tfhd')
    if (tfhd === undefined || tfhd.dataStart + 8 > tfhd.dataEnd) return undefined
    if (bytes.readUInt32BE(tfhd.dataStart + 4) !== trackId) continue
    const children = readBoxes(bytes, box.dataStart, box.dataEnd)
    if (children === undefined) return undefined
    for (const child of children) {
      if (child.kind !== 'trun') continue
      if (child.dataStart + 8 > child.dataEnd) return undefined
      samples += BigInt(bytes.readUInt32BE(child.dataStart + 4))
    }
  }
  return samples
}

function initialSamples(bytes, movie, trackId) {
  if (trackId === undefined) return undefined
  const boxes = readBoxes(bytes, movie.dataStart, movie.dataEnd)
  if (boxes === undefined) return undefined
  for (const trak of boxes) {
    if (trak.kind !== 'trak') continue
    const tkhd = findBox(bytes, trak.dataStart, trak.dataEnd, 'tkhd')
    if (tkhd === undefined || tkhd.dataStart + 1 > tkhd.dataEnd) return undefined
    const idOffset = bytes[tkhd.dataStart] === 0 ? 12 : bytes[tkhd.dataStart] === 1 ? 20 : undefined
    if (idOffset === undefined || tkhd.dataStart + idOffset + 4 > tkhd.dataEnd) return undefined
    if (bytes.readUInt32BE(tkhd.dataStart + idOffset) !== trackId) continue
    let table = findBox(bytes, trak.dataStart, trak.dataEnd, 'mdia')
    if (table === undefined) return undefined
    for (const kind of ['minf', 'stbl']) {
      table = findBox(bytes, table.dataStart, table.dataEnd, kind)
      if (table === undefined) return undefined
    }
    const stsd = findBox(bytes, table.dataStart, table.dataEnd, 'stsd')
    if (stsd === undefined || stsd.dataStart + 8 > stsd.dataEnd) return undefined
    if (bytes.readUInt32BE(stsd.dataStart + 4) !== 1) return undefined
    const sizes = findBox(bytes, table.dataStart, table.dataEnd, 'stsz')
      ?? findBox(bytes, table.dataStart, table.dataEnd, 'stz2')
    if (sizes === undefined || sizes.dataStart + 12 > sizes.dataEnd) return undefined
    return BigInt(bytes.readUInt32BE(sizes.dataStart + 8))
  }
  return undefined
}

function mp4Samples24k(bytes) {
  const top = readBoxes(bytes, 0, bytes.length)
  if (top === undefined) return undefined
  const moov = top.find((box) => box.kind === 'moov')
  if (moov === undefined) return undefined
  const tracks = parseMoovTracks(bytes, moov)
  if (tracks === undefined) return undefined
  const audioTracks = tracks.filter((track) => track.handler === 'soun')
  const track = audioTracks[0]
  if (track === undefined) return undefined
  const declared = track.declared
  if (track.codec !== 'mp4a') return declared
  if (!track.esdsValid) return undefined
  let movie
  let fragments
  let needsMedia = false
  let mediaBytes = 0n
  for (const box of top) {
    if (box.kind === 'moov') {
      if (movie !== undefined) return undefined
      movie = box
    } else if (box.kind === 'moof') {
      if (needsMedia) return undefined
      const count = fragmentSamples(bytes, box, track.trackId)
      if (count === undefined) return undefined
      fragments = (fragments ?? 0n) + count
      needsMedia = true
    } else if (box.kind === 'mdat') {
      mediaBytes += BigInt(box.dataEnd - box.dataStart)
      needsMedia = false
    }
  }
  if (fragments === undefined) return declared
  if (movie === undefined) return undefined
  const initial = initialSamples(bytes, movie, track.trackId)
  if (initial === undefined) return undefined
  const samples = initial + fragments
  if (needsMedia || samples === 0n || samples > mediaBytes) return undefined
  if (audioTracks.length !== 1) return undefined
  const config = parseAudioSpecificConfig(track.asc)
  if (config === undefined) return undefined
  if (![1, 2, 4].includes(config.objectType)) return undefined
  return normalizedSamples(samples * BigInt(config.samples), BigInt(config.sampleRate))
}

// ---------------------------------------------------------------------------
// WebM / Matroska (Opus packet counting, or declared duration for other codecs)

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

function opusPacketSamples(packet) {
  if (packet.length === 0) return undefined
  const toc = packet[0]
  const config = toc >> 3
  let samplesPerFrame
  if (config <= 11) samplesPerFrame = [480, 960, 1920, 2880][config % 4]
  else if (config <= 15) samplesPerFrame = [480, 960][config % 2]
  else samplesPerFrame = [120, 240, 480, 960][config % 4]
  let frames
  const code = toc & 3
  if (code === 0) frames = 1
  else if (code === 1 || code === 2) frames = 2
  else {
    if (packet.length < 2) return undefined
    frames = packet[1] & 0x3f
  }
  const samples = frames * samplesPerFrame
  return samples >= 1 && samples <= 5760 ? samples : undefined
}

function splitLacedFrames(bytes, start, end, lacing) {
  if (end < start) return undefined
  if (lacing === 0) return [bytes.subarray(start, end)]
  if (lacing === 1) {
    if (start >= end) return undefined
    const frameCount = bytes[start] + 1
    let offset = start + 1
    const sizes = []
    for (let index = 0; index < frameCount - 1; index += 1) {
      let size = 0
      for (;;) {
        if (offset >= end) return undefined
        const byte = bytes[offset]
        offset += 1
        size += byte
        if (byte !== 255) break
      }
      sizes.push(size)
    }
    const frames = []
    for (const size of sizes) {
      if (offset + size > end) return undefined
      frames.push(bytes.subarray(offset, offset + size))
      offset += size
    }
    frames.push(bytes.subarray(offset, end))
    return frames
  }
  if (lacing === 2) {
    if (start >= end) return undefined
    const frameCount = bytes[start] + 1
    const payloadLength = end - start - 1
    if (payloadLength % frameCount !== 0) return undefined
    const size = payloadLength / frameCount
    const frames = []
    let offset = start + 1
    for (let index = 0; index < frameCount; index += 1) {
      frames.push(bytes.subarray(offset, offset + size))
      offset += size
    }
    return frames
  }
  if (lacing === 3) {
    if (start >= end) return undefined
    const frameCount = bytes[start] + 1
    let offset = start + 1
    const sizes = []
    let previous
    for (let index = 0; index < frameCount - 1; index += 1) {
      const raw = readEbmlVint(bytes, offset, end, false)
      if (raw === undefined) return undefined
      offset += raw.length
      const marker = (1n << BigInt(7 * raw.length - 1)) - 1n
      const delta = raw.value - marker
      const size = previous === undefined ? delta : previous + delta
      if (size < 0n || size > BigInt(end - offset)) return undefined
      sizes.push(Number(size))
      previous = size
    }
    const frames = []
    for (const size of sizes) {
      if (offset + size > end) return undefined
      frames.push(bytes.subarray(offset, offset + size))
      offset += size
    }
    frames.push(bytes.subarray(offset, end))
    return frames
  }
  return undefined
}

function parseBlockFrames(bytes, start, end) {
  const track = readEbmlVint(bytes, start, end, false)
  if (track === undefined) return undefined
  let offset = start + track.length
  if (offset + 3 > end) return undefined
  const flags = bytes[offset + 2]
  offset += 3
  const lacing = (flags >> 1) & 3
  const frames = splitLacedFrames(bytes, offset, end, lacing)
  if (frames === undefined) return undefined
  return { track: track.value, frames }
}

function webmSamples24k(bytes) {
  let offset = 0
  let sawEbml = false
  let segment
  while (offset + 4 <= bytes.length) {
    const element = readEbmlElement(bytes, offset, bytes.length)
    if (element === undefined) return undefined
    if (element.id === 0x1a45dfa3n) {
      sawEbml = true
      let docType
      let headerOffset = element.dataStart
      while (headerOffset < element.dataEnd) {
        const child = readEbmlElement(bytes, headerOffset, element.dataEnd)
        if (child === undefined) return undefined
        headerOffset = child.next
        if (child.id === 0x4282n) docType = bytes.subarray(child.dataStart, child.dataEnd).toString('ascii')
      }
      if (docType !== undefined && docType !== 'webm' && docType !== 'matroska') return undefined
    } else if (element.id === 0x18538067n) {
      if (!sawEbml) return undefined
      segment = element
      break
    } else if (!sawEbml) {
      return undefined
    }
    offset = element.next
  }
  if (!sawEbml || segment === undefined) return undefined
  let info
  const tracks = []
  const clusters = []
  let childOffset = segment.dataStart
  while (childOffset < segment.dataEnd) {
    const element = readEbmlElement(bytes, childOffset, segment.dataEnd)
    if (element === undefined) return undefined
    childOffset = element.next
    if (element.id === 0x1549a966n) {
      if (info !== undefined) return undefined
      info = { timecodeScale: 1_000_000n, duration: undefined, muxingApp: undefined, writingApp: undefined }
      let infoOffset = element.dataStart
      while (infoOffset < element.dataEnd) {
        const child = readEbmlElement(bytes, infoOffset, element.dataEnd)
        if (child === undefined) return undefined
        infoOffset = child.next
        if (child.id === 0x2ad7b1n) {
          const scale = readEbmlUint(bytes, child.dataStart, child.dataEnd)
          if (scale === undefined || scale === 0n) return undefined
          info.timecodeScale = scale
        } else if (child.id === 0x4489n) {
          info.duration = readEbmlFloat(bytes, child.dataStart, child.dataEnd)
          if (info.duration === undefined || !Number.isFinite(info.duration)) return undefined
        } else if (child.id === 0x4d80n) {
          info.muxingApp = bytes.subarray(child.dataStart, child.dataEnd).toString('utf8')
        } else if (child.id === 0x5741n) {
          info.writingApp = bytes.subarray(child.dataStart, child.dataEnd).toString('utf8')
        }
      }
    } else if (element.id === 0x1654ae6bn) {
      let tracksOffset = element.dataStart
      while (tracksOffset < element.dataEnd) {
        const entry = readEbmlElement(bytes, tracksOffset, element.dataEnd)
        if (entry === undefined) return undefined
        tracksOffset = entry.next
        if (entry.id !== 0xaen) continue
        let trackNumber
        let trackUid
        let codecId
        let hasAudio = false
        let trackOffset = entry.dataStart
        while (trackOffset < entry.dataEnd) {
          const child = readEbmlElement(bytes, trackOffset, entry.dataEnd)
          if (child === undefined) return undefined
          trackOffset = child.next
          if (child.id === 0xd7n) {
            trackNumber = readEbmlUint(bytes, child.dataStart, child.dataEnd)
            if (trackNumber === undefined || trackNumber === 0n) return undefined
          } else if (child.id === 0x73c5n) {
            trackUid = readEbmlUint(bytes, child.dataStart, child.dataEnd)
            if (trackUid === undefined || trackUid === 0n) return undefined
          } else if (child.id === 0x86n) {
            codecId = bytes.subarray(child.dataStart, child.dataEnd).toString('ascii')
          } else if (child.id === 0xe1n) {
            hasAudio = true
          }
        }
        if (trackNumber === undefined || trackUid === undefined || codecId === undefined) return undefined
        tracks.push({ number: trackNumber, codecId, isAudio: hasAudio })
      }
    } else if (element.id === 0x1f43b675n) {
      clusters.push(element)
    }
  }
  if (info === undefined || info.muxingApp === undefined || info.writingApp === undefined) return undefined
  const audioTrack = tracks.find((track) => track.isAudio)
  if (audioTrack === undefined) return undefined
  if (audioTrack.codecId !== 'A_OPUS') {
    if (info.duration === undefined || info.duration <= 0) return undefined
    const durationMicros = BigInt(Math.round(info.duration * 1_000_000))
    const nanos = (durationMicros * info.timecodeScale) / 1_000_000n
    return Number((nanos * 24_000n + 999_999_999n) / 1_000_000_000n)
  }
  if (tracks.filter((track) => track.isAudio).length !== 1) return undefined
  let samples = 0n
  for (const cluster of clusters) {
    let clusterOffset = cluster.dataStart
    while (clusterOffset < cluster.dataEnd) {
      const element = readEbmlElement(bytes, clusterOffset, cluster.dataEnd)
      if (element === undefined) return undefined
      clusterOffset = element.next
      const blockElements = []
      if (element.id === 0xa3n) {
        blockElements.push({ start: element.dataStart, end: element.dataEnd })
      } else if (element.id === 0xa0n) {
        let groupOffset = element.dataStart
        let block
        while (groupOffset < element.dataEnd) {
          const child = readEbmlElement(bytes, groupOffset, element.dataEnd)
          if (child === undefined) return undefined
          groupOffset = child.next
          if (child.id === 0xa1n) block = child
        }
        if (block === undefined) return undefined
        blockElements.push({ start: block.dataStart, end: block.dataEnd })
      }
      for (const block of blockElements) {
        const parsed = parseBlockFrames(bytes, block.start, block.end)
        if (parsed === undefined) return undefined
        if (parsed.track !== audioTrack.number) continue
        for (const frame of parsed.frames) {
          const frameSamples = opusPacketSamples(frame)
          if (frameSamples === undefined) return undefined
          samples += BigInt(frameSamples)
        }
      }
    }
  }
  if (samples === 0n) return undefined
  return normalizedSamples(samples, 48_000n)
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

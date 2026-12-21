// Official host-skill public handles and pagination fingerprints.
//
// - `read_locator`: "host:" prefix for reserved names + skill name truncated at
//   a UTF-8 char boundary to MAX_SKILL_NAME_BYTES - prefix - 9 bytes + "@" +
//   the first 8 hex chars of BLAKE3(canonical SKILL.md path).
// - Pagination fingerprints: Rust DefaultHasher (SipHash-1-3 with zero keys)
//   over the official `Hash` encodings. Rust 1.99 std encodes `str` as UTF-8
//   bytes followed by 0xff, `usize` as 8-byte LE, `Option` discriminants as
//   8-byte LE isize, fieldless enum discriminants as 4-byte LE u32 and enums
//   with data variants as 8-byte LE isize. Verified against official 0.179.0
//   skills.list / skills.read next_cursor values.

import { Buffer } from 'node:buffer'

const IV = new Uint32Array([
  0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A,
  0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19,
])
const MSG_PERMUTATION = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8]
const CHUNK_START = 1
const CHUNK_END = 2
const PARENT = 4
const ROOT = 8
const MAX_SKILL_NAME_BYTES = 256
const MAX_CATALOG_SKILL_DESCRIPTION_CHARS = 1024

function rotr(value, shift) {
  return (value >>> shift) | (value << (32 - shift))
}

function g(state, a, b, c, d, mx, my) {
  state[a] = (state[a] + state[b] + mx) >>> 0
  state[d] = rotr(state[d] ^ state[a], 16)
  state[c] = (state[c] + state[d]) >>> 0
  state[b] = rotr(state[b] ^ state[c], 12)
  state[a] = (state[a] + state[b] + my) >>> 0
  state[d] = rotr(state[d] ^ state[a], 8)
  state[c] = (state[c] + state[d]) >>> 0
  state[b] = rotr(state[b] ^ state[c], 7)
}

function compress(cv, block, counter, blockLen, flags) {
  const message = Array.from(block)
  const state = new Uint32Array(16)
  state.set(cv, 0)
  state[8] = IV[0]
  state[9] = IV[1]
  state[10] = IV[2]
  state[11] = IV[3]
  state[12] = counter >>> 0
  state[13] = Math.floor(counter / 4294967296) >>> 0
  state[14] = blockLen
  state[15] = flags
  for (let round = 0; round < 7; round += 1) {
    if (round > 0) {
      const previous = message.slice()
      for (let i = 0; i < 16; i += 1) message[i] = previous[MSG_PERMUTATION[i]]
    }
    g(state, 0, 4, 8, 12, message[0], message[1])
    g(state, 1, 5, 9, 13, message[2], message[3])
    g(state, 2, 6, 10, 14, message[4], message[5])
    g(state, 3, 7, 11, 15, message[6], message[7])
    g(state, 0, 5, 10, 15, message[8], message[9])
    g(state, 1, 6, 11, 12, message[10], message[11])
    g(state, 2, 7, 8, 13, message[12], message[13])
    g(state, 3, 4, 9, 14, message[14], message[15])
  }
  const out = new Uint32Array(16)
  for (let i = 0; i < 8; i += 1) {
    out[i] = (state[i] ^ state[i + 8]) >>> 0
    out[i + 8] = (state[i + 8] ^ cv[i]) >>> 0
  }
  return out
}

function wordsFromBlock(bytes) {
  const words = new Uint32Array(16)
  for (let i = 0; i < 16; i += 1) {
    const offset = i * 4
    words[i] = (bytes[offset] | (bytes[offset + 1] << 8)
      | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0
  }
  return words
}

function chunkOutput(chunk, counter) {
  const length = chunk.length
  const numBlocks = Math.max(1, Math.ceil(length / 64))
  let cv = IV.slice()
  for (let blockIndex = 0; blockIndex < numBlocks; blockIndex += 1) {
    const start = blockIndex * 64
    const end = Math.min(start + 64, length)
    const bytes = new Uint8Array(64)
    bytes.set(chunk.subarray(start, end), 0)
    let flags = 0
    if (blockIndex === 0) flags |= CHUNK_START
    if (blockIndex === numBlocks - 1) flags |= CHUNK_END
    const block = wordsFromBlock(bytes)
    if (blockIndex === numBlocks - 1) {
      return { inputCv: cv.slice(), block, counter, blockLen: end - start, flags }
    }
    cv = compress(cv, block, counter, 64, flags).slice(0, 8)
  }
  throw new Error('unreachable')
}

function cvFromOutput(output) {
  return compress(output.inputCv, output.block, output.counter, output.blockLen, output.flags).slice(0, 8)
}

function parentOutput(leftCv, rightCv) {
  const block = new Uint32Array(16)
  block.set(leftCv, 0)
  block.set(rightCv, 8)
  return { inputCv: IV.slice(), block, counter: 0, blockLen: 64, flags: PARENT }
}

export function blake3Hex(input) {
  const data = typeof input === 'string'
    ? Buffer.from(input, 'utf8')
    : Buffer.from(input)
  const chunks = []
  if (data.length === 0) {
    chunks.push(data)
  } else {
    for (let offset = 0; offset < data.length; offset += 1024) {
      chunks.push(data.subarray(offset, Math.min(offset + 1024, data.length)))
    }
  }
  const stack = []
  for (let index = 0; index < chunks.length; index += 1) {
    let node = chunkOutput(chunks[index], index)
    let total = index + 1
    while ((total & 1) === 0 && stack.length > 0) {
      const left = stack.pop()
      node = parentOutput(cvFromOutput(left), cvFromOutput(node))
      total >>= 1
    }
    stack.push(node)
  }
  let root = stack[0]
  for (let i = 1; i < stack.length; i += 1) {
    root = parentOutput(cvFromOutput(root), cvFromOutput(stack[i]))
  }
  const words = compress(root.inputCv, root.block, root.counter, root.blockLen, root.flags | ROOT)
  const result = Buffer.alloc(32)
  for (let i = 0; i < 8; i += 1) {
    result.writeUInt32LE(words[i] >>> 0, i * 4)
  }
  return result.toString('hex')
}

export function takeUtf8BytesAtCharBoundary(value, maxBytes) {
  const text = String(value)
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let used = 0
  let result = ''
  for (const char of text) {
    const bytes = Buffer.byteLength(char, 'utf8')
    if (used + bytes > maxBytes) break
    result += char
    used += bytes
  }
  return result
}

function parseAliasSource(value) {
  const slash = value.indexOf('/')
  if (slash === -1) return undefined
  const root = value.slice(0, slash)
  const suffix = value.slice(slash + 1)
  if (root.length < 2 || suffix.length === 0) return undefined
  const prefix = root[0]
  const index = root.slice(1)
  if (!/^[0-9]+$/.test(index)) return undefined
  if (index.length > 1 && index.startsWith('0')) return undefined
  if (!['c', 'e', 'r'].includes(prefix)) return undefined
  return prefix
}

export function isReservedHostReadName(name) {
  const text = String(name)
  return text.startsWith('skill://') || parseAliasSource(text) !== undefined
}

export function listedName(name) {
  return takeUtf8BytesAtCharBoundary(name, MAX_SKILL_NAME_BYTES)
}

export function truncateSkillDescription(description) {
  const chars = Array.from(String(description ?? ''))
  if (chars.length <= MAX_CATALOG_SKILL_DESCRIPTION_CHARS) return chars.join('')
  return `${chars.slice(0, MAX_CATALOG_SKILL_DESCRIPTION_CHARS - 3).join('')}...`
}

export function hostReadLocator(skill) {
  const name = String(skill?.name ?? '')
  const canonicalPath = String(skill?.canonicalPath ?? '')
  const hash = blake3Hex(canonicalPath).slice(0, 8)
  const prefix = isReservedHostReadName(name) ? 'host:' : ''
  const limit = MAX_SKILL_NAME_BYTES - Buffer.byteLength(prefix, 'utf8') - 9
  const base = takeUtf8BytesAtCharBoundary(name, limit)
  return `${prefix}${base}@${hash}`
}

const MASK64 = (1n << 64n) - 1n

function rotl64(value, shift) {
  return ((value << shift) | (value >> (64n - shift))) & MASK64
}

function sipRound(v) {
  v[0] = (v[0] + v[1]) & MASK64
  v[1] = rotl64(v[1], 13n)
  v[1] ^= v[0]
  v[0] = rotl64(v[0], 32n)
  v[2] = (v[2] + v[3]) & MASK64
  v[3] = rotl64(v[3], 16n)
  v[3] ^= v[2]
  v[0] = (v[0] + v[3]) & MASK64
  v[3] = rotl64(v[3], 21n)
  v[3] ^= v[0]
  v[2] = (v[2] + v[1]) & MASK64
  v[1] = rotl64(v[1], 17n)
  v[1] ^= v[2]
  v[2] = rotl64(v[2], 32n)
}

export class RustDefaultHasher {
  constructor() {
    this.v = [
      0x736f6d6570736575n,
      0x646f72616e646f6dn,
      0x6c7967656e657261n,
      0x7465646279746573n,
    ]
    this.tail = []
    this.length = 0
  }

  block(message) {
    this.v[3] ^= message
    sipRound(this.v)
    this.v[0] ^= message
  }

  write(buffer) {
    const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
    this.length += bytes.length
    let index = 0
    if (this.tail.length > 0) {
      while (this.tail.length < 8 && index < bytes.length) {
        this.tail.push(bytes[index])
        index += 1
      }
      if (this.tail.length === 8) {
        let message = 0n
        for (let i = 0; i < 8; i += 1) message |= BigInt(this.tail[i]) << (8n * BigInt(i))
        this.block(message)
        this.tail = []
      }
    }
    for (; index + 8 <= bytes.length; index += 8) {
      let message = 0n
      for (let i = 0; i < 8; i += 1) message |= BigInt(bytes[index + i]) << (8n * BigInt(i))
      this.block(message)
    }
    while (index < bytes.length) {
      this.tail.push(bytes[index])
      index += 1
    }
  }

  writeU64(value) {
    this.length += 8
    let x = BigInt(value) & MASK64
    for (let i = 0; i < 8; i += 1) {
      this.tail.push(Number(x & 0xffn))
      if (this.tail.length === 8) {
        let message = 0n
        for (let j = 0; j < 8; j += 1) message |= BigInt(this.tail[j]) << (8n * BigInt(j))
        this.block(message)
        this.tail = []
      }
      x >>= 8n
    }
  }

  writeU32(value) {
    this.length += 4
    let x = BigInt(value) & 0xffffffffn
    for (let i = 0; i < 4; i += 1) {
      this.tail.push(Number(x & 0xffn))
      if (this.tail.length === 8) {
        let message = 0n
        for (let j = 0; j < 8; j += 1) message |= BigInt(this.tail[j]) << (8n * BigInt(j))
        this.block(message)
        this.tail = []
      }
      x >>= 8n
    }
  }

  writeStr(value) {
    this.write(Buffer.from(String(value), 'utf8'))
    this.length += 1
    this.tail.push(0xff)
    if (this.tail.length === 8) {
      let message = 0n
      for (let j = 0; j < 8; j += 1) message |= BigInt(this.tail[j]) << (8n * BigInt(j))
      this.block(message)
      this.tail = []
    }
  }

  writeOptionNone() {
    this.writeU64(0n)
  }

  writeOptionSome() {
    this.writeU64(1n)
  }

  writeFieldlessEnumDiscriminant(index) {
    this.writeU32(index)
  }

  writeDataEnumDiscriminant(index) {
    this.writeU64(index)
  }

  finish() {
    let padding = (BigInt(this.length & 0xff)) << 56n
    for (let i = 0; i < this.tail.length; i += 1) {
      padding |= BigInt(this.tail[i]) << (8n * BigInt(i))
    }
    this.block(padding)
    this.v[2] ^= 0xffn
    sipRound(this.v)
    sipRound(this.v)
    sipRound(this.v)
    return (this.v[0] ^ this.v[1] ^ this.v[2] ^ this.v[3]) & MASK64
  }

  finishHex() {
    return this.finish().toString(16).padStart(16, '0')
  }
}

export function hostListCursorFingerprint({ kind, plugin, skills }) {
  const hasher = new RustDefaultHasher()
  if (kind === 'host') {
    hasher.writeOptionSome()
    hasher.writeDataEnumDiscriminant(0)
  } else {
    hasher.writeOptionNone()
  }
  if (typeof plugin === 'string') {
    hasher.writeOptionSome()
    hasher.writeStr(plugin)
  } else {
    hasher.writeOptionNone()
  }
  hasher.writeU64(skills.length)
  for (const skill of skills) {
    // WithHost::Host(HostAuthority::Host)
    hasher.writeFieldlessEnumDiscriminant(0)
    hasher.writeFieldlessEnumDiscriminant(0)
    hasher.writeStr(skill.package)
    hasher.writeStr(skill.name)
    hasher.writeStr(skill.description)
    hasher.writeStr(skill.main_resource)
  }
  return hasher.finishHex()
}

export function hostReadCursorFingerprint({ packagePath, resource, contents }) {
  const hasher = new RustDefaultHasher()
  hasher.writeOptionNone() // source: Option<InstallationSource>
  hasher.writeDataEnumDiscriminant(0) // SkillSourceKind::Host
  hasher.writeStr('host') // SkillAuthority::id
  hasher.writeStr(packagePath) // SkillPackageId
  hasher.writeStr(resource) // SkillResourceId::id
  hasher.writeOptionNone() // SkillResourceId::environment_path
  hasher.writeStr(contents)
  return hasher.finishHex()
}

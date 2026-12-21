import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  blake3Hex,
  hostListCursorFingerprint,
  hostReadCursorFingerprint,
  hostReadLocator,
  isReservedHostReadName,
  listedName,
  truncateSkillDescription,
} from '../src/skills-host-hash.js'

test('BLAKE3 matches official reference vectors and host read locator hashes', () => {
  const pattern = (length) => {
    const bytes = new Uint8Array(length)
    for (let i = 0; i < length; i += 1) bytes[i] = i % 251
    return bytes
  }
  assert.equal(blake3Hex(''), 'af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262')
  assert.equal(blake3Hex('abc'), '6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85')
  assert.equal(blake3Hex(pattern(1024)), '42214739f095a406f3fc83deb889744ac00df831c10daa55189b5d121c855af7')
  assert.equal(blake3Hex(pattern(1025)), 'd00278ae47eb27b34faecf67b4fe263f82d5412916c1ffd97c8cb7fb814b8444')

  const root = '/var/tmp/cap-round7-BaJGoM/codex-home/skills'
  assert.equal(hostReadLocator({ name: 'dup', canonicalPath: `${root}/dup-a/SKILL.md` }), 'dup@6db889c8')
  assert.equal(hostReadLocator({ name: 'dup', canonicalPath: `${root}/dup-b/SKILL.md` }), 'dup@98052a10')
  assert.equal(hostReadLocator({ name: 'r0/notes', canonicalPath: `${root}/reserved-alias/SKILL.md` }), 'host:r0/notes@1203339c')
  assert.equal(hostReadLocator({ name: 'skill://notes', canonicalPath: `${root}/reserved-uri/SKILL.md` }), 'host:skill://notes@7cee345e')
  assert.equal(isReservedHostReadName('r0/notes'), true)
  assert.equal(isReservedHostReadName('r00/notes'), false)
  assert.equal(isReservedHostReadName('c1/notes'), true)
  assert.equal(isReservedHostReadName('x1/notes'), false)
  assert.equal(isReservedHostReadName('skill://notes'), true)
  assert.equal(isReservedHostReadName('normal'), false)
})

test('host cursor fingerprints match official Rust DefaultHasher captures', () => {
  const names = [
    ['proj-agents', 'proj-agents', 'Project agents skill.'],
    ['proj-codex', 'proj-codex', 'Project codex skill.'],
    ...Array.from({ length: 23 }, (_, index) => {
      const suffix = String(index).padStart(2, '0')
      return [`bulk-${suffix}`, `bulk-${suffix}`, `Bulk skill ${suffix}.`]
    }),
    ['dup', 'dup@6db889c8', 'Dup A.'],
    ['dup', 'dup@98052a10', 'Dup B.'],
    ['home-skill', 'home-skill', 'Home agents skill.'],
    ['r0/notes', 'host:r0/notes@1203339c', 'Reserved alias name.'],
    ['skill://notes', 'host:skill://notes@7cee345e', 'Reserved uri name.'],
    ['user-skill', 'user-skill', 'User skill.'],
  ]
  const skills = names.map(([name, packageName, description]) => ({
    authority: { kind: 'host' },
    package: packageName,
    name,
    description,
    main_resource: 'SKILL.md',
  }))
  assert.equal(
    hostListCursorFingerprint({ kind: null, plugin: undefined, skills }),
    '548f60d893b1485c',
  )
  assert.equal(
    hostReadCursorFingerprint({
      packagePath: '/var/tmp/cap-round7-BaJGoM/codex-home/skills/user-skill/SKILL.md',
      resource: 'big.txt',
      contents: 'x'.repeat(600000),
    }),
    '1cf004309f305835',
  )
})

test('listed name and description truncation follow official byte/char limits', () => {
  assert.equal(listedName('a'.repeat(300)), 'a'.repeat(256))
  const unicode = `${'a'.repeat(255)}🦀`
  assert.equal(listedName(unicode), 'a'.repeat(255))
  const description = '🦀'.repeat(1030)
  const truncated = truncateSkillDescription(description)
  assert.equal([...truncated].length, 1024)
  assert.ok(truncated.endsWith('...'))
  assert.equal(truncateSkillDescription('short'), 'short')
})

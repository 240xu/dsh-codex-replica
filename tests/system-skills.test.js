import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isolatedTestEnv } from './helpers/isolated-env.js'
import { ensureCodexSystemSkills, SYSTEM_SKILLS_MARKER } from '../src/system-skills.js'
import { buildSkillsInstructions } from '../src/responses-transport.js'
import { apply as applyProvider } from '../src/provider-entry.js'
import { apply as applyHostPlugin } from '../index.js'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const assetRoot = join(packageRoot, 'assets', 'codex-system-skills')
const cleanBlockFixture = join(packageRoot, 'tests', 'fixtures', 'codex-0.179.0-clean-skills-instructions.txt')
// Canonical digest of the official Codex 0.179.0 `$CODEX_HOME/skills/.system`
// install (56 files at mode 0644 + 28 directories at mode 0755).
const OFFICIAL_SYSTEM_SKILLS_DIGEST = 'd28d149246948c66f682df0f140e3de312c5538b3874e7a1a98ca8e07ac56da8'

let tempCounter = 0
async function makeCodexHome(label) {
  tempCounter += 1
  return mkdtemp(join(isolatedTestEnv.root, `${label}-${tempCounter}-`))
}

function treeDigest(root) {
  const hash = createHash('sha256')
  const walk = (dir, rel = '') => {
    const entries = readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)))
    for (const entry of entries) {
      const full = join(dir, entry.name)
      const relPath = rel.length > 0 ? `${rel}/${entry.name}` : entry.name
      const info = lstatSync(full)
      const mode = (info.mode & 0o777).toString(8)
      if (info.isDirectory()) {
        hash.update(`D ${mode} ${relPath}\n`)
        walk(full, relPath)
      } else if (info.isFile()) {
        const bytes = readFileSync(full)
        hash.update(`F ${mode} ${relPath} ${bytes.length} ${createHash('sha256').update(bytes).digest('hex')}\n`)
      } else {
        hash.update(`O ${relPath}\n`)
      }
    }
  }
  walk(root)
  return hash.digest('hex')
}

function fileCount(root) {
  let count = 0
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) count += 1
    }
  }
  walk(root)
  return count
}

async function withUmask(mask, fn) {
  const previous = process.umask(mask)
  try {
    return await fn()
  } finally {
    process.umask(previous)
  }
}

test('bundled official system skills asset preserves the Codex 0.179.0 tree, marker, modes, and binaries', async () => {
  assert.equal(treeDigest(assetRoot), OFFICIAL_SYSTEM_SKILLS_DIGEST)
  assert.equal(fileCount(assetRoot), 56)
  assert.equal(
    await readFile(join(assetRoot, '.codex-system-skills.marker'), 'utf8'),
    `${SYSTEM_SKILLS_MARKER}\n`,
  )
  assert.equal(statSync(join(assetRoot, 'imagegen')).mode & 0o777, 0o755)
  assert.equal(statSync(join(assetRoot, 'imagegen', 'SKILL.md')).mode & 0o777, 0o644)
  // Binary PNG and SVG assets must not be mangled by text handling.
  const png = readFileSync(join(assetRoot, 'imagegen', 'assets', 'imagegen.png'))
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const svg = readFileSync(join(assetRoot, 'imagegen', 'assets', 'imagegen-small.svg'), 'utf8')
  assert.match(svg, /<svg\b/)
})

test('ensureCodexSystemSkills installs the complete official tree and marker on first run', async () => {
  const codexHome = await makeCodexHome('first-install')
  try {
    await withUmask(0o022, async () => {
      const result = ensureCodexSystemSkills({ codexHome })
      assert.equal(result.ok, true)
      assert.equal(result.installed, true)
      assert.equal(result.skipped, false)
      const systemDir = join(codexHome, 'skills', '.system')
      assert.equal(treeDigest(systemDir), OFFICIAL_SYSTEM_SKILLS_DIGEST)
      assert.equal(fileCount(systemDir), 56)
      assert.equal(
        await readFile(join(systemDir, '.codex-system-skills.marker'), 'utf8'),
        `${SYSTEM_SKILLS_MARKER}\n`,
      )
      assert.equal(statSync(join(systemDir, 'imagegen')).mode & 0o777, 0o755)
      assert.equal(statSync(join(systemDir, 'imagegen', 'SKILL.md')).mode & 0o777, 0o644)
    })
  } finally {
    await rm(codexHome, { recursive: true, force: true })
  }
})

test('ensureCodexSystemSkills follows the process umask like official Codex', async () => {
  const codexHome = await makeCodexHome('umask')
  try {
    await withUmask(0o077, async () => {
      const result = ensureCodexSystemSkills({ codexHome })
      assert.equal(result.ok, true)
      assert.equal(result.installed, true)
      assert.equal(statSync(join(codexHome, 'skills', '.system', 'imagegen')).mode & 0o777, 0o700)
      assert.equal(statSync(join(codexHome, 'skills', '.system', 'imagegen', 'SKILL.md')).mode & 0o777, 0o600)
      assert.equal(statSync(join(codexHome, 'skills', '.system', '.codex-system-skills.marker')).mode & 0o777, 0o600)
    })
  } finally {
    await rm(codexHome, { recursive: true, force: true })
  }
})

test('ensureCodexSystemSkills skips when the trimmed marker matches without touching files', async () => {
  const codexHome = await makeCodexHome('marker-hit')
  try {
    ensureCodexSystemSkills({ codexHome })
    const systemDir = join(codexHome, 'skills', '.system')
    const markerPath = join(systemDir, '.codex-system-skills.marker')
    const skillPath = join(systemDir, 'imagegen', 'SKILL.md')
    const extraPath = join(systemDir, 'extra.txt')
    await writeFile(skillPath, 'TAMPERED\n')
    await writeFile(extraPath, 'extra\n')
    const beforeMarker = await stat(markerPath)
    const result = ensureCodexSystemSkills({ codexHome })
    assert.equal(result.ok, true)
    assert.equal(result.installed, false)
    assert.equal(result.skipped, true)
    assert.equal(await readFile(skillPath, 'utf8'), 'TAMPERED\n')
    assert.equal(await readFile(extraPath, 'utf8'), 'extra\n')
    const afterMarker = await stat(markerPath)
    assert.equal(afterMarker.mtimeMs, beforeMarker.mtimeMs)
    assert.equal(afterMarker.ino, beforeMarker.ino)

    // Official trims marker contents: surrounding whitespace or CRLF still matches.
    await writeFile(markerPath, `  ${SYSTEM_SKILLS_MARKER} \r\n`)
    const trimmed = ensureCodexSystemSkills({ codexHome })
    assert.equal(trimmed.ok, true)
    assert.equal(trimmed.skipped, true)
    assert.equal(await readFile(skillPath, 'utf8'), 'TAMPERED\n')
  } finally {
    await rm(codexHome, { recursive: true, force: true })
  }
})

test('ensureCodexSystemSkills refreshes missing or invalid markers and replaces stale system contents', async () => {
  for (const scenario of ['missing', 'wrong']) {
    const codexHome = await makeCodexHome(`marker-refresh-${scenario}`)
    try {
      ensureCodexSystemSkills({ codexHome })
      const systemDir = join(codexHome, 'skills', '.system')
      const markerPath = join(systemDir, '.codex-system-skills.marker')
      await writeFile(join(systemDir, 'imagegen', 'SKILL.md'), 'TAMPERED\n')
      await writeFile(join(systemDir, 'extra.txt'), 'extra\n')
      await mkdir(join(systemDir, 'custom-inside'), { recursive: true })
      await writeFile(
        join(systemDir, 'custom-inside', 'SKILL.md'),
        '---\nname: custom-inside\ndescription: Custom inside\n---\n',
      )
      if (scenario === 'missing') await rm(markerPath)
      else await writeFile(markerPath, 'deadbeefdeadbeef\n')

      const result = ensureCodexSystemSkills({ codexHome })
      assert.equal(result.ok, true, scenario)
      assert.equal(result.installed, true, scenario)
      assert.equal(result.skipped, false, scenario)
      assert.equal(treeDigest(systemDir), OFFICIAL_SYSTEM_SKILLS_DIGEST, scenario)
      assert.equal(await readFile(markerPath, 'utf8'), `${SYSTEM_SKILLS_MARKER}\n`, scenario)
      assert.equal(existsSync(join(systemDir, 'extra.txt')), false, scenario)
      assert.equal(existsSync(join(systemDir, 'custom-inside')), false, scenario)
      assert.match(await readFile(join(systemDir, 'imagegen', 'SKILL.md'), 'utf8'), /^---\nname: "imagegen"/)
    } finally {
      await rm(codexHome, { recursive: true, force: true })
    }
  }
})

test('custom user skills outside .system survive first install and marker refresh', async () => {
  const codexHome = await makeCodexHome('custom-user-skills')
  try {
    const skillsRoot = join(codexHome, 'skills')
    await mkdir(join(skillsRoot, 'custom-skill'), { recursive: true })
    await writeFile(
      join(skillsRoot, 'custom-skill', 'SKILL.md'),
      '---\nname: custom-skill\ndescription: Custom outside\n---\n',
    )
    await mkdir(join(skillsRoot, 'imagegen'), { recursive: true })
    await writeFile(
      join(skillsRoot, 'imagegen', 'SKILL.md'),
      '---\nname: imagegen\ndescription: User imagegen\n---\n',
    )

    assert.equal(ensureCodexSystemSkills({ codexHome }).installed, true)
    assert.match(await readFile(join(skillsRoot, 'custom-skill', 'SKILL.md'), 'utf8'), /Custom outside/)
    assert.match(await readFile(join(skillsRoot, 'imagegen', 'SKILL.md'), 'utf8'), /User imagegen/)
    assert.equal(treeDigest(join(skillsRoot, '.system')), OFFICIAL_SYSTEM_SKILLS_DIGEST)

    await rm(join(skillsRoot, '.system', '.codex-system-skills.marker'))
    await writeFile(join(skillsRoot, '.system', 'imagegen', 'SKILL.md'), 'TAMPERED\n')
    assert.equal(ensureCodexSystemSkills({ codexHome }).installed, true)
    assert.match(await readFile(join(skillsRoot, 'custom-skill', 'SKILL.md'), 'utf8'), /Custom outside/)
    assert.match(await readFile(join(skillsRoot, 'imagegen', 'SKILL.md'), 'utf8'), /User imagegen/)
    assert.equal(treeDigest(join(skillsRoot, '.system')), OFFICIAL_SYSTEM_SKILLS_DIGEST)
  } finally {
    await rm(codexHome, { recursive: true, force: true })
  }
})

test('ensureCodexSystemSkills fails open on blocked or read-only destinations without leaving a marker', async () => {
  // .system is a regular file: official remove_dir_all fails and leaves it intact.
  const fileSystemHome = await makeCodexHome('fail-system-file')
  try {
    const skillsRoot = join(fileSystemHome, 'skills')
    await mkdir(skillsRoot, { recursive: true })
    await writeFile(join(skillsRoot, '.system'), 'not a dir\n')
    const result = ensureCodexSystemSkills({ codexHome: fileSystemHome })
    assert.equal(result.ok, false)
    assert.equal(result.installed, false)
    assert.equal(result.skipped, false)
    assert.ok(result.error instanceof Error)
    assert.equal(await readFile(join(skillsRoot, '.system'), 'utf8'), 'not a dir\n')
  } finally {
    await rm(fileSystemHome, { recursive: true, force: true })
  }

  // skills root is a regular file.
  const fileSkillsHome = await makeCodexHome('fail-skills-file')
  try {
    await writeFile(join(fileSkillsHome, 'skills'), 'not a dir\n')
    const result = ensureCodexSystemSkills({ codexHome: fileSkillsHome })
    assert.equal(result.ok, false)
    assert.equal(await readFile(join(fileSkillsHome, 'skills'), 'utf8'), 'not a dir\n')
  } finally {
    await rm(fileSkillsHome, { recursive: true, force: true })
  }

  // Missing bundled asset directory.
  const missingAssetHome = await makeCodexHome('fail-asset-missing')
  try {
    const result = ensureCodexSystemSkills({
      codexHome: missingAssetHome,
      assetRoot: join(missingAssetHome, 'does-not-exist'),
    })
    assert.equal(result.ok, false)
    assert.equal(result.installed, false)
    assert.ok(result.error instanceof Error)
    assert.equal(existsSync(join(missingAssetHome, 'skills', '.system', '.codex-system-skills.marker')), false)
  } finally {
    await rm(missingAssetHome, { recursive: true, force: true })
  }

  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const readOnlyHome = await makeCodexHome('fail-readonly-skills')
    try {
      const skillsRoot = join(readOnlyHome, 'skills')
      await mkdir(skillsRoot, { recursive: true })
      await chmod(skillsRoot, 0o555)
      try {
        const result = ensureCodexSystemSkills({ codexHome: readOnlyHome })
        assert.equal(result.ok, false)
        assert.equal(result.installed, false)
        assert.equal(result.skipped, false)
        assert.ok(result.error instanceof Error)
        assert.equal(existsSync(join(skillsRoot, '.system')), false)
      } finally {
        await chmod(skillsRoot, 0o755)
      }
    } finally {
      await rm(readOnlyHome, { recursive: true, force: true })
    }

    const readOnlySystemHome = await makeCodexHome('fail-readonly-system-dir')
    try {
      ensureCodexSystemSkills({ codexHome: readOnlySystemHome })
      const skillsRoot = join(readOnlySystemHome, 'skills')
      const systemDir = join(skillsRoot, '.system')
      await rm(join(systemDir, '.codex-system-skills.marker'))
      await writeFile(join(systemDir, 'marker-missing.txt'), 'keep\n')
      await chmod(systemDir, 0o555)
      try {
        const result = ensureCodexSystemSkills({ codexHome: readOnlySystemHome })
        assert.equal(result.ok, false)
        assert.equal(result.installed, false)
        assert.ok(result.error instanceof Error)
        assert.equal(existsSync(join(systemDir, '.codex-system-skills.marker')), false)
        assert.equal(await readFile(join(systemDir, 'marker-missing.txt'), 'utf8'), 'keep\n')
      } finally {
        await chmod(systemDir, 0o755)
      }
    } finally {
      await rm(readOnlySystemHome, { recursive: true, force: true })
    }
  }
})

test('installed system skills match official clean <skills_instructions> and filter hidden policies', async () => {
  const codexHome = await makeCodexHome('clean-block')
  try {
    assert.equal(ensureCodexSystemSkills({ codexHome }).ok, true)
    const instructions = buildSkillsInstructions(codexHome, true, [])
    const expected = (await readFile(cleanBlockFixture, 'utf8'))
      .replaceAll('{{CODEX_HOME}}', codexHome)
    assert.equal(instructions, expected)
    const available = instructions.slice(
      instructions.indexOf('### Available skills'),
      instructions.indexOf('### How to use skills'),
    )
    for (const visible of ['imagegen', 'openai-docs', 'skill-creator', 'skill-installer']) {
      assert.match(available, new RegExp(`- ${visible}: \\(file: r0/${visible}/SKILL\\.md\\)`))
    }
    for (const hidden of ['create-statusline', 'match-settings-to-the-task', 'review-agent']) {
      assert.doesNotMatch(available, new RegExp(`- ${hidden}:`))
    }
  } finally {
    await rm(codexHome, { recursive: true, force: true })
  }
})

test('host plugin startup and provider initialization install system skills in a clean CODEX_HOME', async () => {
  const hostHome = await makeCodexHome('host-apply')
  try {
    const fakeCtx = {
      tools: { register() { return () => {} } },
      effect(callback) { const dispose = callback(); return dispose },
      on() {},
      get() { return undefined },
    }
    applyHostPlugin(fakeCtx, { codexHome: hostHome, hooks: false })
    assert.equal(treeDigest(join(hostHome, 'skills', '.system')), OFFICIAL_SYSTEM_SKILLS_DIGEST)
  } finally {
    await rm(hostHome, { recursive: true, force: true })
  }

  const providerHome = await makeCodexHome('provider-apply')
  try {
    const registered = []
    const ctx = {
      llm: {
        registerAdapter(providers) {
          registered.push(providers[0])
          return () => {}
        },
      },
      effect(callback) { callback() },
    }
    applyProvider(ctx, {
      bindings: [{
        provider: 'codex-replica',
        upstreamProvider: 'wbcn',
        baseURL: 'https://example.test/v1',
        apiKeyEnv: 'MOCK_API_KEY',
        codexHome: providerHome,
      }],
    })
    assert.deepEqual(registered, ['codex-replica'])
    assert.equal(treeDigest(join(providerHome, 'skills', '.system')), OFFICIAL_SYSTEM_SKILLS_DIGEST)
  } finally {
    await rm(providerHome, { recursive: true, force: true })
  }

  // Installation failure must never break provider initialization.
  const blocked = await makeCodexHome('provider-fail-open')
  try {
    const blocker = join(blocked, 'blocker')
    await writeFile(blocker, 'not a dir\n')
    const registered = []
    const ctx = {
      llm: {
        registerAdapter(providers) {
          registered.push(providers[0])
          return () => {}
        },
      },
      effect(callback) { callback() },
    }
    applyProvider(ctx, {
      bindings: [{
        provider: 'codex-replica',
        upstreamProvider: 'wbcn',
        baseURL: 'https://example.test/v1',
        apiKeyEnv: 'MOCK_API_KEY',
        codexHome: join(blocker, 'codex-home'),
      }],
    })
    assert.deepEqual(registered, ['codex-replica'])
  } finally {
    await rm(blocked, { recursive: true, force: true })
  }
})

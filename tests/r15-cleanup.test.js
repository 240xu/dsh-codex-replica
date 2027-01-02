import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { stripTomlComment } from '../src/toml-comment.js'
import { parseOfficialHookStatesToml } from '../src/hooks.js'
import { readSkillsConfig } from '../src/skills-discovery.js'

const srcDir = new URL('../src/', import.meta.url)

async function readSource(name) {
  return readFile(new URL(name, srcDir), 'utf8')
}

test('shared stripTomlComment preserves quoted hashes and strips trailing comments', () => {
  const cases = [
    ['key = value', 'key = value', 'no comment'],
    ['key = "value" # trailing', 'key = "value" ', 'double-quoted trailing comment'],
    ['key = "a#b" # trailing', 'key = "a#b" ', 'hash inside double quotes'],
    ['key = "escaped\\"#hash" # trailing', 'key = "escaped\\"#hash" ', 'escaped quote hides the hash'],
    ['key = "a\\\\" # trailing', 'key = "a\\\\" ', 'escaped backslash ends before the quote'],
    ["key = 'a#b\\c' # trailing", "key = 'a#b\\c' ", 'hash and backslash inside literal quotes'],
    ["key = 'a\\' # trailing", "key = 'a\\' ", 'backslash does not escape a literal quote'],
    ['key = \'a"#b\' # trailing', 'key = \'a"#b\' ', 'double quote inside literal quotes'],
    ['key = "a\'#b" # trailing', 'key = "a\'#b" ', 'single quote inside basic quotes'],
    ['key = "a" "b#c" # trailing', 'key = "a" "b#c" ', 'quote state resets between strings'],
    ['key = "#"', 'key = "#"', 'quoted hash with no comment'],
    ['key = "#" #', 'key = "#" ', 'empty trailing comment'],
    ['key = "unterminated # hash', 'key = "unterminated # hash', 'unterminated string is returned unchanged'],
    ['# whole line comment', '', 'whole-line comment'],
    ['', '', 'empty line'],
  ]
  for (const [input, expected, label] of cases) {
    assert.equal(stripTomlComment(input), expected, label)
  }
})

test('hooks TOML state reader keeps hashes inside quoted keys and values', () => {
  const states = parseOfficialHookStatesToml([
    '[hooks.state."file:/tmp/a#b:pre_tool_use:0:0"] # trailing comment',
    'enabled = false # trailing comment',
    'trusted_hash = "hash#fragment" # trailing comment',
    'trusted_content_hash = "sha256:content"',
    '# comment-only line',
  ].join('\n'))
  assert.deepEqual(states['file:/tmp/a#b:pre_tool_use:0:0'], {
    enabled: false,
    trustedHash: 'hash#fragment',
    trustedContentHash: 'sha256:content',
  })
})

test('skills config reader keeps hashes inside quoted paths, names, and headers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r15-skills-toml-'))
  try {
    const hashPath = join(dir, 'skills', '#hash', 'SKILL.md')
    await writeFile(join(dir, 'config.toml'), [
      '[skills.bundled] # trailing header comment',
      'enabled = false # trailing value comment',
      '',
      '[[skills.config]]',
      `path = ${JSON.stringify(hashPath)} # trailing comment`,
      'enabled = false',
      '',
      '[[skills.config]]',
      'name = "literal#name" # trailing comment',
      'enabled = true',
      '',
    ].join('\n'), 'utf8')
    const config = readSkillsConfig(dir, { requirementsPath: join(dir, 'requirements.toml') })
    assert.equal(config.bundledEnabled, false)
    assert.deepEqual(config.rules, [
      { kind: 'path', value: resolve(hashPath), enabled: false },
      { kind: 'name', value: 'literal#name', enabled: true },
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('stripTomlComment has one shared implementation imported by TOML readers', async () => {
  const sources = await readdir(srcDir)
  const definitions = []
  for (const name of sources.filter((entry) => entry.endsWith('.js'))) {
    const source = await readSource(name)
    if (/\bfunction\s+stripTomlComment\s*\(/.test(source)
      || /\b(?:const|let|var)\s+stripTomlComment\s*=/.test(source)) {
      definitions.push(name)
    }
  }
  assert.deepEqual(definitions, ['toml-comment.js'])

  const importPattern = /import\s*\{[^}]*\bstripTomlComment\b[^}]*\}\s*from\s*['"]\.\/toml-comment\.js['"]/
  for (const name of ['hooks.js', 'skills-discovery.js']) {
    const source = await readSource(name)
    assert.match(source, importPattern, `${name} imports the shared scanner`)
    assert.doesNotMatch(source, /\bfunction\s+stripTomlComment\s*\(/, `${name} has no local scanner`)
  }
})

test('removed dead helpers stay out of modules and source references', async () => {
  const removed = new Map([
    ['getAnyResolvedEnvironmentTimezone', 'preset-config.js'],
    ['resolveHostMcpModuleUrl', 'mcp-host-bridge.js'],
    ['discoverCodexHomeSkills', 'skills-discovery.js'],
  ])
  const modules = {
    getAnyResolvedEnvironmentTimezone: await import('../src/preset-config.js'),
    resolveHostMcpModuleUrl: await import('../src/mcp-host-bridge.js'),
    discoverCodexHomeSkills: await import('../src/skills-discovery.js'),
  }
  for (const [name, definingFile] of removed) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(modules[name], name),
      false,
      `${definingFile} no longer exports ${name}`,
    )
    for (const sourceName of await readdir(srcDir)) {
      if (!sourceName.endsWith('.js')) continue
      const source = await readSource(sourceName)
      assert.doesNotMatch(source, new RegExp(`\\b${name}\\b`), `${sourceName} has no reference to ${name}`)
    }
  }
})

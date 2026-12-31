import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const packScript = join(repoRoot, 'scripts', 'pack-npm.mjs')
const LOCAL_FULL = '@local/dsh-codex-replica'
// Standalone local package scope, never `demo@local`-style plugin ids.
const LOCAL_SCOPE_TOKEN = /(?<![\w@.-])@local(?![\w.-])/
const TEXT_EXTENSIONS = new Set([
  '.cjs', '.css', '.html', '.js', '.json', '.jsonl', '.md', '.mjs', '.py', '.sh', '.svg', '.txt', '.yaml', '.yml',
])

function runPack(sourceRoot, staging) {
  const env = { ...process.env }
  delete env.NPM_PACKAGE_NAME
  delete env.NPM_VERSION
  return execFileSync(process.execPath, [join(sourceRoot, 'scripts', 'pack-npm.mjs'), staging], {
    cwd: sourceRoot,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function textFilesUnder(dir) {
  const files = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...textFilesUnder(path))
    else if (entry.isFile() && TEXT_EXTENSIONS.has(extname(entry.name))) files.push(path)
  }
  return files
}

function assertNoLocalSpecifierLeaks(root) {
  const leaks = []
  for (const path of textFilesUnder(root)) {
    const lines = readFileSync(path, 'utf8').split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].includes(LOCAL_FULL) || LOCAL_SCOPE_TOKEN.test(lines[i])) {
        leaks.push(`${path}:${i + 1}: ${lines[i].trim().slice(0, 160)}`)
      }
    }
  }
  assert.deepEqual(leaks, [], `staged package still references the local package specifier:\n${leaks.join('\n')}`)
}

test('packed artifact rewrites local specifiers and staged harness-utils resolves the published provider', async () => {
  const base = await mkdtemp(join(tmpdir(), 'r10-pack-'))
  try {
    const staging = join(base, 'staging')
    const profileDir = join(base, 'profile')
    const output = runPack(repoRoot, staging)
    assert.equal(output.trim(), staging)

    const stagedPkg = JSON.parse(readFileSync(join(staging, 'package.json'), 'utf8'))
    assert.equal(stagedPkg.name, '@240xu/dsh-codex-replica')
    assert.equal(stagedPkg.private, undefined)
    assertNoLocalSpecifierLeaks(staging)

    const patch = readFileSync(join(staging, 'cordis.patch.yml'), 'utf8')
    assert.match(patch, /name: '@240xu\/dsh-codex-replica'/)
    assert.match(patch, /name: '@240xu\/dsh-codex-replica\/provider'/)
    const client = readFileSync(join(staging, 'client.js'), 'utf8')
    assert.match(client, /id: '@240xu\/dsh-codex-replica'/)

    const harness = await import(pathToFileURL(join(staging, 'scripts', 'harness-utils.js')).href)
    await harness.prepareProfileDirectory({ profileDir, root: staging })
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    assert.equal(manifest.dependencies['@240xu/dsh-codex-replica'], `link:${staging}`)
    assert.ok(manifest.dsh.profile.bundles.includes('@240xu/dsh-codex-replica'))
    assert.equal(Object.hasOwn(manifest.dependencies, '@local/dsh-codex-replica'), false)
    assert.equal(existsSync(join(profileDir, 'node_modules', '@240xu', 'dsh-codex-replica', 'package.json')), true)
    assert.equal(existsSync(join(profileDir, 'node_modules', '@local')), false)
    await harness.verifyProfileResolution({ profileDir, root: staging })
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('pack rewrites split scope literals, template literals, relative joins, and keeps unrelated @local ids', async () => {
  const base = await mkdtemp(join(tmpdir(), 'r10-pack-split-'))
  try {
    const miniRoot = join(base, 'mini')
    await mkdir(join(miniRoot, 'scripts'), { recursive: true })
    await cp(packScript, join(miniRoot, 'scripts', 'pack-npm.mjs'))
    await writeFile(join(miniRoot, 'package.json'), `${JSON.stringify({
      name: LOCAL_FULL,
      version: '0.0.0',
      files: ['scripts'],
    }, null, 2)}\n`)
    const sampleSource = [
      `export const full = '@local/dsh-codex-replica/provider'`,
      `export const joinScope = join(modulesDir, '@local', 'dsh-codex-replica')`,
      `export const arrayJoin = ['node_modules', '@local', 'dsh-codex-replica'].join('/')`,
      "export const template = `@local/${'dsh-codex-replica'}/provider`",
      `export const concat = '@local' + '/dsh-codex-replica'`,
      `export const slashPrefix = '@local/' + packageName`,
      `export const unrelated = 'demo@local'`,
      '',
    ].join('\n')
    await writeFile(join(miniRoot, 'scripts', 'split-sample.js'), sampleSource)
    const staging = join(base, 'staging')
    runPack(miniRoot, staging)

    const expected = [
      `export const full = '@240xu/dsh-codex-replica/provider'`,
      `export const joinScope = join(modulesDir, '@240xu', 'dsh-codex-replica')`,
      `export const arrayJoin = ['node_modules', '@240xu', 'dsh-codex-replica'].join('/')`,
      "export const template = `@240xu/${'dsh-codex-replica'}/provider`",
      `export const concat = '@240xu' + '/dsh-codex-replica'`,
      `export const slashPrefix = '@240xu/' + packageName`,
      `export const unrelated = 'demo@local'`,
      '',
    ].join('\n')
    assert.equal(readFileSync(join(staging, 'scripts', 'split-sample.js'), 'utf8'), expected)
    assertNoLocalSpecifierLeaks(staging)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('self-rewritten staged pack-npm can stage the published package again', async () => {
  const base = await mkdtemp(join(tmpdir(), 'r10-pack-repack-'))
  try {
    const first = join(base, 'first')
    const second = join(base, 'second')
    runPack(repoRoot, first)
    const env = { ...process.env }
    delete env.NPM_PACKAGE_NAME
    delete env.NPM_VERSION
    execFileSync(process.execPath, [join(first, 'scripts', 'pack-npm.mjs'), second], {
      cwd: first,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const pkg = JSON.parse(readFileSync(join(second, 'package.json'), 'utf8'))
    assert.equal(pkg.name, '@240xu/dsh-codex-replica')
    assertNoLocalSpecifierLeaks(second)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

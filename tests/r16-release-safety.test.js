import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isolatedTestEnv } from './helpers/isolated-env.js'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const packScript = join(repoRoot, 'scripts', 'pack-npm.mjs')
const mcpParityScript = join(repoRoot, 'scripts', 'codex-official-mcp-parity.js')

function testDir(t, prefix) {
  const dir = mkdtempSync(join(isolatedTestEnv.temp, prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function runNode(script, args, { cwd = repoRoot, env = {} } = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 60000,
  })
}

function makeFakeRepo(t) {
  const repo = join(testDir(t, 'fake-repo-'), 'repo')
  mkdirSync(join(repo, 'scripts'), { recursive: true })
  mkdirSync(join(repo, 'docs'), { recursive: true })
  cpSync(packScript, join(repo, 'scripts', 'pack-npm.mjs'))
  writeFileSync(join(repo, 'package.json'), `${JSON.stringify({
    name: '@local/dsh-codex-replica',
    version: '0.0.0',
    files: ['docs'],
  }, null, 2)}\n`)
  writeFileSync(join(repo, 'docs', 'keep.md'), 'keep me\n')
  return { repo, script: join(repo, 'scripts', 'pack-npm.mjs') }
}

test('pack-npm refuses a symlinked staging directory without deleting the victim', (t) => {
  const dir = testDir(t, 'pack-symlink-')
  const victim = join(dir, 'victim')
  mkdirSync(join(victim, 'sub'), { recursive: true })
  writeFileSync(join(victim, 'important.txt'), 'keep me\n')
  writeFileSync(join(victim, 'sub', 'other.txt'), 'keep me too\n')
  const link = join(dir, 'stage-link')
  symlinkSync(victim, link, 'dir')

  const result = runNode(packScript, [link])
  assert.notEqual(result.status, 0, `expected refusal, got:\n${result.stdout}\n${result.stderr}`)
  assert.match(`${result.stdout}\n${result.stderr}`, /symlink|symbolic link/i)
  assert.equal(lstatSync(link).isSymbolicLink(), true)
  assert.equal(readFileSync(join(victim, 'important.txt'), 'utf8'), 'keep me\n')
  assert.equal(readFileSync(join(victim, 'sub', 'other.txt'), 'utf8'), 'keep me too\n')
  assert.equal(existsSync(join(victim, 'package.json')), false)
})

test('pack-npm refuses staging paths equal to or inside the repository or home without deleting anything', (t) => {
  const repoPkgBefore = readFileSync(join(repoRoot, 'package.json'), 'utf8')
  const homeBefore = isolatedTestEnv.home

  // `.` and an absolute repository path run against a throwaway copy of the
  // script + repo layout, so a regression cannot wipe the real checkout.
  for (const buildArgs of [
    (fake) => ({ script: fake.script, args: ['.'], cwd: fake.repo }),
    (fake) => ({ script: fake.script, args: [fake.repo], cwd: fake.repo }),
    (fake) => ({ script: fake.script, args: [join(fake.repo, 'tmp-stage')], cwd: fake.repo }),
  ]) {
    const fake = makeFakeRepo(t)
    const { script, args, cwd } = buildArgs(fake)
    const packageBefore = readFileSync(join(fake.repo, 'package.json'), 'utf8')
    const result = runNode(script, args, { cwd })
    assert.notEqual(result.status, 0, `expected refusal for ${args.join(' ')}, got:\n${result.stdout}\n${result.stderr}`)
    assert.match(`${result.stdout}\n${result.stderr}`, /staging|repo|repository|protected|refus/i)
    assert.equal(readFileSync(join(fake.repo, 'package.json'), 'utf8'), packageBefore)
    assert.equal(readFileSync(join(fake.repo, 'docs', 'keep.md'), 'utf8'), 'keep me\n')
    assert.equal(existsSync(script), true)
    assert.equal(existsSync(join(fake.repo, 'tmp-stage')), false)
  }

  // Home subpath: refusal must happen before creating/clearing anything.
  const homeStage = join(homeBefore, 'should-not-be-created')
  const homeResult = runNode(packScript, [homeStage])
  assert.notEqual(homeResult.status, 0, `expected home refusal, got:\n${homeResult.stdout}\n${homeResult.stderr}`)
  assert.match(`${homeResult.stdout}\n${homeResult.stderr}`, /home|protected|refus/i)
  assert.equal(existsSync(homeStage), false)

  assert.equal(readFileSync(join(repoRoot, 'package.json'), 'utf8'), repoPkgBefore)
  assert.equal(existsSync(join(repoRoot, 'scripts', 'pack-npm.mjs')), true)
})

test('pack-npm stages into a fresh or pre-created empty directory and writes a reuse marker', (t) => {
  const dir = testDir(t, 'pack-fresh-')
  const freshStage = join(dir, 'fresh', 'stage')
  const freshResult = runNode(packScript, [freshStage])
  assert.equal(freshResult.status, 0, `${freshResult.stdout}\n${freshResult.stderr}`)
  assert.equal(freshResult.stdout.trim().split('\n').at(-1), freshStage)
  const stagedPkg = JSON.parse(readFileSync(join(freshStage, 'package.json'), 'utf8'))
  assert.equal(stagedPkg.name, '@240xu/dsh-codex-replica')
  assert.equal(stagedPkg.private, undefined)
  assert.equal(existsSync(join(freshStage, 'index.js')), true)
  assert.equal(existsSync(join(freshStage, '.dsh-codex-replica-staging')), true)

  const emptyStage = join(dir, 'empty-stage')
  mkdirSync(emptyStage)
  const emptyResult = runNode(packScript, [emptyStage])
  assert.equal(emptyResult.status, 0, `${emptyResult.stdout}\n${emptyResult.stderr}`)
  assert.equal(JSON.parse(readFileSync(join(emptyStage, 'package.json'), 'utf8')).name, '@240xu/dsh-codex-replica')
  assert.equal(existsSync(join(emptyStage, '.dsh-codex-replica-staging')), true)
})

test('pack-npm safely cleans a stale prior staging directory recognized by its marker', (t) => {
  const dir = testDir(t, 'pack-stale-')
  const stage = join(dir, 'stage')
  const first = runNode(packScript, [stage])
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`)
  assert.equal(existsSync(join(stage, '.dsh-codex-replica-staging')), true)

  // Simulate private/obsolete files left behind before a rerun.
  writeFileSync(join(stage, 'private-leak.txt'), 'secret\n')
  mkdirSync(join(stage, 'docs'), { recursive: true })
  writeFileSync(join(stage, 'docs', 'private-leak.md'), 'secret\n')
  const second = runNode(packScript, [stage])
  assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`)
  assert.equal(existsSync(join(stage, 'private-leak.txt')), false, 'stale private file must be removed')
  assert.equal(existsSync(join(stage, 'docs', 'private-leak.md')), false, 'stale private doc must be removed')
  assert.equal(existsSync(join(stage, 'index.js')), true)
  assert.equal(JSON.parse(readFileSync(join(stage, 'package.json'), 'utf8')).name, '@240xu/dsh-codex-replica')
})

test('pack-npm refuses an unrecognized non-empty directory unless --force is passed', (t) => {
  const dir = testDir(t, 'pack-unknown-')
  const stage = join(dir, 'unrelated')
  mkdirSync(stage)
  writeFileSync(join(stage, 'notes.txt'), 'do not delete\n')

  const refused = runNode(packScript, [stage])
  assert.notEqual(refused.status, 0, `expected refusal, got:\n${refused.stdout}\n${refused.stderr}`)
  assert.match(`${refused.stdout}\n${refused.stderr}`, /marker|--force|refus/i)
  assert.equal(readFileSync(join(stage, 'notes.txt'), 'utf8'), 'do not delete\n')
  assert.equal(existsSync(join(stage, '.dsh-codex-replica-staging')), false)

  const forced = runNode(packScript, [stage, '--force'])
  assert.equal(forced.status, 0, `${forced.stdout}\n${forced.stderr}`)
  assert.equal(existsSync(join(stage, 'notes.txt')), false)
  assert.equal(JSON.parse(readFileSync(join(stage, 'package.json'), 'utf8')).name, '@240xu/dsh-codex-replica')
  assert.equal(existsSync(join(stage, '.dsh-codex-replica-staging')), true)
})

test('pack-npm --help documents staging safety, --force, and fresh temp directories', () => {
  const result = runNode(packScript, ['--help'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Usage: node scripts\/pack-npm\.mjs/)
  assert.match(result.stdout, /--force/)
  assert.match(result.stdout, /symlink/i)
  assert.match(result.stdout, /marker/i)
  assert.match(result.stdout, /outside.*(?:repository|repo)|repository|repo/i)
})

test('codex-official-mcp-parity uses harness-utils isolation, process-group cleanup, and signal handlers', () => {
  const source = readFileSync(mcpParityScript, 'utf8')
  assert.match(source, /from '\.\/harness-utils\.js'/)
  assert.match(source, /createIsolatedWorkRoot\(['"]codex-official-parity-['"]\)/)
  assert.match(source, /prepareProfileDirectory\(\{ profileDir: profile, root \}\)/)
  assert.match(source, /verifyProfileResolution\(\{ profileDir: profile, root \}\)/)
  assert.match(source, /const IS_WINDOWS = process\.platform === 'win32'/)
  assert.match(source, /detached:\s*!IS_WINDOWS/)
  assert.match(source, /process\.kill\(-child\.pid/)
  assert.match(source, /process\.once\('SIGINT'/)
  assert.match(source, /process\.once\('SIGTERM'/)
  assert.doesNotMatch(source, /mkdtemp\(join\(tmpdir\(\)/)
  assert.doesNotMatch(source, /tmpdir\(\)/)
  assert.doesNotMatch(source, /sourceProfile/)
  assert.doesNotMatch(source, /\.dsh['"],\s*['"]profiles['"]/)
  assert.doesNotMatch(source, /\/home\/dsh/)
  assert.doesNotMatch(source, /\/tmp\/codex-official/)
})

import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { isolatedTestEnv } from './helpers/isolated-env.js'
import { ensureCodexSystemSkills, SYSTEM_SKILLS_MARKER } from '../src/system-skills.js'
import { dshSkillsMirrorRoot, mirrorDshSkills } from '../src/skills-mirror.js'

const systemModuleUrl = new URL('../src/system-skills.js', import.meta.url).href

function makeRoot(label) {
  return mkdtempSync(join(isolatedTestEnv.root, `r10-${label}-`))
}

function makeHome(root, label) {
  const home = join(root, label)
  mkdirSync(join(home, 'skills'), { recursive: true })
  return home
}

function lockPathFor(home) {
  return join(home, 'skills', '.codex-system-skills.lock')
}

function markerPathFor(home) {
  return join(home, 'skills', '.system', '.codex-system-skills.marker')
}

const ensureChildCode = (home) => [
  `import { ensureCodexSystemSkills } from ${JSON.stringify(systemModuleUrl)};`,
  'const t = Date.now();',
  `const r = ensureCodexSystemSkills({ codexHome: ${JSON.stringify(home)} });`,
  'console.log(JSON.stringify({ ok: r.ok, installed: r.installed, skipped: r.skipped, ms: Date.now() - t, error: r.error ? String(r.error.message) : null }));',
].join('\n')

function runEnsureChild(home, timeout = 2500) {
  const started = Date.now()
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', ensureChildCode(home)], {
    timeout,
    encoding: 'utf8',
    env: process.env,
  })
  const parsed = (() => {
    const line = String(result.stdout ?? '').trim().split('\n').pop()
    try { return JSON.parse(line) } catch { return null }
  })()
  return { result, parsed, elapsed: Date.now() - started }
}

function assertInstalledQuickly(run, label) {
  assert.equal(run.result.status, 0, `${label}: child did not exit (signal=${run.result.signal}, error=${run.result.error?.code}, stdout=${run.result.stdout}, stderr=${run.result.stderr})`)
  assert.ok(run.parsed !== null, `${label}: output not JSON: ${run.result.stdout}`)
  assert.equal(run.parsed.ok, true, `${label}: ${JSON.stringify(run.parsed)}`)
  assert.equal(run.parsed.installed, true, `${label}: ${JSON.stringify(run.parsed)}`)
  assert.ok(run.parsed.ms < 2000, `${label}: took ${run.parsed.ms}ms`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(5)
  }
  return predicate()
}

test('system lock: FIFO lock is removed without blocking readFileSync', () => {
  const root = makeRoot('fifo-lock')
  try {
    const home = makeHome(root, 'home')
    const lock = lockPathFor(home)
    const made = spawnSync('mkfifo', [lock], { encoding: 'utf8' })
    assert.equal(made.status, 0, `mkfifo failed: ${made.stderr}`)
    assert.equal(lstatSync(lock).isFIFO(), true)
    const run = runEnsureChild(home)
    assertInstalledQuickly(run, 'fifo')
    assert.equal(existsSync(lock), false)
    assert.equal(readFileSync(markerPathFor(home), 'utf8').trim(), SYSTEM_SKILLS_MARKER)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('system lock: dangling-symlink, empty-directory, and symlink-to-file locks recover; non-empty directory is preserved', () => {
  const root = makeRoot('nonregular-lock')
  try {
    const dangling = makeHome(root, 'dangling')
    symlinkSync(join(root, 'no-such-target'), lockPathFor(dangling), 'file')
    assertInstalledQuickly(runEnsureChild(dangling), 'dangling-symlink')
    assert.equal(existsSync(lockPathFor(dangling)), false)

    const emptyDirectory = makeHome(root, 'directory-empty')
    mkdirSync(lockPathFor(emptyDirectory), { recursive: true })
    assertInstalledQuickly(runEnsureChild(emptyDirectory), 'directory-empty')
    assert.equal(lstatSync(lockPathFor(emptyDirectory), { throwIfNoEntry: false }), undefined)

    const dataDirectory = makeHome(root, 'directory-data')
    mkdirSync(lockPathFor(dataDirectory), { recursive: true })
    writeFileSync(join(lockPathFor(dataDirectory), 'user-data.txt'), 'PRECIOUS')
    const refused = runEnsureChild(dataDirectory)
    assert.equal(refused.result.status, 0)
    assert.equal(refused.parsed?.ok, false)
    assert.match(String(refused.parsed?.error), /non-empty directory/)
    assert.equal(readFileSync(join(lockPathFor(dataDirectory), 'user-data.txt'), 'utf8'), 'PRECIOUS')
    assert.equal(existsSync(markerPathFor(dataDirectory)), false)

    const symlinkFile = makeHome(root, 'symlink-file')
    const external = join(root, 'external-target.txt')
    writeFileSync(external, 'EXTERNAL')
    symlinkSync(external, lockPathFor(symlinkFile), 'file')
    assertInstalledQuickly(runEnsureChild(symlinkFile), 'symlink-to-file')
    assert.equal(lstatSync(lockPathFor(symlinkFile), { throwIfNoEntry: false }), undefined)
    assert.equal(readFileSync(external, 'utf8'), 'EXTERNAL')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('system lock: empty and corrupt regular locks clear after a short grace', () => {
  const root = makeRoot('corrupt-lock')
  try {
    const old = new Date(Date.now() - 5_000)
    for (const [label, body] of [['empty', ''], ['corrupt', 'garbage'], ['oversized', 'x'.repeat(8192)]]) {
      const home = makeHome(root, label)
      const lock = lockPathFor(home)
      writeFileSync(lock, body)
      utimesSync(lock, old, old)
      assertInstalledQuickly(runEnsureChild(home), label)
      assert.equal(existsSync(lock), false)
      assert.equal(readFileSync(markerPathFor(home), 'utf8').trim(), SYSTEM_SKILLS_MARKER)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('system lock: a live pid lock is never stolen by mtime', async () => {
  const root = makeRoot('live-pid-lock')
  try {
    const home = makeHome(root, 'home')
    const lock = lockPathFor(home)
    const lockBody = JSON.stringify({ pid: process.pid, at: Date.now() - 61_000, token: 'live-owner' })
    writeFileSync(lock, lockBody)
    const old = new Date(Date.now() - 61_000)
    utimesSync(lock, old, old)
    const child = spawn(process.execPath, ['--input-type=module', '-e', ensureChildCode(home)], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (data) => { out += data })
    child.stderr.on('data', (data) => { err += data })
    const closed = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })))
    try {
      await sleep(600)
      assert.equal(child.exitCode, null, `child must stay waiting on a live-pid lock; exited early: ${out} ${err}`)
      assert.equal(readFileSync(lock, 'utf8'), lockBody)
      assert.equal(existsSync(markerPathFor(home)), false)
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
      await closed
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('system lock: release does not unlink a foreign lock that replaced ours', async () => {
  const root = makeRoot('release-owner')
  try {
    const home = makeHome(root, 'home')
    const lock = lockPathFor(home)
    const preload = join(root, 'slow-preload.cjs')
    writeFileSync(preload, [
      'const fs = require("fs")',
      'const { syncBuiltinESMExports } = require("module")',
      'const wait = new Int32Array(new SharedArrayBuffer(4))',
      'const orig = fs.writeFileSync',
      'let calls = 0',
      'fs.writeFileSync = function (...args) {',
      '  calls += 1',
      '  if (calls >= 2 && calls <= 8) Atomics.wait(wait, 0, 0, 60)',
      '  return orig.apply(this, args)',
      '}',
      'syncBuiltinESMExports()',
    ].join('\n'))
    const child = spawn(process.execPath, ['--require', preload, '--input-type=module', '-e', ensureChildCode(home)], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (data) => { out += data })
    child.stderr.on('data', (data) => { err += data })
    const closed = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })))
    try {
      const ready = await waitFor(() => {
        try {
          return readFileSync(lock, 'utf8').length > 0
            && readdirSync(join(home, 'skills')).some((name) => name.startsWith('.codex-system-skills.stage.'))
        } catch {
          return false
        }
      })
      assert.equal(ready, true, `child never acquired lock/stage: ${out} ${err}`)
      rmSync(lock)
      const foreignBody = JSON.stringify({ pid: process.pid, at: Date.now(), token: 'foreign-owner' })
      writeFileSync(lock, foreignBody, { mode: 0o600 })
      const done = await closed
      assert.equal(done.code, 0, `child failed: ${err}`)
      const parsed = JSON.parse(out.trim().split('\n').pop())
      assert.equal(parsed.ok, true, out)
      assert.equal(existsSync(lock), true, 'release must not unlink a foreign lock')
      assert.equal(readFileSync(lock, 'utf8'), foreignBody)
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
      await closed
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('system stages: install cleanup removes dead-pid stages and keeps live-pid stages', () => {
  const root = makeRoot('stage-install')
  try {
    const home = makeHome(root, 'home')
    const skillsDir = join(home, 'skills')
    const deadStage = join(skillsDir, '.codex-system-skills.stage.999999.abcdef123456.tmp')
    const liveStage = join(skillsDir, `.codex-system-skills.stage.${process.pid}.abcdef123456.tmp`)
    mkdirSync(deadStage, { recursive: true })
    mkdirSync(liveStage, { recursive: true })
    writeFileSync(join(deadStage, 'junk'), 'x')
    writeFileSync(join(liveStage, 'junk'), 'x')
    const result = ensureCodexSystemSkills({ codexHome: home })
    assert.equal(result.ok, true)
    assert.equal(result.installed, true)
    assert.equal(existsSync(deadStage), false)
    assert.equal(existsSync(liveStage), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('system stages: marker-skip path reaps dead-pid stale stages and keeps live-pid stages', () => {
  const root = makeRoot('stage-skip')
  try {
    const home = makeHome(root, 'home')
    const first = ensureCodexSystemSkills({ codexHome: home })
    assert.equal(first.ok, true)
    assert.equal(first.installed, true)
    const skillsDir = join(home, 'skills')
    const deadStage = join(skillsDir, '.codex-system-skills.stage.999999.abcdef123456.tmp')
    const liveStage = join(skillsDir, `.codex-system-skills.stage.${process.pid}.abcdef123456.tmp`)
    mkdirSync(deadStage, { recursive: true })
    mkdirSync(liveStage, { recursive: true })
    const second = ensureCodexSystemSkills({ codexHome: home })
    assert.equal(second.ok, true)
    assert.equal(second.skipped, true)
    assert.equal(existsSync(deadStage), false)
    assert.equal(existsSync(liveStage), true)
    assert.equal(readFileSync(markerPathFor(home), 'utf8').trim(), SYSTEM_SKILLS_MARKER)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('mirror modes: loose pre-existing root and reused content dir/file are tightened to 700/600', () => {
  const root = makeRoot('mirror-modes')
  try {
    const home = join(root, 'home')
    const mirrorRoot = dshSkillsMirrorRoot(home)
    const content = 'BODY\n'
    const hash = createHash('sha256').update(content).digest('hex').slice(0, 8)
    const contentDir = join(mirrorRoot, `content-m-${hash}`)
    mkdirSync(contentDir, { recursive: true })
    chmodSync(contentDir, 0o755)
    writeFileSync(join(contentDir, 'SKILL.md'), content)
    chmodSync(join(contentDir, 'SKILL.md'), 0o644)
    chmodSync(mirrorRoot, 0o777)

    const mapped = mirrorDshSkills(home, [{ name: 'm', description: 'M', content }])
    assert.equal(mapped[0].filePath, join(contentDir, 'SKILL.md'))
    assert.equal(statSync(mirrorRoot).mode & 0o777, 0o700)
    assert.equal(statSync(contentDir).mode & 0o777, 0o700)
    assert.equal(statSync(join(contentDir, 'SKILL.md')).mode & 0o777, 0o600)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('mirror modes: tightening never follows a pre-existing SKILL.md symlink', () => {
  const root = makeRoot('mirror-modes-symlink')
  try {
    const home = join(root, 'home')
    const mirrorRoot = dshSkillsMirrorRoot(home)
    const content = 'LINKED BODY\n'
    const hash = createHash('sha256').update(content).digest('hex').slice(0, 8)
    const contentDir = join(mirrorRoot, `content-l-${hash}`)
    const external = join(root, 'external.md')
    writeFileSync(external, content)
    chmodSync(external, 0o644)
    mkdirSync(contentDir, { recursive: true })
    chmodSync(contentDir, 0o755)
    symlinkSync(external, join(contentDir, 'SKILL.md'), 'file')

    const mapped = mirrorDshSkills(home, [{ name: 'l', description: 'L', content }])
    assert.equal(mapped[0].filePath, join(contentDir, 'SKILL.md'))
    assert.equal(statSync(contentDir).mode & 0o777, 0o700)
    assert.equal(statSync(external).mode & 0o777, 0o644)
    assert.equal(lstatSync(join(contentDir, 'SKILL.md')).isSymbolicLink(), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('mirror entries: invalid-name entries strip host filePath and become unmirrored', () => {
  const root = makeRoot('mirror-invalid-name')
  try {
    const home = join(root, 'home')
    const out = mirrorDshSkills(home, [
      { name: '', description: 'Empty', filePath: '/etc/passwd' },
      { name: null, description: 'Null', filePath: '/etc/hosts' },
      { name: 42, description: 'Number', content: 'X', filePath: '/etc/passwd' },
      null,
      7,
      'primitive',
      { name: 'ok', description: 'OK', content: 'OK BODY\n' },
    ])
    for (const index of [0, 1, 2]) {
      assert.equal(out[index].unmirrored, true, `entry ${index} must be unmirrored`)
      assert.equal(out[index].filePath, undefined, `entry ${index} must not expose host filePath`)
    }
    assert.equal(out[3], null)
    assert.equal(out[4], 7)
    assert.equal(out[5], 'primitive')
    assert.ok(typeof out[6].filePath === 'string' && existsSync(out[6].filePath))
    assert.deepEqual(readdirSync(dshSkillsMirrorRoot(home)), [out[6].filePath.split('/').slice(-2)[0]])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('mirror legacy: provable file-backed legacy symlink aliases are migrated away', () => {
  const root = makeRoot('mirror-legacy-file')
  try {
    const home = join(root, 'home')
    const mirrorRoot = dshSkillsMirrorRoot(home)
    mkdirSync(mirrorRoot, { recursive: true })
    const sourceDir = join(root, 'src', 'alpha')
    mkdirSync(sourceDir, { recursive: true })
    writeFileSync(join(sourceDir, 'SKILL.md'), 'ALPHA BODY\n')
    const realDir = realpathSync(sourceDir)
    const hash = createHash('sha256').update(realDir).digest('hex').slice(0, 8)
    const legacyBare = join(mirrorRoot, 'alpha')
    const legacyHash = join(mirrorRoot, `alpha-${hash}`)
    symlinkSync(sourceDir, legacyBare, 'dir')
    symlinkSync(sourceDir, legacyHash, 'dir')
    // Valid unrelated entries must stay.
    const unrelatedDir = join(root, 'src', 'unrelated')
    mkdirSync(unrelatedDir, { recursive: true })
    writeFileSync(join(unrelatedDir, 'SKILL.md'), 'UNRELATED\n')
    symlinkSync(unrelatedDir, join(mirrorRoot, 'unrelated-link'), 'dir')
    // A bare symlink pointing at a different source is not a provable alias.
    const wrongDir = join(root, 'src', 'wrong')
    mkdirSync(wrongDir, { recursive: true })
    writeFileSync(join(wrongDir, 'SKILL.md'), 'WRONG\n')
    const wrongBare = join(mirrorRoot, 'wrong')
    symlinkSync(unrelatedDir, wrongBare, 'dir')

    const mapped = mirrorDshSkills(home, [
      { name: 'alpha', description: 'Alpha', filePath: join(sourceDir, 'SKILL.md') },
      { name: 'wrong', description: 'Wrong', filePath: join(wrongDir, 'SKILL.md') },
    ])
    assert.equal(mapped[0].filePath, join(mirrorRoot, `file-alpha-${hash}`, 'SKILL.md'))
    assert.equal(existsSync(mapped[0].filePath), true)
    assert.equal(lstatSync(legacyBare, { throwIfNoEntry: false }), undefined)
    assert.equal(lstatSync(legacyHash, { throwIfNoEntry: false }), undefined)
    assert.equal(existsSync(join(mirrorRoot, 'unrelated-link', 'SKILL.md')), true)
    assert.equal(existsSync(wrongBare), true)
    assert.equal(readFileSync(join(sourceDir, 'SKILL.md'), 'utf8'), 'ALPHA BODY\n')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('mirror legacy: bare legacy content directory migrates only when it provably matches and has no extra files', () => {
  const root = makeRoot('mirror-legacy-content')
  try {
    const home = join(root, 'home')
    const mirrorRoot = dshSkillsMirrorRoot(home)
    const beta = join(mirrorRoot, 'beta')
    mkdirSync(beta, { recursive: true })
    writeFileSync(join(beta, 'SKILL.md'), 'BETA BODY\n')
    const delta = join(mirrorRoot, 'delta')
    mkdirSync(delta, { recursive: true })
    writeFileSync(join(delta, 'SKILL.md'), 'DELTA BODY\n')
    writeFileSync(join(delta, 'extra.txt'), 'KEEP')
    const gamma = join(mirrorRoot, 'gamma')
    mkdirSync(gamma, { recursive: true })
    writeFileSync(join(gamma, 'SKILL.md'), 'GAMMA DIFFERENT\n')

    const mapped = mirrorDshSkills(home, [
      { name: 'beta', description: 'Beta', content: 'BETA BODY\n' },
      { name: 'delta', description: 'Delta', content: 'DELTA BODY\n' },
    ])
    const betaHash = createHash('sha256').update('BETA BODY\n').digest('hex').slice(0, 8)
    const deltaHash = createHash('sha256').update('DELTA BODY\n').digest('hex').slice(0, 8)
    assert.equal(mapped[0].filePath, join(mirrorRoot, `content-beta-${betaHash}`, 'SKILL.md'))
    assert.equal(existsSync(mapped[0].filePath), true)
    assert.equal(lstatSync(beta, { throwIfNoEntry: false }), undefined)
    assert.equal(existsSync(join(mirrorRoot, `content-delta-${deltaHash}`, 'SKILL.md')), true)
    assert.equal(existsSync(join(delta, 'extra.txt')), true)
    assert.equal(existsSync(join(gamma, 'SKILL.md')), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

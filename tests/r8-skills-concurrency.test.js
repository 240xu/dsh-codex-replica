import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { Worker } from 'node:worker_threads'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isolatedTestEnv } from './helpers/isolated-env.js'
import { ensureCodexSystemSkills, SYSTEM_SKILLS_MARKER } from '../src/system-skills.js'
import { DSH_SKILLS_CLEANUP_GRACE_MS, DSH_SKILLS_MIRROR_TEMP_PREFIX, dshSkillsMirrorRoot, mirrorDshSkills } from '../src/skills-mirror.js'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const assetRoot = join(packageRoot, 'assets', 'codex-system-skills')
const mirrorModuleUrl = new URL('../src/skills-mirror.js', import.meta.url).href
const systemModuleUrl = new URL('../src/system-skills.js', import.meta.url).href
const TEMP_PREFIX = DSH_SKILLS_MIRROR_TEMP_PREFIX
const OLD_TIME = () => new Date(Date.now() - DSH_SKILLS_CLEANUP_GRACE_MS - 60_000)

function makeRoot(label) {
  return mkdtempSync(join(isolatedTestEnv.root, `r8-${label}-`))
}

function snapshotTree(root) {
  const out = []
  const walk = (dir, rel = '') => {
    const entries = readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)))
    for (const entry of entries) {
      const full = join(dir, entry.name)
      const relPath = rel.length > 0 ? `${rel}/${entry.name}` : entry.name
      const info = lstatSync(full)
      if (info.isDirectory()) {
        out.push(`D ${relPath}`)
        walk(full, relPath)
      } else if (info.isFile()) {
        out.push(`F ${relPath} ${createHash('sha256').update(readFileSync(full)).digest('hex')}`)
      } else {
        out.push(`O ${relPath}`)
      }
    }
  }
  walk(root)
  return out
}

function runSystemWorker(codexHome, startAt) {
  const script = [
    `import { ensureCodexSystemSkills } from ${JSON.stringify(systemModuleUrl)};`,
    `const home = ${JSON.stringify(codexHome)};`,
    `const startAt = ${startAt};`,
    'while (Date.now() < startAt) {}',
    'try {',
    '  const r = ensureCodexSystemSkills({ codexHome: home });',
    "  console.log(JSON.stringify({ ok: r.ok, installed: r.installed, skipped: r.skipped, error: r.error ? String(r.error.message) : null }));",
    '} catch (error) {',
    "  console.log(JSON.stringify({ threw: String(error && error.stack || error) }));",
    '}',
  ].join('\n')
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`system skill worker exited ${code}: ${stderr}`))
        return
      }
      try {
        resolve(JSON.parse(stdout.trim().split('\n').at(-1)))
      } catch {
        reject(new Error(`invalid worker output: ${stdout}\n${stderr}`))
      }
    })
  })
}

function spawnMirrorWorker(role) {
  const source = `
    const { parentPort, workerData } = require('node:worker_threads');
    const fs = require('node:fs');
    import(workerData.moduleUrl).then((mod) => {
      parentPort.on('message', (msg) => {
        if (!msg || msg.type !== 'round') return;
        const failures = [];
        const loops = Number.isInteger(msg.loops) && msg.loops > 0 ? msg.loops : 1;
        while (Date.now() < msg.startAt) {}
        try {
          let mapped = [];
          for (let loop = 0; loop < loops; loop += 1) {
            mapped = mod.mirrorDshSkills(msg.codexHome, msg.entries);
          }
          for (let i = 0; i < mapped.length; i += 1) {
            const entry = mapped[i];
            if (typeof entry.filePath !== 'string') {
              failures.push({ i, kind: 'unmirrored' });
              continue;
            }
            try {
              const body = fs.readFileSync(entry.filePath, 'utf8');
              if (body !== msg.expected[i]) failures.push({ i, kind: 'wrong-body' });
            } catch {
              failures.push({ i, kind: 'missing-file' });
            }
          }
        } catch (error) {
          failures.push({ kind: 'throw', message: String(error && error.stack || error) });
        }
        parentPort.postMessage({ type: 'done', failures });
      });
      parentPort.postMessage({ type: 'ready' });
    }).catch((error) => parentPort.postMessage({ type: 'fatal', error: String(error && error.stack || error) }));
  `
  const worker = new Worker(source, { eval: true, workerData: { moduleUrl: mirrorModuleUrl, role } })
  const pending = []
  let readyResolve
  let readyReject
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject })
  const failAll = (error) => {
    readyReject(error)
    while (pending.length > 0) pending.shift().reject(error)
  }
  worker.on('message', (message) => {
    if (message.type === 'ready') readyResolve()
    else if (message.type === 'done') {
      const waiter = pending.shift()
      if (waiter) waiter.resolve(message.failures)
    } else if (message.type === 'fatal') {
      failAll(new Error(message.error))
    }
  })
  worker.on('error', failAll)
  return {
    worker,
    role,
    ready,
    ask(message) {
      return new Promise((resolve, reject) => {
        pending.push({ resolve, reject })
        worker.postMessage(message)
      })
    },
  }
}

function prepareMirrorSources(root, count) {
  const sourceRoot = join(root, 'src')
  const entries = []
  const expected = []
  for (let i = 0; i < count; i += 1) {
    const dir = join(sourceRoot, `file-${i}`)
    mkdirSync(dir, { recursive: true })
    const body = `FILE-BODY-${i}\n`
    writeFileSync(join(dir, 'SKILL.md'), body)
    entries.push({ name: `file-${i}`, description: `file ${i}`, filePath: join(dir, 'SKILL.md') })
    expected.push(body)
    const content = `CONTENT-BODY-${i}\n`
    entries.push({ name: `content-${i}`, description: `content ${i}`, content })
    expected.push(content)
  }
  return { entries, expected }
}

test('ensureCodexSystemSkills serializes concurrent installs without an incomplete marked tree', async () => {
  const root = makeRoot('system-race')
  try {
    const expectedTree = snapshotTree(assetRoot)
    const trials = 8
    const workers = 8
    for (let trial = 0; trial < trials; trial += 1) {
      const codexHome = join(root, `home-${trial}`)
      mkdirSync(codexHome, { recursive: true })
      const startAt = Date.now() + 120
      const results = await Promise.all(
        Array.from({ length: workers }, () => runSystemWorker(codexHome, startAt)),
      )
      assert.equal(results.some((result) => result.threw), false, JSON.stringify(results))
      assert.equal(results.every((result) => result.ok === true), true, JSON.stringify(results))
      assert.equal(results.filter((result) => result.installed === true).length, 1, JSON.stringify(results))
      assert.equal(results.filter((result) => result.skipped === true).length, workers - 1, JSON.stringify(results))
      const systemDir = join(codexHome, 'skills', '.system')
      const markerPath = join(systemDir, '.codex-system-skills.marker')
      assert.equal(readFileSync(markerPath, 'utf8'), `${SYSTEM_SKILLS_MARKER}\n`)
      assert.deepEqual(snapshotTree(systemDir), expectedTree, `trial ${trial}`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('ensureCodexSystemSkills rejects symlinked .system and marker before accepting the marker gate', () => {
  const root = makeRoot('system-symlink')
  try {
    // A symlinked .system pointing at an external directory with a matching
    // marker must not be accepted as an installed tree.
    const symlinkHome = join(root, 'symlink-system')
    const skillsRoot = join(symlinkHome, 'skills')
    const external = join(root, 'external-system')
    mkdirSync(skillsRoot, { recursive: true })
    mkdirSync(join(external, 'fake'), { recursive: true })
    writeFileSync(join(external, '.codex-system-skills.marker'), `${SYSTEM_SKILLS_MARKER}\n`)
    writeFileSync(join(external, 'fake', 'SKILL.md'), 'EXTERNAL\n')
    symlinkSync(external, join(skillsRoot, '.system'), 'dir')

    const symlinkResult = ensureCodexSystemSkills({ codexHome: symlinkHome })
    assert.equal(symlinkResult.ok, false)
    assert.equal(symlinkResult.installed, false)
    assert.equal(symlinkResult.skipped, false)
    assert.ok(symlinkResult.error instanceof Error)
    assert.equal(lstatSync(join(skillsRoot, '.system')).isSymbolicLink(), true)
    assert.equal(readFileSync(join(external, 'fake', 'SKILL.md'), 'utf8'), 'EXTERNAL\n')

    // A marker symlink must not satisfy the marker gate; reinstall replaces it
    // with a regular marker and the complete bundled tree.
    const markerHome = join(root, 'symlink-marker')
    const markerSkills = join(markerHome, 'skills')
    const systemDir = join(markerSkills, '.system')
    const markerSource = join(root, 'external-marker.txt')
    mkdirSync(systemDir, { recursive: true })
    writeFileSync(join(systemDir, 'only-one.txt'), 'stale\n')
    writeFileSync(markerSource, `${SYSTEM_SKILLS_MARKER}\n`)
    symlinkSync(markerSource, join(systemDir, '.codex-system-skills.marker'))

    const markerResult = ensureCodexSystemSkills({ codexHome: markerHome })
    assert.equal(markerResult.ok, true)
    assert.equal(markerResult.installed, true)
    assert.equal(markerResult.skipped, false)
    const markerPath = join(systemDir, '.codex-system-skills.marker')
    assert.equal(lstatSync(markerPath).isSymbolicLink(), false)
    assert.equal(lstatSync(markerPath).isFile(), true)
    assert.equal(readFileSync(markerPath, 'utf8'), `${SYSTEM_SKILLS_MARKER}\n`)
    assert.deepEqual(snapshotTree(systemDir), snapshotTree(assetRoot))
    assert.equal(readFileSync(markerSource, 'utf8'), `${SYSTEM_SKILLS_MARKER}\n`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('mirrorDshSkills concurrent creator and cleanup sessions return only valid mapped skills', async () => {
  const root = makeRoot('mirror-clean-race')
  const { entries, expected } = prepareMirrorSources(root, 20)
  const creator = spawnMirrorWorker('creator')
  const cleaner = spawnMirrorWorker('cleaner')
  try {
    await Promise.all([creator.ready, cleaner.ready])
    const failures = []
    const rounds = 25
    for (let round = 0; round < rounds; round += 1) {
      const codexHome = join(root, `round-${round}`)
      mkdirSync(dshSkillsMirrorRoot(codexHome), { recursive: true, mode: 0o700 })
      const startAt = Date.now() + 20
      const [creatorFailures, cleanerFailures] = await Promise.all([
        creator.ask({
          type: 'round',
          startAt,
          codexHome,
          entries,
          expected,
        }),
        cleaner.ask({
          type: 'round',
          startAt,
          codexHome,
          entries: [],
          expected: [],
          loops: 20,
        }),
      ])
      for (const failure of [...creatorFailures, ...cleanerFailures]) {
        failures.push({ round, ...failure })
      }
    }
    assert.deepEqual(failures, [])
    const lastRoot = dshSkillsMirrorRoot(join(root, `round-${rounds - 1}`))
    const leftovers = readdirSync(lastRoot).filter((name) => (
      name.startsWith(TEMP_PREFIX) || /^\.SKILL\.md\.\d+\.\d+\.tmp$/.test(name)
    ))
    assert.deepEqual(leftovers, [])
  } finally {
    await Promise.all([creator.worker.terminate(), cleaner.worker.terminate()])
    rmSync(root, { recursive: true, force: true })
  }
})

test('mirrorDshSkills concurrent creators publish the same entries without unmirrored races', async () => {
  const root = makeRoot('mirror-creator-race')
  const { entries, expected } = prepareMirrorSources(root, 10)
  const first = spawnMirrorWorker('creator-a')
  const second = spawnMirrorWorker('creator-b')
  try {
    await Promise.all([first.ready, second.ready])
    const failures = []
    const rounds = 20
    for (let round = 0; round < rounds; round += 1) {
      const codexHome = join(root, `round-${round}`)
      mkdirSync(dshSkillsMirrorRoot(codexHome), { recursive: true, mode: 0o700 })
      const startAt = Date.now() + 20
      const results = await Promise.all([
        first.ask({ type: 'round', startAt, codexHome, entries, expected }),
        second.ask({ type: 'round', startAt, codexHome, entries, expected }),
      ])
      for (const [roleIndex, roleFailures] of results.entries()) {
        for (const failure of roleFailures) failures.push({ round, role: roleIndex, ...failure })
      }
    }
    assert.deepEqual(failures, [])
    const lastRoot = dshSkillsMirrorRoot(join(root, `round-${rounds - 1}`))
    const leftovers = readdirSync(lastRoot).filter((name) => (
      name.startsWith(TEMP_PREFIX) || /^\.SKILL\.md\.\d+\.\d+\.tmp$/.test(name)
    ))
    assert.deepEqual(leftovers, [])
  } finally {
    await Promise.all([first.worker.terminate(), second.worker.terminate()])
    rmSync(root, { recursive: true, force: true })
  }
})

test('mirrorDshSkills clears filePath on unsafe or missing roots', () => {
  const root = makeRoot('mirror-unsafe-root')
  try {
    const codexHome = join(root, 'codex')
    const skillsRoot = join(codexHome, 'skills')
    const mirrorRoot = dshSkillsMirrorRoot(codexHome)
    const sourceDir = join(root, 'source', 'demo')
    mkdirSync(skillsRoot, { recursive: true })
    mkdirSync(sourceDir, { recursive: true })
    const sourceFile = join(sourceDir, 'SKILL.md')
    writeFileSync(sourceFile, 'DEMO\n')
    writeFileSync(mirrorRoot, 'not a directory\n')

    const fileRoot = mirrorDshSkills(codexHome, [
      { name: 'demo', description: 'Demo', filePath: sourceFile },
      { name: 'content', description: 'Content', content: 'CONTENT\n' },
    ])
    assert.equal(fileRoot[0].unmirrored, true)
    assert.equal(fileRoot[0].filePath, undefined)
    assert.equal(fileRoot[1].unmirrored, true)
    assert.equal(fileRoot[1].filePath, undefined)
    assert.equal(fileRoot[1].content, 'CONTENT\n')
    assert.equal(lstatSync(mirrorRoot).isFile(), true)

    const missingHome = mirrorDshSkills('', [
      { name: 'demo', description: 'Demo', filePath: sourceFile },
    ])
    assert.equal(missingHome[0].unmirrored, true)
    assert.equal(missingHome[0].filePath, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('mirrorDshSkills applies a cleanup grace window, preserves valid sessions, and removes stale temp files', () => {
  const root = makeRoot('mirror-cleanup')
  try {
    const codexHome = join(root, 'codex')
    const mirrorRoot = dshSkillsMirrorRoot(codexHome)
    const mapped = mirrorDshSkills(codexHome, [
      { name: 'keep', description: 'Keep', content: 'KEEP BODY\n' },
    ])[0]
    const skillDir = dirname(mapped.filePath)

    const staleTemp = join(skillDir, '.SKILL.md.111.222.tmp')
    const freshTemp = join(skillDir, '.SKILL.md.333.444.tmp')
    writeFileSync(staleTemp, 'stale\n')
    utimesSync(staleTemp, OLD_TIME(), OLD_TIME())
    writeFileSync(freshTemp, 'fresh\n')

    const otherDir = join(mirrorRoot, 'other-session')
    mkdirSync(otherDir, { recursive: true })
    writeFileSync(join(otherDir, 'SKILL.md'), 'OTHER\n')
    const external = join(root, 'external')
    mkdirSync(external, { recursive: true })
    writeFileSync(join(external, 'SKILL.md'), 'LINKED\n')
    const validLink = join(mirrorRoot, 'valid-link')
    symlinkSync(external, validLink, 'dir')
    const emptyExternal = join(root, 'empty-external')
    mkdirSync(emptyExternal, { recursive: true })
    const brokenLink = join(mirrorRoot, 'broken-link')
    symlinkSync(emptyExternal, brokenLink, 'dir')

    const freshDir = join(mirrorRoot, 'fresh-uncommitted')
    mkdirSync(freshDir, { recursive: true })
    const oldDir = join(mirrorRoot, 'old-uncommitted')
    mkdirSync(oldDir, { recursive: true })
    utimesSync(oldDir, OLD_TIME(), OLD_TIME())

    const freshTempDir = join(mirrorRoot, `${TEMP_PREFIX}fresh-dir`)
    mkdirSync(freshTempDir, { recursive: true })
    const oldTempFile = join(mirrorRoot, `${TEMP_PREFIX}old-file`)
    writeFileSync(oldTempFile, 'old-temp\n')
    utimesSync(oldTempFile, OLD_TIME(), OLD_TIME())

    mirrorDshSkills(codexHome, [])

    assert.equal(existsSync(staleTemp), false)
    assert.equal(existsSync(freshTemp), true)
    assert.equal(existsSync(otherDir), true)
    assert.equal(existsSync(validLink), true)
    assert.equal(existsSync(brokenLink), false)
    assert.equal(existsSync(emptyExternal), true)
    assert.equal(existsSync(freshDir), true)
    assert.equal(existsSync(oldDir), false)
    assert.equal(existsSync(freshTempDir), true)
    assert.equal(existsSync(oldTempFile), false)
    assert.equal(readFileSync(mapped.filePath, 'utf8'), 'KEEP BODY\n')

    // A later cleanup of a desired skill directory also removes stale temps.
    utimesSync(freshTemp, OLD_TIME(), OLD_TIME())
    mirrorDshSkills(codexHome, [
      { name: 'keep', description: 'Keep', content: 'KEEP BODY\n' },
    ])
    assert.equal(existsSync(freshTemp), false)
    assert.equal(readFileSync(mapped.filePath, 'utf8'), 'KEEP BODY\n')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('mirrorDshSkills rejects self and nested inside-root sources without creating self symlinks', () => {
  const root = makeRoot('mirror-inside-root')
  try {
    const codexHome = join(root, 'codex')
    const mirrorRoot = dshSkillsMirrorRoot(codexHome)
    const nestedDir = join(mirrorRoot, 'a', 'b')
    mkdirSync(nestedDir, { recursive: true })
    const nestedFile = join(nestedDir, 'SKILL.md')
    writeFileSync(nestedFile, 'NESTED\n')
    const topDir = join(mirrorRoot, 'a')
    utimesSync(topDir, OLD_TIME(), OLD_TIME())

    const nested = mirrorDshSkills(codexHome, [
      { name: 'nested', description: 'Nested', filePath: nestedFile },
    ])[0]
    assert.equal(nested.unmirrored, true)
    assert.equal(nested.filePath, undefined)
    assert.equal(existsSync(nestedFile), true)
    assert.deepEqual(readdirSync(mirrorRoot), ['a'])

    const selfFile = join(mirrorRoot, 'SKILL.md')
    writeFileSync(selfFile, 'ROOT SKILL\n')
    const self = mirrorDshSkills(codexHome, [
      { name: 'self', description: 'Self', filePath: selfFile },
    ])[0]
    assert.equal(self.unmirrored, true)
    assert.equal(self.filePath, undefined)
    assert.equal(existsSync(join(mirrorRoot, '.dsh-skills')), false)
    assert.equal(existsSync(nestedFile), true)

    // Existing direct child directories remain idempotent for legacy sessions.
    const legacyDir = join(mirrorRoot, 'legacy')
    mkdirSync(legacyDir, { recursive: true })
    const legacyFile = join(legacyDir, 'SKILL.md')
    writeFileSync(legacyFile, 'LEGACY\n')
    const legacy = mirrorDshSkills(codexHome, [
      { name: 'legacy', description: 'Legacy', filePath: legacyFile },
    ])[0]
    assert.equal(legacy.unmirrored, undefined)
    assert.equal(legacy.filePath, legacyFile)
    assert.equal(existsSync(legacyFile), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

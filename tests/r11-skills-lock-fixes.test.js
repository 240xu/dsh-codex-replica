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
import { pathToFileURL } from 'node:url'
import { isolatedTestEnv } from './helpers/isolated-env.js'
import { ensureCodexSystemSkills, SYSTEM_SKILLS_MARKER } from '../src/system-skills.js'
import { dshSkillsMirrorRoot, mirrorDshSkills } from '../src/skills-mirror.js'

const repoRoot = new URL('..', import.meta.url).pathname
const fileUrl = (rel) => pathToFileURL(join(repoRoot, rel)).href
const runtimeUrl = fileUrl('src/multi-agent-runtime.js')
const systemUrl = fileUrl('src/system-skills.js')
const mirrorUrl = fileUrl('src/skills-mirror.js')

function makeRoot(label) {
  return mkdtempSync(join(isolatedTestEnv.root, `r11-${label}-`))
}

function makeSettingsHome(root, label = 'home') {
  const home = join(root, label)
  mkdirSync(join(home, 'state', 'codex-replica'), { recursive: true, mode: 0o700 })
  return home
}

function runNode(source, env, timeout = 4000) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    timeout,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
}

function lastJsonLine(result) {
  const lines = String(result.stdout ?? '').trim().split('\n').filter((line) => line.trim().length > 0)
  assert.ok(lines.length > 0, `expected child JSON output; stdout=${result.stdout} stderr=${result.stderr} error=${result.error?.message}`)
  return JSON.parse(lines.at(-1))
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function makeLockHome(root, label) {
  const home = join(root, label)
  mkdirSync(join(home, 'skills'), { recursive: true })
  return home
}

function systemLockPath(home) {
  return join(home, 'skills', '.codex-system-skills.lock')
}

function markerPath(home) {
  return join(home, 'skills', '.system', '.codex-system-skills.marker')
}

const ensureChildCode = (home) => [
  `import { ensureCodexSystemSkills } from ${JSON.stringify(systemUrl)};`,
  'const t = Date.now();',
  `const r = ensureCodexSystemSkills({ codexHome: ${JSON.stringify(home)} });`,
  'console.log(JSON.stringify({ ok: r.ok, installed: r.installed, skipped: r.skipped, ms: Date.now() - t, error: r.error ? String(r.error.message) : null }));',
].join('\n')

// ------------------------------------------------------------------ settings lock

test('r11 settings lock: stale FIFO and symlink-to-FIFO lock entries never block remember', { skip: process.platform === 'win32' }, () => {
  const root = makeRoot('settings-fifo')
  try {
    for (const mode of ['fifo', 'symlink-fifo']) {
      const home = makeSettingsHome(root, `home-${mode}`)
      const lock = join(home, 'state', 'codex-replica', 'subagent-settings.json.lock')
      let externalFifo
      if (mode === 'fifo') {
        assert.equal(spawnSync('mkfifo', [lock]).status, 0)
      } else {
        externalFifo = join(root, `external-${mode}`)
        assert.equal(spawnSync('mkfifo', [externalFifo]).status, 0)
        symlinkSync(externalFifo, lock)
      }
      const old = new Date(Date.now() - 10_000)
      utimesSync(mode === 'fifo' ? lock : externalFifo, old, old)
      const source = `
        import { rememberSpawnedAgentSettings, spawnedAgentSettings } from ${JSON.stringify(runtimeUrl)};
        const t = Date.now();
        try {
          rememberSpawnedAgentSettings(['child-${mode}'], { roleName: 'worker', features: { shell_tool: false } }, { rootId: 'root-1' });
          console.log(JSON.stringify({ ok: true, ms: Date.now() - t, role: spawnedAgentSettings('child-${mode}')?.roleName }));
        } catch (error) {
          console.log(JSON.stringify({ ok: false, ms: Date.now() - t, error: String(error?.message ?? error) }));
        }
      `
      const result = runNode(source, { DSH_HOME: home }, 3000)
      assert.equal(result.status, 0, `${mode}: child did not finish: signal=${result.signal} error=${result.error?.message} stderr=${result.stderr}`)
      const parsed = lastJsonLine(result)
      assert.equal(parsed.ok, true, `${mode}: ${parsed.error}`)
      assert.equal(parsed.role, 'worker')
      assert.ok(parsed.ms < 2000, `${mode}: took ${parsed.ms}ms`)
      assert.equal(existsSync(lock), false, `${mode}: lock entry must be cleared`)
      if (externalFifo !== undefined) assert.equal(lstatSync(externalFifo).isFIFO(), true, 'external FIFO target must be preserved')
      const disk = JSON.parse(readFileSync(join(home, 'state', 'codex-replica', 'subagent-settings.json'), 'utf8'))
      assert.equal(disk.entries[`child-${mode}`]?.settings?.roleName, 'worker')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('r11 settings lock: non-empty directory lock is preserved and times out without throwing or deleting data', () => {
  const root = makeRoot('settings-dir')
  try {
    const home = makeSettingsHome(root)
    const lock = join(home, 'state', 'codex-replica', 'subagent-settings.json.lock')
    mkdirSync(lock)
    writeFileSync(join(lock, 'user-data.txt'), 'PRECIOUS')
    const old = new Date(Date.now() - 10_000)
    utimesSync(lock, old, old)
    const source = `
      import { existsSync } from 'node:fs';
      import { rememberSpawnedAgentSettings, spawnedAgentSettings } from ${JSON.stringify(runtimeUrl)};
      const t = Date.now();
      let threw = null;
      try {
        rememberSpawnedAgentSettings(['child-dir'], { roleName: 'worker' }, { rootId: 'root-1' });
      } catch (error) {
        threw = String(error?.message ?? error);
      }
      const file = process.env.DSH_HOME + '/state/codex-replica/subagent-settings.json';
      console.log(JSON.stringify({
        threw,
        ms: Date.now() - t,
        role: spawnedAgentSettings('child-dir')?.roleName ?? null,
        diskExists: existsSync(file),
        lockIsDir: existsSync(${JSON.stringify(lock)}),
        userDataExists: existsSync(${JSON.stringify(join(lock, 'user-data.txt'))}),
      }));
    `
    const result = runNode(source, { DSH_HOME: home }, 3000)
    assert.equal(result.status, 0, `stderr=${result.stderr}`)
    const parsed = lastJsonLine(result)
    assert.equal(parsed.threw, null)
    assert.equal(parsed.role, 'worker')
    assert.equal(parsed.diskExists, false)
    assert.equal(parsed.lockIsDir, true)
    assert.equal(parsed.userDataExists, true)
    assert.equal(readFileSync(join(lock, 'user-data.txt'), 'utf8'), 'PRECIOUS')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('r11 settings lock: lock contention timeout does not throw TypeError and a later save flushes pending entries', () => {
  const root = makeRoot('settings-timeout')
  try {
    const home = makeSettingsHome(root)
    const lock = join(home, 'state', 'codex-replica', 'subagent-settings.json.lock')
    writeFileSync(lock, JSON.stringify({ token: 'foreign', pid: process.pid, createdAt: Date.now() }))
    const source = `
      import { existsSync, readFileSync, rmSync } from 'node:fs';
      import { rememberSpawnedAgentSettings, spawnedAgentSettings } from ${JSON.stringify(runtimeUrl)};
      const lock = ${JSON.stringify(lock)};
      const file = ${JSON.stringify(join(home, 'state', 'codex-replica', 'subagent-settings.json'))};
      let firstThrew = null;
      const t = Date.now();
      try {
        rememberSpawnedAgentSettings(['child-x'], { roleName: 'worker' }, { rootId: 'root-1' });
      } catch (error) {
        firstThrew = String(error?.message ?? error);
      }
      const firstMs = Date.now() - t;
      const diskBefore = existsSync(file);
      rmSync(lock);
      let secondThrew = null;
      try {
        rememberSpawnedAgentSettings(['child-y'], { roleName: 'other' }, { rootId: 'root-1' });
      } catch (error) {
        secondThrew = String(error?.message ?? error);
      }
      const disk = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
      console.log(JSON.stringify({
        firstThrew,
        firstMs,
        role: spawnedAgentSettings('child-x')?.roleName ?? null,
        diskBefore,
        secondThrew,
        diskKeys: Object.keys(disk?.entries ?? {}).sort(),
      }));
    `
    const result = runNode(source, { DSH_HOME: home }, 4000)
    assert.equal(result.status, 0, `stderr=${result.stderr}`)
    const parsed = lastJsonLine(result)
    assert.equal(parsed.firstThrew, null)
    assert.ok(parsed.firstMs >= 250, `expected contention wait, got ${parsed.firstMs}ms`)
    assert.equal(parsed.role, 'worker')
    assert.equal(parsed.diskBefore, false)
    assert.equal(parsed.secondThrew, null)
    assert.deepEqual(parsed.diskKeys, ['child-x', 'child-y'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('r11 settings lock: oversized live-pid lock is not stolen while stale corrupt lock recovers', () => {
  const root = makeRoot('settings-oversize')
  try {
    const home = makeSettingsHome(root)
    const lock = join(home, 'state', 'codex-replica', 'subagent-settings.json.lock')
    const file = join(home, 'state', 'codex-replica', 'subagent-settings.json')
    const source = `
      import { existsSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
      import { rememberSpawnedAgentSettings } from ${JSON.stringify(runtimeUrl)};
      const lock = ${JSON.stringify(lock)};
      const old = new Date(Date.now() - 10_000);
      writeFileSync(lock, JSON.stringify({ token: 'live', pid: process.pid, createdAt: Date.now() - 60_000, pad: 'x'.repeat(5000) }));
      utimesSync(lock, old, old);
      const t = Date.now();
      let firstThrew = null;
      try {
        rememberSpawnedAgentSettings(['child-live'], { roleName: 'worker' }, { rootId: 'root-1' });
      } catch (error) {
        firstThrew = String(error?.message ?? error);
      }
      const firstMs = Date.now() - t;
      const lockAfterFirst = existsSync(lock);
      const diskAfterFirst = existsSync(${JSON.stringify(file)});
      writeFileSync(lock, 'garbage'.repeat(1000));
      utimesSync(lock, old, old);
      let secondThrew = null;
      try {
        rememberSpawnedAgentSettings(['child-corrupt'], { roleName: 'other' }, { rootId: 'root-1' });
      } catch (error) {
        secondThrew = String(error?.message ?? error);
      }
      const disk = existsSync(${JSON.stringify(file)}) ? JSON.parse(readFileSync(${JSON.stringify(file)}, 'utf8')) : null;
      console.log(JSON.stringify({
        firstThrew,
        firstMs,
        lockAfterFirst,
        diskAfterFirst,
        secondThrew,
        lockAfterSecond: existsSync(lock),
        diskKeys: Object.keys(disk?.entries ?? {}).sort(),
      }));
    `
    const result = runNode(source, { DSH_HOME: home }, 4000)
    assert.equal(result.status, 0, `stderr=${result.stderr}`)
    const parsed = lastJsonLine(result)
    assert.equal(parsed.firstThrew, null)
    assert.ok(parsed.firstMs >= 250, `expected lock wait, got ${parsed.firstMs}ms`)
    assert.equal(parsed.lockAfterFirst, true, 'live pid lock must not be stolen')
    assert.equal(parsed.diskAfterFirst, false)
    assert.equal(parsed.secondThrew, null)
    assert.equal(parsed.lockAfterSecond, false)
    assert.deepEqual(parsed.diskKeys, ['child-corrupt', 'child-live'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ------------------------------------------------------------------ mirror

test('r11 mirror: FIFO SKILL.md and symlink-to-FIFO SKILL.md in a reused content dir never block', { skip: process.platform === 'win32' }, () => {
  const root = makeRoot('mirror-fifo')
  try {
    const content = 'BODY\n'
    const hash = createHash('sha256').update(content).digest('hex').slice(0, 8)
    for (const mode of ['fifo', 'symlink-fifo']) {
      const home = join(root, `home-${mode}`)
      const mirrorRoot = dshSkillsMirrorRoot(home)
      const contentDir = join(mirrorRoot, `content-m-${hash}`)
      mkdirSync(contentDir, { recursive: true })
      let externalFifo
      if (mode === 'fifo') {
        assert.equal(spawnSync('mkfifo', [join(contentDir, 'SKILL.md')]).status, 0)
      } else {
        externalFifo = join(root, `external-${mode}`)
        assert.equal(spawnSync('mkfifo', [externalFifo]).status, 0)
        symlinkSync(externalFifo, join(contentDir, 'SKILL.md'))
      }
      const source = `
        import { existsSync, statSync, readFileSync } from 'node:fs';
        import { mirrorDshSkills } from ${JSON.stringify(mirrorUrl)};
        const t = Date.now();
        const out = mirrorDshSkills(${JSON.stringify(home)}, [{ name: 'm', description: 'M', content: ${JSON.stringify(content)} }]);
        const path = out[0]?.filePath;
        console.log(JSON.stringify({
          ms: Date.now() - t,
          path,
          exists: path !== undefined && existsSync(path),
          isFile: path !== undefined && statSync(path).isFile(),
          body: path !== undefined && existsSync(path) ? readFileSync(path, 'utf8') : null,
        }));
      `
      const result = runNode(source, {}, 3000)
      assert.equal(result.status, 0, `${mode}: child did not finish: signal=${result.signal} error=${result.error?.message} stderr=${result.stderr}`)
      const parsed = lastJsonLine(result)
      assert.ok(parsed.ms < 2000, `${mode}: took ${parsed.ms}ms`)
      assert.equal(parsed.exists, true)
      assert.equal(parsed.isFile, true)
      assert.equal(parsed.body, content)
      if (externalFifo !== undefined) assert.equal(lstatSync(externalFifo).isFIFO(), true, 'external FIFO target must be preserved')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('r11 mirror legacy: pre-0.2.15 aliases created through a symlinked source path are migrated away', () => {
  const root = makeRoot('mirror-legacy-symlink')
  try {
    const home = join(root, 'codex')
    const mirrorRoot = dshSkillsMirrorRoot(home)
    const real = join(root, 'real', 'alpha')
    mkdirSync(real, { recursive: true })
    writeFileSync(join(real, 'SKILL.md'), 'ALPHA BODY\n')
    const aliasPath = join(root, 'alias')
    symlinkSync(join(root, 'real'), aliasPath, 'dir')
    mkdirSync(mirrorRoot, { recursive: true })
    const oldHash = createHash('sha256').update(join(aliasPath, 'alpha')).digest('hex').slice(0, 8)
    symlinkSync(join(aliasPath, 'alpha'), join(mirrorRoot, 'alpha'), 'dir')
    symlinkSync(join(aliasPath, 'alpha'), join(mirrorRoot, `alpha-${oldHash}`), 'dir')
    const mapped = mirrorDshSkills(home, [{ name: 'alpha', description: 'Alpha', filePath: join(aliasPath, 'alpha', 'SKILL.md') }])
    const realHash = createHash('sha256').update(realpathSync(real)).digest('hex').slice(0, 8)
    assert.equal(mapped[0].filePath, join(mirrorRoot, `file-alpha-${realHash}`, 'SKILL.md'))
    assert.deepEqual(readdirSync(mirrorRoot), [`file-alpha-${realHash}`])
    assert.equal(readFileSync(join(real, 'SKILL.md'), 'utf8'), 'ALPHA BODY\n')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ------------------------------------------------------------------ system skills locks

test('r11 system lock: oversized live-pid lock is not stolen', async () => {
  const root = makeRoot('sys-oversize-live')
  try {
    const home = makeLockHome(root, 'home')
    const lock = systemLockPath(home)
    const body = JSON.stringify({ pid: process.pid, at: Date.now() - 61_000, token: 'live-owner', pad: 'x'.repeat(5000) })
    writeFileSync(lock, body)
    const old = new Date(Date.now() - 61_000)
    utimesSync(lock, old, old)
    const child = spawn(process.execPath, ['--input-type=module', '-e', ensureChildCode(home)], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env })
    let out = ''
    let err = ''
    child.stdout.on('data', (data) => { out += data })
    child.stderr.on('data', (data) => { err += data })
    const closed = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })))
    try {
      await sleep(600)
      assert.equal(child.exitCode, null, `child must wait on an oversized live-pid lock; exited early: ${out} ${err}`)
      assert.equal(readFileSync(lock, 'utf8'), body)
      assert.equal(existsSync(markerPath(home)), false)
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
      await closed
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('r11 system lock: unreadable chmod 000 stale lock is cleared and install succeeds', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const root = makeRoot('sys-chmod000')
  try {
    const home = makeLockHome(root, 'home')
    const lock = systemLockPath(home)
    writeFileSync(lock, JSON.stringify({ pid: 999999, at: Date.now() - 5000 }))
    const old = new Date(Date.now() - 5000)
    utimesSync(lock, old, old)
    chmodSync(lock, 0o000)
    const result = runNode(ensureChildCode(home), {}, 3000)
    assert.equal(result.status, 0, `child did not finish: signal=${result.signal} error=${result.error?.message} stderr=${result.stderr}`)
    const parsed = lastJsonLine(result)
    assert.equal(parsed.ok, true, parsed.error)
    assert.equal(parsed.installed, true)
    assert.equal(existsSync(lock), false)
    assert.equal(readFileSync(markerPath(home), 'utf8').trim(), SYSTEM_SKILLS_MARKER)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('r11 system lock: plain numeric live-pid lock is not stolen', async () => {
  const root = makeRoot('sys-numeric-live')
  try {
    const home = makeLockHome(root, 'home')
    const lock = systemLockPath(home)
    const body = String(process.pid)
    writeFileSync(lock, body)
    const old = new Date(Date.now() - 61_000)
    utimesSync(lock, old, old)
    const child = spawn(process.execPath, ['--input-type=module', '-e', ensureChildCode(home)], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env })
    let out = ''
    let err = ''
    child.stdout.on('data', (data) => { out += data })
    child.stderr.on('data', (data) => { err += data })
    const closed = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })))
    try {
      await sleep(600)
      assert.equal(child.exitCode, null, `child must wait on a numeric live-pid lock; exited early: ${out} ${err}`)
      assert.equal(readFileSync(lock, 'utf8'), body)
      assert.equal(existsSync(markerPath(home)), false)
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
      await closed
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('r11 system lock: non-empty directory lock is refused without deleting user data; empty and known-stage directories recover', () => {
  const root = makeRoot('sys-dir-lock')
  try {
    // Non-empty directory holding user data: refuse with an error, keep data.
    const dataHome = makeLockHome(root, 'home-data')
    const dataLock = systemLockPath(dataHome)
    mkdirSync(dataLock)
    writeFileSync(join(dataLock, 'user-data.txt'), 'PRECIOUS')
    const dataResult = ensureCodexSystemSkills({ codexHome: dataHome })
    assert.equal(dataResult.ok, false)
    assert.match(String(dataResult.error?.message ?? ''), /non-empty directory/)
    assert.equal(existsSync(join(dataLock, 'user-data.txt')), true)
    assert.equal(readFileSync(join(dataLock, 'user-data.txt'), 'utf8'), 'PRECIOUS')
    assert.equal(existsSync(markerPath(dataHome)), false)

    // Empty directory: safe to remove and install.
    const emptyHome = makeLockHome(root, 'home-empty')
    const emptyLock = systemLockPath(emptyHome)
    mkdirSync(emptyLock)
    const emptyResult = ensureCodexSystemSkills({ codexHome: emptyHome })
    assert.equal(emptyResult.ok, true)
    assert.equal(emptyResult.installed, true)
    assert.equal(existsSync(emptyLock), false)

    // Directory containing only known stage entries: safe to remove and install.
    const stageHome = makeLockHome(root, 'home-stage')
    const stageLock = systemLockPath(stageHome)
    mkdirSync(join(stageLock, '.codex-system-skills.stage.999999.abcdef123456.tmp'), { recursive: true })
    writeFileSync(join(stageLock, '.codex-system-skills.stage.999999.abcdef123456.tmp', 'partial'), 'x')
    const stageResult = ensureCodexSystemSkills({ codexHome: stageHome })
    assert.equal(stageResult.ok, true)
    assert.equal(stageResult.installed, true)
    assert.equal(existsSync(stageLock), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ------------------------------------------------------------------ cross-process role settings

test('r11 role settings: a loaded process refreshes when another process persists child settings', () => {
  const root = makeRoot('role-refresh')
  try {
    const home = makeSettingsHome(root)
    const childB = `
      import { rememberSpawnedAgentSettings } from ${JSON.stringify(runtimeUrl)};
      rememberSpawnedAgentSettings(['child-b'], { roleName: 'worker-b', features: { shell_tool: false } }, { rootId: 'root-1' });
      console.log('saved');
    `
    const source = `
      import { spawnSync } from 'node:child_process';
      import { spawnedAgentSettings, restoreSpawnedAgentSettings } from ${JSON.stringify(runtimeUrl)};
      // Force this process to load the (empty) disk cache before the other process writes.
      if (spawnedAgentSettings('nonexistent') !== undefined) throw new Error('unexpected');
      const write = spawnSync(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(childB)}], { encoding: 'utf8', env: process.env });
      if (write.status !== 0) throw new Error('writer failed: ' + write.stderr);
      const direct = spawnedAgentSettings('child-b')?.roleName ?? null;
      const restored = restoreSpawnedAgentSettings(['child-b'])?.roleName ?? null;
      console.log(JSON.stringify({ direct, restored, after: spawnedAgentSettings('child-b')?.roleName ?? null }));
    `
    const result = runNode(source, { DSH_HOME: home }, 4000)
    assert.equal(result.status, 0, `stderr=${result.stderr}`)
    const parsed = lastJsonLine(result)
    assert.equal(parsed.direct, 'worker-b')
    assert.equal(parsed.restored, 'worker-b')
    assert.equal(parsed.after, 'worker-b')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

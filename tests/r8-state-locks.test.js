import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'

function moduleUrl(relativePath, tag) {
  const url = pathToFileURL(new URL(relativePath, import.meta.url).pathname).href
  return `${url}?r8=${tag}-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

function withDshHome(home, fn) {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    })
}

function runWorker({ home, script }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, DSH_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`worker failed (${code}): ${stderr}${stdout}`))
      else resolve(stdout)
    })
  })
}

async function waitForFiles(paths) {
  for (let index = 0; index < 600; index += 1) {
    if (paths.every((path) => existsSync(path))) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${paths.join(', ')}`)
}

test('subagent-proxy fails closed without writing when a live lock cannot be acquired', async () => {
  const home = mkdtempSync(join(tmpdir(), 'r8-proxy-held-lock-'))
  try {
    await withDshHome(home, async () => {
      const stateDir = join(home, 'state', 'codex-replica')
      mkdirSync(stateDir, { recursive: true })
      const lock = join(stateDir, 'subagent-proxies.json.lock')
      const fd = openSync(lock, 'wx', 0o600)
      writeSync(fd, JSON.stringify({ token: 'holder', pid: process.pid, createdAt: Date.now() }))
      const mod = await import(moduleUrl('../src/subagent-proxy.js', 'held-lock'))
      const started = Date.now()
      let result
      try {
        result = mod.beginSubagentProxyAssignment('child-locked', { rootId: 'root-locked' })
      } finally {
        closeSync(fd)
      }
      const elapsed = Date.now() - started
      assert.equal(result, undefined)
      assert.equal(existsSync(join(stateDir, 'subagent-proxies.json')), false)
      assert.equal(existsSync(lock), true, 'lock owned by another process must not be removed')
      assert.ok(elapsed < 1500, `lock wait should fail closed promptly, took ${elapsed}ms`)
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('subagent-proxy steals a stale lock and allocates a persisted assignment', async () => {
  const home = mkdtempSync(join(tmpdir(), 'r8-proxy-stale-lock-'))
  try {
    await withDshHome(home, async () => {
      const stateDir = join(home, 'state', 'codex-replica')
      mkdirSync(stateDir, { recursive: true })
      const lock = join(stateDir, 'subagent-proxies.json.lock')
      writeFileSync(lock, JSON.stringify({ token: 'dead', pid: 999999, createdAt: Date.now() - 60_000 }))
      const stale = new Date(Date.now() - 60_000)
      utimesSync(lock, stale, stale)
      const mod = await import(moduleUrl('../src/subagent-proxy.js', 'stale-lock'))
      const index = mod.beginSubagentProxyAssignment('child-stale', { rootId: 'root-stale' })
      assert.equal(index, 1)
      assert.equal(existsSync(lock), false)
      const state = JSON.parse(readFileSync(join(stateDir, 'subagent-proxies.json'), 'utf8'))
      assert.equal(state.assignments['child-stale'], 1)
      assert.equal(state.nextByRoot['root-stale'], 2)
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('subagent-proxy concurrent workers allocate distinct persisted assignments under contention', async () => {
  const home = mkdtempSync(join(tmpdir(), 'r8-proxy-many-'))
  const url = pathToFileURL(new URL('../src/subagent-proxy.js', import.meta.url).pathname).href
  const ids = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6']
  const ready = join(home, 'ready')
  const barrier = join(home, 'go')
  mkdirSync(ready, { recursive: true })
  try {
    const workers = ids.map((id) => runWorker({
      home,
      script: `
        import { existsSync, writeFileSync } from 'node:fs'
        import { beginSubagentProxyAssignment, subagentProxyIndexForSession } from ${JSON.stringify(url)}
        subagentProxyIndexForSession('warm')
        writeFileSync(${JSON.stringify(ready)} + '/' + ${JSON.stringify(id)}, 'r')
        const sleep = new Int32Array(new SharedArrayBuffer(4))
        while (!existsSync(${JSON.stringify(barrier)})) Atomics.wait(sleep, 0, 0, 2)
        const index = beginSubagentProxyAssignment(${JSON.stringify(id)}, { rootId: 'shared-root' })
        process.stdout.write(JSON.stringify({ id: ${JSON.stringify(id)}, index }))
      `,
    }))
    await waitForFiles(ids.map((id) => join(ready, id)))
    writeFileSync(barrier, 'go')
    const results = await Promise.all(workers.map(async (worker) => JSON.parse(await worker)))
    assert.deepEqual(results.map((entry) => entry.index).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6])
    const state = JSON.parse(readFileSync(join(home, 'state', 'codex-replica', 'subagent-proxies.json'), 'utf8'))
    for (const entry of results) assert.equal(state.assignments[entry.id], entry.index)
    assert.equal(state.nextByRoot['shared-root'], 7)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('proxy-timezone waits asynchronously and fails closed when a live lock cannot be acquired', async () => {
  const home = mkdtempSync(join(tmpdir(), 'r8-tz-held-lock-'))
  try {
    const stateDir = join(home, 'state', 'codex-replica')
    mkdirSync(stateDir, { recursive: true })
    const lock = join(stateDir, 'proxy-timezones.json.lock')
    const fd = openSync(lock, 'wx', 0o600)
    writeSync(fd, JSON.stringify({ token: 'holder', pid: process.pid, createdAt: Date.now() }))
    const mod = await import(moduleUrl('../src/proxy-timezone.js', 'held-lock'))
    const proxy = 'http://127.0.0.1:65111/'
    let timerDelay
    const started = Date.now()
    const pending = mod.lookupProxyTimezone(proxy, {
      env: { DSH_HOME: home },
      now: Date.now(),
      allowStale: false,
      fetchImpl: async () => ({ ok: true, json: async () => ({ timezone: { id: 'Asia/Tokyo' } }) }),
    })
    const timer = new Promise((resolve) => setTimeout(() => resolve(Date.now() - started), 40))
    const zone = await pending
    timerDelay = await timer
    closeSync(fd)
    assert.equal(zone, 'Asia/Tokyo')
    assert.ok(timerDelay < 380, `event loop was blocked while waiting for lock (timer delay ${timerDelay}ms)`)
    assert.equal(existsSync(join(stateDir, 'proxy-timezones.json')), false, 'must not write cache without the lock')
    assert.equal(existsSync(lock), true, 'lock owned by another process must not be removed')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('subagent-paths concurrent processes preserve both remembered paths', async () => {
  const home = mkdtempSync(join(tmpdir(), 'r8-paths-race-'))
  const url = pathToFileURL(new URL('../src/subagent-paths.js', import.meta.url).pathname).href
  const barrier = join(home, 'go')
  try {
    mkdirSync(join(home, 'ready'), { recursive: true })
    const ids = ['child-a', 'child-b']
    const workers = ids.map((id) => runWorker({
      home,
      script: `
        import { existsSync, writeFileSync } from 'node:fs'
        import { lookupSubagentPath, rememberSubagentPath } from ${JSON.stringify(url)}
        lookupSubagentPath('warm')
        writeFileSync(${JSON.stringify(join(home, 'ready'))} + '/' + ${JSON.stringify(id)}, 'r')
        const sleep = new Int32Array(new SharedArrayBuffer(4))
        while (!existsSync(${JSON.stringify(barrier)})) Atomics.wait(sleep, 0, 0, 2)
        rememberSubagentPath(${JSON.stringify(id)}, { taskPath: '/root/' + ${JSON.stringify(id)}, rootId: 'root', name: ${JSON.stringify(id)} })
        process.stdout.write('ok')
      `,
    }))
    await waitForFiles(ids.map((id) => join(home, 'ready', id)))
    writeFileSync(barrier, 'go')
    await Promise.all(workers)
    const disk = JSON.parse(readFileSync(join(home, 'state', 'codex-replica', 'subagent-paths.json'), 'utf8'))
    assert.deepEqual(Object.keys(disk).sort(), ['child-a', 'child-b'])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('subagent-paths warm process reloads external updates and merges its next write', async () => {
  const home = mkdtempSync(join(tmpdir(), 'r8-paths-stale-'))
  const url = pathToFileURL(new URL('../src/subagent-paths.js', import.meta.url).pathname).href
  const aReady = join(home, 'a-ready')
  const bDone = join(home, 'b-done')
  try {
    const a = runWorker({
      home,
      script: `
        import { existsSync, writeFileSync } from 'node:fs'
        import { lookupSubagentPath, rememberSubagentPath } from ${JSON.stringify(url)}
        lookupSubagentPath('warm')
        writeFileSync(${JSON.stringify(aReady)}, 'r')
        const sleep = new Int32Array(new SharedArrayBuffer(4))
        while (!existsSync(${JSON.stringify(bDone)})) Atomics.wait(sleep, 0, 0, 5)
        const sawB = lookupSubagentPath('child-b')
        rememberSubagentPath('child-a', { taskPath: '/root/a', rootId: 'root', name: 'a' })
        process.stdout.write(JSON.stringify({ sawB: sawB?.taskPath ?? null }))
      `,
    })
    const b = runWorker({
      home,
      script: `
        import { writeFileSync } from 'node:fs'
        import { rememberSubagentPath } from ${JSON.stringify(url)}
        rememberSubagentPath('child-b', { taskPath: '/root/b', rootId: 'root', name: 'b' })
        writeFileSync(${JSON.stringify(bDone)}, 'r')
        process.stdout.write('ok')
      `,
    })
    await waitForFiles([aReady, bDone])
    const aOut = JSON.parse(await a)
    await b
    assert.equal(aOut.sawB, '/root/b')
    const disk = JSON.parse(readFileSync(join(home, 'state', 'codex-replica', 'subagent-paths.json'), 'utf8'))
    assert.deepEqual(Object.keys(disk).sort(), ['child-a', 'child-b'])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('subagent-paths persist:false hides immediately then lazily restores durable entries for same-process resume', async () => {
  const paths = await import(moduleUrl('../src/subagent-paths.js', 'dispose-restore'))
  paths.resetSubagentPaths()
  try {
    paths.rememberSubagentPath('root-1', { taskPath: '/root', rootId: 'root-1', name: 'root' })
    paths.rememberSubagentPath('child-1', { taskPath: '/root/worker', parentPath: '/root', rootId: 'root-1', name: 'worker' })
    const stateFile = join(process.env.DSH_HOME, 'state', 'codex-replica', 'subagent-paths.json')
    paths.clearSubagentPathsForRoot('root-1', { persist: false })
    assert.equal(paths.lookupSubagentPath('root-1'), undefined)
    assert.equal(paths.lookupSubagentPath('child-1'), undefined)
    assert.ok(JSON.parse(readFileSync(stateFile, 'utf8'))['child-1'], 'durable entries must not be deleted')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(paths.lookupSubagentPath('root-1')?.taskPath, '/root')
    assert.equal(paths.lookupSubagentPath('child-1')?.taskPath, '/root/worker')
    assert.match(paths.subagentRosterLines(['root-1'], { multiAgentVersion: 'v2' }) ?? '', /<agent name="\/root\/worker" \/>/)
  } finally {
    paths.resetSubagentPaths()
  }
})

test('subagent-paths cleans up its temp file when the atomic rename fails', async () => {
  const paths = await import(moduleUrl('../src/subagent-paths.js', 'temp-cleanup'))
  paths.resetSubagentPaths()
  const stateDir = join(process.env.DSH_HOME, 'state', 'codex-replica')
  const target = join(stateDir, 'subagent-paths.json')
  try {
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(target)
    paths.rememberSubagentPath('child-temp', { taskPath: '/root/temp', rootId: 'root', name: 'temp' })
    assert.deepEqual(readdirSync(stateDir).filter((name) => name.endsWith('.tmp')), [])
  } finally {
    rmSync(target, { recursive: true, force: true })
    paths.resetSubagentPaths()
  }
})

test('subagent-proxy and proxy-timezone clean up temp files when atomic renames fail', async () => {
  const proxyHome = mkdtempSync(join(tmpdir(), 'r8-proxy-temp-'))
  const tzHome = mkdtempSync(join(tmpdir(), 'r8-tz-temp-'))
  try {
    const proxyDir = join(proxyHome, 'state', 'codex-replica')
    mkdirSync(proxyDir, { recursive: true })
    mkdirSync(join(proxyDir, 'subagent-proxies.json'))
    await withDshHome(proxyHome, async () => {
      const proxy = await import(moduleUrl('../src/subagent-proxy.js', 'temp-cleanup'))
      proxy.beginSubagentProxyAssignment('child-temp', { rootId: 'root-temp' })
    })
    assert.deepEqual(readdirSync(proxyDir).filter((name) => name.endsWith('.tmp')), [])

    const tzDir = join(tzHome, 'state', 'codex-replica')
    mkdirSync(tzDir, { recursive: true })
    mkdirSync(join(tzDir, 'proxy-timezones.json'))
    const tz = await import(moduleUrl('../src/proxy-timezone.js', 'temp-cleanup'))
    await tz.lookupProxyTimezone('http://127.0.0.1:63111/', {
      env: { DSH_HOME: tzHome },
      now: Date.now(),
      fetchImpl: async () => ({ ok: true, json: async () => ({ timezone: { id: 'Asia/Tokyo' } }) }),
    })
    assert.deepEqual(readdirSync(tzDir).filter((name) => name.endsWith('.tmp')), [])
  } finally {
    rmSync(proxyHome, { recursive: true, force: true })
    rmSync(tzHome, { recursive: true, force: true })
  }
})

test('fork-history in-memory snapshots honor the 24h TTL', async () => {
  const home = mkdtempSync(join(tmpdir(), 'r8-fork-memory-ttl-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const realNow = Date.now
  try {
    const fh = await import(moduleUrl('../src/fork-history.js', 'memory-ttl'))
    fh.captureChildForkSnapshot({
      childId: 'ttl-memory-child',
      parentSessionId: 'ttl-parent',
      callId: 'call-1',
      taskName: 'worker',
      taskPath: '/root/worker',
      message: 'hello',
      authorPath: '/root',
      fork: true,
    })
    assert.ok(fh.lookupChildFork('ttl-memory-child'))
    Date.now = () => realNow() + 25 * 60 * 60 * 1000
    assert.equal(fh.lookupChildFork('ttl-memory-child'), undefined)
    Date.now = realNow
    fh.resetForkHistoryForTests()
    fh.resetForkHistoryPersistenceForTests()
  } finally {
    Date.now = realNow
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('fork-history caches negative lookups and clears the cache on reset', async () => {
  const home = mkdtempSync(join(tmpdir(), 'r8-fork-negative-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const fh = await import(moduleUrl('../src/fork-history.js', 'negative-cache'))
    const childId = 'negative-child'
    assert.equal(fh.lookupChildFork(childId), undefined)
    const storeDir = join(home, 'state', 'codex-replica', 'child-forks', 'snapshots')
    mkdirSync(storeDir, { recursive: true })
    const digest = createHash('sha256').update(childId).digest('hex')
    writeFileSync(join(storeDir, `${digest}.json`), JSON.stringify({
      version: 1,
      childId,
      createdAt: Date.now(),
      snapshot: {
        parentSessionId: 'negative-parent',
        callId: 'call-neg',
        taskName: 'worker',
        taskPath: '/root/worker',
        message: 'hi',
        authorPath: '/root',
        fork: true,
        messageFormat: 'encrypted',
        parentInput: [],
      },
    }))
    assert.equal(fh.lookupChildFork(childId), undefined, 'miss must be served from negative cache')
    fh.resetForkHistoryForTests()
    assert.ok(fh.lookupChildFork(childId), 'reset clears the negative cache and reloads disk')
    fh.resetForkHistoryForTests()
    fh.resetForkHistoryPersistenceForTests()
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('native proxy-timezone session cache is bound to the selected account/proxy and falls back to host when proxies are removed', async () => {
  const home = mkdtempSync(join(tmpdir(), 'r8-native-tz-binding-'))
  const profileDir = join(home, 'profile')
  const stateDir = join(profileDir, 'state', 'codex-subscription')
  mkdirSync(stateDir, { recursive: true })
  const proxyA = 'http://127.0.0.1:63101/'
  const proxyB = 'http://127.0.0.1:63102/'
  const writeAccounts = (content) => writeFileSync(join(stateDir, 'account-proxies.json'), JSON.stringify(content))
  writeAccounts({
    version: 1,
    accounts: {
      acctA: { primary: proxyA },
      acctB: { primary: proxyB },
    },
  })
  let activeId = 'acctA'
  const ctx = {
    get(name) {
      if (name === 'profileContext') return { dir: profileDir }
      if (name === 'credentials') return { async readRecord() { return { payload: { activeId } } } }
      return undefined
    },
  }
  const env = { DSH_HOME: home }
  const fetches = []
  const fetchImpl = async (_url, _init, proxy) => {
    fetches.push(proxy)
    return { ok: true, json: async () => ({ timezone: { id: proxy === proxyA ? 'America/Los_Angeles' : 'America/New_York' } }) }
  }
  const mod = await import(moduleUrl('../src/proxy-timezone.js', 'native-binding'))
  try {
    const first = await mod.resolveProxyTimezoneForSession(ctx, {
      sessionId: 'native-session-switch', provider: 'openai-codex', proxyMode: 'native', env, fetchImpl,
    })
    assert.equal(first, 'America/Los_Angeles')
    assert.deepEqual(fetches, [proxyA])
    const cached = await mod.resolveProxyTimezoneForSession(ctx, {
      sessionId: 'native-session-switch', provider: 'openai-codex', proxyMode: 'native', env, fetchImpl,
    })
    assert.equal(cached, 'America/Los_Angeles')
    assert.deepEqual(fetches, [proxyA], 'unchanged account/proxy should stay cached')

    // Same account, primary proxy changed A -> B: the cached LA timezone must
    // be invalidated and the new exit queried.
    writeAccounts({
      version: 1,
      accounts: {
        acctA: { primary: proxyB },
        acctB: { primary: proxyA },
      },
    })
    const proxySwitched = await mod.resolveProxyTimezoneForSession(ctx, {
      sessionId: 'native-session-switch', provider: 'openai-codex', proxyMode: 'native', env, fetchImpl,
    })
    assert.equal(proxySwitched, 'America/New_York')
    assert.deepEqual(fetches, [proxyA, proxyB])

    // Switching the active account (and therefore its selected proxy A) must
    // invalidate the NY binding and return A's timezone instead of NY.
    activeId = 'acctB'
    const accountSwitched = await mod.resolveProxyTimezoneForSession(ctx, {
      sessionId: 'native-session-switch', provider: 'openai-codex', proxyMode: 'native', env, fetchImpl,
    })
    assert.equal(accountSwitched, 'America/Los_Angeles')
    assert.deepEqual(fetches, [proxyA, proxyB], 'known proxy A timezone is reused after rebinding')

    // Removing every proxy candidate must invalidate the session binding and
    // let the caller fall back to the host timezone instead of reusing NY.
    writeAccounts({ version: 1, accounts: {} })
    const removed = await mod.resolveProxyTimezoneForSession(ctx, {
      sessionId: 'native-session-switch', provider: 'openai-codex', proxyMode: 'native', env, fetchImpl,
    })
    assert.equal(removed, undefined)
    assert.equal(mod.sessionEnvironmentTimezone('native-session-switch'), undefined)
    assert.deepEqual(fetches, [proxyA, proxyB])
  } finally {
    mod.resetProxyTimezoneCacheForTest()
    rmSync(home, { recursive: true, force: true })
  }
})

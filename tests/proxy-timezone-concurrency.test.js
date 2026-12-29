import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const moduleUrl = pathToFileURL(new URL('../src/proxy-timezone.js', import.meta.url).pathname).href

function runWorker({ home, proxy, timezone, ready, fetched, peerFetched, barrier }) {
  const script = `
    import { existsSync, writeFileSync } from 'node:fs'
    import { lookupProxyTimezone } from ${JSON.stringify(moduleUrl)}
    const sleep = new Int32Array(new SharedArrayBuffer(4))
    // Load the empty disk cache before the barrier so both workers hold stale state.
    await lookupProxyTimezone('http://127.0.0.1:1/', {
      env: process.env,
      now: Date.now(),
      allowStale: false,
      fetchImpl: async () => ({ ok: false }),
    })
    writeFileSync(${JSON.stringify(ready)}, 'ready')
    while (!existsSync(${JSON.stringify(barrier)})) Atomics.wait(sleep, 0, 0, 5)
    const zone = await lookupProxyTimezone(${JSON.stringify(proxy)}, {
      env: process.env,
      now: Date.now(),
      fetchImpl: async () => {
        writeFileSync(${JSON.stringify(fetched)}, 'fetched')
        while (!existsSync(${JSON.stringify(peerFetched)})) Atomics.wait(sleep, 0, 0, 5)
        return { ok: true, json: async () => ({ timezone: { id: ${JSON.stringify(timezone)} } }) }
      },
    })
    process.stdout.write(JSON.stringify({ zone }))
  `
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
      if (code !== 0) reject(new Error(`worker failed (${code}): ${stderr}`))
      else resolve(JSON.parse(stdout))
    })
  })
}

test('concurrent processes merge proxy timezone cache entries instead of losing one', async () => {
  const home = await mkdtemp(join(tmpdir(), 'codex-timezone-race-'))
  const readyA = join(home, 'ready-a')
  const readyB = join(home, 'ready-b')
  const fetchedA = join(home, 'fetched-a')
  const fetchedB = join(home, 'fetched-b')
  const barrier = join(home, 'go')
  const first = runWorker({
    home, proxy: 'http://127.0.0.1:64201/', timezone: 'America/New_York',
    ready: readyA, fetched: fetchedA, peerFetched: fetchedB, barrier,
  })
  const second = runWorker({
    home, proxy: 'http://127.0.0.1:64202/', timezone: 'Asia/Tokyo',
    ready: readyB, fetched: fetchedB, peerFetched: fetchedA, barrier,
  })
  while (!existsSync(readyA) || !existsSync(readyB)) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  await writeFile(barrier, 'go')
  const [a, b] = await Promise.all([first, second])
  assert.equal(a.zone, 'America/New_York')
  assert.equal(b.zone, 'Asia/Tokyo')
  const disk = JSON.parse(await readFile(join(home, 'state', 'codex-replica', 'proxy-timezones.json'), 'utf8'))
  const zones = Object.values(disk).map((entry) => entry.timezone).sort()
  assert.deepEqual(zones, ['America/New_York', 'Asia/Tokyo'])
})
